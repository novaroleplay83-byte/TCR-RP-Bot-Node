import { Events, escapeMarkdown } from "discord.js";
import { ROLE_PLAY_CHARACTERS_PAGE } from "../core/panel_engine.js";
import { progress_bar } from "../core/theme.js";
import { app_commands, ui } from "../runtime/discord.js";
import { now } from "../runtime/values.js";
import { chooseRPPanel, sessionButton, sessionView } from "../ui/session_ui.js";

export const NAMESPACE = "clock";
export const MIGRATIONS = [`
  CREATE TABLE rp_clocks (
    panel_id INTEGER PRIMARY KEY REFERENCES panels(id) ON DELETE CASCADE,
    guild_id INTEGER NOT NULL,
    day_minutes INTEGER NOT NULL DEFAULT 1440,
    speed REAL NOT NULL DEFAULT 1,
    elapsed_days REAL NOT NULL DEFAULT 0,
    anchor REAL,
    started INTEGER NOT NULL DEFAULT 0,
    timer_id INTEGER
  );
  CREATE TABLE rp_clock_phases (
    guild_id INTEGER NOT NULL,
    panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
    day INTEGER NOT NULL,
    title TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    surprise INTEGER NOT NULL DEFAULT 0,
    teaser TEXT NOT NULL DEFAULT '',
    season TEXT NOT NULL DEFAULT '',
    diplomacy TEXT NOT NULL DEFAULT '',
    trade TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (guild_id, panel_id, day)
  );
  CREATE TABLE rp_clock_messages (
    guild_id INTEGER NOT NULL,
    panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
    channel_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    PRIMARY KEY (guild_id, panel_id, channel_id, message_id)
  );
`];

const TICK = "rollover";
const PHASES_PER_PAGE = 5;
const PROGRESS_STEPS = 10;
const Failure = app_commands.CheckFailure;
const panel = { name: "panel", type: "String", required: true, autocomplete: "panelKeys", max_length: 32 };
const day = { name: "day", type: "Integer", required: true, min_value: 1, max_value: 100_000, description: "First in-game day of the phase" };
const choices = (...values) => values.map((name) => ({ name, value: name }));

export function clockTime(clock, timestamp) {
  const secondsPerDay = clock.day_minutes * 60 / clock.speed;
  const elapsed = clock.elapsed_days + (clock.anchor === null ? 0 : Math.max(0, timestamp - clock.anchor) / secondsPerDay);
  const inGameDay = Math.floor(elapsed) + 1;
  const dayProgress = elapsed - (inGameDay - 1);
  const steps = Math.max(1, Math.min(PROGRESS_STEPS, Math.floor(secondsPerDay / 60)));
  const nextStep = (Math.floor(dayProgress * steps) + 1) / steps;
  return {
    day: inGameDay,
    elapsed,
    dayProgress,
    nextDayAt: clock.anchor === null ? null : timestamp + (1 - dayProgress) * secondsPerDay,
    nextUpdateAt: clock.anchor === null ? null : timestamp + (nextStep - dayProgress) * secondsPerDay,
  };
}

function field(value, max) {
  if (value == null) return null;
  const text = value.trim();
  return text === "-" ? "" : text.slice(0, max);
}

function rules(phase) {
  const diplomacy = { Peace: "Peace period", War: "War period", "No wars": "Wars disabled" }[phase.diplomacy];
  const trade = { Open: "Trades open", Closed: "Trades closed" }[phase.trade];
  return [phase.season ? escapeMarkdown(phase.season) : null, diplomacy, trade].filter(Boolean).join(" · ");
}

function phaseText(phase, revealedThrough) {
  if (phase.surprise && phase.day > revealedThrough) return ["Surprise phase", phase.teaser];
  return [escapeMarkdown(phase.title), [rules(phase), phase.details].filter(Boolean).join("\n")];
}

function dayProgressBar(time) {
  return progress_bar(Math.floor(time.dayProgress * 100), 100, PROGRESS_STEPS, { showFraction: false });
}

class ClockControl {
  static template = /^tcr:clock:(?<action>timeline|map|roster):(?<id>\d+)$/;

  static from_custom_id(_interaction, _component, target) {
    return new this(target.action, Number(target.id));
  }

  constructor(action, panelId) {
    this.action = action;
    this.panelId = panelId;
  }

  async callback(interaction) {
    await interaction.client.get_cog("Clock").openControl(interaction, this.panelId, this.action);
  }
}

export class Clock {
  static commandGroup = { name: "clock", description: "Manage the shared in-game RP clock and phase timeline" };
  static slashCommands = [
    { name: "setup", description: "Set game speed and how many real minutes one day takes at 1x", method: "configure", permission: "staff",
      options: [panel,
        { name: "speed", type: "Number", required: true, min_value: 0.1, max_value: 60, description: "Game speed multiplier (e.g. 1 or 4)" },
        { name: "minutes_per_day", type: "Integer", required: true, min_value: 1, max_value: 10080, description: "Real minutes per in-game day at 1x" },
      ] },
    { name: "post", description: "Post the permanent public RP progress tracker", method: "post", permission: "staff",
      options: [panel, { name: "channel", type: "Channel", description: "Channel for the tracker (defaults to this channel)" }] },
    { name: "start", description: "Start the RP clock from day one or resume it", method: "start", permission: "staff", options: [panel] },
    { name: "pause", description: "Pause the RP clock and save the current game time", method: "pause", permission: "staff", options: [panel] },
    { name: "phase_set", description: "Add or edit a phase’s title, details and future visibility", method: "setPhase", permission: "staff",
      options: [panel, day,
        { name: "title", type: "String", required: true, max_length: 100 },
        { name: "details", type: "String", max_length: 400, description: "Phase details. Use a dash to clear." },
        { name: "surprise", type: "Boolean", description: "Hide the title and details until this phase starts" },
      ] },
    { name: "phase_world", description: "Set the season, diplomacy and trade rules for a phase", method: "setWorld", permission: "staff",
      options: [panel, day,
        { name: "season", type: "String", max_length: 60, description: "Season name. Use a dash to clear." },
        { name: "diplomacy", type: "String", choices: choices("Peace", "War", "No wars", "Clear") },
        { name: "trade", type: "String", choices: choices("Open", "Closed", "Clear") },
      ] },
    { name: "phase_teaser", description: "Set what players see before a surprise phase starts", method: "setTeaser", permission: "staff",
      options: [panel, day, { name: "teaser", type: "String", max_length: 150, description: "Optional public hint. Use a dash to clear." }] },
    { name: "phase_remove", description: "Remove a phase by its starting day", method: "removePhase", permission: "staff", options: [panel, day] },
  ];

  constructor(bot) {
    this.bot = bot;
    this.db = bot.db;
    this.refreshing = new Map();
    this.publishing = new Map();
    this.onReady = () => {
      this.restoring = this.restore().catch((error) => console.error("Could not restore RP trackers", error));
    };
  }

  cog_load() {
    this.bot.add_dynamic_items(ClockControl);
    this.bot.scheduler.register(NAMESPACE, TICK, this.rollover);
    this.bot.once(Events.ClientReady, this.onReady);
    this.bot.events.subscribe("clock_progress", async ({ data }) => {
      try {
        await this.openPanel(data.interaction, data.panel);
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        await data.interaction.response.send_message(error.message, { ephemeral: true });
      }
    }, { owner: this });
    this.bot.events.subscribe("panel_posted", ({ guild_id, data: { panelId } }) => {
      const state = this.state(guild_id, panelId);
      if (state.anchor !== null && state.timer_id === null) {
        this.db.transaction(() => this.arm(guild_id, panelId));
      }
    }, { owner: this });
    for (const event of ["registration_approved", "registration_reset"]) {
      this.bot.events.subscribe(event, ({ guild_id }) => this.refreshGuild(guild_id), { owner: this });
    }
  }

  async cog_unload() {
    this.bot.remove_dynamic_items(ClockControl);
    this.bot.scheduler.unregister_owner(NAMESPACE);
    this.bot.removeListener(Events.ClientReady, this.onReady);
    this.bot.events.unsubscribe_owner(this);
    await this.restoring;
    await Promise.allSettled(this.refreshing.values());
  }

  panelKeys(interaction, current) {
    return this.db.fetchall("SELECT key FROM panels WHERE guild_id = ? AND instr(key, ?) > 0 ORDER BY key LIMIT 25",
      [interaction.guild_id, current.trim().toLowerCase()]).map(({ key }) => ({ name: key, value: key }));
  }

  getPanel(guildId, key) {
    const entry = this.db.fetchone("SELECT * FROM panels WHERE guild_id = ? AND key = ?", [guildId, key.trim().toLowerCase()]);
    if (!entry) throw new Failure("That RP panel was not found. Choose its key under Admin → Panels.");
    return entry;
  }

  state(guildId, panelId) {
    return this.db.fetchone("SELECT * FROM rp_clocks WHERE guild_id = ? AND panel_id = ?", [guildId, panelId]) ?? {
      day_minutes: 1440, speed: 1, elapsed_days: 0, anchor: null, started: 0, timer_id: null,
    };
  }

  phases(guildId, panelId) {
    return this.db.fetchall("SELECT * FROM rp_clock_phases WHERE guild_id = ? AND panel_id = ? ORDER BY day", [guildId, panelId]);
  }

  hasProgressButton({ id, home_page }) {
    return this.db.fetchval(
      "SELECT 1 FROM panel_pages AS page JOIN panel_buttons AS button ON button.page_id = page.id " +
      "WHERE page.panel_id = ? AND page.key = ? AND page.visible = 1 AND button.visible = 1 " +
      "AND button.action = 'event' AND button.target = 'clock_progress' LIMIT 1",
      [id, home_page],
    ) === 1;
  }

  hasPublicProgress(entry) {
    return this.hasProgressButton(entry) || Boolean(this.db.fetchval(
      "SELECT 1 FROM rp_clocks WHERE guild_id = ? AND panel_id = ? " +
      "UNION ALL SELECT 1 FROM rp_clock_messages WHERE guild_id = ? AND panel_id = ? LIMIT 1",
      [entry.guild_id, entry.id, entry.guild_id, entry.id],
    ));
  }

  panelProgress(entry) {
    if (!this.hasPublicProgress(entry)) return null;
    const state = this.state(entry.guild_id, entry.id);
    const time = clockTime(state, now());
    const status = !state.started ? " · Ready to start" : state.anchor === null ? " · Paused" : "";
    return `**Day ${time.day} progress** ${dayProgressBar(time)}${status}`;
  }

  async configure(interaction, key, speed, minutesPerDay) {
    await this.changeClock(interaction, key, (state, timestamp) => ({
      ...state, speed, day_minutes: minutesPerDay, elapsed_days: clockTime(state, timestamp).elapsed,
      anchor: state.anchor === null ? null : timestamp,
    }), `The clock runs at ${speed}×. One in-game day takes ${minutesPerDay} real minute(s) at 1×.`);
  }

  async start(interaction, key) {
    const entry = this.getPanel(interaction.guild_id, key);
    await interaction.response.defer({ ephemeral: true });
    this.writeClock(entry, (state, timestamp) => ({
      ...state, anchor: state.anchor ?? timestamp, started: 1,
    }));
    let message;
    try {
      await this.refresh(entry.guild_id, entry.id);
      message = await this.ensurePosted(entry);
    } catch (error) {
      console.error("Could not post RP tracker", entry.id, error.message);
    }
    const status = message ? `The RP clock is running. [Open the public tracker.](${message})`
      : "The RP clock is running. Use **Admin → RP Clock → Post** to publish its tracker.";
    await interaction.followup.send(status, { ephemeral: true });
  }

  async pause(interaction, key) {
    await this.changeClock(interaction, key, (state, timestamp) => {
      if (!state.started) throw new Failure("Start the RP clock before pausing it.");
      return { ...state, elapsed_days: clockTime(state, timestamp).elapsed, anchor: null };
    }, "The RP clock is paused at its current time.");
  }

  async changeClock(interaction, key, update, confirmation) {
    const entry = this.getPanel(interaction.guild_id, key);
    this.writeClock(entry, update);
    await interaction.response.send_message(confirmation, { ephemeral: true });
    await this.refresh(entry.guild_id, entry.id);
  }

  writeClock({ guild_id: gid, id }, update) {
    this.db.transaction(() => {
      const state = update(this.state(gid, id), now());
      this.db.execute(
        "INSERT INTO rp_clocks (guild_id, panel_id, day_minutes, speed, elapsed_days, anchor, started) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(panel_id) DO UPDATE SET day_minutes = excluded.day_minutes, speed = excluded.speed, elapsed_days = excluded.elapsed_days, anchor = excluded.anchor, started = excluded.started",
        [gid, id, state.day_minutes, state.speed, state.elapsed_days, state.anchor, state.started],
      );
      this.arm(gid, id);
    });
  }

  arm(gid, id) {
    const state = this.state(gid, id);
    if (state.timer_id) this.bot.scheduler.cancel(state.timer_id, gid);
    const posted = this.db.fetchval(
      "SELECT 1 FROM rp_clock_messages WHERE guild_id = ? AND panel_id = ? " +
      "UNION ALL SELECT 1 FROM panel_messages WHERE guild_id = ? AND panel_id = ? LIMIT 1",
      [gid, id, gid, id],
    );
    const boundary = clockTime(state, now()).nextUpdateAt;
    const timer = posted && boundary !== null
      ? this.bot.scheduler.schedule(gid, NAMESPACE, TICK, { at: boundary + 0.05, payload: { panelId: id } })
      : null;
    this.db.execute("UPDATE rp_clocks SET timer_id = ? WHERE guild_id = ? AND panel_id = ?", [timer, gid, id]);
  }

  async rollover({ guild_id: guildId, id, payload: { panelId } }) {
    const state = this.state(guildId, panelId);
    if (state.timer_id !== id || state.anchor === null) return;
    this.db.transaction(() => this.arm(guildId, panelId));
    await this.refresh(guildId, panelId);
  }

  async restore() {
    this.db.transaction(() => {
      for (const { guild_id, panel_id } of this.db.fetchall("SELECT guild_id, panel_id FROM rp_clocks WHERE anchor IS NOT NULL")) {
        this.arm(guild_id, panel_id);
      }
    });
    const messages = this.db.fetchall(`
      SELECT posts.guild_id, posts.panel_id, characters.id IS NOT NULL AS has_characters
      FROM (SELECT guild_id, panel_id FROM rp_clock_messages UNION SELECT guild_id, panel_id FROM panel_messages) posts
      LEFT JOIN panel_pages characters ON characters.panel_id = posts.panel_id AND characters.key = ?
    `, [ROLE_PLAY_CHARACTERS_PAGE]);
    for (const { guild_id, panel_id, has_characters } of messages) {
      await this.refresh(guild_id, panel_id, { refreshPanel: Boolean(has_characters) });
    }
  }

  async refreshGuild(gid) {
    const messages = this.db.fetchall("SELECT DISTINCT panel_id FROM rp_clock_messages WHERE guild_id = ?", [gid]);
    for (const { panel_id } of messages) await this.refresh(gid, panel_id);
  }

  refresh(gid, panelId, { refreshPanel = false } = {}) {
    const current = this.refreshing.get(panelId);
    const next = (current ?? Promise.resolve()).then(async () => {
      const entry = this.db.fetchone("SELECT * FROM panels WHERE guild_id = ? AND id = ?", [gid, panelId]);
      if (!entry) return;
      const messages = this.db.fetchall("SELECT channel_id, message_id FROM rp_clock_messages WHERE guild_id = ? AND panel_id = ?", [gid, panelId]);
      for (const { channel_id, message_id } of messages) {
        try {
          const channel = this.bot.get_channel(channel_id) ?? await this.bot.fetch_channel(channel_id);
          await channel.get_partial_message(message_id).edit({ view: this.progressView(entry) });
        } catch (error) {
          if ([10003, 10008].includes(error.code)) {
            this.db.execute("DELETE FROM rp_clock_messages WHERE guild_id = ? AND panel_id = ? AND channel_id = ? AND message_id = ?",
              [gid, panelId, channel_id, message_id]);
          } else console.error("Could not refresh RP tracker", message_id, error.message);
        }
      }
      const guild = this.bot.get_guild(gid);
      if (guild && (refreshPanel || this.hasPublicProgress(entry))) {
        await this.bot.panels.refresh(guild, entry.key, { dropForbidden: false });
      }
    }).catch((error) => console.error("Could not update RP tracker", panelId, error.message)).finally(() => {
      if (this.refreshing.get(panelId) === next) this.refreshing.delete(panelId);
    });
    this.refreshing.set(panelId, next);
    return next;
  }

  async post(interaction, key, channel = interaction.channel) {
    const entry = this.getPanel(interaction.guild_id, key);
    if (!channel?.send) throw new Failure("Choose a text channel for the tracker.");
    await interaction.response.defer({ ephemeral: true });
    const message = await this.postTracker(entry, channel);
    await interaction.followup.send(`Posted the [RP progress tracker](${message.jump_url}).`, { ephemeral: true });
    await this.refresh(entry.guild_id, entry.id);
  }

  ensurePosted(entry) {
    const inFlight = this.publishing.get(entry.id);
    if (inFlight) return inFlight;
    const publish = this.findOrPost(entry).finally(() => this.publishing.delete(entry.id));
    this.publishing.set(entry.id, publish);
    return publish;
  }

  async findOrPost(entry) {
    const scope = [entry.guild_id, entry.id];
    const existing = this.db.fetchone("SELECT channel_id, message_id FROM rp_clock_messages WHERE guild_id = ? AND panel_id = ? LIMIT 1", scope);
    if (existing) return `https://discord.com/channels/${entry.guild_id}/${existing.channel_id}/${existing.message_id}`;
    const source = this.db.fetchval("SELECT channel_id FROM panel_messages WHERE guild_id = ? AND panel_id = ? ORDER BY id DESC LIMIT 1", scope);
    if (!source) return null;
    const channel = this.bot.get_channel(source) ?? await this.bot.fetch_channel(source);
    if (!channel?.send) return null;
    return (await this.postTracker(entry, channel)).jump_url;
  }

  async postTracker(entry, channel) {
    const message = await channel.send({ view: this.progressView(entry) });
    this.db.transaction(() => {
      this.db.execute("INSERT OR IGNORE INTO rp_clock_messages (guild_id, panel_id, channel_id, message_id) VALUES (?, ?, ?, ?)",
        [entry.guild_id, entry.id, channel.id, message.id]);
      this.arm(entry.guild_id, entry.id);
    });
    return message;
  }

  async setPhase(interaction, key, startDay, title, details, surprise) {
    const guildId = interaction.guild_id;
    const { id } = this.getPanel(guildId, key);
    if (!title.trim()) throw new Failure("Enter a title for this phase.");
    this.db.execute(
      "INSERT INTO rp_clock_phases (guild_id, panel_id, day, title, details, surprise) VALUES (?, ?, ?, ?, COALESCE(?, ''), COALESCE(?, 0)) " +
      "ON CONFLICT(guild_id, panel_id, day) DO UPDATE SET title = excluded.title, details = COALESCE(?, details), surprise = COALESCE(?, surprise)",
      [guildId, id, startDay, title.trim(), field(details, 400), surprise, field(details, 400), surprise],
    );
    await interaction.response.send_message(`Saved the phase beginning on day ${startDay}.`, { ephemeral: true });
    await this.refresh(guildId, id);
  }

  async setWorld(interaction, key, startDay, season, diplomacy, trade) {
    const guildId = interaction.guild_id;
    const { id } = this.getPanel(guildId, key);
    const choice = (option) => option?.value === "Clear" ? "" : option?.value;
    const result = this.db.conn.execute(
      "UPDATE rp_clock_phases SET season = COALESCE(?, season), diplomacy = COALESCE(?, diplomacy), trade = COALESCE(?, trade) " +
      "WHERE guild_id = ? AND panel_id = ? AND day = ?", [field(season, 60), choice(diplomacy), choice(trade), guildId, id, startDay],
    );
    if (!result.rowcount) throw new Failure("Create a phase with that starting day first.");
    await interaction.response.send_message(`Saved the world rules for day ${startDay}.`, { ephemeral: true });
    await this.refresh(guildId, id);
  }

  async setTeaser(interaction, key, startDay, teaser) {
    const guildId = interaction.guild_id;
    const { id } = this.getPanel(guildId, key);
    const result = this.db.conn.execute("UPDATE rp_clock_phases SET teaser = ? WHERE guild_id = ? AND panel_id = ? AND day = ?",
      [field(teaser, 150) ?? "", guildId, id, startDay]);
    if (!result.rowcount) throw new Failure("Create a phase with that starting day first.");
    await interaction.response.send_message(`Saved the public teaser for day ${startDay}.`, { ephemeral: true });
    await this.refresh(guildId, id);
  }

  async removePhase(interaction, key, startDay) {
    const guildId = interaction.guild_id;
    const { id } = this.getPanel(guildId, key);
    const result = this.db.conn.execute("DELETE FROM rp_clock_phases WHERE guild_id = ? AND panel_id = ? AND day = ?", [guildId, id, startDay]);
    if (!result.rowcount) throw new Failure("There is no phase starting on that day.");
    await interaction.response.send_message(`Removed the phase beginning on day ${startDay}.`, { ephemeral: true });
    await this.refresh(guildId, id);
  }

  progressView(entry) {
    const state = this.state(entry.guild_id, entry.id);
    const time = clockTime(state, now());
    const visibleDay = state.started ? time.day : 0;
    const phases = this.phases(entry.guild_id, entry.id);
    const current = phases.findLast((phase) => phase.day <= visibleDay);
    const next = phases.find((phase) => phase.day > visibleDay);
    const roster = this.db.fetchone("SELECT COUNT(DISTINCT user_id) AS players, COUNT(DISTINCT nation_id) AS teams " +
      "FROM registration_requests WHERE guild_id = ? AND status = 'approved'", [entry.guild_id]);
    const status = !state.started ? "Ready to start" : state.anchor === null ? "Paused" : "Running";
    const body = [
      `**Day ${time.day}** · ${status} · ${state.speed}×`,
      `**Day progress** ${dayProgressBar(time)}`,
      ...(time.nextDayAt === null ? [] : [`Next day <t:${Math.ceil(time.nextDayAt)}:R>`]),
      `**Players** ${roster.players} · **Teams** ${roster.teams}`,
    ];
    if (current) {
      const [title, details] = phaseText(current, visibleDay);
      body.push(`\n### Current phase · ${title}`, details);
    }
    if (next) {
      const [title, details] = phaseText(next, visibleDay);
      body.push(`\n### Next · Day ${next.day} · ${title}`, details);
    }
    if (!phases.length) body.push("No phases have been scheduled yet.");
    const buttons = [["timeline", "Full timeline"], ["map", "Live map"], ["roster", "Players and teams"]]
      .map(([action, label]) => new ui.Button({ label, custom_id: `tcr:clock:${action}:${entry.id}` }));
    return sessionView(`${escapeMarkdown(entry.title || entry.key)} · RP progress`, body.filter(Boolean).join("\n"), { rows: [buttons] });
  }

  async openPanel(interaction, key) {
    const entry = this.getPanel(interaction.guild_id, key);
    await interaction.response.send_message({ view: this.progressView(entry), ephemeral: true });
  }

  async openPlayerProgress(interaction) {
    const visiblePanels = (current) => this.bot.panels.playerPanels(current, { includeTrackers: true });
    const panels = (await visiblePanels(interaction)).filter((entry) => this.hasPublicProgress(entry));
    if (!panels.length) throw new Failure("There are no published RP progress trackers you can view yet.");
    await chooseRPPanel(interaction, panels, async (current, panel, edit) => {
      const entry = (await visiblePanels(current)).find(({ id }) => id === panel.id);
      if (!entry || !this.hasPublicProgress(entry)) throw new Failure("This RP tracker is no longer available.");
      const view = this.progressView(entry);
      if (edit) await current.response.edit_message({ view });
      else await current.response.send_message({ view, ephemeral: true });
    }, "RP progress");
  }

  async openControl(interaction, panelId, action) {
    const guildId = interaction.guild_id;
    const entry = this.db.fetchone("SELECT * FROM panels WHERE guild_id = ? AND id = ?", [guildId, panelId]);
    if (!entry) throw new Failure("This RP tracker is no longer available.");
    if (action !== "timeline") {
      const event = action === "map" ? "session_live_map" : "session_roster";
      await this.bot.events.publish(event, guildId, { panel: entry.key, interaction });
      return;
    }
    const owner = interaction.user.id;
    const show = async (click, requestedPage, edit = false) => {
      const state = this.state(guildId, panelId);
      const revealedThrough = state.started ? clockTime(state, now()).day : 0;
      const phases = this.phases(guildId, panelId);
      const total = Math.max(1, Math.ceil(phases.length / PHASES_PER_PAGE));
      const index = Math.min(Math.max(0, requestedPage), total - 1);
      const start = index * PHASES_PER_PAGE;
      const lines = phases.slice(start, start + PHASES_PER_PAGE).map((phase, offset) => {
        const lastDay = phases[start + offset + 1]?.day - 1;
        const days = lastDay > phase.day ? `Days ${phase.day}–${lastDay}` : `Day ${phase.day}`;
        const [title, details] = phaseText(phase, revealedThrough);
        return [`**${days} · ${title}**`, details].filter(Boolean).join("\n");
      });
      const buttons = [];
      if (index > 0) buttons.push(sessionButton("Previous", (current) => show(current, index - 1, true)));
      if (index < total - 1) buttons.push(sessionButton("Next", (current) => show(current, index + 1, true)));
      const view = sessionView("RP phase timeline", lines.join("\n\n") || "The RP has no scheduled phases yet.", {
        owner, rows: buttons.length ? [buttons] : [],
      });
      if (edit) await click.response.edit_message({ view });
      else await click.response.send_message({ view, ephemeral: true });
    };
    await show(interaction, 0);
  }
}

export async function setup(bot) {
  await bot.add_cog(new Clock(bot));
}
