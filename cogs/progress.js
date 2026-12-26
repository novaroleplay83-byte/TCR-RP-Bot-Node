import * as theme from "../core/theme.js";

import {
  IndexError,
  KeyError,
  ValueError,
  asText,
  contains,
  count as lengthOf,
  formatText,
  getLogger,
  getValue,
  hasValue,
  integer,
  isInstance,
  iterable,
  largest,
  now as unixTime,
  slice,
} from "../runtime/values.js";
import { PageContent, PageContext } from "../core/panel_engine.js";
import {
  ProgressError,
  TextModal,
  TrackModal,
  guarded,
  notice,
  parse_flags,
} from "../ui/progress_ui.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { SessionForm, sessionButton, sessionView } from "../ui/session_ui.js";

import { ui } from "../runtime/discord.js";

/**
 * RP progress tracker and timeline. Surprise mode hides exact numbers from the public view.
 *
 * COMMANDS (group /progress)
 *   Players : view [track]     - ephemeral FULL view: exact numbers, milestones, your timeline
 *             timeline [track] - ephemeral timeline (public entries; staff-only entries hidden)
 *   Staff   : track_add        - form for the key, name, goal, description and options
 *             track_edit <track>, track_delete <track>, track_list
 *             add <track> <user> <amount> [note] [secret]   - change a player's value
 *             set <track> <user> <amount>                    - set a player's value exactly
 *             event <track> <user> <text> [secret]           - add a timeline entry only
 *             post <track> [channel]                         - post a public card (masked if surprise)
 *             text <key>, texts                              - edit wording (empty = default)
 *
 * PANEL INTEGRATION
 *   Provider "progress_board" lists public tracks. Surprise tracks show names only, never numbers.
 *
 * EVENTS PUBLISHED
 *   progress_changed(track, user_id, value, delta, source)
 *   progress_completed(track, user_id, value)           - first time a player reaches the goal
 *   progress_timeline(track, user_id, text, secret)     - every timeline entry added
 * EVENTS CONSUMED
 *   registration_approved(user_id, nation_name)         - writes "Joined <nation>" on auto_join tracks
 *
 * TIMERS: none.
 *
 * TABLES (namespace "progress")
 *   progress_tracks, progress_values, progress_timeline, progress_texts
 *
 * Surprise mode: exact values appear only in the ephemeral /rp → Progress → View for the player themselves.
 * Panels and public cards show masked values. Staff see everything.
 * Limits: 10 tracks per guild, 300 timeline entries per view.
 */

export const log = getLogger("tcr.progress");
export const NAMESPACE = "progress";
export const MAX_TRACKS = 10;
export const MAX_TIMELINE_SHOWN = 300;
const TIMELINE_PAGE_SIZE = 4;
export const KEY_RE = RegExp("^[a-z0-9_-]{1,32}$");
export const MIGRATIONS = [
  "\n    CREATE TABLE progress_tracks (\n        id          INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id    INTEGER NOT NULL,\n        key         TEXT    NOT NULL,\n        name        TEXT    NOT NULL,\n        description TEXT    NOT NULL DEFAULT '',\n        goal        INTEGER NOT NULL DEFAULT 100,\n        surprise    INTEGER NOT NULL DEFAULT 0,\n        public      INTEGER NOT NULL DEFAULT 1,\n        auto_join   INTEGER NOT NULL DEFAULT 0,\n        UNIQUE (guild_id, key)\n    );\n    CREATE TABLE progress_values (\n        guild_id     INTEGER NOT NULL,\n        track_id     INTEGER NOT NULL REFERENCES progress_tracks(id) ON DELETE CASCADE,\n        user_id      INTEGER NOT NULL,\n        value        INTEGER NOT NULL DEFAULT 0,\n        completed_at REAL,\n        PRIMARY KEY (track_id, user_id)\n    );\n    CREATE TABLE progress_timeline (\n        id         INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id   INTEGER NOT NULL,\n        track_id   INTEGER REFERENCES progress_tracks(id) ON DELETE CASCADE,\n        user_id    INTEGER NOT NULL,\n        text       TEXT    NOT NULL,\n        secret     INTEGER NOT NULL DEFAULT 0,\n        author_id  INTEGER,\n        created_at REAL    NOT NULL\n    );\n    CREATE INDEX progress_timeline_user ON progress_timeline (guild_id, user_id, created_at);\n    CREATE TABLE progress_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    ",
];
export const DEFAULT_TEXTS = {
  view_title: "Progress: {track}",
  view_surprise_note: "Surprise track. Only you can see your exact numbers.",
  view_value: "Your progress: **{value} / {goal}**",
  view_complete: "Goal reached. Well done!",
  view_none: "No progress recorded yet.",
  timeline_title: "Timeline: {track}",
  timeline_empty: "No entries yet.",
  board_title: "Progress board",
  board_empty: "No public tracks yet.",
  board_masked: "??? / ???",
  track_not_found: "That track doesn't exist.",
  track_exists: "A track called `{key}` already exists.",
  too_many_tracks: "At most {max} tracks are supported.",
  bad_key: "Track keys are 1-32 characters: a-z, 0-9, `_` or `-`.",
  track_saved: "Track `{key}` saved.",
  track_deleted: "Track `{key}` deleted with its values and timeline.",
  value_set: "{user} is now at **{value}** on `{track}`.",
  value_added: "{user} gained {delta} on `{track}` (now {value}).",
  event_added: "Timeline entry added to `{track}`.",
  completed_msg: "{user} reached the goal on `{track}`!",
  joined_entry: "Joined {nation}.",
  not_staff_msg: "Only staff can do that.",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  unknown_text: "Unknown key. Use `/admin → Progress → List wording keys` to list keys.",
  posted_msg: "Posted: {url}",
  bar_empty: "No progress yet",
};
export class Progress extends commands.GroupCog {
  static commandGroup = {
    name: "progress",
    description: "RP progress tracks and timelines",
  };
  static slashCommands = [
    { name: "rp_progress", description: "See the current RP day, progress bar, and phases", method: "rpProgress" },
    {
      name: "view",
      description: "See your full progress (only you can see this)",
      method: "view",
      options: [
        {
          name: "track",
          type: "String",
          required: false,
          description: "Track key (defaults to the first public track)",
        },
      ],
    },
    {
      name: "timeline",
      description: "Your timeline for a track (only you can see this)",
      method: "timeline",
      options: [{ name: "track", type: "String", required: false }],
    },
    {
      name: "board",
      description: "See how many players reached each public goal. Surprise totals stay hidden.",
      method: "board",
    },
    {
      name: "track_add",
      description: "Give this goal a name and target. For example, choose Articles with a goal of 5.",
      method: "track_add",
      permission: "staff",
    },
    {
      name: "track_edit",
      description: "Edit a track (opens a form) (staff)",
      method: "track_edit",
      permission: "staff",
      options: [{ name: "track", type: "String", required: true }],
    },
    {
      name: "track_delete",
      description: "Delete a track and all its values (staff)",
      method: "track_delete",
      permission: "staff",
      options: [{ name: "track", type: "String", required: true }],
    },
    {
      name: "track_list",
      description: "List tracks with their flags (staff)",
      method: "track_list",
      permission: "staff",
    },
    {
      name: "add",
      description: "Add to a player's value on a track (staff)",
      method: "add",
      permission: "staff",
      options: [
        { name: "track", type: "String", required: true },
        { name: "user", type: "User", required: true },
        { name: "amount", type: "Integer", required: true },
        { name: "note", type: "String", required: false },
        { name: "secret", type: "Boolean", required: false },
      ],
    },
    {
      name: "set",
      description: "Set a player's value on a track exactly (staff)",
      method: "set_value",
      permission: "staff",
      options: [
        { name: "track", type: "String", required: true },
        { name: "user", type: "User", required: true },
        { name: "amount", type: "Integer", required: true },
      ],
    },
    {
      name: "event",
      description: "Add a timeline entry without changing values (staff)",
      method: "event",
      permission: "staff",
      options: [
        { name: "track", type: "String", required: true },
        { name: "user", type: "User", required: true },
        { name: "text", type: "String", required: true },
        { name: "secret", type: "Boolean", required: false },
      ],
    },
    {
      name: "post",
      description: "Post the public card for a track (staff)",
      method: "post",
      permission: "staff",
      options: [
        { name: "track", type: "String", required: true },
        { name: "channel", type: "Channel", required: false },
      ],
    },
    {
      name: "text",
      description: "Edit a wording key (opens a form) (staff)",
      method: "text",
      permission: "staff",
      options: [{ name: "key", type: "String", required: true }],
    },
    {
      name: "texts",
      description: "List editable wording keys (staff)",
      method: "texts",
      permission: "staff",
    },
  ];
  constructor(bot) {
    super();
    this.bot = bot;
    this.db = bot.db;
  }
  async cog_load() {
    this.bot.panels.register_provider("progress_board", this.board_page);
    this.bot.events.subscribe(
      "registration_approved",
      this.on_registration_approved,
      { owner: this },
    );
  }
  async cog_unload() {
    this.bot.panels.unregister_provider("progress_board");
    this.bot.events.unsubscribe_owner(this);
  }
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, ProgressError))) {
      await notice(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, wording_key, values = {}) {
    const row = this.db.fetchone(
      "SELECT value FROM progress_texts WHERE guild_id = ? AND key = ?",
      [guild_id, wording_key],
    );
    const template = hasValue(row)
      ? row["value"]
      : getValue(DEFAULT_TEXTS, wording_key, wording_key);
    try {
      return hasValue(values) ? formatText(template, { ...values }) : template;
    } catch (error) {
      if (isInstance(error, [KeyError, IndexError, ValueError])) {
        return template;
      } else {
        throw error;
      }
    }
  }
  async set_text(interaction, key, value) {
    let msg;
    const gid = interaction.guild_id || 0;
    if (!contains(DEFAULT_TEXTS, key)) {
      throw new ProgressError(await this.t(gid, "unknown_text"));
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO progress_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = await this.t(gid, "text_saved", { key });
    } else {
      this.db.execute(
        "DELETE FROM progress_texts WHERE guild_id = ? AND key = ?",
        [gid, key],
      );
      msg = await this.t(gid, "text_reset", { key });
    }
    await notice(interaction, msg);
  }
  async track(gid, key) {
    const row = this.db.fetchone(
      "SELECT * FROM progress_tracks WHERE guild_id = ? AND key = ?",
      [gid, key.trim().toLowerCase()],
    );
    if (row === null) {
      throw new ProgressError(await this.t(gid, "track_not_found"));
    }
    return row;
  }
  async tracks(gid, { public_only = false } = {}) {
    let sql = "SELECT * FROM progress_tracks WHERE guild_id = ?";
    if (hasValue(public_only)) {
      sql += " AND public = 1";
    }
    return this.db.fetchall(sql + " ORDER BY id", [gid]);
  }
  async pickTarget(interaction, command, title, done) {
    const staff = Boolean(command.permission);
    const rows = await this.tracks(interaction.guild_id, { public_only: !staff });
    const controls = [];
    if (rows.length) {
      const select = new ui.Select({
        placeholder: "Choose a track", min_values: 1, max_values: 1,
        options: rows.map((row) => ({
          label: row.name, value: row.key,
          description: staff ? `${row.key} · Goal ${row.goal}${row.public ? "" : " · Private"}`
            : row.surprise ? "Surprise track" : `Goal ${row.goal}`,
        })),
      });
      select.callback = (click, [key]) => {
        const row = rows.find((track) => track.key === key);
        if (row) return done(click, new Map([["track", { value: key, display: row.name }]]));
      };
      controls.push([select]);
    } else if (staff) {
      return notice(interaction, "No tracks yet. Use **/admin → Progress → Add track** to create the first goal.");
    }
    if (!staff) {
      // Preserve direct access by key without listing unlisted tracks.
      controls.push([sessionButton("Enter a track key", (click) => click.response.send_modal(
        new SessionForm(title, [{ key: "track", label: "Track key", max: 32, short: true, required: true }],
          (submit, { track }) => done(submit, new Map([["track", { value: track }]]))),
      ))]);
    }
    const prompt = rows.length ? command.description : await this.t(interaction.guild_id, "board_empty");
    const view = sessionView(title, prompt, { rows: controls });
    view.interaction_check = (click) => click.guild_id === interaction.guild_id && click.user.id === interaction.user.id;
    await interaction.response.send_message({ view, ephemeral: true });
  }
  async value_of(track_id, user_id) {
    return this.db.fetchval(
      "SELECT value FROM progress_values WHERE track_id = ? AND user_id = ?",
      [track_id, user_id],
      0,
    );
  }
  _bar(value, goal, { masked } = {}) {
    if (hasValue(masked)) {
      return "??? / ???";
    }
    goal = largest(goal, 1);
    return theme.progress_bar(Math.min(value, goal), goal);
  }
  /**
   * Apply +delta or set an absolute value. Publishes progress_changed and, the first
   * time the goal is reached, progress_completed. Returns the new value.
   */
  async change_value(
    guild,
    track,
    user_id,
    { delta = null, absolute = null, source = "staff" } = {},
  ) {
    const gid = guild.id;
    const { before, after, completed } = this.db.transaction(() => {
      const existing = this.db.fetchone(
        "SELECT value, completed_at FROM progress_values WHERE track_id = ? AND user_id = ?",
        [track.id, user_id],
      );
      const before = existing?.value ?? 0;
      const after = Math.max(0, absolute ?? before + (delta ?? 0));
      const completed = existing?.completed_at == null && after >= track.goal;
      const completed_at = completed
        ? unixTime()
        : (existing?.completed_at ?? null);
      this.db.execute(
        "INSERT INTO progress_values (guild_id, track_id, user_id, value, completed_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(track_id, user_id) DO UPDATE SET value = excluded.value, completed_at = excluded.completed_at",
        [gid, track.id, user_id, after, completed_at],
      );
      return { before, after, completed };
    });
    await this.bot.events.publish("progress_changed", gid, {
      track: track.key,
      user_id,
      value: after,
      delta: after - before,
      source,
    });
    if (completed) {
      await this.bot.events.publish("progress_completed", gid, {
        track: track.key,
        user_id,
        value: after,
        surprise: Boolean(track.surprise),
      });
    }
    return after;
  }
  async add_entry(gid, track_id, user_id, text, { secret, author_id } = {}) {
    text = text.trim();
    if (!hasValue(text)) {
      throw new ProgressError("A timeline entry needs some text.");
    }
    if (lengthOf(text) > 500) {
      throw new ProgressError(
        "Timeline entries are limited to 500 characters.",
      );
    }
    this.db.execute(
      "INSERT INTO progress_timeline (guild_id, track_id, user_id, text, secret, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [gid, track_id, user_id, text, integer(secret), author_id, unixTime()],
    );
    await this.bot.events.publish("progress_timeline", gid, {
      track_id,
      user_id,
      text,
      secret,
    });
  }
  /** Consumes registration_approved. Only auto_join tracks get a timeline entry. */
  async on_registration_approved(event) {
    const gid = event.guild_id;
    const nation = getValue(event, "nation_name") || "a nation";
    const rows = this.db.fetchall(
      "SELECT id FROM progress_tracks WHERE guild_id = ? AND auto_join = 1",
      [gid],
    );
    for (const row of iterable(rows)) {
      await this.add_entry(
        gid,
        row["id"],
        getValue(event, "user_id"),
        await this.t(gid, "joined_entry", { nation }),
        { secret: false, author_id: null },
      );
    }
  }
  /** Panel provider. Surprise tracks never show numbers, not even to their players. */
  async board_page(ctx) {
    let done;
    const gid = ctx.guild.id;
    const lines = [];
    for (const tr of iterable(await this.tracks(gid, { public_only: true }))) {
      if (hasValue(tr["surprise"])) {
        lines.push(
          `**${tr.name}** · Surprise track · ${await this.t(gid, "board_masked")}`,
        );
      } else {
        done = this.db.fetchval(
          "SELECT COUNT(*) FROM progress_values WHERE track_id = ? AND completed_at IS NOT NULL",
          [tr["id"]],
          0,
        );
        lines.push(
          `**${tr.name}** · Goal ${tr.goal} · ${done} ${done === 1 ? "player" : "players"} reached it`,
        );
      }
    }
    return new PageContent({
      title: await this.t(gid, "board_title"),
      body: lines.length
        ? `Each track is a goal. This board counts players who reached it. Use **View** in **/rp → Progress** for your own total.\n\n${lines.join("\n")}`
        : await this.t(gid, "board_empty"),
    });
  }
  /** Channel card: masked for surprise tracks, otherwise the group total only. */
  async public_card(guild, track) {
    let done;
    const gid = guild.id;
    const children = [theme.text(`## ${asText(track["name"])}`)];
    if (hasValue(track["description"])) {
      children.push(theme.text(track["description"]));
    }
    if (hasValue(track["surprise"])) {
      children.push(
        theme.text(`${asText(await this.t(gid, "board_masked"))}
${asText(theme.EMOJI["timer"])} ${asText(await this.t(gid, "view_surprise_note"))}`),
      );
    } else {
      done = this.db.fetchval(
        "SELECT COUNT(*) FROM progress_values WHERE track_id = ? AND completed_at IS NOT NULL",
        [track["id"]],
        0,
      );
      children.push(
        theme.text(
          `${asText(done)} reached the goal (goal ${asText(track["goal"])})`,
        ),
      );
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  /** Ephemeral FULL view for one player: exact numbers, bar and milestone text. */
  async player_view(guild, track, user) {
    const gid = guild.id;
    const value = await this.value_of(track["id"], user.id);
    const children = [
      theme.text(
        `## ${asText(await this.t(gid, "view_title", { track: track["name"] }))}`,
      ),
    ];
    if (hasValue(track["description"])) {
      children.push(theme.text(track["description"]));
    }
    if (hasValue(track["surprise"])) {
      children.push(theme.text(await this.t(gid, "view_surprise_note")));
    }
    children.push(theme.text(theme.progress_bar(value, track.goal)));
    if (value <= 0) {
      children.push(theme.text(await this.t(gid, "view_none")));
    } else {
      children.push(
        theme.text(
          await this.t(gid, "view_value", { value, goal: track["goal"] }),
        ),
      );
      if (value >= track["goal"]) {
        children.push(theme.text(await this.t(gid, "view_complete")));
      }
    }
    const lines = this.timelineLines(gid, track.id, user.id);
    children.push(theme.separator());
    children.push(theme.text(lines.slice(0, TIMELINE_PAGE_SIZE).join("\n") || await this.t(gid, "timeline_empty")));
    if (lines.length > TIMELINE_PAGE_SIZE) {
      children.push(new ui.ActionRow(sessionButton("Full timeline", (click) => this.timeline(click, track.key))));
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: 600 });
    view.interaction_check = (click) => click.guild_id === gid && click.user.id === user.id;
    view.add_item(theme.container(...children));
    return view;
  }
  /** Timeline lines, oldest first. Staff-only entries are included only for staff. */
  timelineLines(gid, track_id, user_id, { staff = false } = {}) {
    let sql =
      "SELECT * FROM progress_timeline WHERE guild_id = ? AND user_id = ?";
    const params = [gid, user_id];
    if (track_id !== null) {
      sql += " AND track_id = ?";
      params.push(track_id);
    }
    if (!hasValue(staff)) {
      sql += " AND secret = 0";
    }
    const rows = this.db.fetchall(sql + " ORDER BY created_at, id LIMIT ?", [
      ...params,
      MAX_TIMELINE_SHOWN,
    ]);
    return rows.map(({ created_at, text, secret }) =>
      `<t:${Math.floor(created_at)}:d> ${text}${secret ? " *(staff)*" : ""}`,
    );
  }
  async _pick_track(interaction, track) {
    const gid = interaction.guild_id || 0;
    if (hasValue(track)) {
      return await this.track(gid, track);
    }
    const rows = await this.tracks(gid, { public_only: true });
    if (!hasValue(rows)) {
      throw new ProgressError(await this.t(gid, "board_empty"));
    }
    return rows[0];
  }
  async view(interaction, track = null) {
    const run = async () => {
      const row = await this._pick_track(interaction, track);
      await interaction.response.send_message({
        view: await this.player_view(interaction.guild, row, interaction.user),
        ephemeral: true,
      });
    };
    await guarded(interaction, run);
  }
  async rpProgress(interaction) {
    await this.bot.get_cog("Clock").openPlayerProgress(interaction);
  }
  async timeline(interaction, track = null) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this._pick_track(interaction, track);
      const owner = interaction.user.id;
      const title = await this.t(gid, "timeline_title", { track: row.name });
      const show = async (click, index = 0) => {
        const lines = this.timelineLines(gid, row.id, owner);
        const count = Math.max(1, Math.ceil(lines.length / TIMELINE_PAGE_SIZE));
        const page = Math.min(index, count - 1);
        const start = page * TIMELINE_PAGE_SIZE;
        const body = lines.slice(start, start + TIMELINE_PAGE_SIZE).join("\n\n") || await this.t(gid, "timeline_empty");
        const buttons = [];
        if (page > 0) buttons.push(sessionButton("Previous", (current) => show(current, page - 1)));
        if (page + 1 < count) buttons.push(sessionButton("Next", (current) => show(current, page + 1)));
        const view = sessionView(title, body, { owner, rows: buttons.length ? [buttons] : [] });
        if (click === interaction) await click.response.send_message({ view, ephemeral: true });
        else await click.response.edit_message({ view });
      };
      await show(interaction);
    };
    await guarded(interaction, run);
  }
  async board(interaction) {
    const page = await this.board_page(
      new PageContext(
        this.bot,
        interaction.guild,
        interaction.user,
        "",
        interaction,
      ),
    );
    await notice(
      interaction,
      `**${asText(page.title)}**
${asText(page.body)}`,
    );
  }
  async track_add(interaction, key = "") {
    await interaction.response.send_modal(new TrackModal(this, key));
  }
  async save_track(interaction, key, name, description, goal, flags, row) {
    let auto_join, goal_n, public_, surprise;
    const gid = interaction.guild_id || 0;
    try {
      goal_n = integer(goal.trim());
    } catch (error) {
      if (isInstance(error, ValueError)) {
        throw new ProgressError("The goal must be a whole number.");
      } else {
        throw error;
      }
    }
    if (goal_n < 1 || goal_n > 1000000) {
      throw new ProgressError("The goal must be between 1 and 1,000,000.");
    }
    [surprise, public_, auto_join] = parse_flags(flags);
    name = hasValue(slice(name.trim(), 0, 100))
      ? slice(name.trim(), 0, 100)
      : key;
    if (row === null) {
      key = key.trim().toLowerCase();
      if (!KEY_RE.test(key)) throw new ProgressError(await this.t(gid, "bad_key"));
      if (this.db.fetchval("SELECT 1 FROM progress_tracks WHERE guild_id = ? AND key = ?", [gid, key])) {
        throw new ProgressError(await this.t(gid, "track_exists", { key }));
      }
      if (this.db.fetchval("SELECT COUNT(*) FROM progress_tracks WHERE guild_id = ?", [gid]) >= MAX_TRACKS) {
        throw new ProgressError(await this.t(gid, "too_many_tracks", { max: MAX_TRACKS }));
      }
      this.db.execute(
        "INSERT INTO progress_tracks (guild_id, key, name, description, goal, surprise, public, auto_join) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          gid,
          key,
          name,
          slice(description.trim(), 0, 500),
          goal_n,
          integer(surprise),
          integer(public_),
          integer(auto_join),
        ],
      );
    } else {
      const changed = this.db.conn.execute(
        "UPDATE progress_tracks SET name=?, description=?, goal=?, surprise=?, public=?, auto_join=? WHERE id=? AND guild_id=?",
        [
          name,
          slice(description.trim(), 0, 500),
          goal_n,
          integer(surprise),
          integer(public_),
          integer(auto_join),
          row["id"],
          gid,
        ],
      );
      if (!changed.rowcount) throw new ProgressError(await this.t(gid, "track_not_found"));
    }
    await notice(interaction, await this.t(gid, "track_saved", { key }));
  }
  async track_edit(interaction, track) {
    const run = async () => {
      const row = await this.track(interaction.guild_id || 0, track);
      await interaction.response.send_modal(
        new TrackModal(this, row["key"], row),
      );
    };
    await guarded(interaction, run);
  }
  async track_delete(interaction, track) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this.track(gid, track);
      this.db.execute(
        "DELETE FROM progress_tracks WHERE id = ? AND guild_id = ?",
        [row["id"], gid],
      );
      await notice(
        interaction,
        await this.t(gid, "track_deleted", { key: row["key"] }),
      );
    };
    await guarded(interaction, run);
  }
  async track_list(interaction) {
    const rows = await this.tracks(interaction.guild_id || 0);
    const lines = [...iterable(rows)].map(
      (r) =>
        `\`${asText(r["key"])}\` **${asText(r["name"])}** goal ${asText(r["goal"])}${asText(hasValue(r["surprise"]) ? " SURPRISE" : "")}${asText(hasValue(r["public"]) ? "" : " (private)")}${asText(hasValue(r["auto_join"]) ? " auto-join" : "")}`,
    );
    await notice(
      interaction,
      "A track gives each player a goal. **Public** lists it on the Board. **Surprise** hides the numbers there. **Auto-join** adds a timeline note when a nation application is approved.\n\n" +
        (lines.join("\n") || "No tracks yet. Use `/admin → Progress → Add track`."),
    );
  }
  async add(interaction, track, user, amount, note = null, secret = false) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this.track(gid, track);
      const new_value = await this.change_value(
        interaction.guild,
        row,
        user.id,
        { delta: amount, source: "staff" },
      );
      if (hasValue(note)) {
        await this.add_entry(gid, row["id"], user.id, note, {
          secret,
          author_id: interaction.user.id,
        });
      }
      await notice(
        interaction,
        await this.t(gid, "value_added", {
          user: user.mention,
          delta: amount,
          track: row["key"],
          value: new_value,
        }),
      );
    };
    await guarded(interaction, run);
  }
  async set_value(interaction, track, user, amount) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this.track(gid, track);
      const new_value = await this.change_value(
        interaction.guild,
        row,
        user.id,
        { absolute: amount, source: "staff" },
      );
      await notice(
        interaction,
        await this.t(gid, "value_set", {
          user: user.mention,
          value: new_value,
          track: row["key"],
        }),
      );
    };
    await guarded(interaction, run);
  }
  async event(interaction, track, user, text, secret = false) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this.track(gid, track);
      await this.add_entry(gid, row["id"], user.id, text, {
        secret,
        author_id: interaction.user.id,
      });
      await notice(
        interaction,
        await this.t(gid, "event_added", { track: row["key"] }),
      );
    };
    await guarded(interaction, run);
  }
  async post(interaction, track, channel = null) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this.track(gid, track);
      const target = hasValue(channel) ? channel : interaction.channel;
      if (!hasValue(isInstance(target, discord.abc.Messageable))) {
        throw new ProgressError("I can't post in this channel.");
      }
      await interaction.response.defer({ ephemeral: true });
      const msg = await target.send({
        view: await this.public_card(interaction.guild, row),
      });
      await interaction.followup.send(
        await this.t(gid, "posted_msg", { url: msg.jump_url }),
        { ephemeral: true },
      );
    };
    await guarded(interaction, run);
  }
  async text(interaction, key) {
    const gid = interaction.guild_id || 0;
    const k = key.trim().toLowerCase();
    if (!contains(DEFAULT_TEXTS, k)) {
      throw new ProgressError(await this.t(gid, "unknown_text"));
    }
    const current = await this.t(gid, k);
    await interaction.response.send_modal(new TextModal(this, k, current));
  }
  async texts(interaction) {
    await notice(
      interaction,
      [
        ...iterable(
          [...iterable(DEFAULT_TEXTS)].map((k) => `\`${asText(k)}\``),
        ),
      ].join("\n"),
    );
  }
}

export async function setup(bot) {
  await bot.add_cog(new Progress(bot));
}
