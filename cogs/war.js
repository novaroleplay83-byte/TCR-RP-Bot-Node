import * as theme from "../core/theme.js";
import { ChannelType } from "discord.js";
import { closeTicketRow } from "../ui/tickets_ui.js";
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
  now as unixTime,
} from "../runtime/values.js";
import {
  ReviewButton,
  TextModal,
  WarError,
  guarded,
  notice,
  ui_row,
} from "../ui/war_ui.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { is_staff, neutralReviewMention } from "../core/perms.js";
import { ui } from "../runtime/discord.js";

/**
 * War & diplomacy: declare wars, propose treaties, admin approval, timers, threads and channels.
 *
 * PRIVACY MODEL
 *   * public  - everyone can see it; announced in the public channel.
 *   * private - only the two parties and admins can see it; nothing is announced publicly.
 *   * secret  - treaties only: visible to the parties and reviewers.
 *
 * COMMANDS (group /war)
 *   Players: submit procedures from the RP panel and browse approved wars and treaties.
 *   Staff: declare <defender> <reason>, propose <other> <alliance|peace|trade> <terms> [visibility]
 *   Admin only (decisions happen on the review buttons in the review channel):
 *             setup [review_channel] [public_channel] [ceasefire_hours]
 *             end <id> [reason]        - end a war now
 *             text <key>, texts        - edit wording (empty = default)
 *
 * EVENTS PUBLISHED (after admin approval only)
 *   war_declared(war_id, attacker, defender, visibility)
 *   war_ended(war_id, attacker, defender, reason)
 *   treaty_signed(treaty_id, parties, kind, visibility)
 *
 * EVENTS CONSUMED
 *   none
 *
 * TIMERS (owner "war")
 *   "ceasefire" - fires when a war's ceasefire expires; posts the end notice to the announcement channel.
 *
 * PERSISTENT UI
 *   ReviewButton (tcr:war:<wa|wd|ta|td>:<id>) on review messages. Survives restarts.
 *
 * TABLES (namespace "war")
 *   war_settings, war_texts, war_items (wars and treaties in one table; kind = war|alliance|peace|trade)
 *
 * RP panel procedures use private threads for review and cooldown reminders.
 */

export const log = getLogger("tcr.war");
export const NAMESPACE = "war";
export const VISIBILITIES = ["public", "private", "secret"];
export const TREATY_KINDS = ["alliance", "peace", "trade"];
const visibilityOptions = (values) => values.map((value) => ({ name: value[0].toUpperCase() + value.slice(1), value }));
export const MAX_OPEN = 3;
export const MAX_TERMS = 800;
export const CEASEFIRE_KIND = "ceasefire";
const COOLDOWN_KIND = "diplomacy_cooldown";
const APPROVED = "status IN ('active', 'ceasefire_over', 'ended')";
const WAR_KINDS = "kind IN ('war', 'escalation', 'deescalation')";
const PROCEDURE_TITLES = {
  war: "War declaration", escalation: "War escalation", deescalation: "War de-escalation", peace: "Peace treaty",
};
const diplomacyTitle = ({ kind, panel_id }) => (panel_id && PROCEDURE_TITLES[kind]) || kind[0].toUpperCase() + kind.slice(1);
const parties = ({ party_a, party_b }) => [String(party_a), String(party_b)];
const cooldownLabel = (item) => `<t:${Math.ceil(item.cooldown_until)}:R>`;
export const MIGRATIONS = [
  "\n    CREATE TABLE war_settings (\n        guild_id          INTEGER PRIMARY KEY,\n        review_channel_id INTEGER,\n        public_channel_id INTEGER,\n        ceasefire_hours   INTEGER NOT NULL DEFAULT 24\n    );\n    CREATE TABLE war_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    CREATE TABLE war_items (\n        id                INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id          INTEGER NOT NULL,\n        kind              TEXT    NOT NULL,\n        status            TEXT    NOT NULL DEFAULT 'pending',\n        visibility        TEXT    NOT NULL DEFAULT 'public',\n        party_a           INTEGER NOT NULL,\n        party_b           INTEGER NOT NULL,\n        requester_id      INTEGER NOT NULL,\n        summary           TEXT    NOT NULL DEFAULT '',\n        review_channel_id INTEGER,\n        review_message_id INTEGER,\n        post_channel_id   INTEGER,\n        ceasefire_until   REAL,\n        timer_id          INTEGER,\n        created_at        REAL    NOT NULL,\n        decided_at        REAL,\n        reviewer_id       INTEGER\n    );\n    CREATE INDEX war_items_guild ON war_items (guild_id, status, kind);\n    ",
  "UPDATE war_items SET status = 'pending', reviewer_id = NULL, decided_at = NULL WHERE status = 'approved';",
  `ALTER TABLE war_items ADD COLUMN panel_id INTEGER;
   ALTER TABLE war_items ADD COLUMN source_channel_id INTEGER;
   ALTER TABLE war_items ADD COLUMN cooldown_until REAL;
   ALTER TABLE war_items ADD COLUMN surprise INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE war_items ADD COLUMN reviewer_ids TEXT NOT NULL DEFAULT '[]';`,
];
export const DEFAULT_TEXTS = {
  not_staff:
    "Only admins and Neutral Admins can decide war and treaty requests.",
  btn_approve: "Approve",
  btn_deny: "Deny",
  not_admin: "Only server admins can decide war and treaty requests.",
  review_title: "{kind} request #{id}",
  review_body:
    "{requester} asks for a **{kind}** between {a} and {b}.\nVisibility: {visibility}\n{summary}",
  war_public_body: "{a} has declared war on {b}.\n{summary}",
  treaty_public_body: "{kind} between {a} and {b}.\n{summary}",
  war_ended_msg: "War #{id} between {a} and {b} has ended. {reason}",
  ceasefire_ended: "The ceasefire in war #{id} between {a} and {b} has ended.",
  denied_msg: "Denied {kind} #{id}. Reason: {reason}",
  no_items: "Nothing to show.",
  too_many_open:
    "You already have {max} open requests. Wait for a decision first.",
  not_found: "That item doesn't exist.",
  not_party: "Only the parties and admins can see that.",
  already_decided: "That request was already decided.",
  self_target: "You can't do that with yourself.",
  terms_too_long: "Terms are limited to {max} characters.",
  bad_type: "Type must be one of: alliance, peace, trade.",
  bad_visibility: "Visibility must be public, private or secret.",
  submitted: "Submitted. Admins will review it.",
  submitted_queue: "Submitted. Staff can open **Admin → Diplomacy → Review** to make a decision.",
  setup_saved: "War settings saved.",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  unknown_text: "Unknown key. Use `/admin → Diplomacy → List wording keys` to list keys.",
  deny_title: "Deny request",
  reason_label: "Reason (optional)",
  posted_msg: "Posted: {url}",
};
export class War extends commands.GroupCog {
  static commandGroup = {
    name: "war",
    description: "War, treaties and diplomacy",
  };
  static slashCommands = [
    {
      name: "declare",
      description:
        "Declare war on another nation (sent to admins for approval)",
      method: "declare",
      permission: "staff",
      options: [
        {
          name: "defender",
          type: "User",
          required: true,
          description: "The nation you declare war on",
        },
        {
          name: "reason",
          type: "String",
          required: true,
          description: "Reason to publish after approval",
        },
      ],
    },
    {
      name: "propose",
      description: "Propose a treaty (sent to admins for approval)",
      method: "propose",
      permission: "staff",
      options: [
        {
          name: "other",
          type: "User",
          required: true,
          description: "The other nation",
        },
        {
          name: "kind",
          type: "String",
          required: true,
          description: "alliance, peace or trade",
          choices: [
            { name: "alliance", value: "alliance" },
            { name: "peace", value: "peace" },
            { name: "trade", value: "trade" },
          ],
        },
        {
          name: "terms",
          type: "String",
          required: true,
          description: "The terms",
          max_length: MAX_TERMS,
        },
        {
          name: "visibility",
          type: "String",
          required: false,
          description: "public, private or secret",
          choices: visibilityOptions(VISIBILITIES),
        },
      ],
    },
    { name: "new_request", description: "Open a private RP diplomacy request", method: "newRequest" },
    { name: "court_martial", description: "Open a private court-martial ticket", method: "courtMartial" },
    {
      name: "wars",
      description: "List approved escalations, declarations and de-escalations",
      method: "wars",
    },
    {
      name: "treaties",
      description: "List treaties you can see",
      method: "treaties",
    },
    {
      name: "status",
      description: "View a diplomacy request by ID if you have access",
      method: "status",
      options: [{ name: "item_id", type: "Integer", required: true }],
    },
    { name: "review", description: "Review pending declarations and treaties", method: "review", permission: "staff" },
    {
      name: "setup",
      description:
        "Set the review and public channels, ceasefire length (admin)",
      method: "setup_cmd",
      permission: "admin",
      options: [
        { name: "review_channel", type: "Channel", required: false },
        { name: "public_channel", type: "Channel", required: false },
        {
          name: "ceasefire_hours",
          type: "Integer",
          required: false,
          min_value: 1,
          max_value: 720,
        },
      ],
    },
    {
      name: "end",
      description: "End a war now and announce it (admin)",
      method: "end",
      permission: "admin",
      options: [
        { name: "item_id", type: "Integer", required: true },
        { name: "reason", type: "String", required: false },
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
  async cog_load() {
    this.db.execute("DELETE FROM war_items WHERE status = 'opening'");
    this.bot.add_dynamic_items(ReviewButton);
    this.bot.scheduler.register(
      NAMESPACE,
      CEASEFIRE_KIND,
      this.on_ceasefire_timer,
    );
    this.bot.scheduler.register(NAMESPACE, COOLDOWN_KIND, this.onCooldown);
  }
  async cog_unload() {
    this.bot.remove_dynamic_items(ReviewButton);
    this.bot.scheduler.unregister_owner(NAMESPACE);
  }
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, WarError))) {
      await notice(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, wording_key, values = {}) {
    const row = this.db.fetchone(
      "SELECT value FROM war_texts WHERE guild_id = ? AND key = ?",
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
      throw new WarError(await this.t(gid, "unknown_text"));
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO war_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = await this.t(gid, "text_saved", { key });
    } else {
      this.db.execute("DELETE FROM war_texts WHERE guild_id = ? AND key = ?", [
        gid,
        key,
      ]);
      msg = await this.t(gid, "text_reset", { key });
    }
    await notice(interaction, msg);
  }
  async settings(gid) {
    this.db.execute(
      "INSERT OR IGNORE INTO war_settings (guild_id) VALUES (?)",
      [gid],
    );
    return this.db.fetchone("SELECT * FROM war_settings WHERE guild_id = ?", [
      gid,
    ]);
  }
  async item(gid, item_id) {
    const row = this.db.fetchone(
      "SELECT * FROM war_items WHERE id = ? AND guild_id = ?",
      [item_id, gid],
    );
    if (row === null) {
      throw new WarError(await this.t(gid, "not_found"));
    }
    return row;
  }
  /** Requests a player has opened that are still waiting for a decision (the cap is per player, not per server). */
  open_count(gid, requesterId) {
    return this.db.fetchval(
      "SELECT COUNT(*) FROM war_items WHERE guild_id = ? AND requester_id = ? AND status IN ('opening', 'pending')",
      [gid, requesterId],
      0,
    );
  }
  async can_review(row, member) {
    const id = String(member.id);
    if (row.panel_id && parties(row).includes(id)) return false;
    return is_staff(this.db, member);
  }

  async can_see(row, member) {
    const id = String(member.id);
    if (row.status === "opening") return false;
    if (["pending", "denied"].includes(row.status) && !row.panel_id) {
      return String(row.requester_id) === id || await is_staff(this.db, member);
    }
    return (row.visibility === "public" && ["active", "ceasefire_over", "ended"].includes(row.status)) ||
      parties(row).includes(id) || await this.can_review(row, member);
  }

  checkProcedure(gid, panelId, kind, a, b, surprise) {
    if (kind !== "war" || surprise) return;
    const previous = this.db.fetchone(
      `SELECT kind, cooldown_until FROM war_items WHERE guild_id = ? AND panel_id = ? AND ${APPROVED}
       AND ${WAR_KINDS} AND ((party_a = ? AND party_b = ?) OR (party_a = ? AND party_b = ?))
       ORDER BY decided_at DESC, id DESC LIMIT 1`,
      [gid, panelId, a, b, b, a],
    );
    if (previous?.kind !== "escalation") {
      throw new WarError("A standard declaration requires an approved war escalation between these nations. Choose Surprise attack to skip escalation.");
    }
    if (previous.cooldown_until > unixTime()) {
      throw new WarError(`The escalation cooldown ends ${cooldownLabel(previous)}.`);
    }
  }

  reserveProcedure({ guild_id: gid, channel_id: channelId, user }, { panelId, kind, target, visibility, notes, surprise, reviewers, sourceChannel = channelId }) {
    return this.db.transaction(() => {
      this.checkProcedure(gid, panelId, kind, user.id, BigInt(target), surprise);
      if (this.open_count(gid, user.id) >= MAX_OPEN) throw new WarError(`You already have ${MAX_OPEN} requests awaiting review. Wait for a decision first.`);
      return this.db.execute(
        `INSERT INTO war_items (guild_id, panel_id, source_channel_id, kind, status, visibility, party_a, party_b,
          requester_id, summary, created_at, surprise, reviewer_ids) VALUES (?, ?, ?, ?, 'opening', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [gid, panelId, sourceChannel, kind, visibility, user.id, BigInt(target), user.id, notes, unixTime(), surprise, JSON.stringify(reviewers)],
      );
    });
  }

  finishProcedure(item, threadId, messageId) {
    this.db.transaction(() => {
      const timerId = this.bot.scheduler.schedule(item.guild_id, NAMESPACE, COOLDOWN_KIND, {
        at: item.cooldown_until, channel_id: threadId, payload: { item_id: item.id },
      });
      this.db.execute(
        `UPDATE war_items SET status = 'pending', review_channel_id = ?, review_message_id = ?, cooldown_until = ?, timer_id = ?
         WHERE id = ? AND guild_id = ? AND status = 'opening'`,
        [threadId, messageId, item.cooldown_until, timerId, item.id, item.guild_id],
      );
    });
  }

  async onCooldown(timer) {
    const item = await this.item(timer.guild_id, timer.payload.item_id);
    if (!item.panel_id || item.timer_id !== timer.id || item.status === "denied") return;
    try {
      const thread = await this.procedureThread(timer.guild_id, timer.channel_id);
      if (!thread) return;
      if ((await this.item(timer.guild_id, item.id)).status === "denied") return;
      const users = parties(item);
      await thread.send({
        content: `${users.map((id) => `<@${id}>`).join(" ")} The cooldown for **${diplomacyTitle(item)} #${item.id}** has ended.`,
        allowedMentions: { parse: [], users, repliedUser: false },
        nonce: `cd-${item.id}`,
        enforceNonce: true,
      });
    } catch (error) {
      log.warning("Could not send the diplomacy cooldown reminder for item %s: %s", item.id, error.message);
      const attempt = timer.payload.attempt ?? 0;
      if (attempt < 2 && (error.status === undefined || error.status >= 500 || error.status === 429)) {
        this.db.transaction(() => {
          const current = this.db.fetchone("SELECT status, timer_id FROM war_items WHERE id = ?", [item.id]);
          if (!current || current.status === "denied" || current.timer_id !== timer.id) return;
          const next = this.bot.scheduler.schedule(timer.guild_id, NAMESPACE, COOLDOWN_KIND, {
            delay: 30 * (attempt + 1), channel_id: timer.channel_id, payload: { item_id: item.id, attempt: attempt + 1 },
          });
          this.db.execute("UPDATE war_items SET timer_id = ? WHERE id = ?", [next, item.id]);
        });
      }
    }
  }

  async procedureThread(guildId, channelId) {
    const thread = await this.bot.channels.fetch(String(channelId));
    if (thread?.type !== ChannelType.PrivateThread || thread.guildId !== String(guildId) || thread.locked) return null;
    if (thread.archived) await thread.setArchived(false);
    return thread;
  }
  async _check_request(gid, a_id, b_id, visibility) {
    if (a_id === b_id) {
      throw new WarError(await this.t(gid, "self_target"));
    }
    if (!contains(VISIBILITIES, visibility)) {
      throw new WarError(await this.t(gid, "bad_visibility"));
    }
  }
  /** Store a request as pending and post it to the admin review channel. Nothing is announced yet. */
  async submit(interaction, kind, party_a, party_b, visibility, summary) {
    const gid = interaction.guild_id || 0;
    visibility = (visibility?.value ?? visibility ?? "public").trim().toLowerCase();
    summary = summary.trim();
    if (party_b.bot) throw new WarError("Select another player in this server.");
    if (!summary) throw new WarError("Enter the reason or treaty terms before submitting.");
    if (lengthOf(summary) > MAX_TERMS) {
      throw new WarError(
        await this.t(gid, "terms_too_long", { max: MAX_TERMS }),
      );
    }
    await this._check_request(gid, party_a.id, party_b.id, visibility);
    await interaction.response.defer({ ephemeral: true });
    const cfg = await this.settings(gid);
    const tooMany = await this.t(gid, "too_many_open", { max: MAX_OPEN });
    const item_id = this.db.transaction(() => {
      if (this.open_count(gid, interaction.user.id) >= MAX_OPEN) throw new WarError(tooMany);
      return this.db.execute(
        "INSERT INTO war_items (guild_id, kind, visibility, party_a, party_b, requester_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [gid, kind, visibility, party_a.id, party_b.id, interaction.user.id, summary, unixTime()],
      );
    });
    const posted = await this._post_review(interaction.guild, await this.item(gid, item_id), cfg);
    let alert;
    if (!posted) {
      const roles = this.bot.guilds.cache.get(String(gid))?.roles.cache;
      const { mention, allowedMentions } = await neutralReviewMention(this.db, gid, roles);
      try {
        alert = await interaction.channel?.send(`${mention} A request is awaiting staff review in **Admin → Diplomacy**.`, { allowed_mentions: allowedMentions });
      } catch (error) {
        log.warning("Could not notify staff of diplomacy request %s: %s", item_id, error.message);
      }
    }
    const message = posted ?? alert;
    this.bot.events.publish_nowait("diplomacy_submitted", gid, {
      itemId: item_id, reviewNotified: Boolean(message?.raw?.mentions?.roles?.size),
    });
    await notice(interaction, await this.t(gid, posted ? "submitted" : "submitted_queue"));
    return item_id;
  }
  /** Review messages go to the admin review channel only, never to the public channel. */
  async review_view(item, decision) {
    const { guild_id: gid, id: item_id, kind, party_a, party_b, requester_id, visibility, summary } = item;
    const [approve_k, deny_k] = kind === "war" ? ["wa", "wd"] : ["ta", "td"];
    const body = await this.t(gid, "review_body", {
      requester: `<@${requester_id}>`,
      kind: diplomacyTitle(item).toLowerCase(),
      a: `<@${party_a}>`,
      b: `<@${party_b}>`,
      visibility,
      summary: summary || "-",
    });
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(
      theme.container(
        theme.text(
          `## ${await this.t(gid, "review_title", { kind: diplomacyTitle(item), id: item_id })}`,
        ),
        theme.text(body),
        ...(item.cooldown_until ? [theme.text(`Cooldown ends ${cooldownLabel(item)}.${item.surprise ? " Surprise attack." : ""}`)] : []),
        decision ? theme.text(decision) : ui_row(
          new ReviewButton(approve_k, item_id, {
            label: await this.t(gid, "btn_approve"),
            emoji: "✅",
          }),
          new ReviewButton(deny_k, item_id, {
            label: await this.t(gid, "btn_deny"),
            emoji: "❌",
          }),
        ),
        theme.text(theme.footer()),
      ),
    );
    return view;
  }
  async _post_review(guild, item, cfg) {
    if (!cfg.review_channel_id) return null;
    try {
      const ch = guild.get_channel(cfg.review_channel_id) ?? await this.bot.fetch_channel(cfg.review_channel_id);
      if (!ch?.send) return null;
      const roles = this.bot.guilds.cache.get(String(item.guild_id))?.roles.cache;
      const { mention, allowedMentions } = await neutralReviewMention(this.db, item.guild_id, roles);
      const view = await this.review_view(item);
      view.children[0].children.unshift(theme.text(`${mention} A diplomacy request is awaiting review.`));
      const msg = await ch.send({ view, allowed_mentions: allowedMentions });
      this.db.execute(
        "UPDATE war_items SET review_channel_id = ?, review_message_id = ? WHERE id = ? AND guild_id = ?",
        [ch.id, msg.id, item.id, item.guild_id],
      );
      const current = await this.item(item.guild_id, item.id);
      if (current.status !== "pending") await this._close_review(guild, current, `Decision: ${current.status}`);
      return msg;
    } catch (error) {
      log.warning("Could not post review for item %s: %s", item.id, error.message);
      return null;
    }
  }
  /** Replace the buttons on a review message with the final decision. */
  async _close_review(guild, row, status_line) {
    if (
      guild === null ||
      !hasValue(row["review_message_id"]) ||
      !hasValue(row["review_channel_id"])
    ) {
      return;
    }
    try {
      const id = row.review_channel_id;
      const view = await this.review_view(row, status_line);
      if (row.panel_id) {
        const thread = await this.procedureThread(row.guild_id, id);
        view.add_item(closeTicketRow());
        await thread?.messages.edit(String(row.review_message_id), this.bot.components.payload({ view }));
        return;
      }
      const channel = guild.get_channel(id) ?? await this.bot.fetch_channel(id);
      if (!channel) return;
      await channel
        .get_partial_message(row["review_message_id"])
        .edit({ view });
    } catch (error) {
      log.warning("Could not update review message for item %s: %s", row.id, error.message);
    }
  }
  /** Persistent control IDs use wa/wd for declarations and ta/td for the other requests. */
  async review_action(interaction, k, item_id, reason) {
    const gid = interaction.guild_id || 0;
    const row = await this.item(gid, item_id);
    if (!await this.can_review(row, interaction.user)) throw new WarError(await this.t(gid, "not_staff"));
    if ((row.kind === "war") !== (k[0] === "w")) throw new WarError(await this.t(gid, "not_found"));
    await interaction.response.defer({ ephemeral: true });
    const approve = k[1] === "a";
    const cfg = approve ? await this.settings(gid) : null;
    const a = `<@${row.party_a}>`;
    const b = `<@${row.party_b}>`;
    const decidedAt = unixTime();
    const until = approve && row.kind === "war" && !row.panel_id ? decidedAt + (cfg.ceasefire_hours || 24) * 3600 : null;
    const changed = this.db.transaction(() => {
      if (approve && row.panel_id && row.status === "pending") {
        this.checkProcedure(gid, row.panel_id, row.kind, row.party_a, row.party_b, row.surprise);
      }
      const result = this.db.conn.execute(
        "UPDATE war_items SET status = ?, reviewer_id = ?, decided_at = ?, ceasefire_until = ? " +
        "WHERE id = ? AND guild_id = ? AND status = 'pending'",
        [approve ? "active" : "denied", interaction.user.id, decidedAt, until, item_id, gid],
      );
      if (result.rowcount === 0) return false;
      if (!approve && row.panel_id) this.bot.scheduler.cancel(row.timer_id, gid);
      if (until !== null) {
        const timerId = this.bot.scheduler.schedule(gid, NAMESPACE, CEASEFIRE_KIND, { at: until, payload: { item_id, a, b } });
        this.db.execute("UPDATE war_items SET timer_id = ? WHERE id = ? AND guild_id = ?", [timerId, item_id, gid]);
      }
      return true;
    });
    if (!changed) {
      throw new WarError(await this.t(gid, "already_decided"));
    }
    console.info("Diplomacy request %s in guild %s %s by %s", item_id, gid, approve ? "approved" : "denied", interaction.user.id);
    this.bot.events.publish_nowait("diplomacy_decided", gid, { itemId: item_id, approved: approve, reviewerId: interaction.user.id });
    if (approve && row.visibility === "public") {
      this.bot.events.publish_nowait("diplomacy_changed", gid, {
        description: `${diplomacyTitle(row)} #${item_id} approved.`, reviewer_id: interaction.user.id,
      });
    }
    if (!hasValue(approve)) {
      await this._close_review(
        interaction.guild,
        row,
        await this.t(gid, "denied_msg", {
          kind: row["kind"],
          id: item_id,
          reason: reason || "-",
        }),
      );
      await notice(
        interaction,
        `Denied ${asText(row["kind"])} #${asText(item_id)}.`,
      );
      return;
    }
    if (row.source_channel_id && !cfg.public_channel_id) cfg.public_channel_id = row.source_channel_id;
    if (row.kind === "war") await this._activate_war(interaction.guild, row, cfg, a, b);
    else if (TREATY_KINDS.includes(row.kind)) await this._activate_treaty(interaction.guild, row, cfg, a, b);
    else await this._announce(interaction.guild, cfg, row.visibility, `${a} and ${b}\n${row.summary}`, { title: diplomacyTitle(row) });
    await this._close_review(interaction.guild, row, "Approved by staff.");
    await notice(interaction, row.panel_id ? `${diplomacyTitle(row)} #${item_id} approved and recorded.` :
      row.kind === "war" ? `War #${item_id} approved.` : `Treaty #${item_id} approved and recorded.`);
  }
  async _activate_war(guild, row, cfg, a, b) {
    const gid = row["guild_id"];
    const posted = await this._announce(
      guild,
      cfg,
      row["visibility"],
      await this.t(gid, "war_public_body", {
        a,
        b,
        summary: `${row.surprise ? "Surprise attack.\n" : ""}${row.summary || "-"}`,
      }),
      { title: "War declared" },
    );
    this.db.execute(
      "UPDATE war_items SET post_channel_id = ? WHERE id = ? AND guild_id = ?",
      [posted, row.id, gid],
    );
    await this.bot.events.publish("war_declared", gid, {
      war_id: row["id"],
      attacker: row["party_a"],
      defender: row["party_b"],
      visibility: row["visibility"],
      from_panel: Boolean(row.panel_id),
    });
  }
  async _activate_treaty(guild, row, cfg, a, b) {
    const gid = row["guild_id"];
    const posted = await this._announce(
      guild,
      cfg,
      row["visibility"],
      await this.t(gid, "treaty_public_body", {
        kind: row["kind"],
        a,
        b,
        summary: row["summary"] || "-",
      }),
      { title: "Treaty signed" },
    );
    this.db.execute(
      "UPDATE war_items SET post_channel_id = ? WHERE id = ? AND guild_id = ?",
      [posted, row.id, gid],
    );
    await this.bot.events.publish("treaty_signed", gid, {
      treaty_id: row["id"],
      parties: [row["party_a"], row["party_b"]],
      kind: row["kind"],
      visibility: row["visibility"],
    });
  }
  /** Post to the public channel only when visibility is public. Private items get no public post. */
  async _announce(guild, cfg, visibility, body, { title } = {}) {
    if (
      visibility !== "public" ||
      guild === null ||
      !hasValue(cfg["public_channel_id"])
    ) {
      return null;
    }
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(
      theme.container(
        theme.text(`## ${asText(title)}`),
        theme.text(body),
        theme.text(theme.footer()),
      ),
    );
    try {
      const channel = guild.get_channel(cfg.public_channel_id) ?? await this.bot.fetch_channel(cfg.public_channel_id);
      if (!channel?.send) return null;
      await channel.send({ view });
      return channel.id;
    } catch (error) {
      log.warning("Could not post %s to the public channel: %s", title, error.message);
      return null;
    }
  }
  /** Scheduler callback: the ceasefire expired. Announce it if the war is still active. */
  async on_ceasefire_timer(timer) {
    let channel;
    const item_id = getValue(timer.payload, "item_id");
    const row = this.db.fetchone(
      "SELECT * FROM war_items WHERE id = ? AND guild_id = ?",
      [item_id, timer.guild_id],
    );
    if (row === null || row["status"] !== "active") {
      return;
    }
    this.db.execute(
      "UPDATE war_items SET status = 'ceasefire_over' WHERE id = ?",
      [item_id],
    );
    if (row["visibility"] === "public" && hasValue(row["post_channel_id"])) {
      channel = this.bot.get_channel(row["post_channel_id"]);
      if (hasValue(isInstance(channel, discord.abc.Messageable))) {
        await channel.send(
          await this.t(timer.guild_id, "ceasefire_ended", {
            id: item_id,
            a: getValue(timer.payload, "a", ""),
            b: getValue(timer.payload, "b", ""),
          }),
        );
      }
    }
  }
  async declare(interaction, defender, reason, visibility = "public") {
    const run = async () => {
      visibility = visibility?.value ?? visibility;
      if (visibility.trim().toLowerCase() !== "public") throw new WarError("War declarations are public.");
      await this.submit(
        interaction,
        "war",
        interaction.user,
        defender,
        visibility,
        reason,
      );
    };
    await guarded(interaction, run);
  }
  async propose(interaction, other, kind, terms, visibility = "public") {
    await guarded(interaction, async () => {
      const treatyKind = kind?.value ?? kind;
      if (!TREATY_KINDS.includes(treatyKind)) throw new WarError(await this.t(interaction.guild_id, "bad_type"));
      await this.submit(
        interaction,
        treatyKind,
        interaction.user,
        other,
        visibility,
        terms,
      );
    });
  }
  async newRequest(interaction) {
    await this.bot.get_cog("Session").chooseDiscussionPanel(interaction);
  }
  async courtMartial(interaction) {
    await this.bot.get_cog("Session").chooseDiscussionPanel(interaction, true);
  }
  async approvedItems(gid, viewer, { ownerId, war, limit = 25 } = {}) {
    const params = [gid];
    const conditions = ["guild_id = ?", APPROVED];
    if (ownerId !== undefined) {
      conditions.push("(party_a = ? OR party_b = ?)");
      params.push(ownerId, ownerId);
    }
    if (war !== undefined) conditions.push(war ? WAR_KINDS : `NOT ${WAR_KINDS}`);
    if (!await is_staff(this.db, viewer)) {
      conditions.push("(visibility = 'public' OR party_a = ? OR party_b = ? OR ? IN (SELECT value FROM json_each(reviewer_ids)))");
      params.push(viewer.id, viewer.id, String(viewer.id));
    }
    return this.db.fetchall(`SELECT * FROM war_items WHERE ${conditions.join(" AND ")} ORDER BY decided_at DESC, id DESC LIMIT ?`, [...params, limit]);
  }

  async profileEntries(gid, ownerId, viewer) {
    const items = await this.approvedItems(gid, viewer, { ownerId, limit: 10 });
    return items.map((item) => {
      const other = String(item.party_a) === String(ownerId) ? item.party_b : item.party_a;
      return {
        hidden: item.visibility !== "public",
        text: `${diplomacyTitle(item)} #${item.id} · <@${other}>${item.visibility !== "public" ? ` · ${item.visibility}` : ""}`,
      };
    });
  }

  async _list(interaction, war) {
    const rows = await this.approvedItems(interaction.guild_id, interaction.user, { war });
    await notice(interaction, rows.length ? rows.map((item) =>
      `\`#${item.id}\` ${diplomacyTitle(item)} <@${item.party_a}> / <@${item.party_b}> (${item.status})`,
    ).join("\n") : await this.t(interaction.guild_id, "no_items"));
  }
  async wars(interaction) {
    await guarded(interaction, () => this._list(interaction, true));
  }
  async treaties(interaction) {
    await guarded(interaction, () => this._list(interaction, false));
  }
  async review(interaction) {
    await guarded(interaction, async () => {
      const gid = interaction.guild_id;
      if (!(await is_staff(this.db, interaction.user))) throw new WarError(await this.t(gid, "not_staff"));
      const pending = this.db.fetchall(
        "SELECT * FROM war_items WHERE guild_id = ? AND status = 'pending' ORDER BY id LIMIT 25",
        [gid],
      );
      if (!pending.length) return await notice(interaction, "No diplomacy requests are awaiting review.");
      const select = new ui.Select({
        placeholder: "Choose a diplomacy request", min_values: 1, max_values: 1,
        options: pending.map((item) => ({
          value: String(item.id), label: `${diplomacyTitle(item)} #${item.id} · ${item.visibility}`,
          description: item.summary.replace(/\s+/g, " ").trim().slice(0, 100) || "View request",
        })),
      });
      const view = new ui.LayoutView({ timeout: 600 });
      view.interaction_check = (click) => click.guild_id === gid && click.user.id === interaction.user.id;
      select.callback = (click, [value]) => guarded(click, async () => {
        if (!(await is_staff(this.db, click.user))) throw new WarError(await this.t(gid, "not_staff"));
        const request = pending.find(({ id }) => String(id) === value);
        if (!request) throw new WarError(await this.t(gid, "not_found"));
        const item = await this.item(gid, request.id);
        if (item.status !== "pending") throw new WarError(await this.t(gid, "already_decided"));
        await click.response.send_message({ view: await this.review_view(item), ephemeral: true });
      });
      view.add_item(theme.container(theme.text("## Diplomacy review"), theme.text("Select a request to review its terms."), ui_row(select)));
      await interaction.response.send_message({ view, ephemeral: true });
    });
  }
  async status(interaction, item_id) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const row = await this.item(gid, item_id);
      if (!(await this.can_see(row, interaction.user))) {
        throw new WarError(await this.t(gid, "not_party"));
      }
      await notice(
        interaction,
        `**${diplomacyTitle(row)} #${row.id}** - ${row.status} (${row.visibility})
Parties: <@${asText(row["party_a"])}> and <@${asText(row["party_b"])}>
${row.surprise ? "Surprise attack\n" : ""}${row.cooldown_until && row.status !== "denied" ? `Cooldown ${row.cooldown_until > unixTime() ? `ends ${cooldownLabel(row)}` : "complete"}\n` : ""}${row.summary || "-"}`,
      );
    };
    await guarded(interaction, run);
  }
  async setup_cmd(
    interaction,
    review_channel = null,
    public_channel = null,
    ceasefire_hours = null,
  ) {
    const run = async () => {
      if (!await is_staff(this.db, interaction.user)) {
        throw new WarError(await this.t(interaction.guild_id || 0, "not_admin"));
      }
      const gid = interaction.guild_id || 0;
      await this.settings(gid);
      if (review_channel !== null) {
        this.db.execute(
          "UPDATE war_settings SET review_channel_id = ? WHERE guild_id = ?",
          [review_channel.id, gid],
        );
      }
      if (public_channel !== null) {
        this.db.execute(
          "UPDATE war_settings SET public_channel_id = ? WHERE guild_id = ?",
          [public_channel.id, gid],
        );
      }
      if (ceasefire_hours !== null) {
        this.db.execute(
          "UPDATE war_settings SET ceasefire_hours = ? WHERE guild_id = ?",
          [ceasefire_hours, gid],
        );
      }
      await notice(interaction, await this.t(gid, "setup_saved"));
    };
    await guarded(interaction, run);
  }
  async end(interaction, item_id, reason = null) {
    const run = async () => {
      let ch;
      if (!await is_staff(this.db, interaction.user)) {
        throw new WarError(
          await this.t(interaction.guild_id || 0, "not_admin"),
        );
      }
      const gid = interaction.guild_id || 0;
      const row = await this.item(gid, item_id);
      if (
        row["kind"] !== "war" ||
        !contains(["active", "ceasefire_over"], row["status"])
      ) {
        throw new WarError(await this.t(gid, "not_found"));
      }
      if (!row.panel_id && hasValue(row["timer_id"])) {
        await this.bot.scheduler.cancel(row["timer_id"], gid);
      }
      this.db.execute(
        "UPDATE war_items SET status = 'ended', decided_at = ? WHERE id = ?",
        [unixTime(), item_id],
      );
      if (row.visibility === "public") {
        this.bot.events.publish_nowait("diplomacy_changed", gid, {
          description: `War #${item_id} ended.`, reviewer_id: interaction.user.id,
        });
      }
      const text = await this.t(gid, "war_ended_msg", {
        id: item_id,
        a: `<@${asText(row["party_a"])}>`,
        b: `<@${asText(row["party_b"])}>`,
        reason: reason || "",
      });
      const cfg = await this.settings(gid);
      if (!cfg.public_channel_id) cfg.public_channel_id = row.post_channel_id ?? row.source_channel_id;
      if (
        row["visibility"] === "public" &&
        hasValue(cfg["public_channel_id"])
      ) {
        ch = interaction.guild.get_channel(cfg["public_channel_id"]);
        if (hasValue(isInstance(ch, discord.abc.Messageable))) {
          await ch.send(text);
        }
      }
      await notice(interaction, `War #${asText(item_id)} ended.`);
      await this.bot.events.publish("war_ended", gid, {
        war_id: item_id,
        attacker: row["party_a"],
        defender: row["party_b"],
        reason: reason || "",
      });
    };
    await guarded(interaction, run);
  }
  async text(interaction, key) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const k = key.trim().toLowerCase();
      if (!contains(DEFAULT_TEXTS, k)) {
        throw new WarError(await this.t(gid, "unknown_text"));
      }
      await interaction.response.send_modal(
        new TextModal(
          this,
          k,
          await this.t(gid, k),
          "Text",
          "Text (empty = default)",
        ),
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
  await bot.add_cog(new War(bot));
}
