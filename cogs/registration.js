import * as theme from "../core/theme.js";
import { escapeMarkdown } from "discord.js";
import { readFileSync } from "node:fs";
import { KeyedQueue } from "../core/discord_channels.js";
import { ApplicationReview } from "../core/application_review.js";
import { openPlayerAction } from "../core/command_menu.js";
import { RegistrationBriefing } from "../core/registration_briefing.js";
import {
  ApplyView,
  AssignView,
  NationModal,
  RegError,
  ReviewButton,
  TextModal,
  guarded,
} from "../ui/registration_ui.js";
import { sessionButton, sessionView } from "../ui/session_ui.js";
import {
  AttributeError,
  IndexError,
  KeyError,
  ValueError,
  asText,
  contains,
  count as lengthOf,
  csvRow,
  enumerate,
  formatText,
  getLogger,
  getValue,
  hasValue,
  integer,
  isInstance,
  iterable,
  now as unixTime,
  parseJSON,
  replacePattern,
  slice,
} from "../runtime/values.js";

import { PageContent, PageContext } from "../core/panel_engine.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { dumps, loads } from "../core/db.js";
import { is_staff } from "../core/perms.js";
import { ui } from "../runtime/discord.js";

/**
 * Registration: players rank nation choices, staff approve, the bot assigns role + nickname prefix.
 *
 * COMMANDS (categories Registration in /rp and Registration in /admin)
 *   Players : apply, status, cancel
 *   Staff   : pending, approve, deny <request> [reason], reset <user>,
 *             setup [review_channel] [max_choices] [is_open] [prefix_format],
 *             nations, nation_add, nation_edit <nation>, nation_remove <nation>,
 *             nations_upload <file> [mode], text <key>, texts
 *   (staff = Administrator / Manage Server / Neutral Admin, via core.perms.staff_only)
 *
 * PANEL INTEGRATION (no code needed in other cogs)
 *   Provider pages : "registration_nations", "registration_status"  (button action provider:<name>)
 *   Event button   : button action "event:registration_apply" opens the apply form
 *
 * EVENTS PUBLISHED  (all payloads are plain data)
 *   registration_submitted(user_id, request_id, choices=[nation ids])
 *   registration_approved(user_id, request_id, nation_id, nation_name, tag, role_id, reviewer_id)
 *   registration_denied(user_id, request_id, reviewer_id, reason)
 *   registration_cancelled(user_id, request_id)
 *   registration_reset(user_id, request_id, nation_id, reviewer_id)
 * EVENTS CONSUMED
 *   registration_apply (published by panel `event:` buttons; carries `interaction`)
 *
 * TIMERS: none.
 *
 * TABLES (namespace "registration")
 *   registration_settings, registration_texts, registration_nations, registration_requests
 *
 * All user-facing wording lives in registration_texts (seeded with defaults, edited with
 * /admin → Registration → Edit wording); nation names, tags, capacities and roles live in registration_nations.
 * The application form paginates Discord's 25-option select menus.
 */

export const log = getLogger("tcr.registration");
export const NAMESPACE = "registration";
export const MAX_NATIONS = 250;
export const MAX_CHOICES = 5;
export const MAX_UPLOAD_BYTES = 100000;
export const NICK_LIMIT = 32;
export const DEFAULT_PREFIX = "[{nation}] {nick}";
// The old default dropped the player's name ("[FRA] France"); servers still on it get the new one.
const LEGACY_PREFIX = "[{tag}] {name}";
export const prefixFormat = (cfg) =>
  !cfg.prefix_format || cfg.prefix_format === LEGACY_PREFIX ? DEFAULT_PREFIX : cfg.prefix_format;

/** Full nation name if it fits Discord's 32 characters, otherwise the short tag. */
export function nationNickname(cfg, nation, nick) {
  const render = (label) =>
    fmt(prefixFormat(cfg), { tag: nation.tag, name: label, nation: label, nick });
  const full = render(nation.name);
  return (full.length <= NICK_LIMIT ? full : render(nation.tag)).slice(0, NICK_LIMIT);
}
const WW3_ROSTER = JSON.parse(readFileSync(new URL("../assets/ww3-roster.json", import.meta.url), "utf8"));
export const MIGRATIONS = [
  "\n    CREATE TABLE registration_settings (\n        guild_id          INTEGER PRIMARY KEY,\n        is_open           INTEGER NOT NULL DEFAULT 1,\n        max_choices       INTEGER NOT NULL DEFAULT 3,\n        review_channel_id INTEGER,\n        prefix_format     TEXT    NOT NULL DEFAULT '[{tag}] {name}'\n    );\n    CREATE TABLE registration_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    CREATE TABLE registration_nations (\n        id       INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id INTEGER NOT NULL,\n        name     TEXT    NOT NULL COLLATE NOCASE,\n        tag      TEXT    NOT NULL,\n        capacity INTEGER NOT NULL DEFAULT 0,\n        role_id  INTEGER,\n        enabled  INTEGER NOT NULL DEFAULT 1,\n        position INTEGER NOT NULL DEFAULT 0,\n        UNIQUE (guild_id, name)\n    );\n    CREATE TABLE registration_requests (\n        id                INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id          INTEGER NOT NULL,\n        user_id           INTEGER NOT NULL,\n        status            TEXT    NOT NULL DEFAULT 'pending',\n        choices           TEXT    NOT NULL DEFAULT '[]',\n        nation_id         INTEGER,\n        reviewer_id       INTEGER,\n        note              TEXT,\n        review_channel_id INTEGER,\n        review_message_id INTEGER,\n        base_name         TEXT,\n        created_at        REAL    NOT NULL,\n        decided_at        REAL\n    );\n    CREATE UNIQUE INDEX registration_one_pending\n        ON registration_requests (guild_id, user_id) WHERE status = 'pending';\n    CREATE INDEX registration_req_user ON registration_requests (guild_id, user_id);\n    ",
  `ALTER TABLE registration_settings ADD COLUMN roster_initialized INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE registration_settings ADD COLUMN application_channel_id INTEGER;
   ALTER TABLE registration_requests ADD COLUMN application_channel_id INTEGER;
   ALTER TABLE registration_requests ADD COLUMN application_note TEXT;
   ALTER TABLE registration_requests ADD COLUMN alert_message_id INTEGER;
   ALTER TABLE registration_requests ADD COLUMN decision_notice_id INTEGER;
   ALTER TABLE registration_requests ADD COLUMN review_sync INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE registration_requests ADD COLUMN review_attempt_at REAL NOT NULL DEFAULT 0;
   UPDATE registration_requests SET review_sync = 1 WHERE status = 'pending' AND review_message_id IS NULL;
   CREATE TABLE registration_thread_reviewers (
     request_id INTEGER NOT NULL REFERENCES registration_requests(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL,
     checked_at REAL NOT NULL,
     PRIMARY KEY (request_id, user_id)
   );
   CREATE INDEX registration_thread_reviewers_user ON registration_thread_reviewers(user_id, request_id);
   CREATE INDEX registration_thread_reviewers_check ON registration_thread_reviewers(checked_at);
   CREATE INDEX registration_review_sync ON registration_requests(review_sync, review_attempt_at) WHERE review_sync = 1;
   CREATE INDEX registration_nation_usage ON registration_requests(guild_id, nation_id) WHERE status = 'approved';`,
  `ALTER TABLE registration_requests ADD COLUMN panel_id INTEGER REFERENCES panels(id) ON DELETE SET NULL;
   CREATE TABLE registration_briefings (
     guild_id INTEGER NOT NULL,
     user_id INTEGER NOT NULL,
     panel_id INTEGER NOT NULL,
     fingerprint TEXT NOT NULL,
     PRIMARY KEY (guild_id, user_id, panel_id)
   );`,
];
export const DEFAULT_TEXTS = {
  apply_title: "Choose your nation",
  apply_intro:
    "Pick nations from the lists below, favourite first. Staff will assign you a nation.",
  rank_placeholder: "Choice #{rank}",
  submit_button: "Submit",
  cancel_button: "Cancel",
  approve_button: "Approve",
  deny_button: "Deny",
  submitted_msg:
    "Your request was submitted. You will get a message once staff decide.",
  closed_msg: "Registration is closed right now.",
  already_pending_msg:
    "You already have a pending request. Cancel it first with `/rp → Registration → Cancel`.",
  already_registered_msg:
    "You are already registered with **{nation}**. Ask staff if you need a change.",
  need_first_choice_msg: "Please pick at least your first choice.",
  duplicate_msg:
    "You picked the same nation twice. Each choice must be different.",
  no_nations_msg: "No nations are available yet. Please check back later.",
  cancelled_msg: "Your request was cancelled.",
  nothing_to_cancel_msg: "You have no pending request.",
  review_title: "Registration request #{id}",
  review_body: "{user} wants to join.\n{choices}",
  review_approved: "Approved: **{nation}** by {reviewer}",
  review_denied: "Denied by {reviewer}. Reason: {reason}",
  review_cancelled: "Cancelled by the player.",
  approved_dm: "You were accepted into **{nation}** on {guild}. Welcome!",
  profile_prompt: "Your assigned nation is on your profile. Open `/rp` → **Profiles** → **Bio** to add anything you’d like to share.",
  denied_dm: "Your registration on {guild} was denied. Reason: {reason}",
  default_deny_reason: "No reason given.",
  status_none: "You have not registered yet.",
  status_pending: "Your request is pending. Your choices:\n{choices}",
  status_approved: "You are registered with **{nation}**.",
  status_denied: "Your last request was denied. Reason: {reason}",
  nations_title: "Nations",
  nations_empty: "No nations have been added yet.",
  status_title: "Your registration",
  slots_full: "full",
  slots_open: "{free} of {capacity} slots open",
  slots_unlimited: "open",
  not_staff_msg: "Only staff can review requests.",
  deny_reason_label: "Reason (optional)",
  unavailable_msg: "That nation is no longer available.",
  nation_full_msg: "**{nation}** is full.",
  already_decided_msg: "That request was already handled.",
  approved_msg: "Approved {user} into **{nation}**.",
  denied_msg: "Denied the request.",
  role_warning: "Note: {problem}",
};
/** str.format that leaves unknown {placeholders} untouched instead of raising. */
export function fmt(template, values = {}) {
  try {
    return formatText(template, { ...values }, true);
  } catch (error) {
    if (isInstance(error, [ValueError, IndexError, KeyError, AttributeError])) {
      return template;
    } else {
      throw error;
    }
  }
}

export function parse_role_id(raw) {
  const digits = replacePattern("\\D", "", asText(raw || ""));
  const value = hasValue(digits) ? integer(digits) : 0;
  return value || null;
}

export function default_tag(name) {
  const letters = replacePattern("[^A-Za-z0-9]", "", name);
  return (
    hasValue(slice(letters, 0, 3)) ? slice(letters, 0, 3) : slice(name, 0, 3)
  ).toUpperCase();
}

/**
 * Parse an uploaded nation list: JSON (names or objects with name/tag/capacity/role_id) or
 * text/CSV lines `name | tag | capacity | role_id` (delimiter | ; , or tab). Raises RegError
 * listing the problems found; nothing is written here.
 */
export function parse_nation_file(raw, filename) {
  let capacity, cells, data, delim, extra, lines, tag, where;
  const rows = [];
  const errors = [];
  if (hasValue(filename.toLowerCase().endsWith(".json"))) {
    try {
      data = parseJSON(raw);
    } catch (error) {
      if (isInstance(error, SyntaxError)) {
        const e = error;
        throw new RegError(`That isn't valid JSON: ${asText(e)}`);
      } else {
        throw error;
      }
    }
    if (hasValue(isInstance(data, Object))) {
      data = getValue(data, "nations", []);
    }
    if (!hasValue(isInstance(data, Array))) {
      throw new RegError(
        "JSON must be a list (or an object with a `nations` list).",
      );
    }
    for (const [i, entry] of enumerate(data, 1)) {
      const item = typeof entry === "string" ? { name: entry } : entry;
      if (!hasValue(isInstance(item, Object))) {
        errors.push(`Entry ${asText(i)}: must be a name or an object.`);
        continue;
      }
      rows.push({
        line: i,
        name: asText(getValue(item, "name", "")).trim(),
        tag: asText(getValue(item, "tag") || "").trim(),
        capacity: getValue(item, "capacity", 1),
        role_id: getValue(item, "role_id"),
      });
    }
  } else {
    lines = [...enumerate(raw.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/), 1)]
      .filter(
        ([n, s]) => hasValue(s.trim()) && !hasValue(s.trim().startsWith("#")),
      )
      .map(([n, s]) => [n, s.trim()]);
    for (const [idx, [n, line]] of enumerate(lines)) {
      delim = contains(line, "|")
        ? "|"
        : contains(line, "\t")
          ? "\t"
          : contains(line, ";")
            ? ";"
            : ",";
      cells = [...iterable(csvRow(line, delim))].map((c) => c.trim());
      if (idx === 0 && contains(["name", "nation"], cells[0].toLowerCase())) {
        continue;
      }
      rows.push({
        line: n,
        name: cells[0],
        tag: lengthOf(cells) > 1 ? cells[1] : "",
        capacity: lengthOf(cells) > 2 ? cells[2] : 1,
        role_id: lengthOf(cells) > 3 ? cells[3] : null,
      });
    }
  }
  const out = [];
  const seen = new Set();
  for (const r of iterable(rows)) {
    where = `Line ${asText(r["line"])}`;
    if (!hasValue(r["name"]) || lengthOf(r["name"]) > 80) {
      errors.push(`${asText(where)}: the name must be 1-80 characters.`);
      continue;
    }
    if (contains(seen, r["name"].toLowerCase())) {
      errors.push(
        `${asText(where)}: duplicate nation \`${asText(r["name"])}\`.`,
      );
      continue;
    }
    seen.add(r["name"].toLowerCase());
    tag = hasValue(r["tag"]) ? r["tag"] : default_tag(r["name"]);
    if (lengthOf(tag) > 8) {
      errors.push(
        `${asText(where)}: the tag \`${asText(tag)}\` is longer than 8 characters.`,
      );
      continue;
    }
    try {
      capacity = integer(r["capacity"] || 0);
      if (!Number.isSafeInteger(capacity) || capacity < 0) {
        throw new ValueError();
      }
    } catch (error) {
      if (isInstance(error, [TypeError, ValueError])) {
        errors.push(
          `${asText(where)}: capacity must be a whole number, 0 or more.`,
        );
        continue;
      } else {
        throw error;
      }
    }
    out.push({
      name: r["name"],
      tag,
      capacity,
      role_id: parse_role_id(r["role_id"]),
    });
  }
  if (lengthOf(out) > MAX_NATIONS) {
    errors.push(
      `At most ${asText(MAX_NATIONS)} nations are supported (found ${asText(lengthOf(out))}).`,
    );
  }
  if (hasValue(errors)) {
    extra =
      lengthOf(errors) > 15
        ? `
...and ${asText(lengthOf(errors) - 15)} more.`
        : "";
    throw new RegError([...iterable(slice(errors, 0, 15))].join("\n") + extra);
  }
  if (!hasValue(out)) {
    throw new RegError("The file contains no nations.");
  }
  return out;
}

export class Registration extends commands.GroupCog {
  static commandGroup = {
    name: "registration",
    description: "Choose and get approved for a nation",
  };
  static slashCommands = [
    { name: "apply", description: "Rank your nation choices", method: "apply" },
    { name: "apply_for_a_character", description: "Apply for a character in a specific RP", method: "applyForCharacter" },
    { name: "character_application_status", description: "Check or withdraw your character application", method: "characterStatus" },
    { name: "character_tools", description: "Open your approved RP character’s tools", method: "characterTools",
      visible: (interaction) => interaction.client.get_cog("Characters").assignments(interaction).length > 0 },
    { name: "my_rp_loans", description: "Review loans issued to or by you in an RP", method: "myRPLoans",
      visible: (interaction) => interaction.client.get_cog("Characters").hasLoans(interaction) },
    {
      name: "status",
      description: "See your registration status",
      method: "status",
    },
    {
      name: "cancel",
      description: "Cancel your pending request",
      method: "cancel",
    },
    {
      name: "pending",
      description: "List pending requests (staff)",
      method: "pending",
      permission: "staff",
    },
    {
      name: "approve",
      description: "Choose a pending application and assign a nation",
      method: "approve",
      permission: "staff",
    },
    {
      name: "deny",
      description: "Deny a request (staff)",
      method: "deny",
      permission: "staff",
      options: [
        { name: "request", type: "Integer", required: true },
        { name: "reason", type: "String", required: false },
      ],
    },
    {
      name: "reset",
      description: "Undo a player's registration so they can reapply (staff)",
      method: "reset",
      permission: "staff",
      options: [{ name: "member", type: "User", required: true }],
    },
    {
      name: "setup",
      description:
        "Review channel, choice limit, open/closed, nickname format (staff)",
      method: "setup_",
      permission: "staff",
      options: [
        { name: "review_channel", type: "Channel", required: false, description: "An existing #applications channel" },
        {
          name: "max_choices",
          type: "Integer",
          required: false,
          min_value: 1,
          max_value: 5,
        },
        { name: "is_open", type: "Boolean", required: false },
        { name: "prefix_format", type: "String", required: false },
      ],
    },
    {
      name: "nations",
      description: "List nations with capacity and roles (staff)",
      method: "nations_cmd",
      permission: "staff",
    },
    {
      name: "nation_add",
      description: "Add a nation (opens a form) (staff)",
      method: "nation_add",
      permission: "staff",
    },
    {
      name: "nation_edit",
      description: "Edit a nation (opens a form) (staff)",
      method: "nation_edit",
      permission: "staff",
      options: [{ name: "nation", type: "String", required: true }],
    },
    {
      name: "nation_remove",
      description: "Remove a nation (staff)",
      method: "nation_remove",
      permission: "staff",
      options: [{ name: "nation", type: "String", required: true }],
    },
    {
      name: "nations_upload",
      description: "Replace or add nations from a file (staff)",
      method: "nations_upload",
      permission: "staff",
      options: [
        {
          name: "file",
          type: "Attachment",
          required: true,
          description:
            "JSON, or text/CSV lines: name | tag | capacity | role_id",
        },
        {
          name: "mode",
          type: "String",
          required: false,
          description: "replace disables omitted nations; add keeps active entries",
          choices: [
            { name: "replace", value: "replace" },
            { name: "add", value: "add" },
          ],
        },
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
    this.reviews = new ApplicationReview(this);
    this.briefing = new RegistrationBriefing(this);
    this.memberUpdates = new KeyedQueue();
    this.roleUpdates = new KeyedQueue();
  }
  async cog_load() {
    this.bot.add_dynamic_items(ReviewButton);
    this.bot.panels.register_provider(
      "registration_nations",
      this.nations_page,
    );
    this.bot.panels.register_provider("registration_status", this.status_page);
    this.bot.events.subscribe("registration_apply", this.on_apply_event, {
      owner: this,
    });
  }
  async cog_unload() {
    await this.reviews.stop();
    this.bot.remove_dynamic_items(ReviewButton);
    this.bot.panels.unregister_provider("registration_nations");
    this.bot.panels.unregister_provider("registration_status");
    this.bot.events.unsubscribe_owner(this);
  }
  cog_ready() {
    this.reviews.start();
  }
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, RegError))) {
      await this.say(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, key, values = {}) {
    const row = this.db.fetchone(
      "SELECT value FROM registration_texts WHERE guild_id = ? AND key = ?",
      [guild_id, key],
    );
    return fmt(
      hasValue(row) ? row["value"] : getValue(DEFAULT_TEXTS, key, key),
      { ...values },
    );
  }
  async set_text(interaction, key, value) {
    let msg;
    const gid = interaction.guild_id || 0;
    if (!contains(DEFAULT_TEXTS, key)) {
      throw new RegError(`Unknown text key \`${asText(key)}\`.`);
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO registration_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = `Text \`${asText(key)}\` saved.`;
    } else {
      this.db.execute(
        "DELETE FROM registration_texts WHERE guild_id = ? AND key = ?",
        [gid, key],
      );
      msg = `Text \`${asText(key)}\` reset to its default.`;
    }
    await this.say(interaction, msg);
  }
  async settings(guild_id) {
    this.db.execute(
      "INSERT OR IGNORE INTO registration_settings (guild_id) VALUES (?)",
      [guild_id],
    );
    return this.db.fetchone(
      "SELECT * FROM registration_settings WHERE guild_id = ?",
      [guild_id],
    );
  }
  async say(interaction, text, { error = false } = {}) {
    const view = theme.notice_view("Registration", text, {
      accent: hasValue(error) ? theme.CRIMSON : theme.GOLD,
    });
    if (hasValue(interaction.response.is_done())) {
      await interaction.followup.send({ view, ephemeral: true });
    } else {
      await interaction.response.send_message({ view, ephemeral: true });
    }
  }
  async can_review(member) {
    return await is_staff(this.db, member);
  }
  /** Nations with live usage. `slots` is a display string built from admin-editable texts. */
  async nations(guild_id, { enabled_only = false } = {}) {
    let d;
    let sql =
      "SELECT n.*, (SELECT COUNT(*) FROM registration_requests r WHERE r.guild_id = n.guild_id AND r.nation_id = n.id AND r.status = 'approved') AS used FROM registration_nations n WHERE n.guild_id = ?";
    if (hasValue(enabled_only)) {
      sql += " AND n.enabled = 1";
    }
    const rows = this.db.fetchall(sql + " ORDER BY n.position, n.id", [
      guild_id,
    ]);
    const out = [];
    for (const r of iterable(rows)) {
      d = r;
      if (d["capacity"] <= 0) {
        d["slots"] = await this.t(guild_id, "slots_unlimited");
      } else if (d["used"] >= d["capacity"]) {
        d["slots"] = await this.t(guild_id, "slots_full");
      } else {
        d["slots"] = await this.t(guild_id, "slots_open", {
          free: d["capacity"] - d["used"],
          capacity: d["capacity"],
        });
      }
      out.push(d);
    }
    return out;
  }
  async find_nation(guild_id, ref) {
    ref = ref.trim();
    const row = this.db.fetchone(
      "SELECT * FROM registration_nations WHERE guild_id = ? AND (name = ? OR id = ?)",
      [guild_id, ref, hasValue(/^\d+$/.test(ref)) ? integer(ref) : -1],
    );
    if (!hasValue(row)) {
      throw new RegError(`Nation \`${asText(ref)}\` not found.`);
    }
    return row;
  }
  async save_nation(
    interaction,
    nation_id,
    { name, tag, capacity, role, enabled } = {},
  ) {
    let cap, count;
    const gid = interaction.guild_id || 0;
    name = name.trim();
    if (!hasValue(name)) {
      throw new RegError("The name can't be empty.");
    }
    try {
      cap = integer(capacity.trim() || 1);
      if (!Number.isSafeInteger(cap) || cap < 0) {
        throw new ValueError();
      }
    } catch (error) {
      if (isInstance(error, ValueError)) {
        throw new RegError("Capacity must be a whole number, 0 or more.");
      } else {
        throw error;
      }
    }
    const role_id = parse_role_id(role);
    if (role_id && this.bot.get_cog("Characters")?.usesRole(role_id)) {
      throw new RegError("That role belongs to an RP character. Choose a dedicated nation role.");
    }
    if (
      hasValue(role_id) &&
      hasValue(interaction.guild) &&
      interaction.guild.get_role(role_id) === null
    ) {
      throw new RegError("That role doesn't exist in this server.");
    }
    const is_on = !contains(
      ["no", "n", "false", "0", "off"],
      enabled.trim().toLowerCase(),
    );
    tag = ((value) => (hasValue(value) ? value : default_tag(name)))(
      tag.trim(),
    );
    const clash = this.db.fetchone(
      "SELECT id FROM registration_nations WHERE guild_id = ? AND name = ? AND id != ?",
      [gid, name, hasValue(nation_id) ? nation_id : -1],
    );
    if (hasValue(clash)) {
      throw new RegError(`A nation named \`${asText(name)}\` already exists.`);
    }
    if (nation_id === null) {
      count = this.db.fetchval(
        "SELECT COUNT(*) FROM registration_nations WHERE guild_id = ? AND enabled = 1",
        [gid],
        0,
      );
      if (count >= MAX_NATIONS) {
        throw new RegError(
          `At most ${asText(MAX_NATIONS)} nations are supported.`,
        );
      }
      this.db.execute(
        "INSERT INTO registration_nations (guild_id, name, tag, capacity, role_id, enabled, position) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [gid, name, tag, cap, role_id, integer(is_on), count],
      );
      this.bot.events.publish_nowait("registration_roster_changed", gid);
      await this.say(interaction, `Nation **${asText(name)}** added.`);
    } else {
      this.db.execute(
        "UPDATE registration_nations SET name=?, tag=?, capacity=?, role_id=?, enabled=? WHERE id=? AND guild_id=?",
        [name, tag, cap, role_id, integer(is_on), nation_id, gid],
      );
      this.bot.events.publish_nowait("registration_roster_changed", gid);
      await this.say(interaction, `Nation **${asText(name)}** updated.`);
    }
  }
  initializeRoster(guildId) {
    this.db.transaction(() => {
      this.db.execute("INSERT OR IGNORE INTO registration_settings (guild_id) VALUES (?)", [guildId]);
      const initialized = this.db.fetchval("SELECT roster_initialized FROM registration_settings WHERE guild_id = ?", [guildId]);
      if (initialized) return;
      const hasNations = this.db.fetchval("SELECT 1 FROM registration_nations WHERE guild_id = ? LIMIT 1", [guildId]);
      const hasHistory = this.db.fetchval("SELECT 1 FROM registration_requests WHERE guild_id = ? LIMIT 1", [guildId]);
      if (!hasNations && !hasHistory) {
        for (const [position, nation] of WW3_ROSTER.entries()) {
          this.db.execute(
            "INSERT INTO registration_nations (guild_id, name, tag, capacity, position) VALUES (?, ?, ?, ?, ?)",
            [guildId, nation.name, nation.tag, nation.capacity, position],
          );
        }
      }
      this.db.execute("UPDATE registration_settings SET roster_initialized = 1 WHERE guild_id = ?", [guildId]);
    });
  }
  async checkApplicationOpen(interaction) {
    const gid = interaction.guild_id;
    const cfg = await this.settings(gid);
    if (!cfg.is_open) throw new RegError(await this.t(gid, "closed_msg"));
    const approved = await this._approved(gid, interaction.user.id);
    if (approved) throw new RegError(await this.t(gid, "already_registered_msg", { nation: approved.nation }));
    if (await this._pending(gid, interaction.user.id)) throw new RegError(await this.t(gid, "already_pending_msg"));
    return cfg;
  }
  async open_apply(interaction, panelKey) {
    await this.checkApplicationOpen(interaction);
    await this.briefing.open(interaction, panelKey);
  }
  async showApplication(interaction, panel, edit) {
    let labels;
    const gid = interaction.guild_id;
    const cfg = await this.checkApplicationOpen(interaction);
    this.initializeRoster(gid);
    const nations = (await this.nations(gid, { enabled_only: true })).filter(
      (nation) => nation.capacity === 0 || nation.used < nation.capacity,
    );
    if (!nations.length) throw new RegError(await this.t(gid, "no_nations_msg"));
    labels = await (async () => {
      const _results8 = {};
      for (const k of [
        "apply_title",
        "apply_intro",
        "rank_placeholder",
        "submit_button",
        "cancel_button",
      ]) {
        Object.defineProperty(_results8, k, {
          value: await this.t(gid, k),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return _results8;
    })();
    labels = {
      title: labels["apply_title"],
      intro: panel ? `**${escapeMarkdown(panel.title || panel.key)}**\n${labels["apply_intro"]}` : labels["apply_intro"],
      placeholder: labels["rank_placeholder"],
      submit: labels["submit_button"],
      cancel: labels["cancel_button"],
    };
    const view = new ApplyView(
      this,
      interaction.user.id,
      nations,
      cfg["max_choices"],
      labels,
      { picks: [], note: "", panelId: panel?.id ?? null },
    );
    if (edit) await interaction.response.edit_message({ view });
    else await interaction.response.send_message({ view, ephemeral: true });
  }
  async submit(interaction, choices, note = "", panelId = null) {
    const gid = interaction.guild_id;
    const uid = interaction.user.id;
    const cfg = await this.settings(gid);
    if (!cfg.is_open) throw new RegError(await this.t(gid, "closed_msg"));
    if (!choices.length) throw new RegError(await this.t(gid, "need_first_choice_msg"));
    if (choices.length > cfg.max_choices) throw new RegError("Too many nation choices.");
    if (new Set(choices.map(String)).size !== choices.length) throw new RegError(await this.t(gid, "duplicate_msg"));
    const panel = await this.briefing.availablePanel(interaction, panelId);
    await interaction.response.defer({ ephemeral: true });

    const result = this.db.transaction(() => {
      const approved = this.db.fetchone(
        "SELECT n.name FROM registration_requests r LEFT JOIN registration_nations n ON n.id = r.nation_id WHERE r.guild_id = ? AND r.user_id = ? AND r.status = 'approved'",
        [gid, uid],
      );
      if (approved) return { error: "already_registered_msg", values: { nation: approved.name ?? "your nation" } };
      if (this.db.fetchval("SELECT 1 FROM registration_requests WHERE guild_id = ? AND user_id = ? AND status = 'pending'", [gid, uid])) {
        return { error: "already_pending_msg" };
      }
      this.briefing.requireCompleted(interaction, panel);
      for (const id of choices) {
        const nation = this.nationUsage(gid, id);
        if (!nation?.enabled) return { error: "unavailable_msg" };
        if (nation.capacity > 0 && nation.used >= nation.capacity) return { error: "nation_full_msg", values: { nation: nation.name } };
      }
      const id = this.db.execute(
        "INSERT INTO registration_requests (guild_id, user_id, choices, base_name, created_at, application_note, panel_id, review_sync) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
        [gid, uid, dumps(choices), interaction.user.display_name, unixTime(), note.trim().slice(0, 1000), panelId],
      );
      return { id };
    });
    if (result.error) throw new RegError(await this.t(gid, result.error, result.values));

    const thread = await this.reviews.sync(gid, result.id);
    const text = await this.t(gid, "submitted_msg");
    await this.say(interaction, thread ? text + "\nDiscussion: <#" + thread + ">." :
      "Application #" + result.id + " is saved. The bot will retry Discord delivery. Check Registration → Status for updates.");
    await this.bot.events.publish("registration_submitted", gid, {
      user_id: uid, request_id: result.id, choices,
      reviewNotified: Boolean(this.reviews.request(gid, result.id).alert_message_id),
    });
    log.info("Application %s submitted in guild %s (thread %s)", result.id, gid, thread);
  }

  nationUsage(gid, id) {
    return this.db.fetchone(
      "SELECT n.*, (SELECT COUNT(*) FROM registration_requests r WHERE r.guild_id = n.guild_id AND r.nation_id = n.id AND r.status = 'approved') AS used FROM registration_nations n WHERE n.guild_id = ? AND n.id = ?",
      [gid, id],
    );
  }

  async cancel_request(interaction) {
    const gid = interaction.guild_id;
    const req = await this._pending(gid, interaction.user.id);
    const changed = req && this.db.conn.execute(
      "UPDATE registration_requests SET status = 'cancelled', decided_at = ?, review_sync = 1 WHERE id = ? AND guild_id = ? AND status = 'pending'",
      [unixTime(), req.id, gid],
    ).rowcount;
    if (!changed) throw new RegError(await this.t(gid, "nothing_to_cancel_msg"));
    await interaction.response.defer({ ephemeral: true });
    await this.finishReview(interaction.guild, req, await this.t(gid, "review_cancelled"));
    await this.say(interaction, await this.t(gid, "cancelled_msg"));
    await this.bot.events.publish("registration_cancelled", gid, { user_id: interaction.user.id, request_id: req.id });
    log.info("Application %s cancelled in guild %s", req.id, gid);
  }
  async _approved(gid, uid) {
    return this.db.fetchone(
      "SELECT r.*, n.name AS nation FROM registration_requests r LEFT JOIN registration_nations n ON n.id = r.nation_id WHERE r.guild_id = ? AND r.user_id = ? AND r.status = 'approved'",
      [gid, uid],
    );
  }
  async _pending(gid, uid) {
    return this.db.fetchone(
      "SELECT * FROM registration_requests WHERE guild_id = ? AND user_id = ? AND status = 'pending'",
      [gid, uid],
    );
  }
  async _choice_names(gid, choices) {
    const names = await (async () => {
      const _results10 = {};
      for (const r of iterable(
        this.db.fetchall(
          "SELECT id, name FROM registration_nations WHERE guild_id = ?",
          [gid],
        ),
      )) {
        Object.defineProperty(_results10, r["id"], {
          value: r["name"],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return _results10;
    })();
    return (
      [
        ...iterable(
          [...enumerate(choices, 1)].map(
            ([i, c]) => `${asText(i)}. ${asText(getValue(names, c, "?"))}`,
          ),
        ),
      ].join("\n") || "-"
    );
  }
  async _review_view(gid, req_id, uid, choices, status_line = "", live = true) {
    const body = await this.t(gid, "review_body", {
      user: `<@${asText(uid)}>`,
      choices: await this._choice_names(gid, choices),
    });
    const children = [
      theme.text(
        `## ${asText(await this.t(gid, "review_title", { id: req_id }))}`,
      ),
      theme.text(body),
    ];
    if (hasValue(status_line)) {
      children.push(theme.text(status_line));
    }
    if (hasValue(live)) {
      children.push(
        new ui.ActionRow(
          new ReviewButton("a", req_id, await this.t(gid, "approve_button"), "✅"),
          new ReviewButton("d", req_id, await this.t(gid, "deny_button"), "❌"),
        ),
      );
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  async finishReview(guild, request, statusLine) {
    if (!request.application_channel_id && request.review_message_id) {
      await this._close_review(guild, request, statusLine);
    }
    await this.reviews.sync(request.guild_id, request.id);
    return Boolean(this.reviews.request(request.guild_id, request.id)?.decision_notice_id);
  }
  async _close_review(guild, req, status_line) {
    let channel, choices;
    if (guild === null || !hasValue(req["review_message_id"])) {
      return;
    }
    try {
      channel = guild.get_channel(req["review_channel_id"]);
      if (channel === null) {
        return;
      }
      choices = loads(req["choices"]);
      await channel.get_partial_message(req["review_message_id"]).edit({
        view: await this._review_view(
          guild.id,
          req["id"],
          req["user_id"],
          choices,
          status_line,
          false,
        ),
      });
    } catch (error) {
      if (isInstance(error, discord.HTTPException)) {
        log.warning(
          "Could not update review message for request %s",
          req["id"],
        );
      } else {
        throw error;
      }
    }
  }
  /** Approve button: let staff choose which nation to give before anything is decided. */
  async open_assign(interaction, req_id) {
    const gid = interaction.guild_id;
    if (!await this.can_review(interaction.user)) throw new RegError(await this.t(gid, "not_staff_msg"));
    const req = this.db.fetchone("SELECT * FROM registration_requests WHERE id = ? AND guild_id = ?", [req_id, gid]);
    if (req?.status !== "pending") throw new RegError(await this.t(gid, "already_decided_msg"));
    const open = (await this.nations(gid, { enabled_only: true })).filter((n) => !n.capacity || n.used < n.capacity);
    const choices = loads(req.choices);
    const ranked = (Array.isArray(choices) ? choices : [])
      .map((id, index) => ({ ...open.find((n) => String(n.id) === String(id)), rank: index + 1 }))
      .filter((n) => n.id !== undefined);
    const others = open.filter((n) => !ranked.some((r) => r.id === n.id));
    await interaction.response.send_message({
      view: new AssignView(this, interaction.user.id, req, ranked, others, await this.t(gid, "no_nations_msg")),
      ephemeral: true,
    });
  }
  async approve_request(interaction, req_id, nation_id) {
    const gid = interaction.guild_id;
    const guild = interaction.guild;
    if (!await this.can_review(interaction.user)) throw new RegError(await this.t(gid, "not_staff_msg"));
    await interaction.response.defer({ ephemeral: true });
    const result = this.db.transaction(() => {
      const req = this.db.fetchone("SELECT * FROM registration_requests WHERE id = ? AND guild_id = ?", [req_id, gid]);
      if (req?.status !== "pending") return { error: "already_decided_msg" };
      const previous = this.db.fetchval(
        "SELECT 1 FROM registration_requests WHERE guild_id = ? AND user_id = ? AND status = 'approved'", [gid, req.user_id],
      );
      if (previous) return { error: "already_registered_msg", values: { nation: "another nation" } };

      const choices = nation_id == null ? loads(req.choices) : [nation_id];
      const candidates = choices.map((id) => this.nationUsage(gid, id)).filter((nation) => nation?.enabled);
      const nation = candidates.find((candidate) => !candidate.capacity || candidate.used < candidate.capacity);
      if (!nation) return candidates.length
        ? { error: "nation_full_msg", values: { nation: candidates[0].name } }
        : { error: "unavailable_msg" };
      this.db.execute(
        "UPDATE registration_requests SET status = 'approved', nation_id = ?, reviewer_id = ?, decided_at = ?, review_sync = 1 WHERE id = ? AND guild_id = ? AND status = 'pending'",
        [nation.id, interaction.user.id, unixTime(), req_id, gid],
      );
      return { req, nation };
    });
    if (result.error) throw new RegError(await this.t(gid, result.error, result.values));

    const { req, nation } = result;
    log.info("Application %s approved in guild %s by %s (nation %s)", req_id, gid, interaction.user.id, nation.id);
    this.bot.events.publish_nowait("registration_approved", gid, {
      user_id: req.user_id, request_id: req_id, nation_id: nation.id, nation_name: nation.name,
      tag: nation.tag, role_id: nation.role_id, reviewer_id: interaction.user.id,
    });
    const warnings = await this.memberUpdates.run(String(gid) + ":" + req.user_id, async () => {
      if ((await this._approved(gid, req.user_id))?.id !== req_id) return [];
      let member = guild?.get_member?.(req.user_id);
      if (!member) {
        try {
          member = await guild?.fetch_member?.(req.user_id);
        } catch (error) {
          if (error.code !== 10007) {
            log.warning("Could not load applicant %s in guild %s: %s", req.user_id, gid, error.message);
            return ["the bot could not load the member to assign their role or nickname"];
          }
        }
      }
      if (!member) return ["the player is no longer in this server"];
      return this._apply_member(guild, member, nation, await this.settings(gid));
    });
    const notified = await this.finishReview(guild, req, await this.t(gid, "review_approved", {
      nation: nation.name, reviewer: "staff",
    }));
    if (!notified) {
      const approval = await this.t(gid, "approved_dm", { nation: nation.name, guild: guild?.name ?? "" });
      await this._dm(req.user_id, `${approval}\n\n${await this.t(gid, "profile_prompt")}`);
    }
    const lines = [await this.t(gid, "approved_msg", { user: "<@" + req.user_id + ">", nation: nation.name })];
    for (const problem of warnings) lines.push(await this.t(gid, "role_warning", { problem }));
    await this.say(interaction, lines.join("\n"));
  }
  /** The nation's role: the saved one, else a harmless role with the same name, else a new one. */
  async _nation_role(guild, nationId) {
    return this.roleUpdates.run(String(guild.id) + ":" + nationId, async () => {
      const nation = this.nationUsage(guild.id, nationId);
      const saved = nation.role_id ? guild.get_role(nation.role_id) : null;
      if (saved) return saved;
      if (!guild.me.guild_permissions.manage_roles) throw new RegError("I need the Manage Roles permission");
      const existing = guild.find_role(nation.name);
      const role = existing && !existing.managed && !existing.elevated && existing < guild.me.top_role &&
        !this.bot.get_cog("Characters")?.usesRole(existing.id)
        ? existing
        : await guild.create_role({ name: nation.name, reason: "Nation registration" });
      this.db.execute("UPDATE registration_nations SET role_id = ? WHERE id = ? AND guild_id = ?", [role.id, nationId, guild.id]);
      return role;
    });
  }
  /** Give the nation role and set the nickname prefix. Returns problems (never raises for permissions). */
  async _apply_member(guild, member, nation, cfg) {
    const problems = [];
    let role = null;
    try {
      role = await this._nation_role(guild, nation.id);
    } catch (error) {
      if (!isInstance(error, [RegError, discord.HTTPException])) throw error;
      problems.push(`I couldn't create the ${nation.name} role (check Manage Roles)`);
    }
    if (role) {
      if (role >= guild.me.top_role || !guild.me.guild_permissions.manage_roles) {
        problems.push(`I can't give ${role.name} (it must sit below my highest role and I need Manage Roles)`);
      } else {
        try {
          await member.add_roles(role, { reason: "Registration approved" });
        } catch (error) {
          if (!isInstance(error, discord.HTTPException)) throw error;
          problems.push(`giving ${role.name} failed`);
        }
      }
    }
    const base = this._strip_prefix(guild.id, member);
    const problem = await this._set_nick(guild, member, nationNickname(cfg, nation, base), "Registration approved");
    if (problem) problems.push(problem);
    return problems;
  }
  async _set_nick(guild, member, nick, reason) {
    if (member.id === guild.owner_id || !(member.top_role < guild.me.top_role)) {
      return "I can't change this member's nickname (server owner or higher role)";
    }
    try {
      await member.edit({ nick, reason });
    } catch (error) {
      if (!isInstance(error, discord.HTTPException)) throw error;
      return "I couldn't change the nickname (check Manage Nicknames)";
    }
    return null;
  }
  /** The player's own name, without a nation prefix the bot added earlier. */
  _strip_prefix(guild_id, member) {
    const current = member.nick || member.display_name || member.name;
    const nations = this.db.fetchall("SELECT name, tag FROM registration_nations WHERE guild_id = ?", [guild_id]);
    const known = new Set(nations.flatMap((n) => [n.name.toLowerCase(), n.tag.toLowerCase()]));
    const match = current.match(/^\[([^\]]{1,80})\]\s*(.*)$/);
    if (!match || !known.has(match[1].toLowerCase())) return current;
    const rest = match[2].trim();
    // Nicknames from the old format held only the nation name, so fall back to the account name.
    return rest && !known.has(rest.toLowerCase()) ? rest : member.name;
  }
  async deny_request(interaction, req_id, reason) {
    const gid = interaction.guild_id;
    if (!await this.can_review(interaction.user)) throw new RegError(await this.t(gid, "not_staff_msg"));
    await interaction.response.defer({ ephemeral: true });
    reason = reason.trim().slice(0, 300) || await this.t(gid, "default_deny_reason");
    const req = this.db.fetchone("SELECT * FROM registration_requests WHERE id = ? AND guild_id = ?", [req_id, gid]);
    const changed = req && this.db.conn.execute(
      "UPDATE registration_requests SET status = 'denied', reviewer_id = ?, note = ?, decided_at = ?, review_sync = 1 WHERE id = ? AND guild_id = ? AND status = 'pending'",
      [interaction.user.id, reason, unixTime(), req_id, gid],
    ).rowcount;
    if (!changed) throw new RegError(await this.t(gid, "already_decided_msg"));
    log.info("Application %s rejected in guild %s by %s", req_id, gid, interaction.user.id);
    const notified = await this.finishReview(interaction.guild, req, await this.t(gid, "review_denied", {
      reviewer: "staff", reason,
    }));
    if (!notified) await this._dm(req.user_id, await this.t(gid, "denied_dm", { guild: interaction.guild?.name ?? "", reason }));
    await this.say(interaction, await this.t(gid, "denied_msg"));
    await this.bot.events.publish("registration_denied", gid, {
      user_id: req.user_id, request_id: req_id, reviewer_id: interaction.user.id, reason,
    });
  }
  async _dm(user_id, text) {
    let user;
    try {
      user = await (async (value) =>
        hasValue(value) ? value : await this.bot.fetch_user(user_id))(
        this.bot.get_user(user_id),
      );
      await user.send({ view: theme.notice_view("Registration", text) });
    } catch (error) {
      log.info("Could not DM user %s: %s", user_id, error.message);
    }
  }
  /** Undo a player's registration so they can apply again. Removes the nation role. */
  async reset_user(interaction, member) {
    let extra, role;
    const gid = interaction.guild_id || 0;
    if (!await this.can_review(interaction.user)) throw new RegError(await this.t(gid, "not_staff_msg"));
    const row = await this._approved(gid, member.id);
    if (row === null) {
      throw new RegError(
        `${asText(member.display_name)} has no approved registration.`,
      );
    }
    const nation = this.db.fetchone(
      "SELECT * FROM registration_nations WHERE id = ?",
      [row["nation_id"]],
    );
    const changed = this.db.conn.execute(
      "UPDATE registration_requests SET status = 'reset', decided_at = ? WHERE id = ? AND guild_id = ? AND status = 'approved'",
      [unixTime(), row.id, gid],
    ).rowcount;
    if (!changed) throw new RegError(await this.t(gid, "already_decided_msg"));
    this.bot.events.publish_nowait("registration_reset", gid, {
      user_id: member.id, request_id: row.id, nation_id: row.nation_id, reviewer_id: interaction.user.id,
    });
    await interaction.response.defer({ ephemeral: true });
    log.info("Nation released from application %s in guild %s by %s", row.id, gid, interaction.user.id);
    const problems = [];
    await this.memberUpdates.run(String(gid) + ":" + member.id, async () => {
      const own = this._strip_prefix(gid, member);
      if (own !== (member.nick || member.display_name || member.name) && !(await this._approved(gid, member.id))) {
        const problem = await this._set_nick(interaction.guild, member, own, "Registration reset");
        if (problem) problems.push(problem);
      }
      role = nation?.role_id ? interaction.guild?.get_role(nation.role_id) : null;
      if (!role || !contains(member.roles, role) || role >= interaction.guild.me.top_role) return;
      const approved = await this._approved(gid, member.id);
      const newRoleId = this.db.fetchval("SELECT role_id FROM registration_nations WHERE guild_id = ? AND id = ?", [gid, approved?.nation_id]);
      if (String(newRoleId) === String(role.id)) return;
      try {
        await member.remove_roles(role, { reason: "Registration reset" });
      } catch (error) {
        if (!isInstance(error, discord.HTTPException)) throw error;
        problems.push("I couldn't remove the nation role");
      }
    });
    extra = "";
    for (const p of iterable(problems)) {
      extra += "\n" + (await this.t(gid, "role_warning", { problem: p }));
    }
    await this.say(
      interaction,
      `Reset ${asText(member.mention)}. They can apply again.${asText(extra)}`,
    );
  }
  async nations_page(ctx) {
    const gid = ctx.guild.id;
    const lines = await (async () => {
      const _results19 = [];
      for (const n of iterable(
        await this.nations(gid, { enabled_only: true }),
      )) {
        _results19.push(
          `**${asText(n["name"])}** \`${asText(n["tag"])}\` - ${asText(n["slots"])}`,
        );
      }
      return _results19;
    })();
    const body = await (async (value) =>
      hasValue(value) ? value : await this.t(gid, "nations_empty"))(
      [...iterable(lines)].join("\n"),
    );
    return new PageContent({ title: await this.t(gid, "nations_title"), body });
  }
  async status_page(ctx) {
    let gid, names, uid;
    [gid, uid] = [ctx.guild.id, ctx.user.id];
    const title = await this.t(gid, "status_title");
    const approved = await this._approved(gid, uid);
    if (hasValue(approved)) {
      return new PageContent({
        title,
        body: `${await this.t(gid, "status_approved", { nation: approved.nation })}\n\n${await this.t(gid, "profile_prompt")}`,
      });
    }
    const pending = await this._pending(gid, uid);
    if (hasValue(pending)) {
      names = await this._choice_names(gid, loads(pending["choices"]));
      const location = pending.application_channel_id && pending.review_channel_id ? "\nDiscussion: <#" + pending.review_channel_id + ">." : "";
      return new PageContent({
        title,
        body: await this.t(gid, "status_pending", { choices: names }) + location,
      });
    }
    const last = this.db.fetchone(
      "SELECT note FROM registration_requests WHERE guild_id = ? AND user_id = ? AND status = 'denied' ORDER BY id DESC LIMIT 1",
      [gid, uid],
    );
    if (hasValue(last)) {
      return new PageContent({
        title,
        body: await this.t(gid, "status_denied", {
          reason: last["note"] || "",
        }),
      });
    }
    return new PageContent({ title, body: await this.t(gid, "status_none") });
  }
  /** Panel `event:registration_apply` buttons publish here with the live interaction. */
  async on_apply_event(event) {
    const interaction = event.get("interaction");
    if (!interaction || hasValue(interaction.response.is_done())) {
      return;
    }
    await guarded(interaction, () => this.open_apply(interaction, event.get("panel")));
  }
  async apply(interaction) {
    await guarded(interaction, () => this.open_apply(interaction));
  }
  async applyForCharacter(interaction) {
    await this.bot.get_cog("Characters").apply(interaction);
  }
  async characterStatus(interaction) {
    await this.bot.get_cog("Characters").status(interaction);
  }
  async characterTools(interaction) {
    await this.bot.get_cog("Characters").openTools(interaction);
  }
  async myRPLoans(interaction) {
    await this.bot.get_cog("Characters").loans(interaction);
  }
  async status(interaction) {
    const page = await this.status_page(
      new PageContext(
        this.bot,
        interaction.guild,
        interaction.user,
        "",
        interaction,
      ),
    );
    const approved = await this._approved(interaction.guild_id, interaction.user.id);
    const view = approved ? sessionView(page.title, page.body, {
      owner: interaction.user.id,
      rows: [[sessionButton("Edit profile bio", (click) => openPlayerAction(click, "profile", "bio"))]],
    }) : theme.notice_view(page.title, page.body);
    await interaction.response.send_message({ view, ephemeral: true });
  }
  async cancel(interaction) {
    await guarded(interaction, () => this.cancel_request(interaction));
  }
  async pending(interaction) {
    const gid = interaction.guild_id;
    const owner = interaction.user.id;
    const pageSize = 25;
    const show = (click, requested = 0) => guarded(click, async () => {
      if (click.guild_id !== gid || !await this.can_review(click.user)) {
        throw new RegError(await this.t(gid, "not_staff_msg"));
      }
      const count = this.db.fetchval("SELECT COUNT(*) FROM registration_requests WHERE guild_id = ? AND status = 'pending'", [gid]);
      const pages = Math.max(1, Math.ceil(count / pageSize));
      const page = Math.min(requested, pages - 1);
      const requests = this.db.fetchall(`
        SELECT id, user_id, choices FROM registration_requests
        WHERE guild_id = ? AND status = 'pending' ORDER BY id LIMIT ? OFFSET ?`, [gid, pageSize, page * pageSize]);
      const rows = [];
      if (requests.length) {
        const names = new Map(this.db.fetchall("SELECT id, name FROM registration_nations WHERE guild_id = ?", [gid])
          .map(({ id, name }) => [String(id), name]));
        const select = new ui.Select({
          placeholder: "Choose a pending application", min_values: 1, max_values: 1,
          options: requests.map(({ id, user_id, choices }) => {
            const player = click.guild?.get_member?.(user_id)?.display_name ?? String(user_id);
            const ranked = loads(choices);
            return {
              label: `#${id} · ${player}`.slice(0, 100), value: String(id),
              description: Array.isArray(ranked) && ranked.length
                ? ranked.map((id) => names.get(String(id)) ?? "Unavailable nation").join(", ").slice(0, 100)
                : undefined,
            };
          }),
        });
        select.callback = (current, [value]) => guarded(current, async () => {
          const request = requests.find(({ id }) => String(id) === value);
          if (request && current.guild_id === gid) await this.open_assign(current, request.id);
        });
        rows.push([select]);
      }
      const navigation = [];
      if (page > 0) navigation.push(sessionButton("Previous", (current) => show(current, page - 1)));
      navigation.push(sessionButton("Refresh", (current) => show(current, page)));
      if (page + 1 < pages) navigation.push(sessionButton("Next", (current) => show(current, page + 1)));
      rows.push(navigation);
      const body = requests.length
        ? requests.map(({ id, user_id }) => `**#${id}** · <@${user_id}>`).join("\n")
        : "No pending requests.";
      const view = sessionView("Pending applications", body, { rows, owner });
      if (click === interaction) await click.response.send_message({ view, ephemeral: true });
      else await click.response.edit_message({ view });
    });
    await show(interaction);
  }
  async approve(interaction, request = null, nation = null) {
    if (request === null) return this.pending(interaction);
    const run = async () => {
      let nation_id = null;
      if (hasValue(nation)) {
        nation_id = (await this.find_nation(interaction.guild_id || 0, nation))[
          "id"
        ];
      }
      await this.approve_request(interaction, request, nation_id);
    };
    await guarded(interaction, run);
  }
  async deny(interaction, request, reason = null) {
    await guarded(interaction, () =>
      this.deny_request(interaction, request, reason || ""),
    );
  }
  async reset(interaction, member) {
    await guarded(interaction, () => this.reset_user(interaction, member));
  }
  async setup_(
    interaction,
    review_channel = null,
    max_choices = null,
    is_open = null,
    prefix_format = null,
  ) {
    const gid = interaction.guild_id || 0;
    await this.settings(gid);
    if (review_channel !== null) {
      const channel = await this.bot.channels.fetch(String(review_channel.id));
      if (channel?.guildId !== String(gid) || channel.name !== "applications" || channel.type !== 0) {
        return this.say(interaction, "Choose a text channel named #applications.", { error: true });
      }
      this.db.execute("UPDATE registration_settings SET application_channel_id = ? WHERE guild_id = ?", [review_channel.id, gid]);
    }
    if (max_choices !== null) {
      this.db.execute(
        "UPDATE registration_settings SET max_choices=? WHERE guild_id=?",
        [max_choices, gid],
      );
    }
    if (is_open !== null) {
      this.db.execute(
        "UPDATE registration_settings SET is_open=? WHERE guild_id=?",
        [integer(is_open), gid],
      );
    }
    if (prefix_format !== null) {
      if (
        !contains(prefix_format, "{tag}") &&
        !contains(prefix_format, "{name}") &&
        !contains(prefix_format, "{nation}")
      ) {
        return await this.say(
          interaction,
          "The prefix format must contain `{nation}` or `{tag}`. Use `{nick}` for the player's name.",
          { error: true },
        );
      }
      this.db.execute(
        "UPDATE registration_settings SET prefix_format=? WHERE guild_id=?",
        [slice(prefix_format, 0, 40), gid],
      );
    }
    const cfg = await this.settings(gid);
    const channel = cfg.application_channel_id ? "<#" + cfg.application_channel_id + ">" : "#applications (created on first submission)";
    await this.say(
      interaction,
      `Review channel: ${asText(channel)}
Max choices: ${asText(cfg["max_choices"])}
Open: ${asText(hasValue(cfg["is_open"]) ? "yes" : "no")}
Nickname format: \`${prefixFormat(cfg)}\``,
    );
  }
  async nations_cmd(interaction) {
    let role;
    const lines = [];
    for (const n of iterable(await this.nations(interaction.guild_id || 0))) {
      role = hasValue(n["role_id"])
        ? ` - role <@&${asText(n["role_id"])}>`
        : "";
      lines.push(
        `\`#${asText(n["id"])}\` **${asText(n["name"])}** \`${asText(n["tag"])}\` - ${asText(n["slots"])}${asText(role)}`,
      );
    }
    await this.say(
      interaction,
      [...iterable(lines)].join("\n") ||
        "No nations yet. Use `/admin → Registration → Add nation`.",
    );
  }
  async nation_add(interaction) {
    await interaction.response.send_modal(new NationModal(this));
  }
  async nation_edit(interaction, nation) {
    const run = async () => {
      const row = await this.find_nation(interaction.guild_id || 0, nation);
      await interaction.response.send_modal(
        new NationModal(this, row["id"], row),
      );
    };
    await guarded(interaction, run);
  }
  async nation_remove(interaction, nation) {
    const run = async () => {
      const row = await this.find_nation(interaction.guild_id || 0, nation);
      this.db.execute(
        "UPDATE registration_nations SET enabled = 0 WHERE id = ? AND guild_id = ?",
        [row["id"], interaction.guild_id],
      );
      this.bot.events.publish_nowait("registration_roster_changed", interaction.guild_id);
      await this.say(interaction, `Nation **${row.name}** removed from future applications. Existing approvals keep their record.`);
    };
    await guarded(interaction, run);
  }
  async nations_upload(interaction, file, mode = null) {
    await guarded(interaction, async () => {
      if (file.size > MAX_UPLOAD_BYTES) throw new RegError("That file is too large.");
      await interaction.response.defer({ ephemeral: true });
      const gid = interaction.guild_id;
      const text = (await file.read()).toString("utf8").replace(/^\uFEFF/, "");
      const parsed = parse_nation_file(text, file.filename);
      const replace = (mode?.value ?? mode ?? "replace") === "replace";
      const changed = this.db.transaction(() => {
        const existing = this.db.fetchall("SELECT name, enabled, position FROM registration_nations WHERE guild_id = ?", [gid]);
        const byName = new Map(existing.map((row) => [row.name.toLowerCase(), row]));
        const additions = parsed.filter((row) => !byName.get(row.name.toLowerCase())?.enabled);
        if (!replace && existing.filter((row) => row.enabled).length + additions.length > MAX_NATIONS) {
          throw new RegError("At most " + MAX_NATIONS + " nations can be enabled.");
        }
        const selected = new Set(parsed.map((row) => row.name.toLowerCase()));
        if (replace) {
          for (const row of existing) {
            if (!selected.has(row.name.toLowerCase())) {
              this.db.execute("UPDATE registration_nations SET enabled = 0 WHERE guild_id = ? AND name = ?", [gid, row.name]);
            }
          }
        }
        const basePosition = replace ? 0 : Math.max(-1, ...existing.map((row) => row.position)) + 1;
        let count = 0;
        for (const [index, nation] of parsed.entries()) {
          if (!replace && byName.get(nation.name.toLowerCase())?.enabled) continue;
          const role = nation.role_id && interaction.guild?.get_role(nation.role_id) ? nation.role_id : null;
          if (role && this.bot.get_cog("Characters")?.usesRole(role)) {
            throw new RegError(`The role for ${nation.name} belongs to an RP character. Choose a dedicated nation role.`);
          }
          this.db.execute(
            "INSERT INTO registration_nations (guild_id, name, tag, capacity, role_id, enabled, position) VALUES (?, ?, ?, ?, ?, 1, ?) " +
            "ON CONFLICT (guild_id, name) DO UPDATE SET tag = excluded.tag, capacity = excluded.capacity, role_id = excluded.role_id, enabled = 1, position = excluded.position",
            [gid, nation.name, nation.tag, nation.capacity, role, basePosition + index],
          );
          count++;
        }
        this.db.execute("INSERT OR IGNORE INTO registration_settings (guild_id) VALUES (?)", [gid]);
        this.db.execute("UPDATE registration_settings SET roster_initialized = 1 WHERE guild_id = ?", [gid]);
        return count;
      });
      this.bot.events.publish_nowait("registration_roster_changed", gid);
      log.info("Roster import in guild %s by %s updated %s nations", gid, interaction.user.id, changed);
      await this.say(interaction, "Imported " + changed + " nation(s). Existing application records and nation IDs were kept.");
    });
  }
  async text(interaction, key) {
    if (!contains(DEFAULT_TEXTS, key)) {
      return await this.say(
        interaction,
        "Unknown key. Use `/admin → Registration → List wording keys` to list keys.",
        { error: true },
      );
    }
    const current = await this.t(interaction.guild_id || 0, key);
    await interaction.response.send_modal(new TextModal(this, key, current));
  }
  async texts(interaction) {
    await this.say(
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
  await bot.add_cog(new Registration(bot));
}
