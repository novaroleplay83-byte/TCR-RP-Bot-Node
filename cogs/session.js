import { ChannelType, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { openPlayerAction } from "../core/command_menu.js";
import { mapImageFormat, renderMapVideo } from "../core/map_video.js";
import { get_neutral_role_id, NEUTRAL_ADMIN_ROLE_NAME, requireCommandAccess } from "../core/perms.js";
import { banner } from "../core/theme.js";
import { app_commands, discord } from "../runtime/discord.js";
import { PROCEDURES, runSessionSetup } from "../ui/session_setup.js";
import { SessionForm, sessionButton, sessionView } from "../ui/session_ui.js";
import { WarError } from "../ui/war_ui.js";
import { now } from "../runtime/values.js";
import { MAX_TERMS } from "./war.js";

export const NAMESPACE = "session";
export const MIGRATIONS = [`
  CREATE TABLE session_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id INTEGER NOT NULL,
    panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
    event_date TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX session_events_order ON session_events(guild_id, panel_id, event_date, id);

  CREATE TABLE session_maps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id INTEGER NOT NULL,
    panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    format TEXT NOT NULL,
    image BLOB NOT NULL
  );
  CREATE INDEX session_maps_order ON session_maps(guild_id, panel_id, position, id);
`];

const MAX_MAPS = 12;
const MAX_MAP_BYTES = 5_000_000;
const PAGE_SIZE = 6;
const Failure = app_commands.CheckFailure;
const panelOption = { name: "panel", type: "String", required: true, autocomplete: "panelKeys", max_length: 32 };
const titleOption = { name: "title", type: "String", required: true, max_length: 100 };
const idOption = { name: "id", type: "Integer", required: true, min_value: 1 };
const dateOption = { name: "date", type: "String", required: true, max_length: 10, description: "Event date in YYYY-MM-DD format" };
const descriptionOption = { name: "description", type: "String", max_length: 300 };
const positionOption = { name: "position", type: "Integer", min_value: 1, max_value: MAX_MAPS, description: "Position in the playback sequence (1 is first)" };

async function reply(interaction, content) {
  const send = interaction.response.is_done() ? interaction.followup.send : interaction.response.send_message;
  return await send(content, { ephemeral: true });
}

function eventDate(value) {
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Failure("Enter a valid event date in YYYY-MM-DD format.");
  }
  return value;
}

function entryTitle(value) {
  const title = value.trim().replace(/\s+/g, " ");
  if (!title || title.length > 100) throw new Failure("Enter a title of 1 to 100 characters.");
  return title;
}

function paging(show, index, count) {
  const previous = sessionButton("Previous", (click) => show(click, index - 1, true));
  const next = sessionButton("Next", (click) => show(click, index + 1, true));
  previous.builder.setDisabled(index === 0);
  next.builder.setDisabled(index >= count - 1);
  return [previous, next];
}

export class Session {
  static commandGroup = { name: "session", description: "Set up RP panels, world maps and the event timeline" };
  static slashCommands = [
    { name: "create_rp", description: "Start guided setup for a public RP panel", method: "create", permission: "staff" },
    { name: "timeline_add", description: "Add a public event to an RP timeline", method: "timelineAdd", permission: "staff", options: [panelOption, dateOption, titleOption, descriptionOption] },
    { name: "timeline_edit", description: "Change a public RP timeline event using its displayed ID", method: "timelineEdit", permission: "staff", options: [panelOption, idOption, dateOption, titleOption, descriptionOption] },
    { name: "timeline_remove", description: "Remove a public RP timeline event using its displayed ID", method: "timelineRemove", permission: "staff", options: [panelOption, idOption] },
    { name: "map_upload", description: "Upload a world map snapshot to an RP panel", method: "mapUpload", permission: "staff", options: [panelOption, titleOption, { name: "image", type: "Attachment", required: true }, positionOption] },
    { name: "map_move", description: "Reorder a world map snapshot using its displayed ID", method: "mapMove", permission: "staff", options: [panelOption, idOption, { ...positionOption, required: true }] },
    { name: "map_remove", description: "Remove a world map snapshot using its displayed ID", method: "mapRemove", permission: "staff", options: [panelOption, idOption] },
  ];

  constructor(bot) {
    this.bot = bot;
    this.db = bot.db;
    this.openingThreads = new Set();
    this.rendering = false;
  }

  cog_load() {
    const actions = {
      session_roster: this.showRoster,
      session_timeline: this.showTimeline,
      session_maps: this.showMaps,
      session_live_map: (data) => this.showMaps(data, true),
      session_trade: ({ interaction }) => openPlayerAction(interaction, "trade", "offer"),
      session_my_trades: ({ interaction }) => openPlayerAction(interaction, "trade", "mine"),
      ...Object.fromEntries(Object.keys(PROCEDURES).map((key) => [`session_${key}`, (event) => this.openDiscussion(event, key)])),
    };
    for (const [name, action] of Object.entries(actions)) {
      this.bot.events.subscribe(name, async ({ data }) => {
        try {
          await action(data);
        } catch (error) {
          if (!(error instanceof Failure)) console.error("RP panel action failed", name, error);
          await reply(data.interaction, error instanceof Failure ? error.message : "This action could not be completed. Try again later.");
        }
      }, { owner: this });
    }
  }

  cog_unload() {
    this.bot.events.unsubscribe_owner(this);
  }

  async create(interaction) {
    await runSessionSetup(interaction, this);
  }

  panelId(guildId, key) {
    const id = this.db.fetchval("SELECT id FROM panels WHERE guild_id = ? AND key = ?", [guildId, key.trim().toLowerCase()]);
    if (id === null) throw new Failure("Panel not found. Check its key under Admin → Panels.");
    return id;
  }

  panelKeys(interaction, current) {
    return this.db.fetchall(
      "SELECT key FROM panels WHERE guild_id = ? AND instr(key, ?) > 0 ORDER BY key LIMIT 25",
      [interaction.guild_id, current.trim().toLowerCase()],
    ).map(({ key }) => ({ name: key, value: key }));
  }

  async textChannel(interaction, id) {
    const channel = await this.bot.channels.fetch(String(id));
    if (channel?.guildId !== String(interaction.guild_id) || channel.type !== ChannelType.GuildText) {
      throw new Failure("Choose a text channel in this server.");
    }
    return channel;
  }

  async timelineAdd(interaction, key, date, title, description = "") {
    const panelId = this.panelId(interaction.guild_id, key);
    const id = this.db.execute(
      "INSERT INTO session_events (guild_id, panel_id, event_date, title, description) VALUES (?, ?, ?, ?, ?)",
      [interaction.guild_id, panelId, eventDate(date), entryTitle(title), description.trim().slice(0, 300)],
    );
    await reply(interaction, `Added timeline event #${id}.`);
  }

  async timelineEdit(interaction, key, id, date, title, description = "") {
    const panelId = this.panelId(interaction.guild_id, key);
    const change = this.db.conn.execute(
      "UPDATE session_events SET event_date = ?, title = ?, description = ? WHERE guild_id = ? AND panel_id = ? AND id = ?",
      [eventDate(date), entryTitle(title), description.trim().slice(0, 300), interaction.guild_id, panelId, id],
    );
    if (!change.rowcount) throw new Failure("That timeline event was not found on this panel.");
    await reply(interaction, `Updated timeline event #${id}.`);
  }

  async timelineRemove(interaction, key, id) {
    const panelId = this.panelId(interaction.guild_id, key);
    const change = this.db.conn.execute("DELETE FROM session_events WHERE guild_id = ? AND panel_id = ? AND id = ?", [interaction.guild_id, panelId, id]);
    if (!change.rowcount) throw new Failure("That timeline event was not found on this panel.");
    await reply(interaction, `Removed timeline event #${id}.`);
  }

  async showTimeline({ interaction, panel }) {
    const show = async (current, requested, edit = false) => {
      const panelId = this.panelId(current.guild_id, panel);
      const scope = [current.guild_id, panelId];
      const count = this.db.fetchval("SELECT COUNT(*) FROM session_events WHERE guild_id = ? AND panel_id = ?", scope);
      const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
      const index = Math.min(Math.max(0, requested), pages - 1);
      const rows = this.db.fetchall(
        "SELECT id, event_date, title, description FROM session_events WHERE guild_id = ? AND panel_id = ? " +
        "ORDER BY event_date, id LIMIT ? OFFSET ?",
        [...scope, PAGE_SIZE, index * PAGE_SIZE],
      );
      const body = rows.map(({ id, event_date, title, description }) =>
        `**${event_date} · ${escapeMarkdown(title)}** · #${id}${description ? `\n${description}` : ""}`).join("\n\n");
      const view = sessionView("Event timeline", body || "No events have been added yet.", {
        owner: current.user.id, rows: pages > 1 ? [paging(show, index, pages)] : [],
      });
      if (edit) await current.response.edit_message({ view });
      else await current.response.send_message({ view, ephemeral: true });
    };
    await show(interaction, 0);
  }

  async showRoster({ interaction }) {
    const show = async (current, requested, edit = false) => {
      const from = "FROM registration_requests r JOIN registration_nations n ON n.id = r.nation_id AND n.guild_id = r.guild_id " +
        "WHERE r.guild_id = ? AND r.status = 'approved'";
      const count = this.db.fetchval(`SELECT COUNT(*) ${from}`, [current.guild_id]);
      const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
      const index = Math.min(Math.max(0, requested), pages - 1);
      const rows = this.db.fetchall(`SELECT r.user_id, n.name ${from} ORDER BY n.name, r.user_id LIMIT ? OFFSET ?`,
        [current.guild_id, PAGE_SIZE, index * PAGE_SIZE]);
      const body = rows.map(({ user_id, name }) => `**${escapeMarkdown(name)}** · <@${user_id}>`).join("\n");
      const view = sessionView("Registered players and teams", body || "No players have been approved yet.", {
        owner: current.user.id, rows: pages > 1 ? [paging(show, index, pages)] : [],
      });
      if (edit) await current.response.edit_message({ view });
      else await current.response.send_message({ view, ephemeral: true });
    };
    await show(interaction, 0);
  }

  mapOrder(scope) {
    return this.db.fetchall("SELECT id, title, format FROM session_maps WHERE guild_id = ? AND panel_id = ? ORDER BY position, id", scope);
  }

  reorderMaps(scope, ids) {
    for (const [index, id] of ids.entries()) {
      this.db.execute("UPDATE session_maps SET position = ? WHERE guild_id = ? AND panel_id = ? AND id = ?", [index + 1, ...scope, id]);
    }
  }

  async mapUpload(interaction, key, title, attachment, position = null) {
    const scope = [interaction.guild_id, this.panelId(interaction.guild_id, key)];
    title = entryTitle(title);
    if (attachment.size > MAX_MAP_BYTES) throw new Failure("Map images must be 5 MB or smaller.");
    await interaction.response.defer({ ephemeral: true });
    const image = await attachment.read();
    if (image.length > MAX_MAP_BYTES) throw new Failure("Map images must be 5 MB or smaller.");
    const format = mapImageFormat(image);
    if (!format) throw new Failure("Upload a PNG, JPEG or WebP map image.");
    const id = this.db.transaction(() => {
      const ids = this.mapOrder(scope).map((row) => row.id);
      if (ids.length >= MAX_MAPS) throw new Failure(`An RP panel can have up to ${MAX_MAPS} map snapshots.`);
      const id = this.db.execute("INSERT INTO session_maps (guild_id, panel_id, position, title, format, image) VALUES (?, ?, ?, ?, ?, ?)",
        [...scope, ids.length + 1, title, format, image]);
      ids.splice(position === null ? ids.length : position - 1, 0, id);
      this.reorderMaps(scope, ids);
      return id;
    });
    await reply(interaction, `Added map snapshot #${id}.`);
  }

  async mapMove(interaction, key, id, position) {
    const scope = [interaction.guild_id, this.panelId(interaction.guild_id, key)];
    this.db.transaction(() => {
      const ids = this.mapOrder(scope).map((row) => row.id);
      const index = ids.indexOf(id);
      if (index === -1) throw new Failure("That map snapshot was not found on this panel.");
      if (position > ids.length) throw new Failure(`Choose a position from 1 to ${ids.length}.`);
      ids.splice(index, 1);
      ids.splice(position - 1, 0, id);
      this.reorderMaps(scope, ids);
    });
    await reply(interaction, `Moved map snapshot #${id} to position ${position}.`);
  }

  async mapRemove(interaction, key, id) {
    const scope = [interaction.guild_id, this.panelId(interaction.guild_id, key)];
    const change = this.db.conn.execute("DELETE FROM session_maps WHERE guild_id = ? AND panel_id = ? AND id = ?", [...scope, id]);
    if (!change.rowcount) throw new Failure("That map snapshot was not found on this panel.");
    await reply(interaction, `Removed map snapshot #${id}.`);
  }

  async showMaps({ interaction, panel }, latest = false) {
    const show = async (current, requested, edit = false) => {
      const scope = [current.guild_id, this.panelId(current.guild_id, panel)];
      const maps = this.mapOrder(scope);
      const index = Math.min(Math.max(0, requested), maps.length - 1);
      const selected = maps[index];
      const image = selected && this.db.fetchval("SELECT image FROM session_maps WHERE guild_id = ? AND panel_id = ? AND id = ?", [...scope, selected.id]);
      const filename = selected && `map-${selected.id}.${selected.format}`;
      const rows = maps.length > 1 ? [[...paging(show, index, maps.length), sessionButton("Play map progression", (click) => this.playMaps(click, panel))]] : [];
      const view = sessionView("World maps", selected
        ? `**${escapeMarkdown(selected.title)}** · Snapshot #${selected.id} · ${index + 1} of ${maps.length}`
        : "No map snapshots have been added yet.", {
        rows, owner: current.user.id, media: image ? banner(`attachment://${filename}`, selected.title) : undefined,
      });
      const file = image ? new discord.File(Buffer.from(image), filename) : undefined;
      if (edit) await current.response.edit_message({ view, file, attachments: [] });
      else await current.response.send_message({ view, file, ephemeral: true });
    };
    await show(interaction, latest ? Infinity : 0);
  }

  async playMaps(interaction, panel) {
    if (this.rendering) throw new Failure("A map video is already being generated. Try again shortly.");
    const scope = [interaction.guild_id, this.panelId(interaction.guild_id, panel)];
    const frames = this.db.fetchall("SELECT format, image FROM session_maps WHERE guild_id = ? AND panel_id = ? ORDER BY position, id", scope);
    if (frames.length < 2) throw new Failure("At least two snapshots are needed to play map progression.");
    this.rendering = true;
    try {
      await interaction.response.defer({ ephemeral: true });
      const video = await renderMapVideo(frames);
      await interaction.followup.send({
        view: sessionView("Map progression", `${frames.length} snapshots in playback order.`, {
          media: banner("attachment://map-progression.mp4", "World map progression"),
        }),
        file: new discord.File(video, "map-progression.mp4"), ephemeral: true,
      });
    } catch (error) {
      console.error("RP map video failed", error.message);
      await reply(interaction, error.code === "ENOENT"
        ? "Map playback needs FFmpeg on the bot host. You can still browse the snapshots."
        : "The map video could not be generated. Check that all snapshots are valid images and try again.");
    } finally {
      this.rendering = false;
    }
  }

  async openDiscussion({ interaction, panel }, procedure) {
    await requireCommandAccess(interaction);
    const title = PROCEDURES[procedure];
    const fields = [
      { key: "participants", label: "Other nation's player", type: "users", max: 1, required: true },
      { key: "notes", label: procedure === "peace" ? "Treaty terms" : "Reason for the request", required: true, max: MAX_TERMS },
      { key: "minutes", label: "Cooldown in minutes", description: "Enter 1 to 43200 minutes (30 days).", required: true, short: true, max: 5, value: "60" },
    ];
    if (procedure === "declaration") fields.push({ key: "mode", label: "Declaration type", type: "choice", options: [
      { label: "Standard declaration", value: "standard", default: true },
      { label: "Surprise attack", value: "surprise" },
    ] });
    if (procedure === "peace") fields.push({ key: "visibility", label: "Treaty visibility after approval", type: "choice", options: [
      { label: "Public", value: "public", default: true },
      { label: "Secret", value: "secret" },
    ] });
    await interaction.response.send_modal(new SessionForm(title, fields, async (submit, values) => {
      if (submit.guild_id !== interaction.guild_id || submit.channel_id !== interaction.channel_id) {
        throw new Failure("Open this discussion form from the RP panel channel.");
      }
      await this.createDiscussion(submit, panel, procedure, values);
    }));
  }

  async canJoinDiscussion(parent, id) {
    try {
      const member = await parent.guild.members.fetch(id);
      return !member.user.bot && parent.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessagesInThreads]);
    } catch (error) {
      if (error.code !== 10007) throw error;
      return false;
    }
  }

  async discussionReviewers(parent, guildId, configured, players) {
    const available = async (ids) => {
      const candidates = [...new Set(ids)].filter((id) => !players.includes(id));
      const access = await Promise.all(candidates.map((id) => this.canJoinDiscussion(parent, id)));
      return candidates.filter((_, index) => access[index]);
    };
    const panelReviewers = await available(configured);
    if (panelReviewers.length) return panelReviewers;
    const roleId = await get_neutral_role_id(this.db, guildId);
    const roles = parent.guild.roles?.cache;
    const role = roleId ? roles?.get(String(roleId)) : roles?.find(({ name }) => name.toLowerCase() === NEUTRAL_ADMIN_ROLE_NAME);
    if (!role) return [];
    const roleReviewers = await available([...role.members.keys()].slice(0, 10));
    if (roleReviewers.length) return roleReviewers;
    // The gateway does not always populate the member cache for every role at startup.
    try {
      await parent.guild.members.fetch({ time: 8_000 });
    } catch (error) {
      console.warn("Unable to refresh Neutral Admin members for RP diplomacy", error.message);
    }
    return available([...role.members.keys()].slice(0, 10));
  }

  async createDiscussion(interaction, panel, procedure, { participants, notes, minutes, mode, visibility = "public" }) {
    await requireCommandAccess(interaction);
    const title = PROCEDURES[procedure];
    const opener = String(interaction.user.id);
    const [target] = participants;
    if (participants.length !== 1 || !/^\d{17,20}$/.test(target) || target === opener) throw new Failure("Select one other player in this server.");
    if (!notes || notes.length > MAX_TERMS) throw new Failure(`Enter the reason or terms in ${MAX_TERMS} characters or fewer.`);
    if (!/^\d{1,5}$/.test(minutes) || Number(minutes) < 1 || Number(minutes) > 43200) throw new Failure("Enter a cooldown from 1 to 43200 minutes.");
    if (procedure !== "peace") visibility = "public";
    if (!["public", "secret"].includes(visibility)) throw new Failure("Choose Public or Secret for the treaty.");
    const kind = procedure === "declaration" ? "war" : procedure;
    const surprise = procedure === "declaration" && mode === "surprise";
    const panelId = this.panelId(interaction.guild_id, panel);
    const adminText = this.db.fetchval("SELECT body FROM panel_pages WHERE guild_id = ? AND panel_id = ? AND key = 'neutral-admins'", [interaction.guild_id, panelId]) ?? "";
    const configured = [...new Set([...adminText.matchAll(/<@!?(\d{17,20})>/g)].map(([, id]) => id))].slice(0, 10);
    const war = this.bot.get_cog("War");
    const lock = `${interaction.guild_id}:${opener}`;
    if (this.openingThreads.has(lock)) throw new Failure("Your private discussion is already being opened.");
    let thread, itemId, reviewers = [];
    this.openingThreads.add(lock);
    try {
      war.checkProcedure(interaction.guild_id, panelId, kind, interaction.user.id, BigInt(target), surprise);
      await interaction.response.defer({ ephemeral: true });
      const parent = await this.textChannel(interaction, interaction.channel_id);
      const permissions = parent.permissionsFor(this.bot.user);
      if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.ManageThreads])) {
        throw new Failure("The bot needs View Channel, Create Private Threads, Send Messages in Threads, and Manage Threads here.");
      }
      const players = [opener, target];
      const access = await Promise.all(players.map((id) => this.canJoinDiscussion(parent, id)));
      const unavailable = players.filter((_, index) => !access[index]);
      if (unavailable.length) throw new Failure(`These players need access to this channel and permission to send messages in threads: ${unavailable.map((id) => `<@${id}>`).join(", ")}.`);
      const candidates = await this.discussionReviewers(parent, interaction.guild_id, configured, players);
      itemId = war.reserveProcedure(interaction, { panelId, kind, target, visibility, notes, surprise, reviewers: candidates });
      thread = await parent.threads.create({ name: `Diplomacy request #${itemId}`, type: ChannelType.PrivateThread, invitable: false });
      for (const id of players) await thread.members.add(id);
      // A Neutral Admin who cannot be added must not block the players: staff can still decide from Admin → Diplomacy.
      for (const id of candidates) {
        try {
          await thread.members.add(id);
          reviewers.push(id);
        } catch (error) {
          console.warn("Could not add a Neutral Admin to RP diplomacy thread %s: %s", thread.id, error.message);
        }
      }
      const invitees = [...players, ...reviewers];
      const item = await war.item(interaction.guild_id, itemId);
      item.cooldown_until = now() + Number(minutes) * 60;
      await thread.send({
        content: `${invitees.map((id) => `<@${id}>`).join(" ")} A **${title.toLowerCase()}** request is awaiting review.` +
          (reviewers.length ? "" : "\nNo Neutral Admin could be added here. Staff can decide this under **Admin → Diplomacy**."),
        allowedMentions: { parse: [], users: invitees, repliedUser: false },
      });
      const review = await thread.send(this.bot.components.payload({ view: await war.review_view(item) }));
      war.finishProcedure(item, BigInt(thread.id), BigInt(review.id));
    } catch (error) {
      if (itemId) this.db.execute("DELETE FROM war_items WHERE id = ? AND status = 'opening'", [itemId]);
      if (thread) {
        try {
          await thread.delete("Private discussion setup failed");
        } catch (cleanupError) {
          console.error("Could not clean up unfinished RP thread", cleanupError);
          throw new Failure(`Discord created <#${thread.id}> but could not finish inviting members. Ask a moderator to review the thread.`);
        }
      }
      if (error instanceof WarError) throw new Failure(error.message);
      if (error instanceof Failure) throw error;
      console.error("RP discussion setup failed", error);
      const detail = error?.code ? ` (Discord error ${error.code}: ${String(error.message).slice(0, 120)})` : "";
      throw new Failure(`Discord could not open the private discussion. Check the channel’s thread permissions and try again.${detail}`);
    } finally {
      this.openingThreads.delete(lock);
    }
    await reply(interaction, `Private ${title.toLowerCase()} request #${itemId} opened in <#${thread.id}>. The cooldown has started.` +
      (reviewers.length ? "" : " No Neutral Admin could be added to the thread, so staff will decide it from **Admin → Diplomacy**."));
  }
}

export async function setup(bot) {
  await bot.add_cog(new Session(bot));
}
