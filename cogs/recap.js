import * as theme from "../core/theme.js";

import {
  IndexError,
  KeyError,
  ValueError,
  asText,
  contains,
  count as lengthOf,
  enumerate,
  formatText,
  getLogger,
  getValue,
  hasValue,
  integer,
  isInstance,
  iterable,
  matchStart,
  now as unixTime,
  repeatOrMultiply,
  slice,
} from "../runtime/values.js";
import {
  MapModal,
  RecapError,
  TextModal,
  guarded,
  notice,
} from "../ui/recap_ui.js";
import { app_commands } from "../runtime/discord.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { is_staff } from "../core/perms.js";
import { ui } from "../runtime/discord.js";

/**
 * Maps (images and video), the TCR level from points, and end-of-event stats cards.
 *
 * COMMANDS (group /recap)
 *   Players : maps                 - published maps (name, description, image, video)
 *             map <name>           - one map, with its image and video link
 *             level [member]       - a member's TCR level and progress to the next
 *   Staff   : map_add              - form; attach an image to the command (optional)
 *             map_edit <map>       - form; change name, description, video link
 *             map_image <map> <image>   - replace a map's image
 *             map_publish <map> <on|off>
 *             map_delete <map>
 *             event_start <name>   - open an event: counting starts
 *             event_stop           - close the open event and post its stats card
 *             event_status         - running totals for the open event (private)
 *   Admin   : levels               - the level thresholds (private)
 *             levels_set <level> <points>   - set a threshold
 *             text <key>, texts    - wording (empty = default)
 *
 * LEVEL
 *   A TCR level is the highest level whose threshold a member's points total reaches.
 *   Thresholds are rows in recap_levels, so admins can change the ladder.
 *
 * EVENTS PUBLISHED
 *   tcr_level_changed(user_id, level, previous)
 *   recap_event_closed(event_id, event_name)
 *
 * EVENTS CONSUMED (counted only while an event is open)
 *   points_changed           -> points gained (positive deltas, per member)
 *   points_win_recorded      -> wins
 *   registration_approved    -> registrations
 *   trade_completed          -> trades
 *   war_declared             -> wars (public visibility only; private wars are NOT counted)
 *   progress_completed       -> milestones (surprise milestones are NOT counted)
 *
 * PRIVACY
 *   The public stats card includes only public items. Event totals are counted from the events
 *   themselves, so the recap never reads another feature's tables.
 *
 * TIMERS: none.
 *
 * TABLES (namespace "recap")
 *   recap_maps, recap_levels, recap_events, recap_event_stats, recap_texts
 *
 * Limits: 40 maps per guild; images PNG, JPG, GIF or WEBP under 8 MB; video links https only.
 */

export const log = getLogger("tcr.recap");
export const NAMESPACE = "recap";
export const MAX_MAPS = 40;
export const MAX_IMAGE_BYTES = repeatOrMultiply(
  repeatOrMultiply(8, 1024),
  1024,
);
export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
export const VIDEO_RE = RegExp("^https://\\S+$");
export const MIGRATIONS = [
  "\n    CREATE TABLE recap_maps (\n        id          INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id    INTEGER NOT NULL,\n        name        TEXT    NOT NULL COLLATE NOCASE,\n        description TEXT    NOT NULL DEFAULT '',\n        image_url   TEXT,\n        video_url   TEXT,\n        published   INTEGER NOT NULL DEFAULT 1,\n        position    INTEGER NOT NULL DEFAULT 0,\n        UNIQUE (guild_id, name)\n    );\n    CREATE TABLE recap_levels (\n        guild_id  INTEGER NOT NULL,\n        level     INTEGER NOT NULL,\n        name      TEXT    NOT NULL,\n        threshold INTEGER NOT NULL,\n        PRIMARY KEY (guild_id, level)\n    );\n    CREATE TABLE recap_events (\n        id         INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id   INTEGER NOT NULL,\n        name       TEXT    NOT NULL,\n        status     TEXT    NOT NULL DEFAULT 'open',\n        started_at REAL    NOT NULL,\n        closed_at  REAL\n    );\n    CREATE UNIQUE INDEX recap_one_open ON recap_events (guild_id) WHERE status = 'open';\n    CREATE TABLE recap_event_stats (\n        event_id INTEGER NOT NULL REFERENCES recap_events(id) ON DELETE CASCADE,\n        guild_id INTEGER NOT NULL,\n        category TEXT    NOT NULL,\n        user_id  INTEGER NOT NULL,\n        amount   INTEGER NOT NULL DEFAULT 0,\n        PRIMARY KEY (event_id, category, user_id)\n    );\n    CREATE TABLE recap_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    ",
];
export const DEFAULT_LEVELS = [
  [1, "Initiate", 0],
  [2, "Herald", 50],
  [3, "Warden", 150],
  [4, "Sovereign", 400],
];
export const DEFAULT_TEXTS = {
  maps_title: "Maps",
  maps_empty: "No maps have been published yet.",
  map_not_found: "That map doesn't exist.",
  map_hidden: "That map is not published.",
  map_saved: "Map `{name}` saved.",
  map_deleted: "Map `{name}` deleted.",
  map_published: "Map `{name}` is now {state}.",
  state_published: "published",
  state_hidden: "hidden",
  bad_image: "Images must be PNG, JPG, GIF or WEBP, under 8 MB.",
  bad_video: "Video links must start with https://",
  too_many_maps: "At most {max} maps are supported.",
  level_line: "**{name}** (level {level}) - {points} points. {next}",
  level_max: "Highest level reached.",
  level_next: "Next: {next_name} at {next_points} points.",
  level_up: "{user} reached **{name}** (level {level})!",
  event_started:
    "Event **{name}** is open. Points, wins, registrations, trades and milestones are now counted.",
  event_already_open:
    "An event is already open. Close it first with `/admin → Recaps → Stop event`.",
  event_none: "No event is open.",
  event_closed: "Event closed.",
  card_title: "Event recap: {name}",
  card_empty: "Nothing was recorded during this event.",
  card_line_points: "Top gainers: {value}",
  card_line_wins: "Wins: {value}",
  card_line_regs: "New registrations: {value}",
  card_line_trades: "Trades completed: {value}",
  card_line_wars: "Public wars declared: {value}",
  card_line_milestones: "Milestones reached: {value}",
  card_footer: "Private wars and surprise milestones are not included.",
  not_admin: "Only server admins can do that.",
  unknown_text: "Unknown key. Use `/admin → Recaps → List wording keys` to list keys.",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  levels_title: "TCR levels",
  level_row: "Level {level} - {name}: {threshold} points",
  level_set: "Level {level} now starts at {points} points.",
  bad_level: "Levels must be whole numbers; points must be 0 or more.",
  no_name: "Name the event.",
};
export class Recap extends commands.GroupCog {
  static commandGroup = {
    name: "recap",
    description: "Maps, TCR levels and event recaps",
  };
  static slashCommands = [
    { name: "maps", description: "Published maps", method: "maps" },
    {
      name: "map",
      description: "One published map, with its image and video",
      method: "map_cmd",
      options: [
        {
          name: "name",
          type: "String",
          required: true,
          autocomplete: "map_ac",
        },
      ],
    },
    {
      name: "level",
      description: "A member's TCR level and progress",
      method: "level",
      options: [{ name: "member", type: "User", required: false }],
    },
    {
      name: "map_add",
      description: "Add a map (opens a form) (staff)",
      method: "map_add",
      permission: "staff",
      options: [{ name: "name", type: "String", required: true }],
    },
    {
      name: "map_edit",
      description: "Edit a map's name, text and video link (staff)",
      method: "map_edit",
      permission: "staff",
      options: [
        {
          name: "map_name",
          type: "String",
          required: true,
          autocomplete: "map_edit_ac",
        },
      ],
    },
    {
      name: "map_image",
      description: "Replace a map's image (staff)",
      method: "map_image",
      permission: "staff",
      options: [
        { name: "map_name", type: "String", required: true },
        { name: "image", type: "Attachment", required: true },
      ],
    },
    {
      name: "map_publish",
      description: "Publish or hide a map (staff)",
      method: "map_publish",
      permission: "staff",
      options: [
        { name: "map_name", type: "String", required: true },
        { name: "published", type: "Boolean", required: true },
      ],
    },
    {
      name: "map_delete",
      description: "Delete a map (staff)",
      method: "map_delete",
      permission: "staff",
      options: [{ name: "map_name", type: "String", required: true }],
    },
    {
      name: "event_start",
      description: "Open an event and start counting (staff)",
      method: "event_start",
      permission: "staff",
      options: [{ name: "name", type: "String", required: true }],
    },
    {
      name: "event_stop",
      description: "Close the open event and post its recap card (staff)",
      method: "event_stop",
      permission: "staff",
    },
    {
      name: "event_status",
      description: "Running totals for the open event (staff, private)",
      method: "event_status",
      permission: "staff",
    },
    {
      name: "levels",
      description: "Show the TCR level thresholds (admin)",
      method: "levels",
      permission: "admin",
    },
    {
      name: "levels_set",
      description: "Set the points needed for a TCR level (admin)",
      method: "levels_set",
      permission: "admin",
      options: [
        {
          name: "level",
          type: "Integer",
          required: true,
          min_value: 1,
          max_value: 20,
        },
        {
          name: "points",
          type: "Integer",
          required: true,
          min_value: 0,
          max_value: 10000000,
        },
      ],
    },
    {
      name: "text",
      description: "Edit a wording key (opens a form) (admin)",
      method: "text",
      permission: "admin",
      options: [{ name: "key", type: "String", required: true }],
    },
    {
      name: "texts",
      description: "List editable wording keys (admin)",
      method: "texts",
      permission: "admin",
    },
  ];
  constructor(bot) {
    super();
    this.bot = bot;
    this.db = bot.db;
  }
  /** Counting subscribers. Each one only does work while an event is open. */
  async cog_load() {
    for (const [name, handler] of [
      ["points_changed", this.on_points_changed],
      ["points_win_recorded", this.on_win],
      ["registration_approved", this.on_registration],
      ["trade_completed", this.on_trade],
      ["war_declared", this.on_war],
      ["progress_completed", this.on_milestone],
    ]) {
      this.bot.events.subscribe(name, handler, { owner: this });
    }
  }
  async cog_unload() {
    this.bot.events.unsubscribe_owner(this);
  }
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, RecapError))) {
      await notice(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, wording_key, values = {}) {
    const row = this.db.fetchone(
      "SELECT value FROM recap_texts WHERE guild_id = ? AND key = ?",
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
      throw new RecapError(await this.t(gid, "unknown_text"));
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO recap_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = await this.t(gid, "text_saved", { key });
    } else {
      this.db.execute(
        "DELETE FROM recap_texts WHERE guild_id = ? AND key = ?",
        [gid, key],
      );
      msg = await this.t(gid, "text_reset", { key });
    }
    await notice(interaction, msg);
  }
  async _ensure_levels(gid) {
    for (const [level, name, threshold] of iterable(DEFAULT_LEVELS)) {
      this.db.execute(
        "INSERT OR IGNORE INTO recap_levels (guild_id, level, name, threshold) VALUES (?, ?, ?, ?)",
        [gid, level, name, threshold],
      );
    }
  }
  async ladder(gid) {
    await this._ensure_levels(gid);
    return this.db.fetchall(
      "SELECT * FROM recap_levels WHERE guild_id = ? ORDER BY threshold, level",
      [gid],
    );
  }
  /** The highest level whose threshold the points reach, and the next rung (or None at the top). */
  async level_for(gid, points) {
    let current, nxt;
    const rungs = await this.ladder(gid);
    [current, nxt] = [rungs[0], null];
    for (const [i, rung] of enumerate(rungs)) {
      if (points >= rung["threshold"]) {
        current = rung;
        nxt = i + 1 < lengthOf(rungs) ? rungs[i + 1] : null;
      }
    }
    return [current, nxt];
  }
  /** Adds to the open event, if there is one. Silent when no event is running. */
  async _count(gid, category, user_id, amount) {
    if (!hasValue(user_id) || amount === 0) {
      return;
    }
    const event = this.db.fetchone(
      "SELECT id FROM recap_events WHERE guild_id = ? AND status = 'open'",
      [gid],
    );
    if (event === null) {
      return;
    }
    this.db.execute(
      "INSERT INTO recap_event_stats (event_id, guild_id, category, user_id, amount) VALUES (?, ?, ?, ?, ?) ON CONFLICT(event_id, category, user_id) DO UPDATE SET amount = amount + excluded.amount",
      [event["id"], gid, category, user_id, amount],
    );
  }
  async on_points_changed(event) {
    const delta = integer(getValue(event, "delta") || 0);
    const user_id = getValue(event, "user_id");
    const total = getValue(event, "total");
    if (delta > 0) {
      await this._count(event.guild_id, "points", user_id, delta);
    }
    if (total !== null && hasValue(user_id)) {
      await this._check_level(event.guild_id, user_id, integer(total), delta);
    }
  }
  /** Publish tcr_level_changed only when the change crosses a threshold. */
  async _check_level(gid, user_id, total, delta) {
    const [now] = await this.level_for(gid, total);
    const [before] = await this.level_for(gid, total - delta);
    if (now["level"] !== before["level"]) {
      await this.bot.events.publish("tcr_level_changed", gid, {
        user_id,
        level: now["level"],
        previous: before["level"],
      });
    }
  }
  async on_win(event) {
    await this._count(event.guild_id, "wins", getValue(event, "user_id"), 1);
  }
  async on_registration(event) {
    await this._count(
      event.guild_id,
      "registrations",
      getValue(event, "user_id"),
      1,
    );
  }
  async on_trade(event) {
    for (const user_id of [
      getValue(event, "proposer_id"),
      getValue(event, "recipient_id"),
    ]) {
      await this._count(event.guild_id, "trades", user_id, 1);
    }
  }
  async on_war(event) {
    if (getValue(event, "visibility") !== "public") {
      return;
    }
    for (const user_id of [
      getValue(event, "attacker"),
      getValue(event, "defender"),
    ]) {
      await this._count(event.guild_id, "wars", user_id, 1);
    }
  }
  async on_milestone(event) {
    if (getValue(event, "surprise") !== false) {
      return;
    }
    await this._count(
      event.guild_id,
      "milestones",
      getValue(event, "user_id"),
      1,
    );
  }
  async start_event(interaction, name) {
    const gid = interaction.guild_id || 0;
    name = slice(name.trim(), 0, 80);
    if (!hasValue(name)) {
      throw new RecapError(await this.t(gid, "no_name"));
    }
    if (
      hasValue(
        this.db.fetchone(
          "SELECT id FROM recap_events WHERE guild_id = ? AND status = 'open'",
          [gid],
        ),
      )
    ) {
      throw new RecapError(await this.t(gid, "event_already_open"));
    }
    this.db.execute(
      "INSERT INTO recap_events (guild_id, name, status, started_at) VALUES (?, ?, 'open', ?)",
      [gid, name, unixTime()],
    );
    await notice(interaction, await this.t(gid, "event_started", { name }));
  }
  async stop_event(interaction) {
    const gid = interaction.guild_id || 0;
    const event = this.db.fetchone(
      "SELECT * FROM recap_events WHERE guild_id = ? AND status = 'open'",
      [gid],
    );
    if (event === null) {
      throw new RecapError(await this.t(gid, "event_none"));
    }
    this.db.execute(
      "UPDATE recap_events SET status = 'closed', closed_at = ? WHERE id = ?",
      [unixTime(), event["id"]],
    );
    const view = await this.card_view(interaction.guild, event);
    if (hasValue(isInstance(interaction.channel, discord.abc.Messageable))) {
      await interaction.channel.send({ view });
    }
    await notice(interaction, await this.t(gid, "event_closed"));
    await this.bot.events.publish("recap_event_closed", gid, {
      event_id: event["id"],
      event_name: event["name"],
    });
  }
  async _top(gid, event_id, category, n = 3) {
    const rows = this.db.fetchall(
      "SELECT user_id, amount FROM recap_event_stats WHERE event_id = ? AND category = ? ORDER BY amount DESC, user_id ASC LIMIT ?",
      [event_id, category, n],
    );
    return hasValue(rows)
      ? [
          ...iterable(
            [...iterable(rows)].map(
              (r) => `<@${asText(r["user_id"])}> (${asText(r["amount"])})`,
            ),
          ),
        ].join(", ")
      : "-";
  }
  async _total(gid, event_id, category) {
    return this.db.fetchval(
      "SELECT COALESCE(SUM(amount), 0) FROM recap_event_stats WHERE event_id = ? AND category = ?",
      [event_id, category],
      0,
    );
  }
  /** The public stats card. Only counts that are public by construction are included here. */
  async card_view(guild, event) {
    let eid, gid;
    [gid, eid] = [guild.id, event["id"]];
    const children = [
      theme.text(
        `## ${asText(await this.t(gid, "card_title", { name: event["name"] }))}`,
      ),
    ];
    const totals = await (async () => {
      const _results3 = {};
      for (const c of [
        "points",
        "wins",
        "registrations",
        "trades",
        "wars",
        "milestones",
      ]) {
        Object.defineProperty(_results3, c, {
          value: await this._total(gid, eid, c),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return _results3;
    })();
    if (!hasValue([...iterable(Object.values(totals))].some(hasValue))) {
      children.push(theme.text(await this.t(gid, "card_empty")));
    } else {
      children.push(
        theme.text(
          [
            ...iterable([
              await this.t(gid, "card_line_points", {
                value: await this._top(gid, eid, "points"),
              }),
              await this.t(gid, "card_line_wins", { value: totals["wins"] }),
              await this.t(gid, "card_line_regs", {
                value: totals["registrations"],
              }),
              await this.t(gid, "card_line_trades", {
                value: totals["trades"],
              }),
              await this.t(gid, "card_line_wars", { value: totals["wars"] }),
              await this.t(gid, "card_line_milestones", {
                value: totals["milestones"],
              }),
            ]),
          ].join("\n"),
        ),
      );
    }
    children.push(theme.text(await this.t(gid, "card_footer")));
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  async map_row(gid, name) {
    const row = this.db.fetchone(
      "SELECT * FROM recap_maps WHERE guild_id = ? AND name = ? COLLATE NOCASE",
      [gid, name.trim()],
    );
    if (row === null) {
      throw new RecapError(await this.t(gid, "map_not_found"));
    }
    return row;
  }
  _valid_video(url) {
    url = (url || "").trim();
    if (!hasValue(url)) {
      return null;
    }
    if (!hasValue(matchStart(VIDEO_RE, url))) {
      throw new RecapError("Video links must start with https://");
    }
    return url;
  }
  async save_map(interaction, map_id, name, desc, video) {
    let count;
    const gid = interaction.guild_id || 0;
    name = slice(name.trim(), 0, 80);
    if (!hasValue(name)) {
      throw new RecapError(await this.t(gid, "no_name"));
    }
    const video_url = this._valid_video(video);
    if (map_id === null) {
      count = this.db.fetchval(
        "SELECT COUNT(*) FROM recap_maps WHERE guild_id = ?",
        [gid],
        0,
      );
      if (count >= MAX_MAPS) {
        throw new RecapError(
          await this.t(gid, "too_many_maps", { max: MAX_MAPS }),
        );
      }
      this.db.execute(
        "INSERT INTO recap_maps (guild_id, name, description, video_url, published, position) VALUES (?, ?, ?, ?, 1, ?)",
        [gid, name, slice(desc.trim(), 0, 600), video_url, count],
      );
    } else {
      this.db.execute(
        "UPDATE recap_maps SET name = ?, description = ?, video_url = ? WHERE id = ? AND guild_id = ?",
        [name, slice(desc.trim(), 0, 600), video_url, map_id, gid],
      );
    }
    await notice(interaction, await this.t(gid, "map_saved", { name }));
  }
  async set_image(interaction, name, attachment) {
    const gid = interaction.guild_id || 0;
    const row = await this.map_row(gid, name);
    if (
      attachment.size > MAX_IMAGE_BYTES ||
      !hasValue(
        IMAGE_EXTS.some((part) =>
          attachment.filename.toLowerCase().endsWith(part),
        ),
      )
    ) {
      throw new RecapError(await this.t(gid, "bad_image"));
    }
    this.db.execute(
      "UPDATE recap_maps SET image_url = ? WHERE id = ? AND guild_id = ?",
      [attachment.url, row["id"], gid],
    );
    await notice(
      interaction,
      await this.t(gid, "map_saved", { name: row["name"] }),
    );
  }
  async set_published(interaction, name, on) {
    const gid = interaction.guild_id || 0;
    const row = await this.map_row(gid, name);
    this.db.execute(
      "UPDATE recap_maps SET published = ? WHERE id = ? AND guild_id = ?",
      [integer(on), row["id"], gid],
    );
    const state = await this.t(
      gid,
      hasValue(on) ? "state_published" : "state_hidden",
    );
    await notice(
      interaction,
      await this.t(gid, "map_published", { name: row["name"], state }),
    );
  }
  async delete_map(interaction, name) {
    const gid = interaction.guild_id || 0;
    const row = await this.map_row(gid, name);
    this.db.execute("DELETE FROM recap_maps WHERE id = ? AND guild_id = ?", [
      row["id"],
      gid,
    ]);
    await notice(
      interaction,
      await this.t(gid, "map_deleted", { name: row["name"] }),
    );
  }
  /** Image as a banner, description, and video link as text. Video is a link, not an embed. */
  map_view(row) {
    const children = [];
    if (hasValue(row["image_url"])) {
      children.push(theme.banner(row["image_url"], row["name"]));
    }
    children.push(theme.text(`## ${asText(row["name"])}`));
    if (hasValue(row["description"])) {
      children.push(theme.text(row["description"]));
    }
    if (hasValue(row["video_url"])) {
      children.push(theme.text(`Video: ${asText(row["video_url"])}`));
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  async maps(interaction) {
    const gid = interaction.guild_id || 0;
    const rows = this.db.fetchall(
      "SELECT * FROM recap_maps WHERE guild_id = ? AND published = 1 ORDER BY position, id",
      [gid],
    );
    if (!hasValue(rows)) {
      return await notice(interaction, await this.t(gid, "maps_empty"));
    }
    const lines = [...iterable(rows)].map(
      (r) => `**${asText(r["name"])}** - ${asText(r["description"] || "-")}`,
    );
    await notice(
      interaction,
      `**${asText(await this.t(gid, "maps_title"))}**
` + [...iterable(lines)].join("\n"),
    );
  }
  async map_cmd(interaction, name) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this.map_row(gid, name);
      if (!hasValue(row["published"])) {
        throw new RecapError(await this.t(gid, "map_hidden"));
      }
      await interaction.response.send_message({
        view: this.map_view(row),
        ephemeral: false,
      });
    };
    await guarded(interaction, run);
  }
  async map_ac(interaction, current) {
    const rows = this.db.fetchall(
      "SELECT name FROM recap_maps WHERE guild_id = ? AND published = 1 ORDER BY name LIMIT 25",
      [interaction.guild_id || 0],
    );
    return [...iterable(rows)]
      .filter((r) => contains(r["name"].toLowerCase(), current.toLowerCase()))
      .map(
        (r) => new app_commands.Choice({ name: r["name"], value: r["name"] }),
      );
  }
  async level(interaction, member = null) {
    const run = async () => {
      let current, nxt, nxt_text;
      const gid = interaction.guild_id || 0;
      const owner = hasValue(member) ? member : interaction.user;
      const points = this.db.fetchval(
        "SELECT points FROM points_totals WHERE guild_id = ? AND user_id = ?",
        [gid, owner.id],
        0,
      );
      [current, nxt] = await this.level_for(gid, points);
      if (nxt === null) {
        nxt_text = await this.t(gid, "level_max");
      } else {
        nxt_text = await this.t(gid, "level_next", {
          next_name: nxt["name"],
          next_points: nxt["threshold"],
        });
      }
      const body = await this.t(gid, "level_line", {
        name: current["name"],
        level: current["level"],
        points,
        next: nxt_text,
      });
      await notice(
        interaction,
        `**${asText(owner.display_name)}**
${asText(body)}`,
      );
    };
    await guarded(interaction, run);
  }
  async map_add(interaction, name) {
    await interaction.response.send_modal(new MapModal(this, null, name));
  }
  async map_edit(interaction, map_name) {
    const run = async () => {
      const row = await this.map_row(interaction.guild_id || 0, map_name);
      await interaction.response.send_modal(new MapModal(this, row));
    };
    await guarded(interaction, run);
  }
  async map_edit_ac(interaction, current) {
    const rows = this.db.fetchall(
      "SELECT name FROM recap_maps WHERE guild_id = ? ORDER BY name LIMIT 25",
      [interaction.guild_id || 0],
    );
    return [...iterable(rows)]
      .filter((r) => contains(r["name"].toLowerCase(), current.toLowerCase()))
      .map(
        (r) => new app_commands.Choice({ name: r["name"], value: r["name"] }),
      );
  }
  async map_image(interaction, map_name, image) {
    await guarded(interaction, () =>
      this.set_image(interaction, map_name, image),
    );
  }
  async map_publish(interaction, map_name, published) {
    await guarded(interaction, () =>
      this.set_published(interaction, map_name, published),
    );
  }
  async map_delete(interaction, map_name) {
    await guarded(interaction, () => this.delete_map(interaction, map_name));
  }
  async event_start(interaction, name) {
    await guarded(interaction, () => this.start_event(interaction, name));
  }
  async event_stop(interaction) {
    await guarded(interaction, () => this.stop_event(interaction));
  }
  async event_status(interaction) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const event = this.db.fetchone(
        "SELECT * FROM recap_events WHERE guild_id = ? AND status = 'open'",
        [gid],
      );
      if (event === null) {
        throw new RecapError(await this.t(gid, "event_none"));
      }
      const lines = await (async () => {
        const _results7 = [];
        for (const c of [
          "points",
          "wins",
          "registrations",
          "trades",
          "wars",
          "milestones",
        ]) {
          _results7.push(
            `${asText(c)}: ${asText(await this._total(gid, event["id"], c))}`,
          );
        }
        return _results7;
      })();
      await notice(
        interaction,
        `**${asText(event["name"])}**
` + [...iterable(lines)].join("\n"),
      );
    };
    await guarded(interaction, run);
  }
  async levels(interaction) {
    const gid = interaction.guild_id || 0;
    const rungs = await this.ladder(gid);
    const lines = await (async () => {
      const _results8 = [];
      for (const r of iterable(rungs)) {
        _results8.push(
          await this.t(gid, "level_row", {
            level: r["level"],
            name: r["name"],
            threshold: r["threshold"],
          }),
        );
      }
      return _results8;
    })();
    await notice(
      interaction,
      `**${asText(await this.t(gid, "levels_title"))}**
` + [...iterable(lines)].join("\n"),
    );
  }
  async levels_set(interaction, level, points) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (!await is_staff(this.db, interaction.user)) {
        throw new RecapError(await this.t(gid, "not_admin"));
      }
      await this._ensure_levels(gid);
      this.db.execute(
        "UPDATE recap_levels SET threshold = ? WHERE guild_id = ? AND level = ?",
        [points, gid, level],
      );
      await notice(
        interaction,
        await this.t(gid, "level_set", { level, points }),
      );
    };
    await guarded(interaction, run);
  }
  async text(interaction, key) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (!await is_staff(this.db, interaction.user)) {
        throw new RecapError(await this.t(gid, "not_admin"));
      }
      const k = key.trim().toLowerCase();
      if (!contains(DEFAULT_TEXTS, k)) {
        throw new RecapError(await this.t(gid, "unknown_text"));
      }
      await interaction.response.send_modal(
        new TextModal(this, k, await this.t(gid, k)),
      );
    };
    await guarded(interaction, run);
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
  await bot.add_cog(new Recap(bot));
}
