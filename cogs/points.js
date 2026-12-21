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
  formatValue,
  getLogger,
  getValue,
  hasValue,
  integer,
  isInstance,
  iterable,
  now as unixTime,
  slice,
} from "../runtime/values.js";
import {
  PointsError,
  SettingsModal,
  TextModal,
  guarded,
  notice,
} from "../ui/points_ui.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { is_staff } from "../core/perms.js";
import { ui } from "../runtime/discord.js";

/**
 * Points and leaderboard. Points are awarded by staff; wins are recorded by staff and award points.
 *
 * COMMANDS (group /points)
 *   Players : board            - the leaderboard (public tie-break order: points, then wins, then name)
 *             me               - your totals and recent log (private)
 *   Staff   : award <member> <amount> [reason]   - add or remove points (negative allowed)
 *             win <member> [reason]               - record a win; awards the configured win points
 *             log <member>                        - recent point changes for a member (private)
 *             post [channel]                      - post the leaderboard as a public card
 *   Admin   : settings                            - points per win and leaderboard size (form)
 *             text <key>, texts                   - edit wording (empty = default)
 *
 * EVENTS PUBLISHED
 *   points_changed(user_id, delta, total, source, reason)   - on every change, including wins
 *   points_win_recorded(user_id, wins)                      - on each recorded win
 * EVENTS CONSUMED
 *   none
 *
 * TIMERS: none.
 *
 * TABLES (namespace "points")
 *   points_settings   (per guild: win_points, board_size, channel_id)
 *   points_totals     (per member: points, wins, losses)
 *   points_log        (append-only history: delta, reason, source, actor)
 *   points_texts      (per guild wording overrides)
 *
 * Limits: points are integers between -1,000,000 and 1,000,000 per entry; leaderboard shows up to 25.
 * A log row is never edited or deleted, so the totals can be checked against it.
 */

export const log = getLogger("tcr.points");
export const NAMESPACE = "points";
export const MAX_ENTRY = 1000000;
export const MAX_REASON = 200;
export const DEFAULT_WIN_POINTS = 10;
export const DEFAULT_BOARD_SIZE = 10;
export const MIGRATIONS = [
  "\n    CREATE TABLE points_settings (\n        guild_id   INTEGER PRIMARY KEY,\n        win_points INTEGER NOT NULL DEFAULT 10,\n        board_size INTEGER NOT NULL DEFAULT 10,\n        channel_id INTEGER\n    );\n    CREATE TABLE points_totals (\n        guild_id INTEGER NOT NULL,\n        user_id  INTEGER NOT NULL,\n        points   INTEGER NOT NULL DEFAULT 0,\n        wins     INTEGER NOT NULL DEFAULT 0,\n        losses   INTEGER NOT NULL DEFAULT 0,\n        PRIMARY KEY (guild_id, user_id)\n    );\n    CREATE INDEX points_totals_rank ON points_totals (guild_id, points DESC, wins DESC);\n    CREATE TABLE points_log (\n        id         INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id   INTEGER NOT NULL,\n        user_id    INTEGER NOT NULL,\n        delta      INTEGER NOT NULL,\n        total      INTEGER NOT NULL,\n        source     TEXT    NOT NULL,\n        reason     TEXT    NOT NULL DEFAULT '',\n        actor_id   INTEGER,\n        created_at REAL    NOT NULL\n    );\n    CREATE INDEX points_log_user ON points_log (guild_id, user_id, created_at);\n    CREATE TABLE points_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    ",
];
export const DEFAULT_TEXTS = {
  board_title: "Leaderboard",
  board_empty: "No points have been awarded yet.",
  board_line: "**{rank}.** {name} - {points} pts ({wins} wins)",
  me_title: "Your points",
  me_summary: "**{points}** points, **{wins}** wins, **{losses}** losses",
  me_log_empty: "No history yet.",
  awarded: "{user}: {delta:+} points (now {total}). {reason}",
  win_recorded:
    "Win recorded for {user}: +{delta} points (now {total}, {wins} wins).",
  not_admin: "Only server admins can change that.",
  bad_amount: "Enter a whole number between -{max} and {max}.",
  bad_settings: "Win points must be 0-1000 and leaderboard size 3-25.",
  settings_saved: "Points settings saved.",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  unknown_text: "Unknown key. Use `/admin → Points → List wording keys` to list keys.",
  posted_msg: "Posted: {url}",
  no_channel:
    "Choose a leaderboard channel when running `/admin → Points → Post`.",
  reason_long: "Reasons are limited to {max} characters.",
};
export class Points extends commands.GroupCog {
  static commandGroup = {
    name: "points",
    description: "Points and the leaderboard",
  };
  static slashCommands = [
    { name: "board", description: "The points leaderboard", method: "board" },
    {
      name: "me",
      description: "Your points and wins (only you see this)",
      method: "me",
    },
    {
      name: "award",
      description: "Add or remove points for a member (staff)",
      method: "award",
      permission: "staff",
      options: [
        {
          name: "member",
          type: "User",
          required: true,
          description: "Who gets the points",
        },
        {
          name: "amount",
          type: "Integer",
          required: true,
          description: "Points (negative removes)",
        },
        { name: "reason", type: "String", required: false, description: "Why" },
      ],
    },
    {
      name: "win",
      description: "Record a win for a member and award the win points (staff)",
      method: "win",
      permission: "staff",
      options: [
        { name: "member", type: "User", required: true },
        { name: "reason", type: "String", required: false },
      ],
    },
    {
      name: "log",
      description: "Recent point changes for a member (staff)",
      method: "log_cmd",
      permission: "staff",
      options: [{ name: "member", type: "User", required: true }],
    },
    {
      name: "post",
      description: "Post the leaderboard in a channel (staff)",
      method: "post",
      permission: "staff",
      options: [{ name: "channel", type: "Channel", required: false }],
    },
    {
      name: "settings",
      description: "Points per win and leaderboard size (admin)",
      method: "settings_cmd",
      permission: "admin",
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
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, PointsError))) {
      await notice(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, wording_key, values = {}) {
    const row = this.db.fetchone(
      "SELECT value FROM points_texts WHERE guild_id = ? AND key = ?",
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
      throw new PointsError(await this.t(gid, "unknown_text"));
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO points_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = await this.t(gid, "text_saved", { key });
    } else {
      this.db.execute(
        "DELETE FROM points_texts WHERE guild_id = ? AND key = ?",
        [gid, key],
      );
      msg = await this.t(gid, "text_reset", { key });
    }
    await notice(interaction, msg);
  }
  async settings(gid) {
    this.db.execute(
      "INSERT OR IGNORE INTO points_settings (guild_id) VALUES (?)",
      [gid],
    );
    return this.db.fetchone(
      "SELECT * FROM points_settings WHERE guild_id = ?",
      [gid],
    );
  }
  async save_settings(interaction, win_raw, size_raw) {
    let size, win;
    const gid = interaction.guild_id || 0;
    try {
      [win, size] = [integer(win_raw.trim()), integer(size_raw.trim())];
    } catch (error) {
      if (isInstance(error, ValueError)) {
        throw new PointsError(await this.t(gid, "bad_settings"));
      } else {
        throw error;
      }
    }
    if (!(0 <= win && win <= 1000 && 3 <= size && size <= 25)) {
      throw new PointsError(await this.t(gid, "bad_settings"));
    }
    await this.settings(gid);
    this.db.execute(
      "UPDATE points_settings SET win_points = ?, board_size = ? WHERE guild_id = ?",
      [win, size, gid],
    );
    await notice(interaction, await this.t(gid, "settings_saved"));
  }
  async total(gid, user_id) {
    const row = this.db.fetchone(
      "SELECT * FROM points_totals WHERE guild_id = ? AND user_id = ?",
      [gid, user_id],
    );
    return hasValue(row) ? row : { points: 0, wins: 0, losses: 0 };
  }
  /** Apply a change atomically with its log row, then publish points_changed. Returns the new total. */
  async change(
    guild,
    user_id,
    delta,
    { source, reason, actor_id, wins_delta = 0 } = {},
  ) {
    const gid = guild.id;
    if (Math.abs(delta) > MAX_ENTRY) {
      throw new PointsError(
        `Points changes are limited to ${formatValue(MAX_ENTRY, `,`, "")}.`,
      );
    }
    reason = slice(reason.trim(), 0, MAX_REASON);
    const { points: new_total, wins } = this.db.transaction(() => {
      const totals = this.db.fetchone(
        "INSERT INTO points_totals (guild_id, user_id, points, wins, losses) VALUES (?, ?, ?, ?, 0) " +
          "ON CONFLICT(guild_id, user_id) DO UPDATE SET points = points + excluded.points, " +
          "wins = wins + excluded.wins RETURNING points, wins",
        [gid, user_id, delta, Math.max(wins_delta, 0)],
      );
      this.db.execute(
        "INSERT INTO points_log (guild_id, user_id, delta, total, source, reason, actor_id, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          gid,
          user_id,
          delta,
          totals.points,
          source,
          reason,
          actor_id,
          unixTime(),
        ],
      );
      return totals;
    });
    await this.bot.events.publish("points_changed", gid, {
      user_id,
      delta,
      total: new_total,
      source,
      reason,
    });
    if (wins_delta > 0) {
      await this.bot.events.publish("points_win_recorded", gid, {
        user_id,
        wins,
      });
    }
    return new_total;
  }
  /** Ranking: points, then wins, then user id (stable). Only members with points or wins appear. */
  async board_rows(gid, size) {
    return this.db.fetchall(
      "SELECT * FROM points_totals WHERE guild_id = ? AND (points != 0 OR wins != 0) ORDER BY points DESC, wins DESC, user_id ASC LIMIT ?",
      [gid, size],
    );
  }
  async board_view(guild) {
    let lines;
    const gid = guild.id;
    const cfg = await this.settings(gid);
    const rows = await this.board_rows(gid, cfg["board_size"]);
    const children = [
      theme.text(`## ${asText(await this.t(gid, "board_title"))}`),
    ];
    if (!hasValue(rows)) {
      children.push(theme.text(await this.t(gid, "board_empty")));
    } else {
      lines = [];
      for (const [rank, r] of enumerate(rows, 1)) {
        lines.push(
          await this.t(gid, "board_line", {
            rank,
            name: `<@${asText(r["user_id"])}>`,
            points: r["points"],
            wins: r["wins"],
          }),
        );
      }
      children.push(theme.text([...iterable(lines)].join("\n")));
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  async board(interaction) {
    await interaction.response.send_message({
      view: await this.board_view(interaction.guild),
      ephemeral: false,
    });
  }
  async me(interaction) {
    let body;
    const gid = interaction.guild_id || 0;
    const t_row = await this.total(gid, interaction.user.id);
    const logs = this.db.fetchall(
      "SELECT * FROM points_log WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 10",
      [gid, interaction.user.id],
    );
    const history = [
      ...iterable(
        [...iterable(logs)].map(
          (r) =>
            `<t:${asText(integer(r["created_at"]))}:d> ${formatValue(r["delta"], `+`, "")} (${asText(hasValue(r["reason"]) ? r["reason"] : r["source"])})`,
        ),
      ),
    ].join("\n");
    body = await this.t(gid, "me_summary", {
      points: t_row["points"],
      wins: t_row["wins"],
      losses: t_row["losses"],
    });
    body +=
      "\n" + (hasValue(history) ? history : await this.t(gid, "me_log_empty"));
    await notice(
      interaction,
      `**${asText(await this.t(gid, "me_title"))}**
${asText(body)}`,
    );
  }
  async award(interaction, member, amount, reason = null) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (Math.abs(amount) > MAX_ENTRY) {
        throw new PointsError(
          await this.t(gid, "bad_amount", {
            max: `${formatValue(MAX_ENTRY, `,`, "")}`,
          }),
        );
      }
      if (hasValue(reason) && lengthOf(reason) > MAX_REASON) {
        throw new PointsError(
          await this.t(gid, "reason_long", { max: MAX_REASON }),
        );
      }
      const total = await this.change(interaction.guild, member.id, amount, {
        source: "award",
        reason: reason || "",
        actor_id: interaction.user.id,
      });
      await notice(
        interaction,
        await this.t(gid, "awarded", {
          user: member.mention,
          delta: amount,
          total,
          reason: reason || "",
        }),
      );
    };
    await guarded(interaction, run);
  }
  async win(interaction, member, reason = null) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const cfg = await this.settings(gid);
      const pts = cfg["win_points"];
      const total = await this.change(interaction.guild, member.id, pts, {
        source: "win",
        reason: reason || "Win",
        actor_id: interaction.user.id,
        wins_delta: 1,
      });
      const wins = (await this.total(gid, member.id))["wins"];
      await notice(
        interaction,
        await this.t(gid, "win_recorded", {
          user: member.mention,
          delta: pts,
          total,
          wins,
        }),
      );
    };
    await guarded(interaction, run);
  }
  async log_cmd(interaction, member) {
    const gid = interaction.guild_id || 0;
    const rows = this.db.fetchall(
      "SELECT * FROM points_log WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 20",
      [gid, member.id],
    );
    const lines = [...iterable(rows)].map(
      (r) =>
        `<t:${asText(integer(r["created_at"]))}:d> ${formatValue(r["delta"], `+`, "")} -> ${asText(r["total"])} (${asText(r["source"])}${asText(hasValue(r["actor_id"]) ? ", by <@" + asText(r["actor_id"]) + ">" : "")}) ${asText(r["reason"])}`,
    );
    await notice(
      interaction,
      await (async (value) =>
        hasValue(value) ? value : await this.t(gid, "me_log_empty"))(
        [...iterable(lines)].join("\n"),
      ),
    );
  }
  async post(interaction, channel = null) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const target = hasValue(channel) ? channel : interaction.channel;
      if (!hasValue(isInstance(target, discord.abc.Messageable))) {
        throw new PointsError("I can't post in this channel.");
      }
      await interaction.response.defer({ ephemeral: true });
      const msg = await target.send({
        view: await this.board_view(interaction.guild),
      });
      await interaction.followup.send(
        await this.t(gid, "posted_msg", { url: msg.jump_url }),
        { ephemeral: true },
      );
    };
    await guarded(interaction, run);
  }
  async settings_cmd(interaction) {
    const run = async () => {
      if (!await is_staff(this.db, interaction.user)) {
        throw new PointsError(
          await this.t(interaction.guild_id || 0, "not_admin"),
        );
      }
      const cfg = await this.settings(interaction.guild_id || 0);
      await interaction.response.send_modal(
        new SettingsModal(this, cfg["win_points"], cfg["board_size"]),
      );
    };
    await guarded(interaction, run);
  }
  async text(interaction, key) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (!await is_staff(this.db, interaction.user)) {
        throw new PointsError(await this.t(gid, "not_admin"));
      }
      const k = key.trim().toLowerCase();
      if (!contains(DEFAULT_TEXTS, k)) {
        throw new PointsError(await this.t(gid, "unknown_text"));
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
  await bot.add_cog(new Points(bot));
}
