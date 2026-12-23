import * as theme from "../core/theme.js";
import { ChannelType, escapeMarkdown } from "discord.js";
import { fetchChannel } from "../core/discord_channels.js";
import { TradeThreads } from "../core/trade_threads.js";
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
  isInstance,
  iterable,
  largest,
  now as unixTime,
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
  TradeBrowser,
} from "../ui/trades_ui.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { is_staff } from "../core/perms.js";
import { ui } from "../runtime/discord.js";
import { chooseRPPanel } from "../ui/session_ui.js";

/**
 * Trades: player-to-player item trades with both-sides acceptance, expiry and staff oversight.
 *
 * FLOW
 *   1. Proposer runs /rp → Trades → Offer <member> (modal: what you give, what you want, note).
 *   2. The bot opens a private thread with Accept / Decline / Cancel buttons for the two players.
 *   3. Only the RECIPIENT can accept or decline. Only the PROPOSER can cancel while it's open.
 *   4. The recipient's acceptance completes the trade and publishes trade_completed.
 *   5. Staff are alerted to each offer and can inspect it under /admin → Trades → Review.
 *   6. An offer that is not accepted within the expiry window is closed by a scheduler timer.
 *
 * COMMANDS (group /trade)
 *   Players : offer <member>        - open the offer form
 *             mine                  - your open offers and recent trades (private)
 *             cancel               - choose an open outgoing offer to cancel
 *   Staff   : review                - browse trade offers and their terms (private)
 *             setup [channel] [expiry_hours]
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
 *   * A member can have at most 3 open offers, including offers to the same recipient.
 *   * Decisions are checked on every click, so a stale button can't act twice.
 */

export const log = getLogger("tcr.trades");
export const NAMESPACE = "trades";
export const EXPIRE_KIND = "expire";
export const MAX_OPEN_PER_USER = 3;
export const DEFAULT_EXPIRY_HOURS = 48;
export const MAX_TEXT = 800;
export const MIGRATIONS = [
  "\n    CREATE TABLE trades_settings (\n        guild_id        INTEGER PRIMARY KEY,\n        channel_id      INTEGER,\n        expiry_hours    INTEGER NOT NULL DEFAULT 48,\n        large_threshold INTEGER NOT NULL DEFAULT 5\n    );\n    CREATE TABLE trades_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    CREATE TABLE trades_offers (\n        id             INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id       INTEGER NOT NULL,\n        proposer_id    INTEGER NOT NULL,\n        recipient_id   INTEGER NOT NULL,\n        status         TEXT    NOT NULL DEFAULT 'open',\n        gives          TEXT    NOT NULL,\n        wants          TEXT    NOT NULL,\n        note           TEXT    NOT NULL DEFAULT '',\n        large          INTEGER NOT NULL DEFAULT 0,\n        channel_id     INTEGER,\n        message_id     INTEGER,\n        timer_id       INTEGER,\n        created_at     REAL    NOT NULL,\n        decided_at     REAL,\n        decided_by     INTEGER,\n        reason         TEXT\n    );\n    CREATE INDEX trades_offers_user ON trades_offers (guild_id, proposer_id, status);\n    CREATE INDEX trades_offers_status ON trades_offers (guild_id, status);\n    ",
  `ALTER TABLE trades_offers ADD COLUMN thread_parent_id INTEGER;
   ALTER TABLE trades_offers ADD COLUMN thread_sync INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE trades_offers ADD COLUMN thread_attempt_at REAL NOT NULL DEFAULT 0;
   ALTER TABLE trades_offers ADD COLUMN review_alert_id INTEGER;
   CREATE INDEX trades_thread_sync ON trades_offers(thread_attempt_at, id) WHERE thread_sync = 1;
   CREATE TABLE trade_thread_reviewers (
     offer_id INTEGER NOT NULL REFERENCES trades_offers(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL,
     checked_at REAL NOT NULL,
     PRIMARY KEY (offer_id, user_id)
   );
   CREATE INDEX trade_thread_reviewers_user ON trade_thread_reviewers(user_id, offer_id);
   CREATE INDEX trade_thread_reviewers_check ON trade_thread_reviewers(checked_at);`,
  `ALTER TABLE trades_offers ADD COLUMN panel_id INTEGER REFERENCES panels(id) ON DELETE SET NULL;
   ALTER TABLE trades_offers ADD COLUMN rp_title TEXT NOT NULL DEFAULT '';
   ALTER TABLE trades_offers ADD COLUMN fee_terms TEXT NOT NULL DEFAULT '';`,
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
  offer_rejected: "A staff member rejected this trade. Reason: {reason}",
  not_recipient:
    "Only the person you offered the trade to can accept or decline it.",
  not_proposer: "Only the person who made the offer can cancel it.",
  not_admin: "Only staff can do that.",
  not_open: "This offer is no longer open.",
  not_found: "That offer doesn't exist.",
  self_trade: "You can't trade with yourself.",
  too_many_open: "You already have {max} open offers. Cancel one first.",
  bad_side: "Write at least one item on each side, one per line.",
  too_long: "Each field is limited to {max} characters.",
  no_channel:
    "The trade channel isn't set. An admin must run `/admin → Trades → Setup`.",
  submitted: "Your offer was posted.",
  submitted_private: "Your offer is ready. The recipient can find it under **My trades** in `/rp`.",
  list_none: "Nothing to show.",
  setup_saved: "Trade settings saved.",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  unknown_text: "Unknown key. Use `/admin → Trades → List wording keys` to list keys.",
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
        { name: "panel", type: "String", max_length: 32, description: "Optional RP panel key. Leave blank to choose from available RPs." },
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
    },
    {
      name: "review",
      description: "Review trade offers, terms, and outcomes",
      method: "review",
      permission: "staff",
    },
    {
      name: "setup",
      description: "Configure the trade channel and offer expiry",
      method: "setup_cmd",
      permission: "admin",
      options: [
        { name: "channel", type: "Channel", required: false },
        {
          name: "expiry_hours",
          type: "Integer",
          required: false,
          min_value: 1,
          max_value: 720,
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
    this.threads = new TradeThreads(this);
  }
  async cog_load() {
    this.bot.add_dynamic_items(TradeButton);
    this.bot.scheduler.register(NAMESPACE, EXPIRE_KIND, this.on_expire_timer);
  }
  async cog_unload() {
    await this.threads.stop();
    this.bot.remove_dynamic_items(TradeButton);
    this.bot.scheduler.unregister_owner(NAMESPACE);
  }
  cog_ready() {
    this.threads.start();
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
    if (this.openOfferCount(gid, proposer_id) >= MAX_OPEN_PER_USER) {
      throw new TradeError(await this.t(gid, "too_many_open", { max: MAX_OPEN_PER_USER }));
    }
  }
  openOfferCount(gid, proposerId) {
    return this.db.fetchval(
      "SELECT COUNT(*) FROM trades_offers WHERE guild_id = ? AND proposer_id = ? AND status = 'open'",
      [gid, proposerId],
      0,
    );
  }
  _items(text) {
    return [
      ...iterable((text || "").split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)),
    ]
      .filter((line) => hasValue(line.trim()))
      .map((line) => line.trim());
  }
  async create_offer(interaction, recipient_id, gives, wants, note, scenario) {
    const gid = interaction.guild_id || 0;
    const proposer = interaction.user;
    const [give_items, want_items] = [this._items(gives), this._items(wants)];
    if (!hasValue(give_items) || !hasValue(want_items)) {
      throw new TradeError(await this.t(gid, "bad_side"));
    }
    if (
      largest(lengthOf(gives), lengthOf(wants), lengthOf(note || "")) > MAX_TEXT
    ) {
      throw new TradeError(await this.t(gid, "too_long", { max: MAX_TEXT }));
    }
    await this._check_new_offer(gid, proposer.id, recipient_id);
    await interaction.response.defer({ ephemeral: true });
    const cfg = await this.settings(gid);
    const tooMany = await this.t(gid, "too_many_open", { max: MAX_OPEN_PER_USER });
    const panel = scenario && await this.tradePanel(interaction, recipient_id, scenario.panelId);
    const offer_id = this.db.transaction(() => {
      if (this.openOfferCount(gid, proposer.id) >= MAX_OPEN_PER_USER) throw new TradeError(tooMany);
      const fee = panel ? this.bot.get_cog("Characters").feeTerms(panel.id) : "";
      if (scenario && scenario.fee !== fee) throw new TradeError("The RP’s trade fee changed. Open a new offer to see the current terms.");
      const createdAt = unixTime();
      const id = this.db.execute(
        `INSERT INTO trades_offers (guild_id, proposer_id, recipient_id, gives, wants, note, created_at, thread_sync, panel_id, rp_title, fee_terms)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [gid, proposer.id, recipient_id, give_items.join("\n"), want_items.join("\n"), (note || "").trim(), createdAt,
          panel?.id, panel ? panel.title || panel.key : "", fee],
      );
      const timerId = this.bot.scheduler.schedule(gid, NAMESPACE, EXPIRE_KIND, {
        at: createdAt + (cfg.expiry_hours || DEFAULT_EXPIRY_HOURS) * 3600, payload: { offer_id: id },
      });
      this.db.execute("UPDATE trades_offers SET timer_id = ? WHERE id = ? AND guild_id = ?", [timerId, id, gid]);
      return id;
    });
    const thread = await this.threads.sync(gid, offer_id);
    await this.bot.events.publish("trade_proposed", gid, {
      offer_id,
      proposer_id: proposer.id,
      recipient_id,
      reviewNotified: Boolean((await this.offer(gid, offer_id)).review_alert_id),
    });
    const submitted = await this.t(gid, thread ? "submitted" : "submitted_private");
    await notice(interaction, thread ? `${submitted}\nOpen <#${thread}> to discuss the trade.` : submitted);
    return offer_id;
  }
  rpTerms(offer) {
    if (!offer.rp_title) return "";
    const title = `**RP** · ${escapeMarkdown(offer.rp_title)}`;
    return offer.fee_terms ? `${title}\n**Trade fee** · ${escapeMarkdown(offer.fee_terms)}` : title;
  }

  async tradePanel(interaction, recipientId, panelId) {
    const [senderPanels, recipientPanels] = await Promise.all([
      this.bot.panels.playerPanels(interaction),
      this.bot.panels.playerPanels({ guild_id: interaction.guild_id, user: { id: recipientId } }),
    ]);
    const panel = senderPanels.find(({ id }) => id === panelId);
    if (!panel || !recipientPanels.some(({ id }) => id === panelId)) {
      throw new TradeError("Both players need access to the selected RP.");
    }
    return panel;
  }

  async _offer_view(o, { notify = false } = {}) {
    const { guild_id: gid, id: offer_id } = o;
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
    const rpTerms = this.rpTerms(o);
    if (rpTerms) children.push(theme.text(rpTerms));
    if (notify) children.splice(1, 0, theme.text(`<@${o.recipient_id}> You received a trade offer.`));
    if (o["status"] === "open") {
      children.push(
        row(
          new TradeButton("a", offer_id, {
            label: await this.t(gid, "btn_accept"), emoji: "✅",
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
      if (o.status === "rejected") {
        children.push(theme.text(await this.t(gid, "offer_rejected", { reason: o.reason || "-" })));
      }
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  /** Compare-and-set: only one caller can move an offer out of `expected`. Returns the row or raises. */
  async _set_status(gid, offer_id, expected, new_, { by, reason = "" } = {}) {
    const cur = this.db.conn.execute(
      "UPDATE trades_offers SET status = ?, decided_at = ?, decided_by = ?, reason = ?, " +
      "thread_sync = CASE WHEN thread_parent_id IS NOT NULL THEN 1 ELSE thread_sync END WHERE id = ? AND guild_id = ? AND status = ?",
      [new_, unixTime(), by, reason || null, offer_id, gid, expected],
    );
    if (cur.rowcount === 0) {
      throw new TradeError(await this.t(gid, "not_open"));
    }
    return await this.offer(gid, offer_id);
  }
  async _refresh_message(guild, o) {
    if (o.thread_sync || o.thread_parent_id) {
      await this.threads.sync(o.guild_id, o.id);
      return;
    }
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
        .edit({ view: await this._offer_view(o) });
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
      await interaction.response.defer({ ephemeral: true });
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
    await interaction.response.defer({ ephemeral: true });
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
    await this.complete(interaction.guild, o, user_id);
    await notice(interaction, await this.t(gid, "offer_completed"));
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
  async complete(guild, o, by) {
    const gid = o["guild_id"];
    const updated = await this._set_status(
      gid,
      o["id"],
      o.status,
      "completed",
      { by },
    );
    await this._cancel_timer(o);
    await this._refresh_message(guild, updated);
    await this.bot.events.publish("trade_completed", gid, {
      offer_id: o["id"],
      proposer_id: o["proposer_id"],
      recipient_id: o["recipient_id"],
      gives: splitLimited(o["gives"], "\n"),
      wants: splitLimited(o["wants"], "\n"),
    });
  }
  /** Scheduler callback. Closes an offer nobody accepted in time. */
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
      "UPDATE trades_offers SET status = 'expired', decided_at = ?, " +
      "thread_sync = CASE WHEN thread_parent_id IS NOT NULL THEN 1 ELSE thread_sync END WHERE id = ? AND status = 'open'",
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
  async offer_cmd(interaction, member, panelKey) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (hasValue(member.bot)) {
        throw new TradeError(await this.t(gid, "self_trade"));
      }
      await this._check_new_offer(gid, interaction.user.id, member.id);
      const panels = await this.bot.panels.playerPanels(interaction);
      const characters = this.bot.get_cog("Characters");
      const open = async (current, panel) => {
        const latest = await this.tradePanel(current, member.id, panel.id);
        const scenario = { panelId: latest.id, title: latest.title || latest.key, fee: characters.feeTerms(latest.id) };
        await current.response.send_modal(new OfferModal(this, member.id, scenario));
      };
      if (panelKey) {
        const panel = panels.find(({ key }) => key === panelKey.trim().toLowerCase());
        if (!panel) throw new TradeError("Choose an RP panel you can access.");
        return open(interaction, panel);
      }
      const scenarios = panels.filter((panel) => characters.feeTerms(panel.id) ||
        this.bot.panels.store.list_linked_pages(gid, panel.id, panel.home_page, { visible: true }).some(({ key }) => key === "trades"));
      if (scenarios.length) {
        return chooseRPPanel(interaction, scenarios, (current, panel) => guarded(current, () => open(current, panel)), "Propose a trade");
      }
      await interaction.response.send_modal(new OfferModal(this, member.id));
    };
    await guarded(interaction, run);
  }
  tradeQueue(gid, uid, mode, offset, limit) {
    const [filter, params, order] = {
      mine: ["(proposer_id = ? OR recipient_id = ?)", [uid, uid], "CASE WHEN status IN ('open', 'accepted') THEN 0 ELSE 1 END, id DESC"],
      cancel: ["proposer_id = ? AND status = 'open'", [uid], "id DESC"],
      review: ["1 = 1", [], "id DESC"],
    }[mode];
    return this.db.fetchall(
      `SELECT * FROM trades_offers WHERE guild_id = ? AND ${filter} ORDER BY ${order} LIMIT ? OFFSET ?`,
      [gid, ...params, limit, offset],
    );
  }
  async mine(interaction) {
    await new TradeBrowser(this, interaction, "mine").show(interaction);
  }
  async cancel(interaction, offer_id) {
    if (offer_id === undefined) return await new TradeBrowser(this, interaction, "cancel").show(interaction);
    await guarded(interaction, () => this.button_action(interaction, "c", offer_id));
  }
  async review(interaction) {
    await new TradeBrowser(this, interaction, "review").show(interaction);
  }
  async setup_cmd(
    interaction,
    channel = null,
    expiry_hours = null,
  ) {
    const run = async () => {
      if (!await is_staff(this.db, interaction.user)) {
        throw new TradeError(
          await this.t(interaction.guild_id || 0, "not_admin"),
        );
      }
      const gid = interaction.guild_id || 0;
      await this.settings(gid);
      if (channel !== null) {
        const guild = this.bot.guilds.cache.get(String(gid));
        if (!guild || !await fetchChannel(guild, channel.id, ChannelType.GuildText)) {
          throw new TradeError("Choose a server text channel for private trade threads.");
        }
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
