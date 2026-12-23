import { ChannelType, EmbedBuilder, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { fetchChannel, KeyedQueue, namedTextChannel } from "../core/discord_channels.js";
import { countries, countryForNation, nationHex, renderMap } from "../core/live_map_render.js";
import { is_staff, NotAuthorized } from "../core/perms.js";
import { commands, discord, ui } from "../runtime/discord.js";
import { now } from "../runtime/values.js";

export const NAMESPACE = "live_map";
export const MIGRATIONS = [`
  CREATE TABLE live_map_settings (
    guild_id INTEGER PRIMARY KEY,
    panel_id INTEGER,
    channel_id INTEGER,
    message_id INTEGER,
    published_snapshot_id INTEGER
  );

  CREATE TABLE live_map_territories (
    guild_id INTEGER NOT NULL,
    code TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('owned', 'occupied', 'disputed', 'unclaimed')),
    owner INTEGER REFERENCES registration_nations(id),
    controller INTEGER REFERENCES registration_nations(id),
    PRIMARY KEY (guild_id, code)
  );

  CREATE TABLE live_map_links (
    guild_id INTEGER NOT NULL,
    nation_id INTEGER NOT NULL REFERENCES registration_nations(id),
    code TEXT NOT NULL,
    PRIMARY KEY (guild_id, nation_id),
    UNIQUE (guild_id, code)
  );

  CREATE TABLE live_map_coalitions (
    guild_id INTEGER NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    members TEXT NOT NULL,
    PRIMARY KEY (guild_id, name)
  );

  CREATE TABLE live_map_relations (
    guild_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    parties TEXT NOT NULL,
    active INTEGER NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (guild_id, kind, parties)
  );

  CREATE TABLE live_map_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id INTEGER NOT NULL,
    actor_id INTEGER,
    description TEXT NOT NULL,
    created_at REAL NOT NULL,
    state TEXT NOT NULL
  );
  CREATE INDEX live_map_history ON live_map_snapshots(guild_id, id DESC);
`];

const NONE = { parse: [], repliedUser: false };
const MESSAGE_MARKER = "Celestial RP • Live map";
const KINDS = ["war", "alliance", "peace", "trade"];
const PUBLIC_EVENTS = ["registration_approved", "registration_reset", "registration_roster_changed", "diplomacy_changed"];
const NATION = { name: "nation", type: "String", required: true, description: "Registration nation name or numeric ID" };
const NOTE = { name: "note", type: "String", required: false, max_length: 300, description: "Public note about the verified change" };
const REVISION = { name: "revision", type: "Integer", required: true, min_value: 1 };
const choice = (name, values) => ({ name, type: "String", required: true, choices: values.map((value) => ({ name: value, value })) });
const action = (name, description, method, options = [], permission) => ({ name, description, method, options, permission });
const staffAction = (name, description, method, options) => action(name, description, method, options, "staff");
const valueOf = (value) => value?.value ?? value;
const timestamp = (seconds) => "<t:" + Math.floor(seconds) + ":f>";
const pairKey = (parties) => parties.every(({ nation }) => nation != null)
  ? parties.map(({ nation }) => nation).sort((a, b) => a - b).join(",")
  : parties.every(({ user }) => user != null) ? parties.map(({ user }) => user).sort().join(",") : null;

class RefreshButton extends ui.DynamicItem {
  static template = /^tcr:live-map:refresh$/;

  constructor() {
    super(new ui.Button({ label: "Refresh", custom_id: "tcr:live-map:refresh", style: discord.ButtonStyle.primary }));
  }

  static async from_custom_id() {
    return new RefreshButton();
  }

  async callback(interaction) {
    await interaction.client.get_cog("LiveMap").publishCommand(interaction);
  }
}

export class LiveMap extends commands.GroupCog {
  static commandGroup = { name: "live_map", description: "Conflict of Nations WW3 live map and history" };
  static slashCommands = [
    action("show", "View the latest map privately", "show"),
    action("history", "List recent live map revisions", "history"),
    action("snapshot", "View a previous map revision", "snapshot", [REVISION]),
    action("countries", "Download the list of map territory codes", "countryList"),
    staffAction("publish", "Create or refresh the live map post", "publishCommand"),
    staffAction("scope", "Select an RP panel for public diplomacy on the map", "setScope", [
      { name: "panel", type: "String", required: true, description: "RP panel key or all" },
    ]),
    staffAction("territory", "Record verified control of one or more territories", "setTerritory", [
      { name: "codes", type: "String", required: true, description: "Territory codes separated by commas" },
      choice("status", ["owned", "occupied", "disputed", "unclaimed", "auto"]),
      { ...NATION, name: "owner", required: false },
      { ...NATION, name: "controller", required: false },
      NOTE,
    ]),
    staffAction("nation_link", "Associate a registered nation with a country on the map", "linkNation", [
      NATION, { name: "code", type: "String", required: true, description: "Country code or auto" }, NOTE,
    ]),
    staffAction("coalition", "Set or remove a coalition and its members", "setCoalition", [
      { name: "name", type: "String", required: true, max_length: 60 },
      choice("action", ["set", "remove"]),
      { name: "members", type: "String", required: false, description: "Nation names or IDs separated by commas" }, NOTE,
    ]),
    staffAction("diplomacy", "Record a verified war, alliance, peace or trade agreement", "setDiplomacy", [
      choice("kind", KINDS), { ...NATION, name: "first" }, { ...NATION, name: "second" },
      choice("action", ["active", "ended"]), NOTE,
    ]),
  ];

  constructor(bot) {
    super();
    this.bot = bot;
    this.db = bot.db;
    this.publications = new KeyedQueue();
    this.pending = new Set();
  }

  async cog_load() {
    this.bot.add_dynamic_items(RefreshButton);
    for (const event of PUBLIC_EVENTS) this.bot.events.subscribe(event, this.onEvent, { owner: this });
  }

  cog_ready() {
    const run = (all = false) => {
      this.recovery ??= this.recover(all).catch((error) => {
        console.error("Live map recovery failed", error);
      }).finally(() => { this.recovery = null; });
    };
    this.timer = setInterval(run, 60_000);
    this.timer.unref();
    run(true);
  }

  async cog_unload() {
    clearInterval(this.timer);
    this.bot.events.unsubscribe_owner(this);
    this.bot.remove_dynamic_items(RefreshButton);
    await this.recovery;
    await Promise.allSettled(this.pending);
  }

  async recover(all) {
    if (all) {
      const guilds = this.db.fetchall(
        "SELECT guild_id FROM registration_requests WHERE status = 'approved' UNION " +
        "SELECT guild_id FROM war_items WHERE visibility = 'public' AND status IN ('approved', 'active', 'ceasefire_over', 'ended')",
      );
      for (const { guild_id: id } of guilds) {
        if (this.bot.guilds.cache.get(String(id))?.available && !this.settings(id)) {
          this.capture(id, "Initialized from approved RP records.");
        }
      }
    }
    const settings = this.db.fetchall("SELECT * FROM live_map_settings");
    for (const cfg of settings) {
      const result = this.capture(cfg.guild_id, "Reconciled approved RP records.");
      if (all || result.id !== cfg.published_snapshot_id) await this.publishSafely(cfg.guild_id, all);
    }
  }

  async onEvent(event) {
    const { guild_id: guildId, name, data } = event;
    const description = {
      registration_approved: "Nation application #" + data.request_id + " approved.",
      registration_reset: "Nation released from application #" + data.request_id + ".",
      registration_roster_changed: "Registration roster updated.",
      diplomacy_changed: data.description ?? "Approved public diplomacy updated.",
    }[name];
    // A roster edit alone should not provision a map in a server that has not started using it.
    if (name === "registration_roster_changed" && !this.settings(guildId)) return;
    const previous = this.latest(guildId);
    const revision = this.capture(guildId, description, data.reviewer_id);
    if (previous?.id !== revision.id || this.settings(guildId).published_snapshot_id !== revision.id) {
      await this.publishSafely(guildId);
    }
  }

  settings(guildId) {
    return this.db.fetchone("SELECT * FROM live_map_settings WHERE guild_id = ?", [guildId]);
  }

  latest(guildId) {
    return this.db.fetchone("SELECT * FROM live_map_snapshots WHERE guild_id = ? ORDER BY id DESC LIMIT 1", [guildId]);
  }

  state(guildId, previous) {
    const cfg = this.settings(guildId);
    const registrations = this.db.fetchall(
      "SELECT nation_id, user_id FROM registration_requests WHERE guild_id = ? AND status = 'approved' AND nation_id IS NOT NULL ORDER BY decided_at, id",
      [guildId],
    );
    const ownerByUser = new Map(registrations.map((row) => [String(row.user_id), row.nation_id]));
    const owners = new Map();
    for (const row of registrations) {
      if (!owners.has(row.nation_id)) owners.set(row.nation_id, []);
      owners.get(row.nation_id).push(String(row.user_id));
    }
    const links = new Map(this.db.fetchall("SELECT nation_id, code FROM live_map_links WHERE guild_id = ?", [guildId])
      .map(({ nation_id: id, code }) => [id, code]));
    const nations = Object.fromEntries(this.db.fetchall(
      "SELECT id, name, tag FROM registration_nations WHERE guild_id = ? ORDER BY id", [guildId],
    ).map((nation) => {
      const [owner = null, ...team] = owners.get(nation.id) ?? [];
      return [nation.id, { name: nation.name, tag: nation.tag, owner, team,
        home: links.get(nation.id) ?? countryForNation(nation) }];
    }));
    const territories = {};
    for (const [id, nation] of Object.entries(nations)) {
      if (nation.home && nation.owner && (!territories[nation.home] || links.has(Number(id)))) {
        territories[nation.home] = { status: "owned", owner: Number(id), controller: null };
      }
    }
    for (const { code, ...territory } of this.db.fetchall(
      "SELECT code, status, owner, controller FROM live_map_territories WHERE guild_id = ? ORDER BY code", [guildId],
    )) territories[code] = territory;
    const coalitions = this.db.fetchall(
      "SELECT name, members FROM live_map_coalitions WHERE guild_id = ? ORDER BY name COLLATE NOCASE", [guildId],
    ).map(({ name, members }) => ({ name, members: JSON.parse(members) }));

    const historyById = new Map((previous?.relations ?? []).filter(({ source }) => source === "rp")
      .map((relation) => [relation.id, relation]));
    const relations = this.db.fetchall(
      "SELECT id, kind, status, party_a, party_b, decided_at FROM war_items WHERE guild_id = ? AND visibility = 'public' " +
      "AND status IN ('active', 'ceasefire_over', 'ended', 'approved') AND (? IS NULL OR panel_id = ?) ORDER BY id",
      [guildId, cfg.panel_id, cfg.panel_id],
    ).map((row) => {
      const old = historyById.get(row.id);
      return {
        id: row.id, source: "rp", kind: row.kind, active: row.status !== "ended", at: row.decided_at ?? 0,
        parties: [row.party_a, row.party_b].map((id, index) => ({
          user: String(id), nation: old?.parties[index]?.nation ?? ownerByUser.get(String(id)) ?? null,
        })),
      };
    });
    for (const row of this.db.fetchall(
      "SELECT * FROM live_map_relations WHERE guild_id = ? ORDER BY kind, parties", [guildId],
    )) {
      const parties = JSON.parse(row.parties).map((nation) => ({ nation }));
      relations.push({ source: "manual", kind: row.kind, active: Boolean(row.active), at: row.updated_at, parties });
    }
    return { panel: cfg.panel_id, territories, nations, coalitions, relations };
  }

  capture(guildId, description, actor = null) {
    return this.db.transaction(() => {
      this.db.execute("INSERT OR IGNORE INTO live_map_settings (guild_id) VALUES (?)", [guildId]);
      return this.save(guildId, description, actor);
    });
  }

  save(guildId, description, actor) {
    const previous = this.latest(guildId);
    const state = JSON.stringify(this.state(guildId, previous ? JSON.parse(previous.state) : null));
    if (previous?.state === state) return previous;
    const id = this.db.execute(
      "INSERT INTO live_map_snapshots (guild_id, actor_id, description, created_at, state) VALUES (?, ?, ?, ?, ?)",
      [guildId, actor, description, now(), state],
    );
    console.info("Live map revision %s recorded for guild %s by %s", id, guildId, actor ?? "RP event");
    return this.latest(guildId);
  }

  nation(guildId, ref) {
    const name = ref?.trim();
    if (!name) return null;
    const nation = this.db.fetchone(
      "SELECT id, name, tag FROM registration_nations WHERE guild_id = ? AND (id = ? OR name = ? COLLATE NOCASE)",
      [guildId, /^\d+$/.test(name) ? Number(name) : -1, name],
    );
    if (!nation) throw new NotAuthorized("Nation not found in this server: " + name.slice(0, 80));
    return nation;
  }

  async update(interaction, description, change, note = "") {
    if (!await is_staff(this.db, interaction.user)) throw new NotAuthorized("Only staff can manage the live map.");
    const gid = interaction.guild_id;
    await interaction.response.defer({ ephemeral: true });
    const revision = this.db.transaction(() => {
      this.db.execute("INSERT OR IGNORE INTO live_map_settings (guild_id) VALUES (?)", [gid]);
      change();
      const details = note?.trim().slice(0, 300);
      return this.save(gid, details ? description + " " + details : description, interaction.user.id);
    });
    const posted = await this.publishSafely(gid);
    await this.reply(interaction, "Map revision #" + revision.id + (posted ? " is published in <#" + posted + ">." : " is saved. Discord publication will retry."));
  }

  async setScope(interaction, panel) {
    const gid = interaction.guild_id;
    const key = panel.trim();
    const id = key === "all" ? null : this.db.fetchval("SELECT id FROM panels WHERE guild_id = ? AND key = ?", [gid, key]);
    if (key !== "all" && id === null) throw new NotAuthorized("No RP panel has that key.");
    await this.update(interaction, id ? "Public diplomacy scope set to " + key + "." : "Public diplomacy scope set to all RP panels.", () => {
      this.db.execute("UPDATE live_map_settings SET panel_id = ? WHERE guild_id = ?", [id, gid]);
    });
  }

  async setTerritory(interaction, input, selection, ownerRef, controllerRef, note) {
    const gid = interaction.guild_id;
    const status = valueOf(selection);
    const codes = [...new Set(input.split(",").map((code) => code.trim().toUpperCase()).filter(Boolean))];
    if (!codes.length || codes.length > 25 || codes.some((code) => !countries.has(code))) {
      throw new NotAuthorized("Enter up to 25 valid territory codes. Use Live Map → Countries to download the list.");
    }
    const owner = this.nation(gid, ownerRef);
    const controller = this.nation(gid, controllerRef);
    const valid = status === "owned" && owner && !controller ||
      status === "occupied" && controller && controller.id !== owner?.id ||
      status === "disputed" && (!controller || controller.id !== owner?.id) ||
      ["auto", "unclaimed"].includes(status) && !owner && !controller;
    if (!valid) throw new NotAuthorized("Owned needs an owner. Occupied needs a controller distinct from the owner. Auto and unclaimed take neither.");
    const description = codes.join(", ") + " set to " + status +
      (owner ? " · Owner: " + owner.name : "") + (controller ? " · Controller: " + controller.name : "") + ".";
    await this.update(interaction, description, () => {
      for (const code of codes) {
        if (status === "auto") this.db.execute("DELETE FROM live_map_territories WHERE guild_id = ? AND code = ?", [gid, code]);
        else this.db.execute(
          "INSERT INTO live_map_territories (guild_id, code, status, owner, controller) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (guild_id, code) DO UPDATE SET status = excluded.status, owner = excluded.owner, controller = excluded.controller",
          [gid, code, status, owner?.id, controller?.id],
        );
      }
    }, note);
  }

  async linkNation(interaction, ref, input, note) {
    const gid = interaction.guild_id;
    const nation = this.nation(gid, ref);
    const code = input.trim().toUpperCase();
    if (code !== "AUTO" && !countries.has(code)) throw new NotAuthorized("Use a territory code from Live Map → Countries or enter auto.");
    await this.update(interaction, nation.name + " home territory set to " + (code === "AUTO" ? "automatic matching" : code) + ".", () => {
      const other = this.db.fetchval("SELECT nation_id FROM live_map_links WHERE guild_id = ? AND code = ? AND nation_id != ?", [gid, code, nation.id]);
      if (other) throw new NotAuthorized("That territory is already linked to another nation.");
      if (code === "AUTO") this.db.execute("DELETE FROM live_map_links WHERE guild_id = ? AND nation_id = ?", [gid, nation.id]);
      else this.db.execute(
        "INSERT INTO live_map_links (guild_id, nation_id, code) VALUES (?, ?, ?) " +
        "ON CONFLICT (guild_id, nation_id) DO UPDATE SET code = excluded.code", [gid, nation.id, code],
      );
    }, note);
  }

  async setCoalition(interaction, name, selection, refs, note) {
    const gid = interaction.guild_id;
    name = name.trim().slice(0, 60);
    const mode = valueOf(selection);
    const names = refs?.split(",").map((ref) => ref.trim()).filter(Boolean) ?? [];
    if (!name || !["set", "remove"].includes(mode) || names.length > 25) {
      throw new NotAuthorized("Give the coalition a name and enter up to 25 nation names or IDs.");
    }
    const members = mode === "set" ? [...new Set(names.map((ref) => this.nation(gid, ref).id))].sort((a, b) => a - b) : [];
    if (mode === "set" && members.length < 2) throw new NotAuthorized("A coalition needs at least two nations.");
    await this.update(interaction, "Coalition " + name + (mode === "remove" ? " removed." : " updated."), () => {
      if (mode === "remove") this.db.execute("DELETE FROM live_map_coalitions WHERE guild_id = ? AND name = ?", [gid, name]);
      else this.db.execute(
        "INSERT INTO live_map_coalitions (guild_id, name, members) VALUES (?, ?, ?) " +
        "ON CONFLICT (guild_id, name) DO UPDATE SET name = excluded.name, members = excluded.members",
        [gid, name, JSON.stringify(members)],
      );
    }, note);
  }

  async setDiplomacy(interaction, selection, first, second, mode, note) {
    const gid = interaction.guild_id;
    const kind = valueOf(selection);
    const status = valueOf(mode);
    const a = this.nation(gid, first);
    const b = this.nation(gid, second);
    if (!KINDS.includes(kind) || !["active", "ended"].includes(status) || a.id === b.id) {
      throw new NotAuthorized("Choose a diplomatic status and two different nations.");
    }
    const parties = JSON.stringify([a.id, b.id].sort((left, right) => left - right));
    await this.update(interaction, a.name + " / " + b.name + " " + kind + " marked " + status + ".", () => {
      this.db.execute(
        "INSERT INTO live_map_relations (guild_id, kind, parties, active, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (guild_id, kind, parties) DO UPDATE SET active = excluded.active, updated_at = excluded.updated_at " +
        "WHERE active IS NOT excluded.active",
        [gid, kind, parties, status === "active", now()],
      );
    }, note);
  }

  async publishCommand(interaction) {
    if (!await is_staff(this.db, interaction.user)) throw new NotAuthorized("Only staff can publish the live map.");
    await interaction.response.defer({ ephemeral: true });
    const gid = interaction.guild_id;
    this.capture(gid, "Live map initialized.", interaction.user.id);
    const posted = await this.publishSafely(gid, true);
    await this.reply(interaction, posted ? "Live map refreshed in <#" + posted + ">." : "The map is saved. Check the bot log and its permissions in #live-map. Publication will retry.");
  }

  publishSafely(guildId, force = false) {
    const publication = this.publications.run(guildId, () => this.publishMap(guildId, force)).catch((error) => {
      console.warn("Live map publication needs retry in guild %s: %s", guildId, error.message);
      this.db.execute("UPDATE live_map_settings SET published_snapshot_id = NULL WHERE guild_id = ?", [guildId]);
      return null;
    });
    this.pending.add(publication);
    publication.then(() => this.pending.delete(publication));
    return publication;
  }

  async mapChannel(guild) {
    const cfg = this.settings(BigInt(guild.id));
    const stored = await fetchChannel(guild, cfg?.channel_id, ChannelType.GuildText);
    return stored?.name === "live-map" ? stored : await namedTextChannel(guild, "live-map", {
      topic: "Current Conflict of Nations WW3 roleplay world map",
      reason: "Live RP map",
      permissionOverwrites: [
        { id: guild.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], deny: [PermissionFlagsBits.SendMessages] },
        { id: this.bot.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles] },
      ],
    });
  }

  async publishMap(guildId, force) {
    const guild = this.bot.guilds.cache.get(String(guildId));
    if (!guild?.available) return null;
    const cfg = this.settings(guildId);
    const snapshot = this.latest(guildId);
    if (!snapshot || (!force && cfg.published_snapshot_id === snapshot.id)) return cfg.channel_id;
    const channel = await this.mapChannel(guild);
    let message;
    if (cfg.message_id && String(cfg.channel_id) === channel.id) {
      try {
        const found = await channel.messages.fetch(String(cfg.message_id));
        if (this.isMapPost(found)) message = found;
      } catch (error) {
        if (error.code !== 10008) throw error;
      }
    }
    if (!message) {
      const recent = await channel.messages.fetch({ limit: 50 });
      message = recent.find((candidate) => this.isMapPost(candidate));
    }
    const payload = this.payload(snapshot, { refresh: true });
    if (message) await message.edit({ ...payload, attachments: [] });
    else message = await channel.send({ ...payload, nonce: "m" + channel.id, enforceNonce: true });
    this.db.execute(
      "UPDATE live_map_settings SET channel_id = ?, message_id = ?, published_snapshot_id = ? WHERE guild_id = ?",
      [BigInt(channel.id), BigInt(message.id), snapshot.id, guildId],
    );
    return channel.id;
  }

  isMapPost(message) {
    return message.author.id === this.bot.user.id && message.embeds.some((embed) => embed.footer?.text === MESSAGE_MARKER);
  }

  activeRelations(relations) {
    const latest = new Map();
    for (const relation of [...relations].sort((a, b) => a.at - b.at)) {
      if (!KINDS.includes(relation.kind)) continue;
      const key = (pairKey(relation.parties) ?? "request-" + relation.id) + ":" + relation.kind;
      latest.set(key, relation);
    }
    return [...latest.values()].filter((relation) => {
      if (!relation.active) return false;
      if (relation.kind !== "war") return true;
      const peace = latest.get(pairKey(relation.parties) + ":peace");
      return !(peace?.active && peace.at >= relation.at);
    });
  }

  payload(snapshot, { refresh = false } = {}) {
    const { nations, territories, coalitions, relations } = JSON.parse(snapshot.state);
    const label = (party) => nations[party.nation]?.name ?? (party.user ? "Player " + party.user : "Unknown nation");
    const displayed = this.activeRelations(relations);
    const grouped = [
      ["Wars", "war"], ["Alliances", "alliance"], ["Peace treaties", "peace"], ["Trade agreements", "trade"],
    ].map(([title, kind]) => [title, displayed.filter((row) => row.kind === kind)
      .map((row) => row.parties.map(label).join(" / "))]);
    const participating = new Set(Object.values(territories).flatMap(({ owner, controller }) => [owner, controller]));
    for (const members of coalitions.map(({ members }) => members)) for (const id of members) participating.add(id);
    for (const relation of displayed) for (const { nation } of relation.parties) participating.add(nation);
    const nationLines = Object.entries(nations).filter(([id, nation]) => nation.owner || participating.has(Number(id)))
      .map(([id, nation]) => nation.name + " · " + nationHex(Number(id)) + (nation.home ? " · " + nation.home : "") +
        (nation.owner ? " · Owner <@" + nation.owner + ">" : "") +
        (nation.team.length ? " · Team " + nation.team.map((user) => "<@" + user + ">").join(", ") : ""));
    const coalitionLines = coalitions.map(({ name, members }) => name + " · " + members.map((id) => label({ nation: id })).join(", "));

    const summary = (rows) => rows.length ? (rows.slice(0, 5).map(escapeMarkdown).join("\n").slice(0, 850) +
      (rows.length > 5 ? "\n+" + (rows.length - 5) + " more in the legend" : "")) : "None";
    const embed = new EmbedBuilder()
      .setTitle("Conflict of Nations · WW3 live map")
      .setColor(0x496e9a)
      .setDescription("Revision #" + snapshot.id + " · Updated " + timestamp(snapshot.created_at) + "\n" + escapeMarkdown(snapshot.description))
      .setImage("attachment://live-map.png")
      .setFooter({ text: MESSAGE_MARKER })
      .addFields(
        { name: "Territory legend", value: "Solid colour · Owned\nDiagonal stripes · Occupied\nGold crosshatch · Disputed\nSlate grey · Unclaimed" },
        { name: "Coalitions", value: summary(coalitionLines) },
        { name: "Nations", value: summary(nationLines) },
        ...grouped.map(([name, rows]) => ({ name, value: summary(rows), inline: true })),
      );
    const territoryLines = Object.entries(territories).sort(([a], [b]) => a.localeCompare(b))
      .map(([code, { status, owner, controller }]) => code + " " + countries.get(code)?.name + " · " + status +
        (owner ? " · owner " + label({ nation: owner }) : "") + (controller ? " · controller " + label({ nation: controller }) : ""));
    const legend = [
      "WW3 live map revision #" + snapshot.id, new Date(snapshot.created_at * 1000).toISOString(), snapshot.description,
      "", "Nations", ...nationLines, "", "Coalitions", ...coalitionLines, "", "Territories", ...territoryLines,
      ...grouped.flatMap(([title, rows]) => ["", title, ...rows]), "", "Country outlines: Natural Earth 1:110m (public domain).",
    ].join("\n");
    return {
      embeds: [embed], allowedMentions: NONE,
      files: [
        { attachment: renderMap(territories), name: "live-map.png" },
        { attachment: Buffer.from(legend), name: "map-legend.txt" },
      ],
      ...(refresh ? { components: [new ui.ActionRow(new RefreshButton()).toJSON()] } : {}),
    };
  }

  async show(interaction) {
    return this.showRevision(interaction, this.latest(interaction.guild_id));
  }

  async snapshot(interaction, id) {
    return this.showRevision(interaction, this.db.fetchone("SELECT * FROM live_map_snapshots WHERE guild_id = ? AND id = ?", [interaction.guild_id, id]));
  }

  async showRevision(interaction, snapshot) {
    if (!snapshot) return this.reply(interaction, "No map revision found. Staff can create the map in Admin → Live Map → Publish.");
    await interaction.response.send_message({ ...this.payload(snapshot), ephemeral: true });
  }

  async history(interaction) {
    const entries = this.db.fetchall(
      "SELECT id, created_at, description FROM live_map_snapshots WHERE guild_id = ? ORDER BY id DESC LIMIT 10",
      [interaction.guild_id],
    );
    await this.reply(interaction, entries.map(({ id, created_at, description }) =>
      "#" + id + " · " + timestamp(created_at) + " · " + escapeMarkdown(description).slice(0, 135),
    ).join("\n") || "No live map revisions yet.");
  }

  async countryList(interaction) {
    const list = [...countries].sort(([a], [b]) => a.localeCompare(b)).map(([code, country]) => code + " " + country.name).join("\n");
    await interaction.response.send_message("Use these territory codes in the map controls.", {
      file: new discord.File(Buffer.from(list), "map-territories.txt"), ephemeral: true,
    });
  }

  async reply(interaction, text) {
    const response = interaction.response.is_done() ? interaction.followup.send : interaction.response.send_message;
    await response(text, { ephemeral: true });
  }
}

export async function setup(bot) {
  await bot.add_cog(new LiveMap(bot));
}
