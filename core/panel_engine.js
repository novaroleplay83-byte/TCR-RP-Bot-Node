import * as theme from "./theme.js";
import { ChannelType, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import {
  ValueError,
  asText,
  contains,
  count as lengthOf,
  enumerate,
  formatValue,
  getLogger,
  getValue,
  hasValue,
  integer,
  isInstance,
  iterable,
  matchStart,
  partition,
  range,
  removeKey,
  replacePattern,
  slice,
  sorted,
} from "../runtime/values.js";

import { discord } from "../runtime/discord.js";
import { ui } from "../runtime/discord.js";

/**
 * Generic, data-driven panel system.
 *
 * Panels -> pages -> buttons, all stored in the DB (see core/db.py). Buttons are
 * `discord.ui.DynamicItem`s whose custom_id carries the DB row id (`tcr:pb:<id>`),
 * so they keep working after restarts with NO per-message bookkeeping: register the
 * item classes once (`bot.add_dynamic_items(...)`, done in `PanelEngine.setup_hook`).
 *
 * Button actions (panel_buttons.action / target):
 *     page      target = page key in the same panel  -> opens that page
 *     text      text   = markdown shown to the user
 *     link      target = URL (plain link button)
 *     event     target = event name published on bot.events
 *     provider  target = name registered by a cog via engine.register_provider()
 *
 * Text tokens usable in titles/bodies: {user} {guild} {progress:5/10}
 */

export const log = getLogger("tcr.panels");
export const KEY_RE = RegExp("^[a-z0-9_-]{1,32}$");
export const MAX_BUTTONS_PER_PAGE = 20;
export const MAX_BODY = 3000;
export const ROLE_PLAY_CHARACTERS_PAGE = "role-play-characters";
export const STYLES = {
  primary: discord.ButtonStyle.primary,
  secondary: discord.ButtonStyle.secondary,
  success: discord.ButtonStyle.success,
  danger: discord.ButtonStyle.danger,
};
export const ACTIONS = ["page", "text", "link", "event", "provider"];
export const _PROGRESS_RE = RegExp("\\{progress:(\\d+)/(\\d+)\\}");
/** User-facing error (shown to the admin/user as-is). */
export class PanelError extends Error {}

export class PageContext {
  constructor(bot, guild, user, panel_key, interaction = null) {
    this.bot = bot;
    this.guild = guild;
    this.user = user;
    this.panel_key = panel_key;
    this.interaction = interaction;
  }
}

export class PageContent {
  constructor({ title = "", body = "", image_url = null } = {}) {
    this.title = title;
    this.body = body;
    this.image_url = image_url;
  }
}

export function check_key(key, what = "key") {
  key = key.trim().toLowerCase();
  if (!hasValue(matchStart(KEY_RE, key))) {
    throw new PanelError(
      `The ${asText(what)} must be 1-32 chars: a-z, 0-9, \`_\` or \`-\`.`,
    );
  }
  return key;
}

export function check_emoji(emoji) {
  emoji = (emoji || "").trim();
  if (!hasValue(emoji)) {
    return null;
  }
  const parsed = discord.PartialEmoji.from_str(emoji);
  if (parsed.id === null && !hasValue(parsed.name)) {
    throw new PanelError("Invalid emoji.");
  }
  return emoji;
}

export function check_style(style) {
  style = (style || "secondary").trim().toLowerCase();
  if (!contains(STYLES, style)) {
    throw new PanelError(
      `Style must be one of: ${asText([...iterable(STYLES)].join(", "))}.`,
    );
  }
  return style;
}

export function check_url(url) {
  url = (url || "").trim();
  if (!hasValue(url)) {
    return null;
  }
  if (!/^https?:\/\/\S+$/i.test(url) || !URL.canParse(url)) {
    throw new PanelError("URLs must start with http:// or https://");
  }
  return url;
}

/** Accept 0xRRGGBB ints, '#D4AF37' or 'D4AF37' strings. */
export function parse_accent(value) {
  let s;
  if (hasValue(isInstance(value, integer))) {
    return value & 0xffffff;
  }
  s = asText(value).trim().replace(/^#+/, "");
  if (hasValue(s.toLowerCase().startsWith("0x"))) {
    s = slice(s, 2);
  }
  try {
    return integer(s, 16) & 0xffffff;
  } catch (error) {
    if (isInstance(error, ValueError)) {
      throw new PanelError("Accent must be a hex color like #D4AF37.");
    } else {
      throw error;
    }
  }
}

/** 'page:rules' -> ('page','rules'); 'text' -> ('text', None). */
export function parse_action(raw) {
  let action, target;
  [action, , target] = partition((raw || "page").trim(), ":");
  action = action.trim().toLowerCase();
  if (!contains(ACTIONS, action)) {
    throw new PanelError(
      `Action must be one of: ${asText([...iterable(ACTIONS)].join(", "))} (e.g. \`page:rules\`).`,
    );
  }
  target = target.trim() || null;
  if (
    contains(["page", "event", "provider", "link"], action) &&
    !hasValue(target)
  ) {
    throw new PanelError(
      `Action \`${asText(action)}\` needs a target, e.g. \`${asText(action)}:something\`.`,
    );
  }
  if (action === "link") {
    target = check_url(target);
  }
  return [action, target];
}

export function fill_tokens(content, guild, user) {
  content = content
    .replaceAll("{user}", () => (hasValue(user) ? user.mention : ""))
    .replaceAll("{guild}", () => (hasValue(guild) ? guild.name : ""));
  return replacePattern(
    _PROGRESS_RE,
    (m) => theme.progress_bar(integer(m[1]), integer(m[2])),
    content,
  );
}

export class PanelStore {
  constructor(db) {
    this.db = db;
  }
  async get_panel(guild_id, key) {
    return this.db.fetchone(
      "SELECT * FROM panels WHERE guild_id = ? AND key = ?",
      [guild_id, key],
    );
  }
  async panel_by_id(panel_id) {
    return this.db.fetchone("SELECT * FROM panels WHERE id = ?", [panel_id]);
  }
  async list_panels(guild_id) {
    return this.db.fetchall(
      "SELECT * FROM panels WHERE guild_id = ? ORDER BY key",
      [guild_id],
    );
  }
  async create_panel(guild_id, key, title = "") {
    key = check_key(key, "panel key");
    if (hasValue(await this.get_panel(guild_id, key))) {
      throw new PanelError(`Panel \`${asText(key)}\` already exists.`);
    }
    const panel_id = this.db.execute(
      "INSERT INTO panels (guild_id, key, title, accent) VALUES (?, ?, ?, ?)",
      [
        guild_id,
        key,
        hasValue(slice(title.trim(), 0, 100))
          ? slice(title.trim(), 0, 100)
          : key,
        theme.GOLD,
      ],
    );
    await this.add_page(guild_id, key, "home", {
      title: hasValue(slice(title.trim(), 0, 100))
        ? slice(title.trim(), 0, 100)
        : key,
      body: "Edit this page with `/admin → Panels → Edit page`.",
    });
    return panel_id;
  }
  async update_panel(guild_id, key, fields = {}) {
    const keys = Object.keys(fields);
    const allowed = new Set([
      "title",
      "banner_url",
      "accent",
      "footer",
      "home_page",
    ]);
    const unknown = keys.filter((field) => !allowed.has(field));
    if (unknown.length) {
      throw new ValueError(`Unknown panel fields: ${unknown.join(", ")}`);
    }
    const panel = await this.get_panel(guild_id, key);
    if (!panel) {
      throw new PanelError(`Panel \`${asText(key)}\` not found.`);
    }
    if (keys.length) {
      const sets = keys.map((field) => `${field} = ?`).join(", ");
      this.db.transaction(() => {
        this.db.execute(`UPDATE panels SET ${sets} WHERE guild_id = ? AND id = ?`, [...Object.values(fields), guild_id, panel.id]);
        // Generated home pages inherit the panel name. Preserve a separately edited heading.
        if (fields.title && fields.title !== panel.title) {
          this.db.execute(
            "UPDATE panel_pages SET title = ? WHERE panel_id = ? AND key = ? AND title IN (?, ?)",
            [escapeMarkdown(fields.title), panel.id, panel.home_page, panel.title, escapeMarkdown(panel.title)],
          );
        }
      });
    }
  }
  async delete_panel(guild_id, key) {
    const cur = this.db.conn.execute(
      "DELETE FROM panels WHERE guild_id = ? AND key = ?",
      [guild_id, key],
    );
    return cur.rowcount > 0;
  }
  async get_page(panel_id, key) {
    return this.db.fetchone(
      "SELECT * FROM panel_pages WHERE panel_id = ? AND key = ?",
      [panel_id, key],
    );
  }
  async list_pages(panel_id) {
    return this.db.fetchall(
      "SELECT * FROM panel_pages WHERE panel_id = ? ORDER BY position, id",
      [panel_id],
    );
  }
  async add_page(guild_id, panel_key, key, options) {
    const panel = await this.get_panel(guild_id, panel_key);
    if (!hasValue(panel)) {
      throw new PanelError(`Panel \`${asText(panel_key)}\` not found.`);
    }
    return this.#insertPage(panel, key, options);
  }
  #insertPage(
    panel,
    key,
    {
      title = "",
      body = "",
      image_url = null,
      visible = true,
      ephemeral = true,
      position = null,
    } = {},
  ) {
    key = check_key(key, "page key");
    if (this.db.fetchval("SELECT 1 FROM panel_pages WHERE panel_id = ? AND key = ?", [panel.id, key])) {
      throw new PanelError(
        `Page \`${asText(key)}\` already exists in \`${asText(panel.key)}\`.`,
      );
    }
    if (lengthOf(body) > MAX_BODY) {
      throw new PanelError(
        `Page body is limited to ${asText(MAX_BODY)} characters.`,
      );
    }
    if (position === null) {
      position = this.db.fetchval(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM panel_pages WHERE panel_id = ?",
        [panel["id"]],
        0,
      );
    }
    return this.db.execute(
      "INSERT INTO panel_pages (guild_id, panel_id, key, title, body, image_url, position, visible, ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        panel.guild_id,
        panel["id"],
        key,
        slice(title, 0, 100),
        body,
        check_url(image_url),
        position,
        integer(visible),
        integer(ephemeral),
      ],
    );
  }
  add_linked_page(guildId, panelKey, parentKey, keyPrefix, { title, body, label }) {
    return this.db.transaction(() => {
      const panel = this.db.fetchone("SELECT * FROM panels WHERE guild_id = ? AND key = ?", [guildId, panelKey]);
      if (!panel) throw new PanelError(`Panel \`${panelKey}\` not found.`);
      const parent = this.db.fetchone("SELECT * FROM panel_pages WHERE panel_id = ? AND key = ?", [panel.id, parentKey]);
      if (!parent?.visible) throw new PanelError(`Page \`${panelKey}/${parentKey}\` is unavailable.`);
      const pages = this.db.fetchall("SELECT key FROM panel_pages WHERE panel_id = ?", [panel.id]);
      const links = this.db.fetchall(`
        SELECT b.target FROM panel_buttons b JOIN panel_pages p ON p.id = b.page_id
        WHERE p.panel_id = ? AND b.action = 'page'`, [panel.id]);
      const reserved = new Set([...pages.map(({ key }) => key), ...links.map(({ target }) => target)]);
      let number = 1;
      while (reserved.has(`${keyPrefix}-${number}`)) number++;
      const key = `${keyPrefix}-${number}`;
      const position = this.db.fetchval("SELECT COALESCE(MAX(position), -1) + 1 FROM panel_buttons WHERE page_id = ?", [parent.id]);
      this.#insertPage(panel, key, { title, body });
      this.#insertButton(parent, { label, target: key, position });
      return key;
    });
  }
  list_linked_pages(guildId, panelId, parentKey, { visible = false } = {}) {
    return this.db.fetchall(`
      SELECT DISTINCT child.*
      FROM panel_pages parent
      JOIN panel_buttons link ON link.page_id = parent.id AND link.action = 'page'
      JOIN panel_pages child ON child.panel_id = parent.panel_id AND child.key = link.target
      WHERE parent.guild_id = ? AND parent.panel_id = ? AND parent.key = ?
        AND (? = 0 OR (parent.visible = 1 AND link.visible = 1 AND child.visible = 1))
      ORDER BY link.position, link.id`, [guildId, panelId, parentKey, visible]);
  }
  update_linked_page(guildId, panelId, parentKey, pageId, { title, body, label }) {
    this.db.transaction(() => {
      if (!this.list_linked_pages(guildId, panelId, parentKey).some(({ id }) => id === pageId)) {
        throw new PanelError("That page is no longer linked to this section.");
      }
      if (lengthOf(body) > MAX_BODY) {
        throw new PanelError(`Page body is limited to ${MAX_BODY} characters.`);
      }
      this.db.execute("UPDATE panel_pages SET title = ?, body = ? WHERE id = ?", [slice(title, 0, 100), body, pageId]);
      this.db.execute(`
        UPDATE panel_buttons SET label = ? WHERE action = 'page'
          AND page_id = (SELECT id FROM panel_pages WHERE panel_id = ? AND key = ?)
          AND target = (SELECT key FROM panel_pages WHERE id = ?)`, [slice(label.trim(), 0, 80), panelId, parentKey, pageId]);
    });
  }
  async update_page(guild_id, panel_key, page_key, fields = {}) {
    const keys = Object.keys(fields);
    const allowed = new Set([
      "title",
      "body",
      "image_url",
      "position",
      "visible",
      "ephemeral",
    ]);
    const unknown = keys.filter((field) => !allowed.has(field));
    if (unknown.length) {
      throw new ValueError(`Unknown page fields: ${unknown.join(", ")}`);
    }
    const panel = await this.get_panel(guild_id, panel_key);
    const page = hasValue(panel)
      ? await this.get_page(panel["id"], page_key)
      : panel;
    if (!hasValue(page)) {
      throw new PanelError(
        `Page \`${asText(panel_key)}/${asText(page_key)}\` not found.`,
      );
    }
    if (contains(fields, "body") && lengthOf(fields["body"]) > MAX_BODY) {
      throw new PanelError(
        `Page body is limited to ${asText(MAX_BODY)} characters.`,
      );
    }
    if (contains(fields, "image_url")) {
      fields["image_url"] = check_url(fields["image_url"]);
    }
    for (const flag of ["visible", "ephemeral"]) {
      if (contains(fields, flag)) {
        fields[flag] = integer(hasValue(fields[flag]));
      }
    }
    if (keys.length) {
      const sets = keys.map((field) => `${field} = ?`).join(", ");
      this.db.execute(`UPDATE panel_pages SET ${asText(sets)} WHERE id = ?`, [
        ...Object.values(fields),
        page["id"],
      ]);
    }
  }
  async delete_page(guild_id, panel_key, page_key) {
    const panel = await this.get_panel(guild_id, panel_key);
    if (!hasValue(panel)) {
      return false;
    }
    if (page_key === panel["home_page"]) {
      throw new PanelError(
        "You can't delete the home page. Change `home_page` first.",
      );
    }
    const cur = this.db.conn.execute(
      "DELETE FROM panel_pages WHERE panel_id = ? AND key = ?",
      [panel["id"], page_key],
    );
    return cur.rowcount > 0;
  }
  async get_button(button_id) {
    return this.db.fetchone("SELECT * FROM panel_buttons WHERE id = ?", [
      button_id,
    ]);
  }
  async list_buttons(page_id, only_visible = false) {
    let sql = "SELECT * FROM panel_buttons WHERE page_id = ?";
    if (hasValue(only_visible)) {
      sql += " AND visible = 1";
    }
    return this.db.fetchall(sql + " ORDER BY position, id", [page_id]);
  }
  async add_button(guild_id, panel_key, page_key, options) {
    const panel = await this.get_panel(guild_id, panel_key);
    const page = hasValue(panel)
      ? await this.get_page(panel["id"], page_key)
      : panel;
    if (!hasValue(page)) {
      throw new PanelError(
        `Page \`${asText(panel_key)}/${asText(page_key)}\` not found.`,
      );
    }
    return this.#insertButton(page, options);
  }
  #insertButton(
    page,
    {
      label,
      emoji = null,
      style = "secondary",
      action = "page",
      target = null,
      text = null,
      visible = true,
      ephemeral = true,
      position = null,
    } = {},
  ) {
    label = slice(label.trim(), 0, 80);
    emoji = check_emoji(emoji);
    if (!hasValue(label) && !hasValue(emoji)) {
      throw new PanelError("A button needs a label or an emoji.");
    }
    if (!contains(ACTIONS, action)) {
      throw new PanelError(
        `Action must be one of: ${asText([...iterable(ACTIONS)].join(", "))}.`,
      );
    }
    if (action !== "text" && !hasValue(target)) {
      throw new PanelError(`Action \`${asText(action)}\` needs a target.`);
    }
    if (action === "text" && !hasValue((text || "").trim())) {
      throw new PanelError("A `text` button needs some text.");
    }
    if (action === "link") {
      target = check_url(target);
    }
    const count = this.db.fetchval(
      "SELECT COUNT(*) FROM panel_buttons WHERE page_id = ?",
      [page["id"]],
      0,
    );
    if (count >= MAX_BUTTONS_PER_PAGE) {
      throw new PanelError(
        `A page can have at most ${asText(MAX_BUTTONS_PER_PAGE)} buttons.`,
      );
    }
    if (position === null) {
      position = count;
    }
    return this.db.execute(
      "INSERT INTO panel_buttons (guild_id, page_id, label, emoji, style, action, target, text, position, visible, ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        page.guild_id,
        page["id"],
        label,
        emoji,
        check_style(style),
        action,
        target,
        text || null,
        position,
        integer(visible),
        integer(ephemeral),
      ],
    );
  }
  async update_button(guild_id, button_id, fields = {}) {
    const keys = Object.keys(fields);
    const allowed = new Set([
      "label",
      "emoji",
      "style",
      "action",
      "target",
      "text",
      "position",
      "visible",
      "ephemeral",
    ]);
    const unknown = keys.filter((field) => !allowed.has(field));
    if (unknown.length) {
      throw new ValueError(`Unknown button fields: ${unknown.join(", ")}`);
    }
    const row = await this.get_button(button_id);
    if (!hasValue(row) || row["guild_id"] !== guild_id) {
      throw new PanelError(`Button #${asText(button_id)} not found.`);
    }
    if (contains(fields, "label")) fields.label = fields.label.trim();
    if (contains(fields, "emoji")) {
      fields["emoji"] = check_emoji(fields["emoji"]);
    }
    if (contains(fields, "style")) {
      fields["style"] = check_style(fields["style"]);
    }
    if (contains(fields, "action") && !contains(ACTIONS, fields["action"])) {
      throw new PanelError(
        `Action must be one of: ${asText([...iterable(ACTIONS)].join(", "))}.`,
      );
    }
    const updated = { ...row, ...fields };
    if (!updated.label && !updated.emoji) throw new PanelError("A button needs a label or an emoji.");
    if (updated.action === "text" && !updated.text?.trim()) throw new PanelError("A text button needs some text.");
    for (const flag of ["visible", "ephemeral"]) {
      if (contains(fields, flag)) {
        fields[flag] = integer(hasValue(fields[flag]));
      }
    }
    if (keys.length) {
      const sets = keys.map((field) => `${field} = ?`).join(", ");
      this.db.execute(`UPDATE panel_buttons SET ${asText(sets)} WHERE id = ?`, [
        ...Object.values(fields),
        button_id,
      ]);
    }
  }
  async delete_button(guild_id, button_id) {
    const cur = this.db.conn.execute(
      "DELETE FROM panel_buttons WHERE id = ? AND guild_id = ?",
      [button_id, guild_id],
    );
    return cur.rowcount > 0;
  }
}

export const JSON_VERSION = 1;
export async function export_panel(store, guild_id, key) {
  let buttons;
  const panel = await store.get_panel(guild_id, key);
  if (!hasValue(panel)) {
    throw new PanelError(`Panel \`${asText(key)}\` not found.`);
  }
  const pages = [];
  for (const p of iterable(await store.list_pages(panel["id"]))) {
    buttons = await (async () => {
      const _results5 = [];
      for (const b of iterable(await store.list_buttons(p["id"]))) {
        _results5.push({
          label: b["label"],
          emoji: b["emoji"],
          style: b["style"],
          action: b["action"],
          target: b["target"],
          text: b["text"],
          visible: hasValue(b["visible"]),
          ephemeral: hasValue(b["ephemeral"]),
        });
      }
      return _results5;
    })();
    pages.push({
      key: p["key"],
      title: p["title"],
      body: p["body"],
      image_url: p["image_url"],
      visible: hasValue(p["visible"]),
      ephemeral: hasValue(p["ephemeral"]),
      buttons,
    });
  }
  return {
    version: JSON_VERSION,
    key: panel["key"],
    title: panel["title"],
    banner_url: panel["banner_url"],
    accent: `#${formatValue(panel["accent"], `06X`, "")}`,
    footer: panel["footer"],
    home_page: panel["home_page"],
    pages,
  };
}

/** Validate and normalize imported JSON. Raises PanelError; touches nothing. */
export function _normalize(data) {
  let action, body, btn_raw, buttons, emoji, label, pkey, target, text, where;
  if (!hasValue(isInstance(data, Object))) {
    throw new PanelError("The JSON root must be an object.");
  }
  if (getValue(data, "version", JSON_VERSION) !== JSON_VERSION) {
    throw new PanelError(
      `Unsupported JSON version (expected ${asText(JSON_VERSION)}).`,
    );
  }
  const pages_raw = getValue(data, "pages");
  if (!hasValue(isInstance(pages_raw, Array)) || !hasValue(pages_raw)) {
    throw new PanelError("`pages` must be a non-empty list.");
  }
  const out = {
    key: check_key(asText(getValue(data, "key", "")), "panel key"),
    title: slice(asText(getValue(data, "title") || ""), 0, 100),
    banner_url: check_url(getValue(data, "banner_url")),
    accent: parse_accent(getValue(data, "accent", theme.GOLD)),
    footer: hasValue(getValue(data, "footer"))
      ? slice(asText(data["footer"]), 0, 200)
      : null,
    pages: [],
  };
  const seen = new Set();
  for (const [i, p] of enumerate(pages_raw)) {
    if (!hasValue(isInstance(p, Object))) {
      throw new PanelError(`Page #${asText(i + 1)} must be an object.`);
    }
    pkey = check_key(
      asText(getValue(p, "key", "")),
      `page #${asText(i + 1)} key`,
    );
    if (contains(seen, pkey)) {
      throw new PanelError(`Duplicate page key \`${asText(pkey)}\`.`);
    }
    seen.add(pkey);
    body = asText(getValue(p, "body") || "");
    if (lengthOf(body) > MAX_BODY) {
      throw new PanelError(
        `Page \`${asText(pkey)}\`: body is limited to ${asText(MAX_BODY)} characters.`,
      );
    }
    btn_raw = ((value) => (hasValue(value) ? value : []))(
      getValue(p, "buttons"),
    );
    if (
      !hasValue(isInstance(btn_raw, Array)) ||
      lengthOf(btn_raw) > MAX_BUTTONS_PER_PAGE + 1
    ) {
      throw new PanelError(
        `Page \`${asText(pkey)}\`: \`buttons\` must be a list of at most ${asText(MAX_BUTTONS_PER_PAGE)}.`,
      );
    }
    buttons = [];
    for (const [j, b] of enumerate(btn_raw)) {
      where = `Page \`${asText(pkey)}\` button #${asText(j + 1)}`;
      if (!hasValue(isInstance(b, Object))) {
        throw new PanelError(`${asText(where)} must be an object.`);
      }
      label = slice(asText(getValue(b, "label") || "").trim(), 0, 80);
      emoji = check_emoji(getValue(b, "emoji"));
      if (!hasValue(label) && !hasValue(emoji)) {
        throw new PanelError(`${asText(where)} needs a label or an emoji.`);
      }
      action = asText(getValue(b, "action") || "page").toLowerCase();
      if (!contains(ACTIONS, action)) {
        throw new PanelError(
          `${asText(where)}: action must be one of ${asText([...iterable(ACTIONS)].join(", "))}.`,
        );
      }
      target = hasValue(getValue(b, "target"))
        ? asText(b["target"]).trim()
        : null;
      text = hasValue(getValue(b, "text")) ? asText(b["text"]) : null;
      if (action === "text" && !hasValue((text || "").trim())) {
        throw new PanelError(
          `${asText(where)}: a \`text\` button needs \`text\`.`,
        );
      }
      if (action !== "text" && !hasValue(target)) {
        throw new PanelError(
          `${asText(where)}: action \`${asText(action)}\` needs a \`target\`.`,
        );
      }
      if (action === "link") {
        target = check_url(target);
      }
      buttons.push({
        label,
        emoji,
        style: check_style(getValue(b, "style")),
        action,
        target,
        text,
        visible: integer(hasValue(getValue(b, "visible", true))),
        ephemeral: integer(hasValue(getValue(b, "ephemeral", true))),
      });
    }
    out["pages"].push({
      key: pkey,
      title: slice(asText(getValue(p, "title") || ""), 0, 100),
      body,
      image_url: check_url(getValue(p, "image_url")),
      visible: integer(hasValue(getValue(p, "visible", true))),
      ephemeral: integer(hasValue(getValue(p, "ephemeral", true))),
      buttons,
    });
  }
  const home = asText(
    ((value) => (hasValue(value) ? value : out["pages"][0]["key"]))(
      getValue(data, "home_page"),
    ),
  )
    .trim()
    .toLowerCase();
  if (!contains(seen, home)) {
    throw new PanelError(
      `\`home_page\` \`${asText(home)}\` is not one of the pages.`,
    );
  }
  out["home_page"] = home;
  for (const p of iterable(out["pages"])) {
    // Older RP home pages may already have 20 buttons when the character section is added.
    const hasCharacterSection = p.key === home && p.buttons.some(
      ({ action, target }) => action === "page" && target === ROLE_PLAY_CHARACTERS_PAGE,
    );
    if (p.buttons.length > MAX_BUTTONS_PER_PAGE + Number(hasCharacterSection)) {
      throw new PanelError(`Page \`${p.key}\`: \`buttons\` must be a list of at most ${MAX_BUTTONS_PER_PAGE}.`);
    }
    for (const b of iterable(p["buttons"])) {
      if (b["action"] === "page" && !contains(seen, b["target"])) {
        throw new PanelError(
          `Page \`${asText(p["key"])}\`: a button points to unknown page \`${asText(b["target"])}\`.`,
        );
      }
    }
  }
  return out;
}

/**
 * Create or overwrite a panel from JSON. `key` overrides the JSON key. Everything is
 * validated first; the write is one transaction. On overwrite, pages are matched by key
 * and buttons by position, so existing button ids (and already-posted messages) keep working.
 */
export async function import_panel(
  store,
  guild_id,
  data,
  { overwrite = false, key = null } = {},
) {
  const panel = _normalize(
    key !== null && isInstance(data, Object) ? { ...data, key } : data,
  );
  const { db } = store;

  db.transaction(() => {
    const existing = db.fetchone(
      "SELECT id FROM panels WHERE guild_id = ? AND key = ?",
      [guild_id, panel.key],
    );
    if (existing && !overwrite) {
      throw new PanelError(
        `Panel \`${panel.key}\` already exists. Use overwrite to replace it.`,
      );
    }

    let panelId = existing?.id;
    const settings = [
      panel.title,
      panel.banner_url,
      panel.accent,
      panel.footer,
      panel.home_page,
    ];
    if (existing) {
      db.execute(
        "UPDATE panels SET title=?, banner_url=?, accent=?, footer=?, home_page=? WHERE id=?",
        [...settings, panelId],
      );
    } else {
      panelId = db.execute(
        "INSERT INTO panels (guild_id, key, title, banner_url, accent, footer, home_page) " +
          "VALUES (?,?,?,?,?,?,?)",
        [guild_id, panel.key, ...settings],
      );
    }

    const keep = panel.pages.map((p) => p.key);
    db.execute(
      `DELETE FROM panel_pages WHERE panel_id = ? AND key NOT IN (${keep.map(() => "?").join(",")})`,
      [panelId, ...keep],
    );

    for (const [position, page] of panel.pages.entries()) {
      let pageId = db.fetchval(
        "SELECT id FROM panel_pages WHERE panel_id = ? AND key = ?",
        [panelId, page.key],
      );
      const pageValues = [
        page.title,
        page.body,
        page.image_url,
        position,
        page.visible,
        page.ephemeral,
      ];
      if (pageId !== null) {
        db.execute(
          "UPDATE panel_pages SET title=?, body=?, image_url=?, position=?, visible=?, ephemeral=? WHERE id=?",
          [...pageValues, pageId],
        );
      } else {
        pageId = db.execute(
          "INSERT INTO panel_pages (guild_id, panel_id, key, title, body, image_url, position, visible, ephemeral) " +
            "VALUES (?,?,?,?,?,?,?,?,?)",
          [guild_id, panelId, page.key, ...pageValues],
        );
      }

      const oldButtons = db.fetchall(
        "SELECT id FROM panel_buttons WHERE page_id = ? ORDER BY position, id",
        [pageId],
      );
      for (const [index, button] of page.buttons.entries()) {
        const values = [
          button.label,
          button.emoji,
          button.style,
          button.action,
          button.target,
          button.text,
          index,
          button.visible,
          button.ephemeral,
        ];
        if (oldButtons[index]) {
          db.execute(
            "UPDATE panel_buttons SET label=?, emoji=?, style=?, action=?, target=?, text=?, " +
              "position=?, visible=?, ephemeral=? WHERE id=?",
            [...values, oldButtons[index].id],
          );
        } else {
          db.execute(
            "INSERT INTO panel_buttons (guild_id, page_id, label, emoji, style, action, target, " +
              "text, position, visible, ephemeral) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [guild_id, pageId, ...values],
          );
        }
      }
      for (const extra of oldButtons.slice(page.buttons.length)) {
        db.execute("DELETE FROM panel_buttons WHERE id = ?", [extra.id]);
      }
    }
  });

  return panel.key;
}

export class PanelButton extends ui.DynamicItem {
  static template = new RegExp("^tcr:pb:(?<id>[0-9]+)$");
  constructor(button_id, label = "", emoji = null, style = "secondary") {
    super(
      new ui.Button({
        label: label || null,
        emoji,
        style: getValue(STYLES, style, discord.ButtonStyle.secondary),
        custom_id: `tcr:pb:${asText(button_id)}`,
      }),
    );
    this.button_id = button_id;
  }
  static async from_custom_id(interaction, item, match) {
    return new this(integer(match["id"]));
  }
  static from_row(row) {
    if (row["action"] === "link") {
      return new ui.Button({
        label: row["label"] || null,
        emoji: row["emoji"],
        url: row["target"],
      });
    }
    return new this(row["id"], row["label"], row["emoji"], row["style"]);
  }
  async callback(interaction) {
    const engine = interaction.client.panels;
    await engine.handle_click(interaction, this.button_id);
  }
}

export class PanelEngine {
  constructor(bot, db) {
    this.bot = bot;
    this.store = new PanelStore(db);
    this.db = db;
    this._providers = {};
  }
  /** Register the persistent button class. Call once in bot.setup_hook(). */
  setup_hook() {
    this.bot.add_dynamic_items(PanelButton);
  }
  register_provider(name, fn) {
    this._providers[check_key(name, "provider name")] = fn;
  }
  unregister_provider(name) {
    removeKey(this._providers, name, null);
  }
  provider_names() {
    return sorted(this._providers);
  }
  async playerPanels(interaction, { includeTrackers = false } = {}) {
    const guild = this.bot.guilds.cache.get(String(interaction.guild_id));
    if (!guild) return [];
    const sources = "SELECT guild_id, panel_id, channel_id FROM panel_messages" +
      (includeTrackers ? " UNION SELECT guild_id, panel_id, channel_id FROM rp_clock_messages" : "");
    const posts = this.db.fetchall(`
      SELECT DISTINCT p.*, post.channel_id FROM panels p
      JOIN panel_pages home ON home.panel_id = p.id AND home.key = p.home_page AND home.visible = 1
      JOIN (${sources}) post ON post.panel_id = p.id AND post.guild_id = p.guild_id
      WHERE p.guild_id = ? ORDER BY p.title COLLATE NOCASE, p.id
    `, [interaction.guild_id]);
    if (!posts.length) return [];
    const userId = String(interaction.user.id);
    const member = guild.members.cache.get(userId) ?? await guild.members.fetch(userId).catch((error) => {
      if (error.code === 10007) return null;
      throw error;
    });
    if (!member) return [];
    const visible = new Map();
    for (const { channel_id, ...panel } of posts) {
      if (visible.has(panel.id)) continue;
      const channel = guild.channels.cache.get(String(channel_id));
      if ((channel?.type === ChannelType.GuildText || channel?.type === ChannelType.GuildAnnouncement) &&
        channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
        visible.set(panel.id, panel);
      }
    }
    return [...visible.values()];
  }

  _compose(panel, { title, body, progress, image_url, buttons, guild, user } = {}) {
    const children = [];
    if (hasValue(panel["banner_url"])) {
      children.push(theme.banner(panel["banner_url"]));
    }
    if (hasValue(title)) {
      children.push(
        theme.text(`## ${asText(fill_tokens(title, guild, user))}`),
      );
    }
    if (hasValue(body)) {
      children.push(theme.text(fill_tokens(body, guild, user)));
    }
    if (progress) {
      children.push(theme.text(progress));
    }
    if (hasValue(image_url)) {
      children.push(theme.banner(image_url));
    }
    if (hasValue(buttons)) {
      children.push(theme.separator());
      for (const i of range(0, lengthOf(buttons), 5)) {
        children.push(
          new ui.ActionRow(
            ...[...iterable(slice(buttons, i, i + 5))].map((b) =>
              PanelButton.from_row(b),
            ),
          ),
        );
      }
    }
    children.push(theme.text(theme.footer(panel["footer"])));
    const view = new ui.LayoutView({ timeout: null });
    view.add_item(theme.container(...children, { accent: panel["accent"] }));
    return view;
  }
  async build_view(
    guild,
    user,
    panel_key,
    page_key = null,
    { include_hidden = false } = {},
  ) {
    const panel = await this.store.get_panel(guild.id, panel_key);
    if (!hasValue(panel)) {
      throw new PanelError(`Panel \`${asText(panel_key)}\` not found.`);
    }
    const page = await this.store.get_page(
      panel["id"],
      hasValue(page_key) ? page_key : panel["home_page"],
    );
    if (
      !hasValue(page) ||
      (!hasValue(page["visible"]) && !hasValue(include_hidden))
    ) {
      throw new PanelError("This page is not available.");
    }
    const buttons = await this.store.list_buttons(page["id"], true);
    const emptyCharacterSection = page.key === ROLE_PLAY_CHARACTERS_PAGE && !buttons.length;
    let title = page.title;
    if (page.key === panel.home_page && panel.title && title !== panel.title && title !== escapeMarkdown(panel.title)) {
      title = [escapeMarkdown(panel.title), title].filter(Boolean).join("\n### ");
    }
    return this._compose(panel, {
      title,
      body: page["body"] || (emptyCharacterSection ? "No characters have been added yet." : ""),
      progress: page.key === panel.home_page ? this.bot.get_cog("Clock")?.panelProgress(panel) : null,
      image_url: page["image_url"],
      buttons: [...iterable(buttons)],
      guild,
      user,
    });
  }
  async _provider_view(panel, name, ctx) {
    const fn = getValue(this._providers, name);
    if (fn === null) {
      throw new PanelError("This feature is not available right now.");
    }
    const content = await fn(ctx);
    return this._compose(panel, {
      title: content.title,
      body: content.body,
      image_url: content.image_url,
      buttons: [],
      guild: ctx.guild,
      user: ctx.user,
    });
  }
  async handle_click(interaction, button_id) {
    try {
      await this._dispatch(interaction, button_id);
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        await this._reply(
          interaction,
          theme.notice_view("Hmm", asText(e), { accent: theme.CRIMSON }),
          true,
        );
      } else {
        log.exception(error, "Panel button %s failed", button_id);
        await this._reply(
          interaction,
          theme.notice_view("Something went wrong", "Please try again later.", {
            accent: theme.CRIMSON,
          }),
          true,
        );
      }
    }
  }
  async _reply(interaction, view, ephemeral, edit = false) {
    if (hasValue(interaction.response.is_done())) {
      await interaction.followup.send({ view, ephemeral });
    } else if (hasValue(edit)) {
      await interaction.response.edit_message({ view });
    } else {
      await interaction.response.send_message({ view, ephemeral });
    }
  }
  async _dispatch(interaction, button_id) {
    let action, body, ctx, target, view;
    const guild = interaction.guild;
    const btn = await this.store.get_button(button_id);
    if (guild === null || btn === null || btn["guild_id"] !== guild.id || !btn.visible) {
      throw new PanelError("This button no longer exists.");
    }
    const page = this.db.fetchone("SELECT * FROM panel_pages WHERE id = ?", [
      btn["page_id"],
    ]);
    const panel = page?.visible
      ? await this.store.panel_by_id(page["panel_id"])
      : null;
    if (!hasValue(panel)) {
      throw new PanelError("This button no longer exists.");
    }
    const eph = hasValue(btn["ephemeral"]);
    [action, target] = [btn["action"], btn["target"]];
    if (action === "page") {
      view = await this.build_view(
        guild,
        interaction.user,
        panel["key"],
        target,
      );
      await this._reply(interaction, view, eph, !hasValue(eph));
    } else if (action === "text") {
      body = fill_tokens(btn["text"] || "", guild, interaction.user);
      await this._reply(
        interaction,
        theme.notice_view(btn["label"] || "Info", body, {
          accent: panel["accent"],
        }),
        eph,
      );
    } else if (action === "provider") {
      ctx = new PageContext(
        this.bot,
        guild,
        interaction.user,
        panel["key"],
        interaction,
      );
      await this._reply(
        interaction,
        await this._provider_view(panel, target || "", ctx),
        eph,
      );
    } else if (action === "event") {
      await this.bot.events.publish(target || "", guild.id, {
        user_id: interaction.user.id,
        panel: panel["key"],
        button_id,
        channel_id: interaction.channel_id,
        interaction,
      });
      if (!hasValue(interaction.response.is_done())) {
        await this._reply(
          interaction,
          theme.notice_view(
            `${asText(theme.EMOJI["ok"])} Done`,
            "Your request was sent.",
            { accent: theme.EMERALD },
          ),
          true,
        );
      }
    } else {
      throw new PanelError("This button is not configured correctly.");
    }
  }
  async post(channel, guild, panel_key) {
    const panel = await this.store.get_panel(guild.id, panel_key);
    if (!hasValue(panel)) {
      throw new PanelError(`Panel \`${asText(panel_key)}\` not found.`);
    }
    const msg = await channel.send({
      view: await this.build_view(guild, null, panel_key),
    });
    this.db.execute(
      "INSERT OR IGNORE INTO panel_messages (guild_id, panel_id, channel_id, message_id) VALUES (?,?,?,?)",
      [guild.id, panel["id"], channel.id, msg.id],
    );
    await this.bot.events.publish("panel_posted", guild.id, { panelId: panel.id });
    return msg;
  }
  /** Re-render every posted copy of a panel. Returns (updated, dropped). */
  async refresh(guild, panel_key, { dropForbidden = true } = {}) {
    let ch, dropped, msg, updated;
    const panel = await this.store.get_panel(guild.id, panel_key);
    if (!hasValue(panel)) {
      throw new PanelError(`Panel \`${asText(panel_key)}\` not found.`);
    }
    const rows = this.db.fetchall(
      "SELECT * FROM panel_messages WHERE panel_id = ?",
      [panel["id"]],
    );
    updated = 0;
    dropped = 0;
    for (const r of iterable(rows)) {
      try {
        ch = await (async (value) =>
          hasValue(value)
            ? value
            : await this.bot.fetch_channel(r["channel_id"]))(
          guild.get_channel_or_thread(r["channel_id"]),
        );
        msg = ch.get_partial_message(r["message_id"]);
        await msg.edit({ view: await this.build_view(guild, null, panel_key) });
        updated += 1;
      } catch (error) {
        if (isInstance(error, discord.NotFound) ||
          (dropForbidden && isInstance(error, discord.Forbidden))) {
          this.db.execute("DELETE FROM panel_messages WHERE id = ?", [r["id"]]);
          dropped += 1;
        } else if (isInstance(error, discord.HTTPException)) {
          log.warning("Could not refresh panel message %s", r["message_id"]);
        } else {
          throw error;
        }
      }
    }
    return [updated, dropped];
  }
}
