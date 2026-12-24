import * as theme from "../core/theme.js";
import { escapeMarkdown } from "discord.js";
import { DiaryModal, diaryList, diaryPage } from "../ui/diary_ui.js";
import {
  BioModal,
  ProfileError,
  TextModal,
  guarded,
  notice,
} from "../ui/profiles_ui.js";
import { sessionButton, sessionView } from "../ui/session_ui.js";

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
  now as unixTime,
  slice,
} from "../runtime/values.js";
import { app_commands, commands, ui } from "../runtime/discord.js";
import { is_admin, is_staff, requireCommandAccess } from "../core/perms.js";

/**
 * Player profiles: a bio, auto-filled facts from events, and a personal diary. Public or hidden.
 *
 * PRIVACY MODEL
 *   * A profile is public or hidden (the owner chooses; default public).
 *   * Each fact and each diary entry is public or hidden on its own.
 *   * Hidden profile -> only the owner and admins see it.
 *   * Public profile -> everyone sees the public facts and public diary entries; hidden ones are shown
 *     only to the owner and admins.
 *   * Facts that come from surprise tracks, private wars, or private/secret treaties are ALWAYS hidden.
 *
 * COMMANDS (group /profile)
 *   Players : view [member]          - a profile (respects privacy)
 *             bio                    - edit your bio (form)
 *             visibility <public|hidden>
 *             diary_add              - new diary entry (form; "yes" to hide)
 *             diary [member]         - list diary entries you may see
 *             facts [member]         - list facts you may see
 *   Admin   : edit_player_profile <member> - edit a player's bio
 *             fact_set <member> <key> <value> [hidden]   - set a fact by hand
 *             fact_remove <member> <key>
 *             setup [auto_fill on/off]  ; text <key>, texts
 *
 * AUTO-FILLED FACTS (from events, never by importing other cogs)
 *   registration_approved -> "nation"            (public)
 *   points_changed        -> "points" (running total, public)   [only on change]
 *   points_win_recorded   -> "wins"              (public)
 *   progress_completed    -> "milestone:<track>" (public unless track is surprise -> hidden)
 *   trade_completed       -> "last_trade"        (public)  - item lists are NOT stored in the fact
 *   war_declared          -> "last_war"          (public only when visibility == public, else hidden)
 *
 * EVENTS PUBLISHED
 *   profile_updated(user_id, key)   - a fact or bio changed
 * EVENTS CONSUMED
 *   registration_approved, points_changed, points_win_recorded, progress_completed,
 *   trade_completed, war_declared
 *
 * TIMERS: none.
 *
 * TABLES (namespace "profiles")
 *   profiles_settings (per guild: auto_fill, default_public)
 *   profiles_members  (per member: bio, is_public)
 *   profiles_facts    (per member: key, value, hidden, source, updated_at; unique per guild+member+key)
 *   profiles_diary    (per member: entry, hidden, created_at)
 *   profiles_texts    (wording overrides)
 *
 * Limits: 800-char bio, 3000-char diaries, 25 diaries per member, 40 facts per member.
 */

export const log = getLogger("tcr.profiles");
export const NAMESPACE = "profiles";
export const MAX_FACTS = 40;
export const MAX_BIO = 800;
export const MAX_ENTRY = 3000;
export const MAX_DIARIES = 25;
export const MIGRATIONS = [
  "\n    CREATE TABLE profiles_settings (\n        guild_id  INTEGER PRIMARY KEY,\n        auto_fill INTEGER NOT NULL DEFAULT 1\n    );\n    CREATE TABLE profiles_members (\n        guild_id  INTEGER NOT NULL,\n        user_id   INTEGER NOT NULL,\n        bio       TEXT    NOT NULL DEFAULT '',\n        is_public INTEGER NOT NULL DEFAULT 1,\n        PRIMARY KEY (guild_id, user_id)\n    );\n    CREATE TABLE profiles_facts (\n        guild_id   INTEGER NOT NULL,\n        user_id    INTEGER NOT NULL,\n        key        TEXT    NOT NULL,\n        value      TEXT    NOT NULL,\n        hidden     INTEGER NOT NULL DEFAULT 0,\n        source     TEXT    NOT NULL DEFAULT 'manual',\n        updated_at REAL    NOT NULL,\n        PRIMARY KEY (guild_id, user_id, key)\n    );\n    CREATE TABLE profiles_diary (\n        id         INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id   INTEGER NOT NULL,\n        user_id    INTEGER NOT NULL,\n        entry      TEXT    NOT NULL,\n        hidden     INTEGER NOT NULL DEFAULT 0,\n        created_at REAL    NOT NULL\n    );\n    CREATE INDEX profiles_diary_user ON profiles_diary (guild_id, user_id, created_at);\n    CREATE TABLE profiles_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    ",
  "ALTER TABLE profiles_diary ADD COLUMN title TEXT NOT NULL DEFAULT 'Diary'; ALTER TABLE profiles_diary ADD COLUMN updated_at REAL;",
];
export const DEFAULT_TEXTS = {
  profile_title: "Profile: {name}",
  profile_hidden: "This profile is hidden.",
  bio_empty: "No bio yet.",
  facts_title: "Facts",
  facts_empty: "No facts yet.",
  facts_help: "Facts are profile fields such as nation, points, wins, and milestones. The bot fills them from RP activity, and admins can add custom fields.",
  diary_title: "Diary",
  diary_empty: "No diary entries yet.",
  hidden_tag: "(hidden)",
  saved: "Saved.",
  player_bio_saved: "Profile bio saved for {user}.",
  bio_changed: "This bio changed after you opened the form. Open Edit player profile again to load the latest version.",
  visibility_set: "Your profile is now {state}.",
  state_public: "public",
  state_hidden: "hidden",
  fact_set: "Fact `{key}` set for {user}.",
  fact_removed: "Fact `{key}` removed for {user}.",
  fact_missing: "That member has no fact called `{key}`.",
  fact_long: "Fact values are limited to 200 characters.",
  bad_key: "Keys are 1-32 characters: a-z, 0-9, `_` or `-`.",
  too_many_facts: "A profile can hold at most {max} facts.",
  bad_visibility: "Choose public or hidden.",
  setup_saved: "Profile settings saved.",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  unknown_text: "Unknown key. Use `/admin → Profiles → List wording keys` to list keys.",
  not_admin: "Only server admins can do that.",
  bio_long: "Bios are limited to {max} characters.",
  entry_empty: "A diary entry needs some text.",
  entry_long: "Diary entries are limited to {max} characters.",
  diary_full: "You can keep up to {max} diaries. Edit an existing one instead.",
  diary_missing: "That diary is not available.",
};
export class Profiles extends commands.GroupCog {
  static commandGroup = {
    name: "profile",
    description: "Player profiles and diaries",
  };
  static slashCommands = [
    {
      name: "view",
      description: "View a member's profile",
      method: "view",
      options: [{ name: "member", type: "User", required: false }],
    },
    { name: "bio", description: "Edit your bio (opens a form)", method: "bio" },
    {
      name: "visibility",
      description: "Make your profile public or hidden",
      method: "visibility",
      options: [
        {
          name: "state",
          type: "String",
          required: true,
          choices: [
            { name: "public", value: "public" },
            { name: "hidden", value: "hidden" },
          ],
        },
      ],
    },
    {
      name: "diary_add",
      description: "Create a named diary (opens a form)",
      method: "diary_add",
    },
    {
      name: "diary",
      description: "Open and edit diaries",
      method: "diary",
      options: [{ name: "member", type: "User", required: false }],
    },
    { name: "participant_diaries", description: "Browse public and private diaries by participant", method: "participantDiaries", permission: "staff" },
    {
      name: "edit_player_profile", description: "Edit or clear a player's profile bio", method: "editPlayerProfile",
      permission: "staff", options: [{ name: "member", type: "User", required: true, description: "Choose the player whose bio you want to edit." }],
    },
    {
      name: "facts",
      description: "Facts you may see for a member",
      method: "facts",
      options: [{ name: "member", type: "User", required: false }],
    },
    {
      name: "fact_set",
      description: "Set a fact on a member's profile (admin)",
      method: "fact_set",
      permission: "admin",
      options: [
        { name: "member", type: "User", required: true },
        { name: "key", type: "String", required: true },
        { name: "value", type: "String", required: true },
        { name: "hidden", type: "Boolean", required: false },
      ],
    },
    {
      name: "fact_remove",
      description: "Remove a fact from a member's profile (admin)",
      method: "fact_remove",
      permission: "admin",
      options: [
        { name: "member", type: "User", required: true },
        { name: "key", type: "String", required: true },
      ],
    },
    {
      name: "setup",
      description: "Turn auto-filled facts on or off (admin)",
      method: "setup_cmd",
      permission: "admin",
      options: [{ name: "auto_fill", type: "Boolean", required: true }],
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
  /** Subscribe to events from other features. This cog never imports them. */
  async cog_load() {
    for (const [name, handler] of [
      ["registration_approved", this.on_registration_approved],
      ["points_changed", this.on_points_changed],
      ["points_win_recorded", this.on_win_recorded],
      ["progress_completed", this.on_progress_completed],
      ["trade_completed", this.on_trade_completed],
      ["war_declared", this.on_war_declared],
    ]) {
      this.bot.events.subscribe(name, handler, { owner: this });
    }
    this.bot.events.subscribe("profile_diary", ({ data }) => this.diary(data.interaction), { owner: this });
  }
  async cog_unload() {
    this.bot.events.unsubscribe_owner(this);
  }
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, ProfileError))) {
      await notice(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, wording_key, values = {}) {
    const row = this.db.fetchone(
      "SELECT value FROM profiles_texts WHERE guild_id = ? AND key = ?",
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
      throw new ProfileError(await this.t(gid, "unknown_text"));
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO profiles_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = await this.t(gid, "text_saved", { key });
    } else {
      this.db.execute(
        "DELETE FROM profiles_texts WHERE guild_id = ? AND key = ?",
        [gid, key],
      );
      msg = await this.t(gid, "text_reset", { key });
    }
    await notice(interaction, msg);
  }
  /** Returns the member's profile row, creating a default (public, empty bio) on first use. */
  async member_row(gid, user_id) {
    this.db.execute(
      "INSERT OR IGNORE INTO profiles_members (guild_id, user_id, bio, is_public) VALUES (?, ?, '', 1)",
      [gid, user_id],
    );
    return this.db.fetchone(
      "SELECT * FROM profiles_members WHERE guild_id = ? AND user_id = ?",
      [gid, user_id],
    );
  }
  async auto_fill_enabled(gid) {
    this.db.execute(
      "INSERT OR IGNORE INTO profiles_settings (guild_id) VALUES (?)",
      [gid],
    );
    const row = this.db.fetchone(
      "SELECT auto_fill FROM profiles_settings WHERE guild_id = ?",
      [gid],
    );
    return hasValue(row["auto_fill"]);
  }
  /** Insert or update one fact. Enforces the per-member fact limit and publishes profile_updated. */
  async set_fact(gid, user_id, key, value, { hidden, source } = {}) {
    let count;
    value = slice(asText(value), 0, 200);
    const existing = this.db.fetchone(
      "SELECT 1 FROM profiles_facts WHERE guild_id = ? AND user_id = ? AND key = ?",
      [gid, user_id, key],
    );
    if (existing === null) {
      count = this.db.fetchval(
        "SELECT COUNT(*) FROM profiles_facts WHERE guild_id = ? AND user_id = ?",
        [gid, user_id],
        0,
      );
      if (count >= MAX_FACTS) {
        throw new ProfileError(
          await this.t(gid, "too_many_facts", { max: MAX_FACTS }),
        );
      }
    }
    await this.member_row(gid, user_id);
    this.db.execute(
      "INSERT INTO profiles_facts (guild_id, user_id, key, value, hidden, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(guild_id, user_id, key) DO UPDATE SET value = excluded.value, hidden = excluded.hidden, source = excluded.source, updated_at = excluded.updated_at",
      [gid, user_id, key, value, integer(hidden), source, unixTime()],
    );
    await this.bot.events.publish("profile_updated", gid, { user_id, key });
  }
  /** Auto-fill, honouring the guild's on/off switch. Never raises into the event bus. */
  async _auto(gid, user_id, key, value, { hidden } = {}) {
    if (!hasValue(await this.auto_fill_enabled(gid))) {
      return;
    }
    try {
      await this.set_fact(gid, user_id, key, value, { hidden, source: "auto" });
    } catch (error) {
      if (isInstance(error, ProfileError)) {
        log.info(
          "Auto-fill skipped for %s (fact limit) in guild %s",
          user_id,
          gid,
        );
      } else {
        throw error;
      }
    }
  }
  async on_registration_approved(event) {
    await this._auto(
      event.guild_id,
      getValue(event, "user_id"),
      "nation",
      getValue(event, "nation_name") || "?",
      { hidden: false },
    );
  }
  async on_points_changed(event) {
    if (getValue(event, "total") === null) {
      return;
    }
    await this._auto(
      event.guild_id,
      getValue(event, "user_id"),
      "points",
      asText(getValue(event, "total")),
      { hidden: false },
    );
  }
  async on_win_recorded(event) {
    await this._auto(
      event.guild_id,
      getValue(event, "user_id"),
      "wins",
      asText(getValue(event, "wins", 0)),
      { hidden: false },
    );
  }
  /**
   * Surprise tracks stay hidden. The progress cog must send `surprise` in the event (see INTEGRATION.md).
   * Without that flag this handler fails closed and hides the milestone.
   */
  async on_progress_completed(event) {
    const track_key = getValue(event, "track") || "?";
    const hidden = getValue(event, "surprise") !== false;
    await this._auto(
      event.guild_id,
      getValue(event, "user_id"),
      `milestone:${asText(track_key)}`,
      "goal reached",
      { hidden },
    );
  }
  /** Trades store item lists privately; the profile only records that a trade happened. */
  async on_trade_completed(event) {
    const gid = event.guild_id;
    for (const user_id of [
      getValue(event, "proposer_id"),
      getValue(event, "recipient_id"),
    ]) {
      if (hasValue(user_id)) {
        await this._auto(
          gid,
          user_id,
          "last_trade",
          `offer #${asText(getValue(event, "offer_id"))}`,
          { hidden: false },
        );
      }
    }
  }
  /** Only public wars are visible; private wars are recorded hidden, for the parties only. */
  async on_war_declared(event) {
    if (getValue(event, "from_panel")) return;
    const public_ = getValue(event, "visibility") === "public";
    const gid = event.guild_id;
    const value = `war #${asText(getValue(event, "war_id"))}`;
    for (const user_id of [
      getValue(event, "attacker"),
      getValue(event, "defender"),
    ]) {
      if (hasValue(user_id)) {
        await this._auto(gid, user_id, "last_war", value, {
          hidden: !hasValue(public_),
        });
      }
    }
  }
  _is_self_or_admin(viewer, owner_id) {
    return viewer.id === owner_id || is_admin(viewer);
  }
  /** A hidden profile is visible only to its owner and admins. */
  async profile_visible(gid, owner_id, viewer) {
    if (hasValue(this._is_self_or_admin(viewer, owner_id))) {
      return true;
    }
    const row = await this.member_row(gid, owner_id);
    return hasValue(row["is_public"]);
  }
  fact_visible(fact, owner_id, viewer) {
    return (
      !hasValue(fact["hidden"]) || this._is_self_or_admin(viewer, owner_id)
    );
  }
  entry_visible(entry, owner_id, viewer) {
    return (
      !hasValue(entry["hidden"]) || this._is_self_or_admin(viewer, owner_id)
    );
  }
  async facts_for(gid, owner_id, viewer) {
    let rows = this.db.fetchall(
      "SELECT * FROM profiles_facts WHERE guild_id = ? AND user_id = ? ORDER BY key",
      [gid, owner_id],
    );
    const assignment = this.db.fetchone(`
      SELECT request.status, nation.name FROM registration_requests request
      LEFT JOIN registration_nations nation ON nation.guild_id = request.guild_id AND nation.id = request.nation_id
      WHERE request.guild_id = ? AND request.user_id = ? AND request.status IN ('approved', 'reset')
      ORDER BY (request.status = 'approved') DESC, request.id DESC LIMIT 1`, [gid, owner_id]);
    if (assignment?.status === "approved" && assignment.name) {
      const nation = rows.find(({ key }) => key === "nation");
      if (nation) nation.value = assignment.name;
      else {
        const index = rows.findIndex(({ key }) => key > "nation");
        rows.splice(index < 0 ? rows.length : index, 0, { key: "nation", value: assignment.name, hidden: 0 });
      }
    } else if (assignment?.status === "reset") {
      rows = rows.filter(({ key, source }) => key !== "nation" || source !== "auto");
    }
    const articles = this.bot.get_cog("Articles")?.count(gid, owner_id) ?? 0;
    if (articles) {
      rows = rows.filter(({ key }) => key !== "articles");
      const index = rows.findIndex(({ key }) => key > "articles");
      rows.splice(index < 0 ? rows.length : index, 0, { key: "articles", value: String(articles), hidden: 0 });
    }
    return [...iterable(rows)].filter((r) =>
      hasValue(this.fact_visible(r, owner_id, viewer)),
    );
  }
  /** Admins and Neutral Admins can read every diary, including private ones. */
  async diary_for(gid, owner_id, viewer) {
    const rows = this.db.fetchall(
      "SELECT * FROM profiles_diary WHERE guild_id = ? AND user_id = ? ORDER BY COALESCE(updated_at, created_at) DESC, id DESC",
      [gid, owner_id],
    );
    if (String(viewer.id) === String(owner_id) || await is_staff(this.db, viewer)) return rows;
    const open = await this.profile_visible(gid, owner_id, viewer);
    return open ? rows.filter((r) => !r.hidden) : [];
  }
  async save_bio(interaction, bio, edit) {
    const gid = interaction.guild_id || 0;
    if (edit) {
      await requireCommandAccess(interaction, "staff");
      if (gid !== edit.guildId) throw new app_commands.CheckFailure("Reopen the profile editor in this server.");
    }
    const userId = edit?.player.id ?? interaction.user.id;
    bio = bio.trim();
    if (lengthOf(bio) > MAX_BIO) {
      throw new ProfileError(await this.t(gid, "bio_long", { max: MAX_BIO }));
    }
    const previous = edit?.current ?? null;
    const result = this.db.conn.execute(`
      INSERT INTO profiles_members (guild_id, user_id, bio) VALUES (?, ?, ?)
      ON CONFLICT (guild_id, user_id) DO UPDATE SET bio = excluded.bio
      WHERE ? IS NULL OR profiles_members.bio = ?`, [gid, userId, bio, previous, previous]);
    if (!result.rowcount) throw new ProfileError(await this.t(gid, "bio_changed"));
    await this.bot.events.publish("profile_updated", gid, {
      user_id: userId,
      key: "bio",
      ...(edit && { actor_id: interaction.user.id, reviewNotified: true }),
    });
    if (edit) await notice(interaction, await this.t(gid, "player_bio_saved", { user: `<@${userId}>` }));
    else await notice(interaction, await this.t(gid, "saved"));
  }
  async clean_diary(gid, entry, title) {
    entry = entry.trim();
    if (!entry) throw new ProfileError(await this.t(gid, "entry_empty"));
    if (lengthOf(entry) > MAX_ENTRY) {
      throw new ProfileError(await this.t(gid, "entry_long", { max: MAX_ENTRY }));
    }
    return [entry, title.trim().slice(0, 60) || "Diary"];
  }
  async add_diary(interaction, entry, hidden, title = "Diary") {
    const gid = interaction.guild_id || 0;
    [entry, title] = await this.clean_diary(gid, entry, title);
    const total = this.db.fetchval(
      "SELECT COUNT(*) FROM profiles_diary WHERE guild_id = ? AND user_id = ?",
      [gid, interaction.user.id],
    );
    if (total >= MAX_DIARIES) {
      throw new ProfileError(await this.t(gid, "diary_full", { max: MAX_DIARIES }));
    }
    await this.member_row(gid, interaction.user.id);
    this.db.execute(
      "INSERT INTO profiles_diary (guild_id, user_id, entry, hidden, created_at, title) VALUES (?, ?, ?, ?, ?, ?)",
      [gid, interaction.user.id, entry, integer(hidden), unixTime(), title],
    );
    await notice(interaction, await this.t(gid, "saved"));
  }
  async update_diary(interaction, id, entry, hidden, title) {
    const gid = interaction.guild_id || 0;
    [entry, title] = await this.clean_diary(gid, entry, title);
    const result = this.db.conn.execute(
      "UPDATE profiles_diary SET entry = ?, hidden = ?, title = ?, updated_at = ? WHERE id = ? AND guild_id = ? AND user_id = ?",
      [entry, integer(hidden), title, unixTime(), id, gid, interaction.user.id],
    );
    if (!result.rowcount) throw new ProfileError(await this.t(gid, "diary_missing"));
    await notice(interaction, await this.t(gid, "saved"));
  }
  async open_diary(interaction, owner_id, id) {
    const gid = interaction.guild_id || 0;
    // Checked again on every click, so a diary made private after listing stays private.
    const entries = await this.diary_for(gid, owner_id, interaction.user);
    const entry = entries.find((e) => String(e.id) === String(id));
    if (!entry) throw new ProfileError(await this.t(gid, "diary_missing"));
    await interaction.response.send_message({ view: diaryPage(this, entry, interaction.user.id), ephemeral: true });
  }
  async profile_view(guild, owner, viewer) {
    const gid = guild.id;
    const techPoints = this.bot.get_cog("TechPoints");
    const balances = viewer.id === owner.id ? techPoints.balances(gid, owner.id) : [];
    const profileBalanceLimit = 10;
    const moreBalances = balances.length > profileBalanceLimit;
    const view = new ui.LayoutView({ timeout: moreBalances ? 600 : null });
    if (moreBalances) view.interaction_check = (click) => click.guild_id === gid && click.user.id === owner.id;
    view.includesPrivateProfileData = true;
    const children = [];
    if (!hasValue(await this.profile_visible(gid, owner.id, viewer))) {
      children.push(
        theme.text(
          `## ${asText(await this.t(gid, "profile_title", { name: owner.display_name }))}`,
        ),
      );
      children.push(theme.text(await this.t(gid, "profile_hidden")));
    } else {
      const row = await this.member_row(gid, owner.id);
      children.push(
        theme.text(
          `## ${asText(await this.t(gid, "profile_title", { name: owner.display_name }))}`,
        ),
      );
      children.push(
        theme.text(
          hasValue(row["bio"]) ? row["bio"] : await this.t(gid, "bio_empty"),
        ),
      );
      const facts = await this.facts_for(gid, owner.id, viewer);
      const diplomacy = await this.bot.get_cog("War").profileEntries(gid, owner.id, viewer);
      view.includesPrivateProfileData = !row.is_public || balances.length > 0 || facts.some((fact) => fact.hidden) || diplomacy.some((entry) => entry.hidden);
      if (balances.length) {
        const lines = balances.slice(0, profileBalanceLimit).map(({ key, title, balance }) =>
          `**${escapeMarkdown(title || key)}** · ${balance} available`);
        children.push(theme.text(`**Tech Points**\n${lines.join("\n")}`));
        if (moreBalances) children.push(new ui.ActionRow(sessionButton("All Tech Points balances", techPoints.showBalances)));
      }
      if (diplomacy.length) {
        children.push(theme.text(`**Recent diplomacy**\n${diplomacy.map((entry) => entry.text).join("\n")}`));
      }
      if (facts.length) {
        const hiddenTag = await this.t(gid, "hidden_tag");
        const lines = facts.map(({ key, value, hidden }) => `**${key}**: ${value}${hidden ? ` ${hiddenTag}` : ""}`);
        children.push(theme.text(`**${await this.t(gid, "facts_title")}**\n${lines.join("\n")}`));
      }
    }
    children.push(theme.text(theme.footer()));
    view.add_item(theme.container(...children));
    return view;
  }
  async view(interaction, member = null) {
    const run = async () => {
      const owner = hasValue(member) ? member : interaction.user;
      const view = await this.profile_view(
        interaction.guild,
        owner,
        interaction.user,
      );
      await interaction.response.send_message({
        view,
        ephemeral: view.includesPrivateProfileData || owner.id !== interaction.user.id,
      });
    };
    await guarded(interaction, run);
  }
  async bio(interaction) {
    const gid = interaction.guild_id || 0;
    const row = await this.member_row(gid, interaction.user.id);
    await interaction.response.send_modal(new BioModal(this, row["bio"]));
  }
  async editPlayerProfile(interaction, player) {
    await requireCommandAccess(interaction, "staff");
    const guildId = interaction.guild_id;
    if (!player?.member || player.bot || player.guild?.id !== guildId) {
      throw new app_commands.CheckFailure("Choose a player from this server.");
    }
    const { bio } = await this.member_row(guildId, player.id);
    await interaction.response.send_modal(new BioModal(this, bio, { player, guildId, current: bio }));
  }
  async visibility(interaction, state) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      await this.member_row(gid, interaction.user.id);
      this.db.execute(
        "UPDATE profiles_members SET is_public = ? WHERE guild_id = ? AND user_id = ?",
        [integer(state.value === "public"), gid, interaction.user.id],
      );
      const name = await this.t(gid, `state_${asText(state.value)}`);
      await notice(
        interaction,
        await this.t(gid, "visibility_set", { state: name }),
      );
    };
    await guarded(interaction, run);
  }
  async diary_add(interaction) {
    await interaction.response.send_modal(new DiaryModal(this));
  }
  async diary(interaction, member = null, heading = null) {
    await guarded(interaction, async () => {
      const gid = interaction.guild_id || 0;
      const owner = member ?? interaction.user;
      const entries = await this.diary_for(gid, owner.id, interaction.user);
      const view = diaryList(this, entries, owner.id, interaction.user.id,
        heading ?? await this.t(gid, "diary_title"), await this.t(gid, "diary_empty"));
      await interaction.response.send_message({ view, ephemeral: true });
    });
  }
  async participantDiaries(interaction) {
    const gid = interaction.guild_id;
    const owner = interaction.user.id;
    const perPage = 25;
    const show = async (click, requested = 0) => {
      await requireCommandAccess(click, "staff");
      const count = this.db.fetchval("SELECT COUNT(DISTINCT user_id) FROM profiles_diary WHERE guild_id = ?", [gid]);
      const pages = Math.max(1, Math.ceil(count / perPage));
      const index = Math.min(requested, pages - 1);
      const authors = this.db.fetchall(`
        SELECT d.user_id, d.entries, (
          SELECT n.name FROM registration_requests r JOIN registration_nations n
            ON n.guild_id = r.guild_id AND n.id = r.nation_id
          WHERE r.guild_id = ? AND r.user_id = d.user_id AND r.status = 'approved'
          ORDER BY r.id DESC LIMIT 1
        ) AS nation
        FROM (SELECT user_id, COUNT(*) AS entries FROM profiles_diary WHERE guild_id = ? GROUP BY user_id) d
        ORDER BY nation COLLATE NOCASE, d.user_id LIMIT ? OFFSET ?`, [gid, gid, perPage, index * perPage]);
      const rows = [];
      if (authors.length) {
        const select = new ui.Select({
          placeholder: "Choose a participant", min_values: 1, max_values: 1,
          options: authors.map(({ user_id, nation, entries }) => {
            const name = click.guild.get_member?.(user_id)?.display_name ?? String(user_id);
            return { label: [nation, name].filter(Boolean).join(" · ").slice(0, 100), value: String(user_id), description: `${entries} ${entries === 1 ? "diary" : "diaries"}` };
          }),
        });
        select.callback = async (current, [value]) => {
          await requireCommandAccess(current, "staff");
          const author = authors.find(({ user_id }) => String(user_id) === value);
          if (author) await this.diary(current, { id: author.user_id }, `Diaries for <@${author.user_id}>`);
        };
        rows.push([select]);
      }
      const buttons = [];
      if (index > 0) buttons.push(sessionButton("Previous", (current) => show(current, index - 1)));
      if (index + 1 < pages) buttons.push(sessionButton("Next", (current) => show(current, index + 1)));
      if (buttons.length) rows.push(buttons);
      const body = authors.length
        ? authors.map(({ user_id, entries }) => `<@${user_id}> · ${entries} ${entries === 1 ? "diary" : "diaries"}`).join("\n")
        : "No participants have written diaries yet.";
      const view = sessionView("Participant diaries", body, { rows, owner });
      if (click === interaction) await click.response.send_message({ view, ephemeral: true });
      else await click.response.edit_message({ view });
    };
    await show(interaction);
  }
  async facts(interaction, member = null) {
    const run = async () => {
      let tag;
      const gid = interaction.guild_id || 0;
      const owner = hasValue(member) ? member : interaction.user;
      if (
        !hasValue(await this.profile_visible(gid, owner.id, interaction.user))
      ) {
        throw new ProfileError(await this.t(gid, "profile_hidden"));
      }
      const lines = [];
      for (const f of iterable(
        await this.facts_for(gid, owner.id, interaction.user),
      )) {
        tag = hasValue(f["hidden"])
          ? ` ${asText(await this.t(gid, "hidden_tag"))}`
          : "";
        lines.push(
          `**${asText(f["key"])}**: ${asText(f["value"])}${asText(tag)}`,
        );
      }
      const body = await (async (value) =>
        hasValue(value) ? value : await this.t(gid, "facts_empty"))(
        [...iterable(lines)].join("\n"),
      );
      await notice(
        interaction,
        `**${await this.t(gid, "facts_title")}**\n${await this.t(gid, "facts_help")}\n\n${body}`,
      );
    };
    await guarded(interaction, run);
  }
  async fact_set(interaction, member, key, value, hidden = false) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (!await is_staff(this.db, interaction.user)) {
        throw new ProfileError(await this.t(gid, "not_admin"));
      }
      const k = key.trim().toLowerCase();
      if (
        !(1 <= lengthOf(k) && lengthOf(k) <= 32) ||
        !hasValue(
          [
            ...iterable(
              [...iterable(k)].map((c) =>
                ((value) => (hasValue(value) ? value : contains("_-", c)))(
                  /^[\p{L}\p{N}]+$/u.test(c),
                ),
              ),
            ),
          ].every(hasValue),
        )
      ) {
        throw new ProfileError(await this.t(gid, "bad_key"));
      }
      if (lengthOf(value) > 200) {
        throw new ProfileError(await this.t(gid, "fact_long"));
      }
      await this.set_fact(gid, member.id, k, value, {
        hidden,
        source: "manual",
      });
      await notice(
        interaction,
        await this.t(gid, "fact_set", { key: k, user: member.mention }),
      );
    };
    await guarded(interaction, run);
  }
  async fact_remove(interaction, member, key) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (!await is_staff(this.db, interaction.user)) {
        throw new ProfileError(await this.t(gid, "not_admin"));
      }
      const k = key.trim().toLowerCase();
      const cur = this.db.conn.execute(
        "DELETE FROM profiles_facts WHERE guild_id = ? AND user_id = ? AND key = ?",
        [gid, member.id, k],
      );
      if (cur.rowcount === 0) {
        throw new ProfileError(await this.t(gid, "fact_missing", { key: k }));
      }
      await notice(
        interaction,
        await this.t(gid, "fact_removed", { key: k, user: member.mention }),
      );
    };
    await guarded(interaction, run);
  }
  async setup_cmd(interaction, auto_fill) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (!await is_staff(this.db, interaction.user)) {
        throw new ProfileError(await this.t(gid, "not_admin"));
      }
      this.db.execute(
        "INSERT OR IGNORE INTO profiles_settings (guild_id) VALUES (?)",
        [gid],
      );
      this.db.execute(
        "UPDATE profiles_settings SET auto_fill = ? WHERE guild_id = ?",
        [integer(auto_fill), gid],
      );
      await notice(interaction, await this.t(gid, "setup_saved"));
    };
    await guarded(interaction, run);
  }
  async text(interaction, key) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      if (!await is_staff(this.db, interaction.user)) {
        throw new ProfileError(await this.t(gid, "not_admin"));
      }
      const k = key.trim().toLowerCase();
      if (!contains(DEFAULT_TEXTS, k)) {
        throw new ProfileError(await this.t(gid, "unknown_text"));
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
  await bot.add_cog(new Profiles(bot));
}
