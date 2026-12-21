import * as theme from "../core/theme.js";
import { escapeMarkdown } from "discord.js";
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
  matchStart,
  slice,
} from "../runtime/values.js";
import {
  IntroModal,
  PageModal,
  RulesError,
  TextModal,
  notice,
} from "../ui/rules_ui.js";
import { fill_tokens, PageContent } from "../core/panel_engine.js";
import { chooseRPPanel } from "../ui/session_ui.js";
import { app_commands } from "../runtime/discord.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";

import { ui } from "../runtime/discord.js";

/**
 * Rules: general rules, game mechanics and fight rules pages, all DB-backed and admin-editable.
 *
 * COMMANDS (categories Rules in /rp and Rules in /admin)
 *   Players : list            - index of visible pages
 *             show <page>     - show one rules page (private)
 *   Staff   : page_add <key> / page_edit <key> / page_delete <key> / page_move <key> <position>
 *             page_visible <key> <visible>  - hide/show a page without deleting it
 *             intro           - edit the index page (title, body, banner)
 *             post [channel]  - post the index as a public panel message
 *             text <key>      - edit a wording key (empty = default)
 *             texts           - list wording keys
 *   (staff = Administrator / Manage Server / Neutral Admin, via core.perms.staff_only)
 *
 * PANEL INTEGRATION (no code needed in other cogs)
 *   Provider pages : "rules_index" (all visible pages, as buttons only if a panel adds them),
 *                    "rules_page" (provider:rules_page shows the first page; pages are chosen by
 *                    admin-built `page:` buttons on the Rules panel instead).
 *   Rules text is also available to any panel via the provider name "rules_index".
 *
 * EVENTS PUBLISHED
 *   rules_viewed(user_id, page_key)   - a player opened a page (for profiles/stats, optional)
 *   rules_updated(page_key, action)   - staff added/edited/deleted/moved a page
 * EVENTS CONSUMED
 *   none
 *
 * TIMERS: none.
 *
 * TABLES (namespace "rules")
 *   rules_settings  (per-guild intro: title, body, banner)
 *   rules_pages     (per-guild pages: key, title, body, position, visible)
 *   rules_texts     (per-guild wording overrides; defaults in DEFAULT_TEXTS)
 *
 * Limits: 40 pages per guild, 3000 characters per page body (Discord text limit in one message).
 * Page keys are a-z, 0-9, `_`, `-`, 1-32 chars.
 */

export const log = getLogger("tcr.rules");
export const NAMESPACE = "rules";
export const MAX_PAGES = 40;
export const MAX_BODY = 3000;
const CAMPAIGN_RULE_SECTIONS = new Set(["general", "fight", "mechanics", "trades", "rules"]);
const SERVER_RULES = "@server";
export const KEY_RE = RegExp("^[a-z0-9_-]{1,32}$");
export const MIGRATIONS = [
  "\n    CREATE TABLE rules_settings (\n        guild_id   INTEGER PRIMARY KEY,\n        intro_title TEXT NOT NULL DEFAULT '',\n        intro_body  TEXT NOT NULL DEFAULT '',\n        banner_url  TEXT\n    );\n    CREATE TABLE rules_pages (\n        id       INTEGER PRIMARY KEY AUTOINCREMENT,\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        title    TEXT    NOT NULL DEFAULT '',\n        body     TEXT    NOT NULL DEFAULT '',\n        position INTEGER NOT NULL DEFAULT 0,\n        visible  INTEGER NOT NULL DEFAULT 1,\n        UNIQUE (guild_id, key)\n    );\n    CREATE INDEX rules_pages_order ON rules_pages (guild_id, position);\n    CREATE TABLE rules_texts (\n        guild_id INTEGER NOT NULL,\n        key      TEXT    NOT NULL,\n        value    TEXT    NOT NULL,\n        PRIMARY KEY (guild_id, key)\n    );\n    ",
];
export const DEFAULT_TEXTS = {
  index_title: "Rules",
  index_intro:
    "Choose a section below. Staff decisions on these rules are final.",
  index_empty: "No rules have been published yet.",
  page_not_found: "That rules page doesn't exist.",
  page_hidden: "That rules page is not available right now.",
  pages_list_title: "Rules pages",
  not_staff_msg: "Only staff can do that.",
  page_saved: "Saved page `{key}`.",
  page_deleted: "Deleted page `{key}`.",
  page_moved: "Moved `{key}` to position {position}.",
  page_visibility: "Page `{key}` is now {state}.",
  visible_state: "visible",
  hidden_state: "hidden",
  intro_saved: "Index page saved.",
  posted_msg: "Posted the rules index: {url}",
  text_saved: "Text `{key}` saved.",
  text_reset: "Text `{key}` reset to its default.",
  unknown_text: "Unknown key. Use `/admin → Rules → List wording keys` to list keys.",
  footer_hint: "Use the buttons or open Rules → Show in /rp and enter the section key.",
  modal_page: "Rules page: {key}",
  modal_intro: "Rules index page",
  modal_text: "Text: {key}",
  label_title: "Title",
  label_body: "Body (markdown)",
  label_position: "Position (number, empty keeps order)",
  label_intro_title: "Index title",
  label_intro_body: "Index text",
  label_banner: "Banner image URL (optional)",
  label_text: "Text (empty = default)",
  too_many_pages: "At most {max} pages are supported.",
  bad_key: "Page keys are 1-32 characters: a-z, 0-9, `_` or `-`.",
  page_exists: "A page called `{key}` already exists.",
  body_too_long: "Page text is limited to {max} characters.",
  bad_banner: "Banner URLs must start with https:// or http://",
};
export class Rules extends commands.GroupCog {
  static commandGroup = {
    name: "rules",
    description: "Rules, mechanics and fight rules",
  };
  static slashCommands = [
    { name: "list", description: "Show the rules index", method: "list_" },
    {
      name: "show",
      description: "Read one rules page",
      method: "show",
      options: [
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "show_ac",
          description: "Section key or panel/section (e.g. winter/fight)",
          max_length: 65,
        },
      ],
    },
    {
      name: "page_add",
      description: "Add a rules page (opens a form) (staff)",
      method: "page_add",
      permission: "staff",
      options: [{ name: "key", type: "String", required: true }],
    },
    {
      name: "page_edit",
      description: "Edit a rules page (opens a form) (staff)",
      method: "page_edit",
      permission: "staff",
      options: [
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "page_ac",
        },
      ],
    },
    {
      name: "page_delete",
      description: "Delete a rules page (staff)",
      method: "page_delete",
      permission: "staff",
      options: [
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "page_delete_ac",
        },
      ],
    },
    {
      name: "page_move",
      description: "Change a page's position in the list (staff)",
      method: "page_move",
      permission: "staff",
      options: [
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "page_move_ac",
        },
        { name: "position", type: "Integer", required: true },
      ],
    },
    {
      name: "page_visible",
      description: "Show or hide a page without deleting it (staff)",
      method: "page_visible",
      permission: "staff",
      options: [
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "page_visible_ac",
        },
        { name: "visible", type: "Boolean", required: true },
      ],
    },
    {
      name: "intro",
      description: "Edit the rules index title, text and banner (staff)",
      method: "intro_cmd",
      permission: "staff",
    },
    {
      name: "post",
      description: "Post the rules index in a channel (staff)",
      method: "post",
      permission: "staff",
      options: [{ name: "channel", type: "Channel", required: false }],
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
    this.bot.panels.register_provider("rules_index", this.index_page);
  }
  async cog_unload() {
    this.bot.panels.unregister_provider("rules_index");
  }
  async cog_app_command_error(interaction, error) {
    error = error?.["original"] ?? error;
    if (hasValue(isInstance(error, RulesError))) {
      await notice(interaction, asText(error), { error: true });
    } else {
      throw error;
    }
  }
  async t(guild_id, wording_key, values = {}) {
    const row = this.db.fetchone(
      "SELECT value FROM rules_texts WHERE guild_id = ? AND key = ?",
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
  async labels(guild_id, keys) {
    return await (async () => {
      const _results2 = {};
      for (const k of iterable(keys)) {
        Object.defineProperty(_results2, k, {
          value: await this.t(guild_id, k),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return _results2;
    })();
  }
  async set_text(interaction, key, value) {
    let msg;
    const gid = interaction.guild_id || 0;
    if (!contains(DEFAULT_TEXTS, key)) {
      throw new RulesError(await this.t(gid, "unknown_text"));
    }
    if (hasValue(value.trim())) {
      this.db.execute(
        "INSERT INTO rules_texts (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT(guild_id, key) DO UPDATE SET value = excluded.value",
        [gid, key, value],
      );
      msg = await this.t(gid, "text_saved", { key });
    } else {
      this.db.execute(
        "DELETE FROM rules_texts WHERE guild_id = ? AND key = ?",
        [gid, key],
      );
      msg = await this.t(gid, "text_reset", { key });
    }
    await notice(interaction, msg);
  }
  async intro(gid) {
    this.db.execute(
      "INSERT OR IGNORE INTO rules_settings (guild_id) VALUES (?)",
      [gid],
    );
    return this.db.fetchone("SELECT * FROM rules_settings WHERE guild_id = ?", [
      gid,
    ]);
  }
  async pages(gid, { include_hidden = false } = {}) {
    let sql = "SELECT * FROM rules_pages WHERE guild_id = ?";
    if (!hasValue(include_hidden)) {
      sql += " AND visible = 1";
    }
    return this.db.fetchall(sql + " ORDER BY position, id", [gid]);
  }
  async page(gid, key) {
    return this.db.fetchone(
      "SELECT * FROM rules_pages WHERE guild_id = ? AND key = ?",
      [gid, key],
    );
  }
  async save_page(interaction, key, title, body, position, creating) {
    let count, pos;
    const gid = interaction.guild_id || 0;
    if (lengthOf(body) > MAX_BODY) {
      throw new RulesError(
        await this.t(gid, "body_too_long", { max: MAX_BODY }),
      );
    }
    pos = null;
    if (hasValue(position.trim())) {
      try {
        pos = integer(position.trim());
      } catch (error) {
        if (isInstance(error, ValueError)) {
          throw new RulesError("Position must be a whole number.");
        } else {
          throw error;
        }
      }
    }
    title = hasValue(slice(title.trim(), 0, 100))
      ? slice(title.trim(), 0, 100)
      : key;
    if (hasValue(creating)) {
      if (hasValue(await this.page(gid, key))) {
        throw new RulesError(await this.t(gid, "page_exists", { key }));
      }
      count = this.db.fetchval(
        "SELECT COUNT(*) FROM rules_pages WHERE guild_id = ?",
        [gid],
        0,
      );
      if (count >= MAX_PAGES) {
        throw new RulesError(
          await this.t(gid, "too_many_pages", { max: MAX_PAGES }),
        );
      }
      if (pos === null) {
        pos = this.db.fetchval(
          "SELECT COALESCE(MAX(position), -1) + 1 FROM rules_pages WHERE guild_id = ?",
          [gid],
          0,
        );
      }
      this.db.execute(
        "INSERT INTO rules_pages (guild_id, key, title, body, position, visible) VALUES (?, ?, ?, ?, ?, 1)",
        [gid, key, title, body, pos],
      );
    } else if (pos === null) {
      this.db.execute(
        "UPDATE rules_pages SET title=?, body=? WHERE guild_id=? AND key=?",
        [title, body, gid, key],
      );
    } else {
      this.db.execute(
        "UPDATE rules_pages SET title=?, body=?, position=? WHERE guild_id=? AND key=?",
        [title, body, pos, gid, key],
      );
    }
    await notice(interaction, await this.t(gid, "page_saved", { key }));
    await this.bot.events.publish("rules_updated", gid, {
      page_key: key,
      action: hasValue(creating) ? "added" : "edited",
    });
  }
  async save_intro(interaction, title, body, banner) {
    const gid = interaction.guild_id || 0;
    banner = banner.trim();
    if (hasValue(banner) && !hasValue(matchStart("^https?://\\S+$", banner))) {
      throw new RulesError(await this.t(gid, "bad_banner"));
    }
    if (lengthOf(body) > MAX_BODY) {
      throw new RulesError(
        await this.t(gid, "body_too_long", { max: MAX_BODY }),
      );
    }
    await this.intro(gid);
    this.db.execute(
      "UPDATE rules_settings SET intro_title=?, intro_body=?, banner_url=? WHERE guild_id=?",
      [slice(title.trim(), 0, 100), body, banner || null, gid],
    );
    await notice(interaction, await this.t(gid, "intro_saved"));
  }
  async modal_labels(gid) {
    return await this.labels(gid, [
      "modal_page",
      "modal_intro",
      "modal_text",
      "label_title",
      "label_body",
      "label_position",
      "label_intro_title",
      "label_intro_body",
      "label_banner",
      "label_text",
    ]);
  }
  /** Panel provider: visible pages as a list, using the index title/banner from settings. */
  async index_page(ctx) {
    const gid = ctx.guild.id;
    const cfg = await this.intro(gid);
    const lines = await (async () => {
      const _results4 = [];
      for (const p of iterable(await this.pages(gid))) {
        _results4.push(
          `**${asText(p["title"])}** · Key \`${asText(p["key"])}\``,
        );
      }
      return _results4;
    })();
    return new PageContent({
      title: hasValue(cfg["intro_title"])
        ? cfg["intro_title"]
        : await this.t(gid, "index_title"),
      body:
        cfg["intro_body"] +
        "\n\n" +
        (await (async (value) =>
          hasValue(value) ? value : await this.t(gid, "index_empty"))(
          [...iterable(lines)].join("\n"),
        )),
      image_url: cfg["banner_url"],
    });
  }
  /** Full Components V2 index used by `/rp → Rules → List` and `/admin → Rules → Post`. */
  async index_view(guild) {
    const gid = guild.id;
    const cfg = await this.intro(gid);
    const children = [];
    if (hasValue(cfg["banner_url"])) {
      children.push(theme.banner(cfg["banner_url"]));
    }
    children.push(
      theme.text(
        `## ${asText(hasValue(cfg["intro_title"]) ? cfg["intro_title"] : await this.t(gid, "index_title"))}`,
      ),
    );
    children.push(
      theme.text(
        hasValue(cfg["intro_body"])
          ? cfg["intro_body"]
          : await this.t(gid, "index_intro"),
      ),
    );
    const lines = await (async () => {
      const _results5 = [];
      for (const p of iterable(await this.pages(gid))) {
        _results5.push(
          `**${asText(p["title"])}** · Key \`${asText(p["key"])}\``,
        );
      }
      return _results5;
    })();
    children.push(
      theme.text(
        await (async (value) =>
          hasValue(value) ? value : await this.t(gid, "index_empty"))(
          [...iterable(lines)].join("\n"),
        ),
      ),
    );
    children.push(theme.text(await this.t(gid, "footer_hint")));
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  async page_view(guild_id, row) {
    const children = [];
    children.push(
      theme.text(
        `## ${asText(hasValue(row["title"]) ? row["title"] : row["key"])}`,
      ),
    );
    if (hasValue(row["body"])) {
      children.push(theme.text(row["body"]));
    }
    children.push(theme.text(theme.footer()));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children));
    return view;
  }
  campaignSections(panel) {
    const linkedPages = (key) => this.db.fetchall(`
      SELECT target.* FROM panel_pages source
      JOIN panel_buttons button ON button.page_id = source.id AND button.visible = 1 AND button.action = 'page'
      JOIN panel_pages target ON target.panel_id = source.panel_id AND target.key = button.target AND target.visible = 1
      WHERE source.panel_id = ? AND source.key = ? AND source.visible = 1
      ORDER BY button.position, button.id
    `, [panel.id, key]);
    const sections = linkedPages(panel.home_page).filter(({ key }) => CAMPAIGN_RULE_SECTIONS.has(key));
    const mechanics = sections.some(({ key }) => key === "mechanics") ? linkedPages("mechanics") : [];
    return [...new Map([...sections, ...mechanics].map((page) => [page.key, page])).values()];
  }

  async campaignSources(interaction) {
    const panels = await this.bot.panels.playerPanels(interaction);
    return panels.map((panel) => ({ ...panel, sections: this.campaignSections(panel) }))
      .filter(({ sections }) => sections.length);
  }

  async sendCampaignRules(interaction, panelId, sectionKey, edit) {
    const panel = (await this.bot.panels.playerPanels(interaction)).find(({ id }) => id === panelId);
    const sections = panel ? this.campaignSections(panel) : [];
    const page = sections.find(({ key }) => key === sectionKey);
    if (!page) throw new app_commands.CheckFailure("This RP rules section is no longer available.");
    const { guild, user, guild_id: gid } = interaction;
    const select = new ui.Select({
      placeholder: "Choose a rules or mechanics section", min_values: 1, max_values: 1,
      options: sections.map(({ key, title }) => ({ value: key, label: title || key, default: key === page.key })),
    });
    select.callback = (click, [key]) => this.sendCampaignRules(click, panelId, key, true);
    const view = new ui.LayoutView({ timeout: 600 });
    view.interaction_check = (click) => click.guild_id === gid && click.user.id === user.id;
    view.add_item(theme.container(
      theme.text(`-# ${escapeMarkdown(panel.title || panel.key)}\n## ${fill_tokens(page.title || page.key, guild, user)}`),
      ...(page.body ? [theme.text(fill_tokens(page.body, guild, user))] : []),
      ...(page.image_url ? [theme.banner(page.image_url)] : []),
      new ui.ActionRow(select),
      theme.text(theme.footer(panel.footer)),
      { accent: panel.accent },
    ));
    this.bot.events.publish_nowait("rules_viewed", gid, { user_id: user.id, page_key: page.key, panel_id: panel.id });
    if (edit) await interaction.response.edit_message({ view });
    else await interaction.response.send_message({ view, ephemeral: true });
  }

  async list_(interaction) {
    const campaigns = await this.campaignSources(interaction);
    const showServerRules = async (current, edit) => {
      const view = await this.index_view(current.guild);
      if (edit) await current.response.edit_message({ view });
      else await current.response.send_message({ view, ephemeral: true });
    };
    if (!campaigns.length) return showServerRules(interaction, false);
    const hasServerRules = (await this.pages(interaction.guild_id)).length > 0;
    const sources = hasServerRules ? [{ key: SERVER_RULES, title: "Server rules" }, ...campaigns] : campaigns;
    await chooseRPPanel(interaction, sources, (current, source, edit) =>
      source.id === undefined
        ? showServerRules(current, edit)
        : this.sendCampaignRules(current, source.id, source.sections[0].key, edit), "Rules and mechanics");
  }

  async show(interaction, page) {
    const gid = interaction.guild_id || 0;
    const key = page.trim().toLowerCase();
    const row = await this.page(gid, key);
    if (row === null) {
      const [first, section] = key.split("/");
      const matches = (await this.campaignSources(interaction)).filter((panel) =>
        (!section || panel.key === first) && panel.sections.some((item) => item.key === (section || first)));
      if (!matches.length) throw new RulesError(await this.t(gid, "page_not_found"));
      return chooseRPPanel(interaction, matches, (current, panel, edit) =>
        this.sendCampaignRules(current, panel.id, section || first, edit), "Rules and mechanics");
    }
    if (!row.visible) throw new RulesError(await this.t(gid, "page_hidden"));
    this.bot.events.publish_nowait("rules_viewed", gid, {
      user_id: interaction.user.id,
      page_key: row["key"],
    });
    await interaction.response.send_message({
      view: await this.page_view(gid, row),
      ephemeral: true,
    });
  }
  async show_ac(interaction, current) {
    const rows = await this.pages(interaction.guild_id || 0);
    return slice(
      [...iterable(rows)]
        .filter(
          (r) =>
            contains(r["key"], current.toLowerCase()) ||
            contains(r["title"].toLowerCase(), current.toLowerCase()),
        )
        .map(
          (r) =>
            new app_commands.Choice({
              name: hasValue(slice(r["title"], 0, 100))
                ? slice(r["title"], 0, 100)
                : r["key"],
              value: r["key"],
            }),
        ),
      0,
      25,
    );
  }
  async page_add(interaction, key) {
    const gid = interaction.guild_id || 0;
    const k = key.trim().toLowerCase();
    if (!hasValue(matchStart(KEY_RE, k))) {
      throw new RulesError(await this.t(gid, "bad_key"));
    }
    await interaction.response.send_modal(
      new PageModal(this, k, await this.modal_labels(gid)),
    );
  }
  async page_edit(interaction, page) {
    const gid = interaction.guild_id || 0;
    const row = await this.page(gid, page.trim().toLowerCase());
    if (row === null) {
      throw new RulesError(await this.t(gid, "page_not_found"));
    }
    await interaction.response.send_modal(
      new PageModal(this, row["key"], await this.modal_labels(gid), row),
    );
  }
  async page_ac(interaction, current) {
    const rows = await this.pages(interaction.guild_id || 0, {
      include_hidden: true,
    });
    return slice(
      [...iterable(rows)]
        .filter((r) => contains(r["key"], current.toLowerCase()))
        .map(
          (r) => new app_commands.Choice({ name: r["key"], value: r["key"] }),
        ),
      0,
      25,
    );
  }
  async page_delete(interaction, page) {
    const gid = interaction.guild_id || 0;
    const key = page.trim().toLowerCase();
    const cur = this.db.conn.execute(
      "DELETE FROM rules_pages WHERE guild_id = ? AND key = ?",
      [gid, key],
    );
    if (cur.rowcount === 0) {
      throw new RulesError(await this.t(gid, "page_not_found"));
    }
    await notice(interaction, await this.t(gid, "page_deleted", { key }));
    await this.bot.events.publish("rules_updated", gid, {
      page_key: key,
      action: "deleted",
    });
  }
  async page_delete_ac(interaction, current) {
    return await this.page_ac(interaction, current);
  }
  async page_move(interaction, page, position) {
    const gid = interaction.guild_id || 0;
    const key = page.trim().toLowerCase();
    const cur = this.db.conn.execute(
      "UPDATE rules_pages SET position = ? WHERE guild_id = ? AND key = ?",
      [position, gid, key],
    );
    if (cur.rowcount === 0) {
      throw new RulesError(await this.t(gid, "page_not_found"));
    }
    await notice(
      interaction,
      await this.t(gid, "page_moved", { key, position }),
    );
    await this.bot.events.publish("rules_updated", gid, {
      page_key: key,
      action: "moved",
    });
  }
  async page_move_ac(interaction, current) {
    return await this.page_ac(interaction, current);
  }
  async page_visible(interaction, page, visible) {
    const gid = interaction.guild_id || 0;
    const key = page.trim().toLowerCase();
    const cur = this.db.conn.execute(
      "UPDATE rules_pages SET visible = ? WHERE guild_id = ? AND key = ?",
      [integer(visible), gid, key],
    );
    if (cur.rowcount === 0) {
      throw new RulesError(await this.t(gid, "page_not_found"));
    }
    const state = await this.t(
      gid,
      hasValue(visible) ? "visible_state" : "hidden_state",
    );
    await notice(
      interaction,
      await this.t(gid, "page_visibility", { key, state }),
    );
  }
  async page_visible_ac(interaction, current) {
    return await this.page_ac(interaction, current);
  }
  async intro_cmd(interaction) {
    const gid = interaction.guild_id || 0;
    await interaction.response.send_modal(
      new IntroModal(this, await this.modal_labels(gid), await this.intro(gid)),
    );
  }
  async post(interaction, channel = null) {
    const gid = interaction.guild_id || 0;
    const target = hasValue(channel) ? channel : interaction.channel;
    if (!hasValue(isInstance(target, discord.abc.Messageable))) {
      throw new RulesError("I can't post in this channel.");
    }
    await interaction.response.defer({ ephemeral: true });
    const msg = await target.send({
      view: await this.index_view(interaction.guild),
    });
    await interaction.followup.send(
      await this.t(gid, "posted_msg", { url: msg.jump_url }),
      { ephemeral: true },
    );
  }
  async text(interaction, key) {
    const gid = interaction.guild_id || 0;
    const k = key.trim().toLowerCase();
    if (!contains(DEFAULT_TEXTS, k)) {
      throw new RulesError(await this.t(gid, "unknown_text"));
    }
    await interaction.response.send_modal(
      new TextModal(
        this,
        k,
        await this.t(gid, k),
        await this.modal_labels(gid),
      ),
    );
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
  await bot.add_cog(new Rules(bot));
}
