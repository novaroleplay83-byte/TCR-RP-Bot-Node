import { ChannelType, OverwriteType, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { openPlayerAction } from "../core/command_menu.js";
import { namedTextChannel } from "../core/discord_channels.js";
import { mapImageFormat, renderMapVideo } from "../core/map_video.js";
import { MAX_BODY, MAX_BUTTONS_PER_PAGE, PanelError, ROLE_PLAY_CHARACTERS_PAGE } from "../core/panel_engine.js";
import { is_staff, neutralRoleId, requireCommandAccess } from "../core/perms.js";
import { reviewMentions } from "../core/private_threads.js";
import { transcriptChannel } from "../core/rp_logs.js";
import { banner } from "../core/theme.js";
import { app_commands, discord, member, ui } from "../runtime/discord.js";
import {
  CHARACTERS_TITLE, CHARACTER_NAME_LIMIT, COURT_MARTIAL_EVENT, MECHANIC_TITLE_LIMIT, PROCEDURES,
  characterDetails, characterForm, chooseCharacter, mechanicDetails, runSessionSetup,
} from "../ui/session_setup.js";
import { chooseRPPanel, SessionForm, sessionButton, sessionView } from "../ui/session_ui.js";
import { closeTicketRow } from "../ui/tickets_ui.js";
import { WarError } from "../ui/war_ui.js";
import { now } from "../runtime/values.js";
import { MAX_TERMS } from "./war.js";

export const NAMESPACE = "session";
const procedureEvents = Object.keys(PROCEDURES).map((key) => `session_${key}`);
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
`, `
  INSERT INTO panel_buttons (guild_id, page_id, label, style, action, target, position)
  SELECT p.guild_id, p.id, 'Court-martial', 'primary', 'event', '${COURT_MARTIAL_EVENT}',
    COALESCE((SELECT MAX(b.position) FROM panel_buttons b WHERE b.page_id = p.id), 0) + 1
  FROM panel_pages p WHERE p.key = 'war'
    AND EXISTS (SELECT 1 FROM panel_pages procedure_page JOIN panel_buttons b ON b.page_id = procedure_page.id
      WHERE procedure_page.panel_id = p.panel_id AND b.action = 'event'
        AND b.target IN (${procedureEvents.map((event) => `'${event}'`).join(", ")}))
    AND NOT EXISTS (SELECT 1 FROM panel_buttons b WHERE b.page_id = p.id AND b.target = '${COURT_MARTIAL_EVENT}')
    AND (SELECT COUNT(*) FROM panel_buttons b WHERE b.page_id = p.id) < ${MAX_BUTTONS_PER_PAGE};
`, `
  INSERT INTO panel_pages (guild_id, panel_id, key, title, position)
  SELECT panel.guild_id, panel.id, '${ROLE_PLAY_CHARACTERS_PAGE}', '${CHARACTERS_TITLE}',
    (SELECT MAX(position) + 1 FROM panel_pages WHERE panel_id = panel.id)
  FROM panels panel
  WHERE EXISTS (SELECT 1 FROM panel_pages WHERE panel_id = panel.id AND key = 'scenario')
    AND EXISTS (SELECT 1 FROM panel_pages WHERE panel_id = panel.id AND key = 'mechanics')
  ON CONFLICT (panel_id, key) DO NOTHING;

  INSERT INTO panel_buttons (guild_id, page_id, label, action, target, position)
  SELECT panel.guild_id, home.id, '${CHARACTERS_TITLE}', 'page', '${ROLE_PLAY_CHARACTERS_PAGE}',
    COALESCE((SELECT MAX(position) FROM panel_buttons WHERE page_id = home.id), -1) + 1
  FROM panels panel
  JOIN panel_pages home ON home.panel_id = panel.id AND home.key = panel.home_page
  JOIN panel_pages characters ON characters.panel_id = panel.id AND characters.key = '${ROLE_PLAY_CHARACTERS_PAGE}'
  WHERE NOT EXISTS (SELECT 1 FROM panel_buttons WHERE page_id = home.id AND action = 'page' AND target = characters.key);
`];

const MAX_MAPS = 12;
const MAX_MAP_BYTES = 5_000_000;
const PAGE_SIZE = 6;
const PANEL_PICKER_SIZE = 25;
const TICKET_MENTIONS_PER_MESSAGE = 50;
const TICKET_PLAYER_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessagesInThreads];
const TICKET_BOT_PERMISSIONS = [...TICKET_PLAYER_PERMISSIONS, PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.ManageThreads];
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
    {
      name: "mechanic_add", description: "Add a mechanic to an existing RP panel", method: "mechanicAdd", permission: "staff",
      options: [panelOption, { ...titleOption, max_length: MECHANIC_TITLE_LIMIT }, { name: "details", type: "String", required: true, max_length: MAX_BODY }],
    },
    {
      name: "character_add", description: "Add a character profile to an RP scenario", method: "characterAdd", permission: "staff",
      options: [panelOption, { name: "character_name", type: "String", required: true, max_length: CHARACTER_NAME_LIMIT }, { name: "details", type: "String", required: true, max_length: MAX_BODY }],
    },
    { name: "character_edit", description: "Edit a character profile in an RP scenario", method: "characterEdit", permission: "staff", options: [panelOption] },
    { name: "configure_character", description: "Set a character’s Discord role, seats, and tools", method: "configureCharacter", permission: "staff" },
    { name: "character_applications", description: "Review applications and revoke character assignments", method: "characterApplications", permission: "staff" },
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
      session_trade: ({ interaction, panel }) => openPlayerAction(interaction, "trade", "offer", new Map([["panel", { value: panel }]])),
      session_my_trades: ({ interaction }) => openPlayerAction(interaction, "trade", "mine"),
      [COURT_MARTIAL_EVENT]: this.openCourtMartial,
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

  async configureCharacter(interaction) {
    await this.bot.get_cog("Characters").configure(interaction);
  }

  async characterApplications(interaction) {
    await this.bot.get_cog("Characters").review(interaction);
  }

  async mechanicAdd(interaction, panel, title, details) {
    await requireCommandAccess(interaction, "staff");
    const mechanic = mechanicDetails(title, details);
    try {
      this.bot.panels.store.add_linked_page(interaction.guild_id, panel.trim().toLowerCase(), "mechanics", "mechanic", {
        ...mechanic, label: mechanic.title,
      });
    } catch (error) {
      if (error instanceof PanelError) throw new Failure(error.message);
      throw error;
    }
    await reply(interaction, `Added **${escapeMarkdown(mechanic.title)}**. Players can open it from **Mechanics** on the RP panel.`);
  }

  async characterAdd(interaction, panel, name, details) {
    await requireCommandAccess(interaction, "staff");
    const character = characterDetails(name, details);
    try {
      this.bot.panels.store.add_linked_page(interaction.guild_id, panel.trim().toLowerCase(), ROLE_PLAY_CHARACTERS_PAGE, "character", {
        ...character, label: character.title,
      });
    } catch (error) {
      if (error instanceof PanelError) throw new Failure(error.message);
      throw error;
    }
    await reply(interaction, `Added **${escapeMarkdown(character.title)}** under **${CHARACTERS_TITLE}**.`);
  }

  async characterEdit(interaction, panel) {
    await requireCommandAccess(interaction, "staff");
    const guildId = interaction.guild_id;
    const panelId = this.panelId(guildId, panel);
    const store = this.bot.panels.store;
    const list = () => store.list_linked_pages(guildId, panelId, ROLE_PLAY_CHARACTERS_PAGE);
    await chooseCharacter(interaction, list(), async (click, { id }) => {
      await requireCommandAccess(click, "staff");
      const character = list().find((entry) => entry.id === id);
      if (!character) throw new Failure("That character is no longer on this RP panel.");
      await click.response.send_modal(characterForm(character, async (submit, { title, body }) => {
        if (submit.user.id !== interaction.user.id || submit.guild_id !== guildId) {
          throw new Failure("Open your own RP Setup to edit a character.");
        }
        await requireCommandAccess(submit, "staff");
        const updated = characterDetails(title, body);
        try {
          store.update_linked_page(guildId, panelId, ROLE_PLAY_CHARACTERS_PAGE, id, { ...updated, label: updated.title });
        } catch (error) {
          if (error instanceof PanelError) throw new Failure(error.message);
          throw error;
        }
        await reply(submit, `Updated **${escapeMarkdown(updated.title)}** under **${CHARACTERS_TITLE}**.`);
      }));
    });
  }

  async openCharacters(interaction) {
    const { store } = this.bot.panels;
    const available = async (current) => (await this.bot.panels.playerPanels(current)).filter((panel) =>
      store.list_linked_pages(panel.guild_id, panel.id, panel.home_page, { visible: true })
        .some(({ key }) => key === ROLE_PLAY_CHARACTERS_PAGE));
    const panels = await available(interaction);
    if (!panels.length) throw new Failure("There are no published RP character lists you can view yet.");
    const getPanel = async (current, id) => {
      const panel = (await available(current)).find((entry) => entry.id === id);
      if (!panel) throw new Failure("This RP character list is no longer available.");
      return panel;
    };
    const characters = (panel) => store.list_linked_pages(panel.guild_id, panel.id, ROLE_PLAY_CHARACTERS_PAGE, { visible: true });

    await chooseRPPanel(interaction, panels, async (current, { id }, edit) => {
      const panel = await getPanel(current, id);
      const entries = characters(panel);
      const rows = [];
      if (entries.length) {
        const select = new ui.Select({
          placeholder: "Choose a character", min_values: 1, max_values: 1,
          options: entries.map(({ id, title, key }) => ({ value: String(id), label: title || key })),
        });
        select.callback = async (click, [characterId]) => {
          const latest = await getPanel(click, id);
          const character = characters(latest).find((entry) => String(entry.id) === characterId);
          if (!character) throw new Failure("This character is no longer available.");
          const view = await this.bot.panels.build_view(click.guild, click.user, latest.key, character.key);
          await click.response.send_message({ view, ephemeral: true });
        };
        rows.push([select]);
      }
      const charactersCog = this.bot.get_cog("Characters");
      if (charactersCog.openCharacters(panel).length) {
        rows.push([sessionButton("Apply for a character", (click) => charactersCog.apply(click, panel.id))]);
      }
      const view = sessionView(CHARACTERS_TITLE, `**${escapeMarkdown(panel.title || panel.key)}**${entries.length ? "" : "\nNo characters have been added yet."}`, {
        owner: current.user.id, rows,
      });
      if (edit) await current.response.edit_message({ view });
      else await current.response.send_message({ view, ephemeral: true });
    }, CHARACTERS_TITLE);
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

  async chooseDiscussionPanel(interaction, courtMartial = false) {
    const guildId = interaction.guild_id;
    const events = courtMartial ? [COURT_MARTIAL_EVENT] : procedureEvents;
    const panels = this.db.fetchall(`
      SELECT p.id, p.key, p.title, (
        SELECT m.channel_id FROM panel_messages m WHERE m.guild_id = p.guild_id AND m.panel_id = p.id
        ORDER BY (m.channel_id = ?) DESC, m.id DESC LIMIT 1
      ) AS channel_id FROM panels p WHERE p.guild_id = ?
        AND EXISTS (SELECT 1 FROM panel_pages page JOIN panel_buttons b ON b.page_id = page.id
          WHERE page.panel_id = p.id AND page.visible = 1 AND b.visible = 1 AND b.action = 'event'
            AND b.target IN (${events.map(() => "?").join(", ")}))
      ORDER BY p.title COLLATE NOCASE, p.id`, [interaction.channel_id, guildId, ...events])
      .filter(({ channel_id }) => channel_id !== null);
    if (!panels.length) throw new Failure("There are no published RP panels with this action yet.");

    const open = async (click, { key, title, id, channel_id: sourceChannel }) => {
      const data = { interaction: click, panel: key, sourceChannel };
      if (courtMartial) return this.openCourtMartial(data);
      const available = new Set(this.db.fetchall(`
        SELECT DISTINCT b.target FROM panel_pages p JOIN panel_buttons b ON b.page_id = p.id
        WHERE p.panel_id = ? AND p.visible = 1 AND b.visible = 1 AND b.action = 'event'`, [id]).map(({ target }) => target));
      const buttons = Object.entries(PROCEDURES).filter(([procedure]) => available.has(`session_${procedure}`))
        .map(([procedure, label]) => sessionButton(label, (current) => this.openDiscussion({ ...data, interaction: current }, procedure)));
      if (!buttons.length) throw new Failure("This RP panel has no available diplomacy procedures.");
      await click.response.send_message({
        view: sessionView("New diplomacy request", `Choose a procedure for **${escapeMarkdown(title || key)}**.`, {
          rows: [buttons], owner: interaction.user.id,
        }),
        ephemeral: true,
      });
    };
    if (panels.length === 1) return open(interaction, panels[0]);

    const pages = Math.ceil(panels.length / PANEL_PICKER_SIZE);
    const show = async (click, index, edit = false) => {
      const choices = panels.slice(index * PANEL_PICKER_SIZE, (index + 1) * PANEL_PICKER_SIZE);
      const select = new ui.Select({
        placeholder: "Choose an RP panel", min_values: 1, max_values: 1,
        options: choices.map(({ id, title, key }) => ({ value: String(id), label: (title || key).slice(0, 100), description: key })),
      });
      select.callback = async (current, [value]) => {
        const selected = choices.find(({ id }) => String(id) === value);
        if (selected) await open(current, selected);
      };
      const rows = [[select]];
      if (pages > 1) rows.push(paging(show, index, pages));
      const view = sessionView(courtMartial ? "Court-martial" : "New diplomacy request", "Choose the RP for this request.", {
        rows, owner: interaction.user.id,
      });
      if (edit) await click.response.edit_message({ view });
      else await click.response.send_message({ view, ephemeral: true });
    };
    await show(interaction, 0);
  }

  async openDiscussion({ interaction, panel, sourceChannel = interaction.channel_id }, procedure) {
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
      await this.createDiscussion(submit, panel, procedure, values, sourceChannel);
    }));
  }

  async openCourtMartial({ interaction, panel, sourceChannel = interaction.channel_id }) {
    await requireCommandAccess(interaction);
    const fields = [
      { key: "notes", label: "Reason for the court-martial", required: true, max: MAX_TERMS },
      { key: "nations", label: "Additional nations to invite", description: "Enter registered nation names, one per line, to tag their approved players." },
    ];
    await interaction.response.send_modal(new SessionForm("Court-martial", fields, async (submit, values) => {
      if (submit.guild_id !== interaction.guild_id || submit.channel_id !== interaction.channel_id) {
        throw new Failure("Reopen the court-martial form to submit this ticket.");
      }
      await this.createCourtMartial(submit, panel, values, sourceChannel);
    }));
  }

  async discussionParent(interaction, channelId) {
    const parent = await this.textChannel(interaction, channelId);
    const permissions = parent.permissionsFor(this.bot.user);
    if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.ManageThreads])) {
      throw new Failure("The bot needs View Channel, Create Private Threads, Send Messages in Threads, and Manage Threads in the RP panel channel.");
    }
    return parent;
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

  async discussionReviewers(parent, guildId, panelId, players) {
    const adminText = this.db.fetchall(
      "SELECT body FROM panel_pages WHERE guild_id = ? AND panel_id = ? AND key IN ('neutral-admins', 'diplomacy-reviewers')",
      [guildId, panelId],
    ).map(({ body }) => body).join("\n");
    const configured = [...new Set([...adminText.matchAll(/<@!?(\d{17,20})>/g)].map(([, id]) => id))].slice(0, 10);
    const roles = parent.guild.roles?.cache;
    const role = roles?.get(await neutralRoleId(this.db, guildId, roles));
    if (role && !role.members.size) {
      try {
        await parent.guild.members.fetch({ time: 8_000 });
      } catch (error) {
        console.warn("Unable to refresh Neutral Admin members for RP diplomacy", error.message);
      }
    }
    const candidates = [...new Set([...configured, ...(role?.members.keys() ?? [])])].filter((id) => !players.includes(id));
    const access = await Promise.allSettled(candidates.map(async (id) => {
      if (!await this.canJoinDiscussion(parent, id)) return false;
      if (role?.members.has(id)) return true;
      const candidate = await parent.guild.members.fetch(id);
      return Boolean(candidate.permissions) && await is_staff(this.db, member(candidate, this.bot.components));
    }));
    return candidates.filter((_, index) => access[index].status === "fulfilled" && access[index].value);
  }

  async checkDiscussionPlayers(parent, players, location = "the RP panel channel") {
    const access = await Promise.all(players.map((id) => this.canJoinDiscussion(parent, id)));
    const unavailable = players.filter((_, index) => !access[index]);
    if (unavailable.length) throw new Failure(`These players need access to ${location} and permission to send messages in threads: ${unavailable.map((id) => `<@${id}>`).join(", ")}.`);
  }

  async inviteDiscussionReviewers(thread, candidates) {
    const invited = [];
    for (const id of candidates) {
      try {
        await thread.members.add(id);
        invited.push(id);
      } catch (error) {
        console.warn("Could not add an RP reviewer to thread %s: %s", thread.id, error.message);
      }
    }
    return invited;
  }

  async notifyDiscussion(parent, guildId, thread, players, reviewers, summary) {
    const invitees = [...players, ...reviewers];
    const roleId = await neutralRoleId(this.db, guildId, parent.guild.roles.cache);
    const roleMembers = parent.guild.roles.cache.get(roleId)?.members;
    const [primary, ...additional] = await reviewMentions(this.bot, parent.guild, parent, { guildId, invitees });
    for (let offset = 0; offset < players.length; offset += TICKET_MENTIONS_PER_MESSAGE) {
      const users = players.slice(offset, offset + TICKET_MENTIONS_PER_MESSAGE);
      const tags = users.map((id) => `<@${id}>`).join(" ");
      const roles = offset === 0 ? primary.allowedMentions.roles : undefined;
      await thread.send({
        content: offset === 0
          ? [roles?.length ? primary.mention : "", tags, summary].filter(Boolean).join(" ")
          : `${tags} Invited to this court-martial ticket.`,
        allowedMentions: { parse: [], ...(roles && { roles }), users, repliedUser: false },
      });
    }
    for (const { allowedMentions } of [primary, ...additional]) {
      const users = (allowedMentions.users ?? []).filter((id) => !players.includes(id));
      if (!users.length) continue;
      await thread.send({
        content: `${users.map((id) => `<@${id}>`).join(" ")} ${summary}`,
        allowedMentions: { ...allowedMentions, users },
      });
    }
    return invitees.some((id) => roleMembers?.has(id));
  }

  async discardDiscussion(thread) {
    if (!thread) return;
    try {
      await thread.delete("Private discussion setup failed");
    } catch (error) {
      console.error("Could not clean up unfinished RP thread", error);
      throw new Failure(`Discord created <#${thread.id}> but could not finish setup. Ask a moderator to review the thread.`);
    }
  }

  async createDiscussion(interaction, panel, procedure, { participants, notes, minutes, mode, visibility = "public" }, sourceChannel = interaction.channel_id) {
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
    const war = this.bot.get_cog("War");
    const lock = `${interaction.guild_id}:${opener}`;
    if (this.openingThreads.has(lock)) throw new Failure("Your private discussion is already being opened.");
    let thread, itemId, reviewers = [];
    this.openingThreads.add(lock);
    try {
      war.checkProcedure(interaction.guild_id, panelId, kind, interaction.user.id, BigInt(target), surprise);
      await interaction.response.defer({ ephemeral: true });
      const parent = await this.discussionParent(interaction, sourceChannel);
      const players = [opener, target];
      await this.checkDiscussionPlayers(parent, players);
      const candidates = await this.discussionReviewers(parent, interaction.guild_id, panelId, players);
      itemId = war.reserveProcedure(interaction, { panelId, kind, target, visibility, notes, surprise, reviewers: candidates, sourceChannel });
      thread = await parent.threads.create({ name: `Diplomacy request #${itemId}`, type: ChannelType.PrivateThread, invitable: false });
      for (const id of players) await thread.members.add(id);
      // A Neutral Admin who cannot be added must not block the players: staff can still decide from Admin → Diplomacy.
      reviewers = await this.inviteDiscussionReviewers(thread, candidates);
      const item = await war.item(interaction.guild_id, itemId);
      item.cooldown_until = now() + Number(minutes) * 60;
      const reviewNotified = await this.notifyDiscussion(parent, interaction.guild_id, thread, players, reviewers,
        `A **${title.toLowerCase()}** request is awaiting review.` +
          (reviewers.length ? "" : "\nNo Neutral Admin could be added here. Staff can decide this under **Admin → Diplomacy**."));
      const view = await war.review_view(item);
      view.add_item(closeTicketRow());
      const review = await thread.send(this.bot.components.payload({ view }));
      war.finishProcedure(item, BigInt(thread.id), BigInt(review.id));
      this.bot.events.publish_nowait("diplomacy_submitted", interaction.guild_id, { itemId, reviewNotified });
    } catch (error) {
      if (itemId) this.db.execute("DELETE FROM war_items WHERE id = ? AND status = 'opening'", [itemId]);
      await this.discardDiscussion(thread);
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

  courtNationPlayers(guildId, opener, nations) {
    const names = [...new Set(nations.split(/\r?\n/).map((name) => name.trim()).filter(Boolean))];
    const players = new Set([opener]);
    for (const name of names) {
      const matches = this.db.fetchall(`
        SELECT DISTINCT r.user_id FROM registration_nations n JOIN registration_requests r
          ON r.guild_id = n.guild_id AND r.nation_id = n.id
        WHERE n.guild_id = ? AND n.name = ? AND r.status = 'approved'`, [guildId, name]);
      if (!matches.length) throw new Failure(`**${escapeMarkdown(name)}** has no approved players. Use the nation name shown in Players and teams.`);
      for (const { user_id } of matches) players.add(String(user_id));
    }
    return [...players];
  }

  async courtMartialParent(guild) {
    const channel = await namedTextChannel(guild, "court-martial", {
      topic: "Open a court-martial ticket from the RP panel or /rp → Diplomacy. Tickets are private threads.",
      reason: "Court-martial ticket intake",
      permissionOverwrites: [
        { id: guild.id, type: OverwriteType.Role, allow: TICKET_PLAYER_PERMISSIONS, deny: [
          PermissionFlagsBits.SendMessages, PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.ManageThreads,
        ] },
        { id: this.bot.user.id, type: OverwriteType.Member, allow: TICKET_BOT_PERMISSIONS },
      ],
    });
    if (!channel.permissionsFor(this.bot.user)?.has(TICKET_BOT_PERMISSIONS)) {
      throw new Failure("The bot needs View Channel, Read Message History, Create Private Threads, Send Messages in Threads, and Manage Threads in #court-martial.");
    }
    return channel;
  }

  async createCourtMartial(interaction, panel, { notes, nations = "" }, sourceChannel = interaction.channel_id) {
    await requireCommandAccess(interaction);
    if (!notes?.trim() || notes.length > MAX_TERMS) throw new Failure(`Enter a reason of 1 to ${MAX_TERMS} characters.`);
    const guildId = interaction.guild_id;
    const opener = String(interaction.user.id);
    const panelId = this.panelId(guildId, panel);
    const players = this.courtNationPlayers(guildId, opener, nations);
    const lock = `${guildId}:${opener}`;
    if (this.openingThreads.has(lock)) throw new Failure("Your private discussion is already being opened.");
    this.openingThreads.add(lock);
    let thread, reviewers, reviewNotified;
    try {
      await interaction.response.defer({ ephemeral: true });
      const source = await this.textChannel(interaction, sourceChannel);
      const requester = await source.guild.members.fetch(opener);
      if (!source.permissionsFor(requester)?.has(PermissionFlagsBits.ViewChannel)) {
        throw new Failure("You need access to the RP panel to open this ticket.");
      }
      const parent = await this.courtMartialParent(source.guild);
      await this.checkDiscussionPlayers(parent, players, "#court-martial");
      const candidates = await this.discussionReviewers(parent, guildId, panelId, players);
      thread = await parent.threads.create({ name: "Court-martial", type: ChannelType.PrivateThread, invitable: false });
      for (const id of players) await thread.members.add(id);
      reviewers = await this.inviteDiscussionReviewers(thread, candidates);
      reviewNotified = await this.notifyDiscussion(parent, guildId, thread, players, reviewers, "A **court-martial ticket** has been opened.");
      const view = sessionView("Court-martial request", notes);
      view.add_item(closeTicketRow());
      await thread.send(this.bot.components.payload({ view }));
      await transcriptChannel(this.bot, parent.guild, "courtMartial").catch((error) => {
        console.warn("Could not provision the transcript channel in guild %s: %s", guildId, error.message);
      });
    } catch (error) {
      await this.discardDiscussion(thread);
      if (error instanceof Failure) throw error;
      console.error("Court-martial ticket setup failed", error);
      throw new Failure("Discord could not open the court-martial ticket. Give the bot Manage Channels to create #court-martial and check its thread permissions there.");
    } finally {
      this.openingThreads.delete(lock);
    }
    this.bot.events.publish_nowait("court_martial_opened", guildId, { threadId: thread.id, reviewNotified });
    await reply(interaction, `Court-martial ticket opened in <#${thread.id}>.` +
      (reviewers.length ? "" : " If a Neutral Admin cannot access it, ask a moderator with Manage Threads to add them."));
  }
}

export async function setup(bot) {
  await bot.add_cog(new Session(bot));
}
