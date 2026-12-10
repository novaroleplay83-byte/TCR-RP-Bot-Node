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
  repeatOrMultiply,
  splitLimited,
} from "../runtime/values.js";
import {
  TextModal,
  TradeButton,
  TradeError,
  guarded,
  notice,
  row,
  OfferModal,
} from "../ui/trades_ui.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { is_admin, is_staff } from "../core/perms.js";
import { ui } from "../runtime/discord.js";

/**
 * Trades: player-to-player item trades with both-sides acceptance, expiry and staff oversight.
 *
 * FLOW
 *   1. Proposer runs /rp → Trades → Offer <member> (modal: what you give, what you want, note).
 *   2. The bot posts the offer in the trade channel with Accept / Decline / Cancel buttons.
 *   3. Only the RECIPIENT can accept or decline. Only the PROPOSER can cancel while it's open.
 *   4. On accept the offer is "accepted" and waits for staff confirmation when the trade is
 *      over the large-trade threshold; otherwise it completes immediately.
 *   5. Staff review large trades with /admin → Trades → Review. Completed trades publish trade_completed.
 *   6. An offer that is not accepted within the expiry window is closed by a scheduler timer.
 *
 * COMMANDS (group /trade)
 *   Players : offer <member>        - open the offer form
 *             mine                  - your open offers and recent trades (private)
 *             cancel <offer>        - cancel your open offer
 *   Staff   : review                - list large trades waiting for confirmation (private)
 *             confirm <offer>       - complete an accepted large trade
 *             reject <offer> [reason] - refuse an accepted large trade
 *             setup [channel] [expiry_hours] [large_trade_threshold]   (admin)
 *             text <key>, texts     - edit wording (admin)
 *
 * EVENTS PUBLISHED
 *   trade_proposed(offer_id, proposer_id, recipient_id)
 *   trade_completed(offer_id, proposer_id, recipient_id, gives, wants)
 *   trade_cancelled(offer_id, by_user_id, reason)     - cancelled, declined, expired or rejected
 * EVENTS CONSUMED
 *   none (trades never react to other features)
 *
 * TIMERS (owner "trades")
 *   "expire" - closes an offer that nobody accepted in time.
 *
 * PERSISTENT UI
 *   TradeButton (tcr:trade:<a|d|c>:<id>) on offer messages. Survives restarts.
 *
 * TABLES (namespace "trades")
 *   trades_settings, trades_texts, trades_offers
 *
 * SAFETY
 *   * Items are free text (the server economy lives elsewhere); the bot records agreements, it does not move items.
 *   * A member can have at most 3 open offers; a pair can't have two open offers at once.
 *   * Decisions are checked on every click, so a stale button can't act twice.
 */

export const log = getLogger("tcr.trades");
export const NAMESPACE = "trades";
export const EXPIRE_KIND = "expire";
export const MAX_OPEN_PER_USER = 3;
export const DEFAULT_EXPIRY_HOURS = 48;
export const DEFAULT_LARGE_THRESHOLD = 5;
export const MAX_TEXT = 800;
export const MIGRATIONS = [
  "\n    CREATE TABLE trades_settings (\n        guild_id        INTEGER PRIMARY KEY,\n        channel_id      INTEGER,\n        expiry_hours    INTEGER NOT NULL DEFAULT 48,\n        large_threshold INTEGER NOT NULL DEFAULT 5\n    );\n    CREATE TABLE trades_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    CREATE TABLE trades_offers (\n        id             INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id       INTEGER NOT NULL,\n        proposer_id    INTEGER NOT NULL,\n        recipient_id   INTEGER NOT NULL,\n        status         TEXT    NOT NULL DEFAULT 'open',\n        gives          TEXT    NOT NULL,\n        wants          TEXT    NOT NULL,\n        note           TEXT    NOT NULL DEFAULT '',\n        large          INTEGER NOT NULL DEFAULT 0,\n        channel_id     INTEGER,\n        message_id     INTEGER,\n        timer_id       INTEGER,\n        created_at     REAL    NOT NULL,\n        decided_at     REAL,\n        decided_by     INTEGER,\n        reason         TEXT\n    );\n    CREATE INDEX trades_offers_user ON trades_offers (guild_id, proposer_id, status);\n    CREATE INDEX trades_offers_status ON trades_offers (guild_id, status);\n    ",
];
export const DEFAULT_TEXTS = {
  not_staff: "Only admins and Neutral Admins can do that.",
  btn_accept: "Accept",
  btn_decline: "Decline",
  btn_cancel: "Cancel",
  offer_title: "Trade offer #{id}",
  offer_body:
    "{proposer} offers a trade to {recipient}.\n**Gives:** {gives}\n**Wants:** {wants}\n{note}",
  offer_accepted: "Accepted by {who}. {state}",
  offer_declined: "Declined by {who}.",
  offer_cancelled: "Cancelled by {who}.",
  offer_expired: "Expired: nobody accepted this offer in time.",
  offer_completed: "Trade complete. Both sides have agreed.",
  offer_waiting_staff: "Waiting for staff to confirm this large trade.",
  offer_rejected: "A staff member rejected this trade. Reason: {reason}",
  not_recipient:
    "Only the person you offered the trade to can accept or decline it.",
  not_proposer: "Only the person who made the offer can cancel it.",
  not_admin: "Only staff can do that.",
  not_open: "This offer is no longer open.",
  not_found: "That offer doesn't exist.",
  self_trade: "You can't trade with yourself.",
  too_many_open: "You already have {max} open offers. Cancel one first.",
  pair_open: "You already have an open offer with that member.",
  bad_side: "Write at least one item on each side, one per line.",
  too_long: "Each field is limited to {max} characters.",
  no_channel:
    "The trade channel isn't set. An admin must run `/admin → Trades → Setup`.",
  submitted: "Your offer was posted.",
  list_none: "Nothing to show.",
  setup_saved: "Trade settings saved.",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  unknown_text: "Unknown key. Use `/admin → Trades → List wording keys` to list keys.",
  large_note: "Large trade: staff confirmation required.",
  completed_public: "{proposer} and {recipient} completed a trade (#{id}).",
};
export class Trades extends commands.GroupCog {
  static commandGroup = {
    name: "trade",
    description: "Trade items with other members",
  };
  static slashCommands = [
    {
      name: "offer",
      description: "Offer a trade to another member",
      method: "offer_cmd",
      options: [
        {
          name: "member",
          type: "User",
          required: true,
          description: "Who you want to trade with",
        },
      ],
    },
    {
      name: "mine",
      description: "Your open offers and recent trades (only you see this)",
      method: "mine",
    },
    {
      name: "cancel",
      description: "Cancel your open offer",
      method: "cancel",
      options: [{ name: "offer_id", type: "Integer", required: true }],
    },
    {
      name: "review",
      description: "Large trades waiting for staff confirmation (staff)",
      method: "review",
      permission: "staff",
    },
    {
      name: "confirm",
      description: "Complete an accepted large trade (admin)",
      method: "confirm",
      permission: "staff",
      options: [{ name: "offer_id", type: "Integer", required: true }],
    },
    {
      name: "reject",
      description: "Refuse an accepted large trade (admin)",
      method: "reject",
      permission: "staff",
      options: [
        { name: "offer_id", type: "Integer", required: true },
        { name: "reason", type: "String", required: false },
      ],
    },
    {
      name: "setup",
      description:
        "Trade channel, expiry hours and large-trade threshold (admin)",
      method: "setup_cmd",
      permission: "staff",
      options: [
        { name: "channel", type: "Channel", required: false },
        {
          name: "expiry_hours",
          type: "Integer",
          required: false,
          min_value: 1,
          max_value: 720,
        },
        {
          name: "large_threshold",
          type: "Integer",
          required: false,
          min_value: 1,
          max_value: 50,
        },
      ],
    },
    {
      name: "text",
      description: "Edit a wording key (opens a form) (admin)",
      method: "text",
      permission: "staff",
      options: [{ name: "key", type: "String", required: true }],
    },
    {
      name: "texts",
      description: "List editable wording keys (admin)",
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
    this.bot.add_dynamic_items(TradeButton);
    this.bot.scheduler.register(NAMESPACE, EXPIRE_KIND, this.on_expire_timer);
  }
  async cog_unload() {
    this.bot.remove_dynamic_items(TradeButton);
    this.bot.scheduler.unregister_owner(NAMESPACE);
  }
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, TradeError))) {
      await notice(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, wording_key, values = {}) {
    const row_ = this.db.fetchone(
      "SELECT value FROM trades_texts WHERE guild_id = ? AND key = ?",
      [guild_id, wording_key],
    );
    const template = hasValue(row_)
      ? row_["value"]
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
      throw new TradeError(await this.t(gid, "unknown_text"));
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO trades_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = await this.t(gid, "text_saved", { key });
    } else {
      this.db.execute(
        "DELETE FROM trades_texts WHERE guild_id = ? AND key = ?",
        [gid, key],
      );
      msg = await this.t(gid, "text_reset", { key });
    }
    await notice(interaction, msg);
  }
  async settings(gid) {
    this.db.execute(
      "INSERT OR IGNORE INTO trades_settings (guild_id) VALUES (?)",
      [gid],
    );
    return this.db.fetchone(
      "SELECT * FROM trades_settings WHERE guild_id = ?",
      [gid],
    );
  }
  async offer(gid, offer_id) {
    const row_ = this.db.fetchone(
      "SELECT * FROM trades_offers WHERE id = ? AND guild_id = ?",
      [offer_id, gid],
    );
    if (row_ === null) {
      throw new TradeError(await this.t(gid, "not_found"));
    }
    return row_;
  }
  async _check_new_offer(gid, proposer_id, recipient_id) {
    if (proposer_id === recipient_id) {
      throw new TradeError(await this.t(gid, "self_trade"));
    }
    const open_for_user = this.db.fetchval(
      "SELECT COUNT(*) FROM trades_offers WHERE guild_id = ? AND proposer_id = ? AND status = 'open'",
      [gid, proposer_id],
      0,
    );
    if (open_for_user >= MAX_OPEN_PER_USER) {
      throw new TradeError(
        await this.t(gid, "too_many_open", { max: MAX_OPEN_PER_USER }),
      );
    }
    const pair = this.db.fetchval(
      "SELECT COUNT(*) FROM trades_offers WHERE guild_id = ? AND status = 'open' AND ( (proposer_id = ? AND recipient_id = ?) OR (proposer_id = ? AND recipient_id = ?))",
      [gid, proposer_id, recipient_id, recipient_id, proposer_id],
      0,
    );
    if (hasValue(pair)) {
      throw new TradeError(await this.t(gid, "pair_open"));
    }
  }
  _items(text) {
    return [
      ...iterable((text || "").split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)),
    ]
      .filter((line) => hasValue(line.trim()))
      .map((line) => line.trim());
  }
  async create_offer(interaction, recipient_id, gives, wants, note) {
    let give_items, msg, want_items;
    const gid = interaction.guild_id || 0;
    const proposer = interaction.user;
    [give_items, want_items] = [this._items(gives), this._items(wants)];
    if (!hasValue(give_items) || !hasValue(want_items)) {
      throw new TradeError(await this.t(gid, "bad_side"));
    }
    if (
      largest(lengthOf(gives), lengthOf(wants), lengthOf(note || "")) > MAX_TEXT
    ) {
      throw new TradeError(await this.t(gid, "too_long", { max: MAX_TEXT }));
    }
    await this._check_new_offer(gid, proposer.id, recipient_id);
    const cfg = await this.settings(gid);
    if (!hasValue(cfg["channel_id"])) {
      throw new TradeError(await this.t(gid, "no_channel"));
    }
    const large =
      lengthOf(give_items) >= cfg["large_threshold"] ||
      lengthOf(want_items) >= cfg["large_threshold"];
    const offer_id = this.db.execute(
      "INSERT INTO trades_offers (guild_id, proposer_id, recipient_id, status, gives, wants, note, large, created_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?)",
      [
        gid,
        proposer.id,
        recipient_id,
        [...iterable(give_items)].join("\n"),
        [...iterable(want_items)].join("\n"),
        (note || "").trim(),
        integer(large),
        unixTime(),
      ],
    );
    const until =
      unixTime() +
      repeatOrMultiply(
        hasValue(cfg["expiry_hours"])
          ? cfg["expiry_hours"]
          : DEFAULT_EXPIRY_HOURS,
        3600,
      );
    const timer_id = await this.bot.scheduler.schedule(
      gid,
      NAMESPACE,
      EXPIRE_KIND,
      { at: until, payload: { offer_id } },
    );
    const channel = interaction.guild.get_channel(cfg["channel_id"]);
    if (hasValue(isInstance(channel, discord.abc.Messageable))) {
      msg = await channel.send({
        view: await this._offer_view(interaction.guild, offer_id),
      });
      this.db.execute(
        "UPDATE trades_offers SET channel_id = ?, message_id = ?, timer_id = ? WHERE id = ?",
        [channel.id, msg.id, timer_id, offer_id],
      );
    }
    await this.bot.events.publish("trade_proposed", gid, {
      offer_id,
      proposer_id: proposer.id,
      recipient_id,
    });
    await notice(interaction, await this.t(gid, "submitted"));
  }
  /** Render an offer. Buttons appear only while it is open or accepted-and-waiting. */
  async _offer_view(guild, offer_id) {
    const gid = guild.id;
    const o = await this.offer(gid, offer_id);
    const children = [
      theme.text(
        `## ${asText(await this.t(gid, "offer_title", { id: offer_id }))}`,
      ),
      theme.text(
        await this.t(gid, "offer_body", {
          proposer: `<@${asText(o["proposer_id"])}>`,
          recipient: `<@${asText(o["recipient_id"])}>`,
          gives: o["gives"].replaceAll("\n", () => ", "),
          wants: o["wants"].replaceAll("\n", () => ", "),
          note: o["note"] || "",
        }),
      ),
    ];
    if (hasValue(o["large"])) {
      children.push(theme.text(await this.t(gid, "large_note")));
    }
    if (o["status"] === "open") {
      children.push(
        row(
          new TradeButton("a", offer_id, {
            label: await this.t(gid, "btn_accept"),
            emoji: "✅",
          }),
          new TradeButton("d", offer_id, {
            label: await this.t(gid, "btn_decline"),
            emoji: "❌",
          }),
          new TradeButton("c", offer_id, {
            label: await this.t(gid, "btn_cancel"),
            emoji: "🚫",
          }),
        ),
      );
    } else {
      children.push(
        theme.text(
          `**Status:** ${asText(o["status"].replace(/\b\p{L}/gu, (letter) => letter.toUpperCase()))}`,
        ),
      );
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  /** Compare-and-set: only one caller can move an offer out of `expected`. Returns the row or raises. */
  async _set_status(gid, offer_id, expected, new_, { by, reason = "" } = {}) {
    const cur = this.db.conn.execute(
      "UPDATE trades_offers SET status = ?, decided_at = ?, decided_by = ?, reason = ? WHERE id = ? AND guild_id = ? AND status = ?",
      [new_, unixTime(), by, reason || null, offer_id, gid, expected],
    );
    if (cur.rowcount === 0) {
      throw new TradeError(await this.t(gid, "not_open"));
    }
    return await this.offer(gid, offer_id);
  }
  async _refresh_message(guild, o) {
    if (
      guild === null ||
      !hasValue(o["message_id"]) ||
      !hasValue(o["channel_id"])
    ) {
      return;
    }
    const channel = guild.get_channel(o["channel_id"]);
    if (channel === null) {
      return;
    }
    try {
      await channel
        .get_partial_message(o["message_id"])
        .edit({ view: await this._offer_view(guild, o["id"]) });
    } catch (error) {
      if (isInstance(error, discord.HTTPException)) {
        log.warning("Could not refresh trade message for offer %s", o["id"]);
      } else {
        throw error;
      }
    }
  }
  async _cancel_timer(o) {
    if (hasValue(o["timer_id"])) {
      await this.bot.scheduler.cancel(o["timer_id"], o["guild_id"]);
    }
  }
  /** Accept (a), Decline (d) or Cancel (c) from the offer buttons. Rules are checked here, every time. */
  async button_action(interaction, k, offer_id) {
    const gid = interaction.guild_id || 0;
    const o = await this.offer(gid, offer_id);
    const user_id = interaction.user.id;
    if (o["status"] !== "open") {
      throw new TradeError(await this.t(gid, "not_open"));
    }
    if (k === "c") {
      if (user_id !== o["proposer_id"]) {
        throw new TradeError(await this.t(gid, "not_proposer"));
      }
      await this._finish_cancel(
        interaction,
        o,
        user_id,
        "cancelled",
        "offer_cancelled",
      );
      return;
    }
    if (user_id !== o["recipient_id"]) {
      throw new TradeError(await this.t(gid, "not_recipient"));
    }
    if (k === "d") {
      await this._finish_cancel(
        interaction,
        o,
        user_id,
        "declined",
        "offer_declined",
      );
      return;
    }
    await this._accept(interaction, o, user_id);
  }
  async _finish_cancel(interaction, o, by, new_status, wording) {
    const gid = o["guild_id"];
    const updated = await this._set_status(gid, o["id"], "open", new_status, {
      by,
    });
    await this._cancel_timer(o);
    await this._refresh_message(interaction.guild, updated);
    await this.bot.events.publish("trade_cancelled", gid, {
      offer_id: o["id"],
      by_user_id: by,
      reason: new_status,
    });
    await notice(
      interaction,
      await this.t(gid, wording, { who: interaction.user.mention }),
    );
  }
  async _accept(interaction, o, by) {
    let updated;
    const gid = o["guild_id"];
    if (hasValue(o["large"])) {
      updated = await this._set_status(gid, o["id"], "open", "accepted", {
        by,
      });
      await this._refresh_message(interaction.guild, updated);
      await notice(interaction, await this.t(gid, "offer_waiting_staff"));
      return;
    }
    await this._complete(interaction, o, by);
  }
  async _complete(interaction, o, by) {
    const gid = o["guild_id"];
    const expected = hasValue(o["large"]) ? "accepted" : "open";
    const updated = await this._set_status(
      gid,
      o["id"],
      expected,
      "completed",
      { by },
    );
    await this._cancel_timer(o);
    await this._refresh_message(interaction.guild, updated);
    await this.bot.events.publish("trade_completed", gid, {
      offer_id: o["id"],
      proposer_id: o["proposer_id"],
      recipient_id: o["recipient_id"],
      gives: splitLimited(o["gives"], "\n"),
      wants: splitLimited(o["wants"], "\n"),
    });
    if (hasValue(interaction) && !hasValue(interaction.response.is_done())) {
      await notice(interaction, await this.t(gid, "offer_completed"));
    }
  }
  /** Staff (Admin or Neutral Admin) complete an accepted large trade. The recipient must accept first. */
  async staff_confirm(interaction, offer_id) {
    const gid = interaction.guild_id || 0;
    if (!hasValue(await is_staff(this.db, interaction.user))) {
      throw new TradeError(await this.t(gid, "not_staff"));
    }
    const o = await this.offer(gid, offer_id);
    if (o["status"] !== "accepted") {
      throw new TradeError(await this.t(gid, "not_open"));
    }
    await this._complete(interaction, o, interaction.user.id);
    await notice(
      interaction,
      `Trade #${asText(offer_id)} confirmed and completed.`,
    );
  }
  async staff_reject(interaction, offer_id, reason) {
    const gid = interaction.guild_id || 0;
    if (!hasValue(await is_staff(this.db, interaction.user))) {
      throw new TradeError(await this.t(gid, "not_staff"));
    }
    const o = await this.offer(gid, offer_id);
    if (o["status"] !== "accepted") {
      throw new TradeError(await this.t(gid, "not_open"));
    }
    const updated = await this._set_status(
      gid,
      offer_id,
      "accepted",
      "rejected",
      { by: interaction.user.id, reason: reason.trim() },
    );
    await this._cancel_timer(o);
    await this._refresh_message(interaction.guild, updated);
    await this.bot.events.publish("trade_cancelled", gid, {
      offer_id,
      by_user_id: interaction.user.id,
      reason: "rejected",
    });
    await notice(
      interaction,
      await this.t(gid, "offer_rejected", { reason: reason.trim() || "-" }),
    );
  }
  /** Scheduler callback. Closes an offer nobody accepted in time. Accepted offers are left alone. */
  async on_expire_timer(timer) {
    const offer_id = getValue(timer.payload, "offer_id");
    const gid = timer.guild_id;
    const o = this.db.fetchone(
      "SELECT * FROM trades_offers WHERE id = ? AND guild_id = ?",
      [offer_id, gid],
    );
    if (o === null || o["status"] !== "open") {
      return;
    }
    const cur = this.db.conn.execute(
      "UPDATE trades_offers SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'open'",
      [unixTime(), offer_id],
    );
    if (cur.rowcount === 0) {
      return;
    }
    const guild = this.bot.get_guild(gid);
    const updated = this.db.fetchone(
      "SELECT * FROM trades_offers WHERE id = ?",
      [offer_id],
    );
    await this._refresh_message(guild, updated);
    await this.bot.events.publish("trade_cancelled", gid, {
      offer_id,
      by_user_id: 0,
      reason: "expired",
    });
  }
  async offer_cmd(interaction, member) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (hasValue(member.bot)) {
        throw new TradeError(await this.t(gid, "self_trade"));
      }
      await this._check_new_offer(gid, interaction.user.id, member.id);
      await interaction.response.send_modal(new OfferModal(this, member.id));
    };
    await guarded(interaction, run);
  }
  async mine(interaction) {
    let other;
    const gid = interaction.guild_id || 0;
    const uid = interaction.user.id;
    const rows = this.db.fetchall(
      "SELECT * FROM trades_offers WHERE guild_id = ? AND (proposer_id = ? OR recipient_id = ?) ORDER BY id DESC LIMIT 15",
      [gid, uid, uid],
    );
    const lines = [];
    for (const r of iterable(rows)) {
      other = r["proposer_id"] === uid ? r["recipient_id"] : r["proposer_id"];
      lines.push(
        `\`#${asText(r["id"])}\` ${asText(r["status"])} - with <@${asText(other)}>`,
      );
    }
    await notice(
      interaction,
      await (async (value) =>
        hasValue(value) ? value : await this.t(gid, "list_none"))(
        [...iterable(lines)].join("\n"),
      ),
    );
  }
  async cancel(interaction, offer_id) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const o = await this.offer(gid, offer_id);
      if (o["proposer_id"] !== interaction.user.id) {
        throw new TradeError(await this.t(gid, "not_proposer"));
      }
      if (o["status"] !== "open") {
        throw new TradeError(await this.t(gid, "not_open"));
      }
      await this._finish_cancel(
        interaction,
        o,
        interaction.user.id,
        "cancelled",
        "offer_cancelled",
      );
    };
    await guarded(interaction, run);
  }
  async review(interaction) {
    let gives, wants;
    const gid = interaction.guild_id || 0;
    const rows = this.db.fetchall(
      "SELECT * FROM trades_offers WHERE guild_id = ? AND status = 'accepted' AND large = 1 ORDER BY id",
      [gid],
    );
    const lines = [];
    for (const r of iterable(rows)) {
      gives = r["gives"].replaceAll("\n", () => ", ");
      wants = r["wants"].replaceAll("\n", () => ", ");
      lines.push(
        `\`#${asText(r["id"])}\` <@${asText(r["proposer_id"])}> <-> <@${asText(r["recipient_id"])}>: gives ${asText(gives)} / wants ${asText(wants)}`,
      );
    }
    await notice(
      interaction,
      await (async (value) =>
        hasValue(value) ? value : await this.t(gid, "list_none"))(
        [...iterable(lines)].join("\n"),
      ),
    );
  }
  async confirm(interaction, offer_id) {
    await guarded(interaction, () => this.staff_confirm(interaction, offer_id));
  }
  async reject(interaction, offer_id, reason = null) {
    await guarded(interaction, () =>
      this.staff_reject(interaction, offer_id, reason || ""),
    );
  }
  async setup_cmd(
    interaction,
    channel = null,
    expiry_hours = null,
    large_threshold = null,
  ) {
    const run = async () => {
      if (!hasValue(is_admin(interaction.user))) {
        throw new TradeError(
          await this.t(interaction.guild_id || 0, "not_admin"),
        );
      }
      const gid = interaction.guild_id || 0;
      await this.settings(gid);
      if (channel !== null) {
        this.db.execute(
          "UPDATE trades_settings SET channel_id = ? WHERE guild_id = ?",
          [channel.id, gid],
        );
      }
      if (expiry_hours !== null) {
        this.db.execute(
          "UPDATE trades_settings SET expiry_hours = ? WHERE guild_id = ?",
          [expiry_hours, gid],
        );
      }
      if (large_threshold !== null) {
        this.db.execute(
          "UPDATE trades_settings SET large_threshold = ? WHERE guild_id = ?",
          [large_threshold, gid],
        );
      }
      await notice(interaction, await this.t(gid, "setup_saved"));
    };
    await guarded(interaction, run);
  }
  async text(interaction, key) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const k = key.trim().toLowerCase();
      if (!contains(DEFAULT_TEXTS, k)) {
        throw new TradeError(await this.t(gid, "unknown_text"));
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
  await bot.add_cog(new Trades(bot));
}
