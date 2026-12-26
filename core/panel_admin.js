import * as theme from "./theme.js";
import { escapeMarkdown } from "discord.js";
import { sessionButton, sessionView } from "../ui/session_ui.js";
import {
  PanelError,
  check_key,
  export_panel,
  import_panel,
  parse_accent,
  parse_action,
  check_url,
} from "./panel_engine.js";
import { app_commands } from "../runtime/discord.js";
import {
  asText,
  contains,
  encodeJSON,
  formatValue,
  hasValue,
  isInstance,
  iterable,
  parseJSON,
  slice,
} from "../runtime/values.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { staff_only } from "./perms.js";
import { ui } from "../runtime/discord.js";

/** Panel commands and modals for admins and Neutral Admins. */

export const MAX_IMPORT_BYTES = 200000;
export function _ok(msg) {
  return `${asText(theme.EMOJI["ok"])} ${asText(msg)}`;
}

export class PageModal extends ui.Modal {
  constructor(cog, panel, key, row = null) {
    super({ title: slice(`Page ${asText(panel)}/${asText(key)}`, 0, 45) });
    [this.cog, this.panel, this.key, this.creating] = [
      cog,
      panel,
      key,
      row === null,
    ];
    this.f_title = new ui.TextInput({
      label: "Title",
      max_length: 100,
      required: false,
      default: hasValue(row) ? row["title"] : key,
    });
    this.f_body = new ui.TextInput({
      label: "Body (markdown; {user} {guild} {progress:5/10})",
      style: discord.TextStyle.paragraph,
      max_length: 3000,
      required: false,
      default: hasValue(row) ? row["body"] : null,
    });
    this.f_image = new ui.TextInput({
      label: "Image URL (optional)",
      required: false,
      default: hasValue(row) ? row["image_url"] : null,
    });
    for (const f of [this.f_title, this.f_body, this.f_image]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await this.cog.interaction_check(interaction);
    const store = this.cog.engine.store;
    try {
      if (hasValue(this.creating)) {
        await store.add_page(interaction.guild_id, this.panel, this.key, {
          title: this.f_title.value,
          body: this.f_body.value,
          image_url: this.f_image.value,
        });
      } else {
        await store.update_page(interaction.guild_id, this.panel, this.key, {
          title: this.f_title.value,
          body: this.f_body.value,
          image_url: this.f_image.value,
        });
      }
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await this.cog.saved(interaction, this.panel, `Page \`${this.key}\` saved.`);
  }
}

/** Create (button_id None) or edit a button. Action syntax: page:key | text | link:URL | event:name | provider:name */
export class ButtonModal extends ui.Modal {
  constructor(cog, panel = "", page = "", button_id = null, row = null) {
    let action;
    super({ title: hasValue(row) ? "Edit button" : "New button" });
    [this.cog, this.panel, this.page, this.button_id] = [
      cog,
      panel,
      page,
      button_id,
    ];
    action = "";
    if (hasValue(row)) {
      action =
        row["action"] +
        (hasValue(row["target"]) ? `:${asText(row["target"])}` : "");
    }
    this.f_label = new ui.TextInput({
      label: "Label",
      max_length: 80,
      required: false,
      default: hasValue(row) ? row["label"] : null,
    });
    this.f_emoji = new ui.TextInput({
      label: "Emoji (optional)",
      max_length: 64,
      required: false,
      default: hasValue(row) ? row["emoji"] : null,
    });
    this.f_style = new ui.TextInput({
      label: "Style: primary/secondary/success/danger",
      max_length: 10,
      required: false,
      default: hasValue(row) ? row["style"] : "secondary",
    });
    this.f_action = new ui.TextInput({
      label: row ? "Action (keep this for the same behavior)" : "Action (e.g. page:home, text or link:URL)",
      max_length: 200,
      default: action || "page:home",
    });
    this.f_text = new ui.TextInput({
      label: "Text (for the `text` action)",
      style: discord.TextStyle.paragraph,
      max_length: 1500,
      required: false,
      default: hasValue(row) ? row["text"] : null,
    });
    for (const f of [
      this.f_label,
      this.f_emoji,
      this.f_style,
      this.f_action,
      this.f_text,
    ]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await this.cog.interaction_check(interaction);
    let action, common, msg, target;
    const store = this.cog.engine.store;
    try {
      [action, target] = parse_action(this.f_action.value);
      common = {
        label: this.f_label.value,
        emoji: this.f_emoji.value,
        style: this.f_style.value,
        action,
        target,
        text: this.f_text.value || null,
      };
      if (this.button_id === null) {
        await store.add_button(
          interaction.guild_id,
          this.panel,
          this.page,
          { ...common },
        );
        msg = `Button added to \`${this.page}\`.`;
      } else {
        await store.update_button(interaction.guild_id, this.button_id, {
          ...common,
        });
        msg = "Button updated.";
      }
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await this.cog.saved(interaction, this.panel, msg);
  }
}

export class SettingsModal extends ui.Modal {
  constructor(cog, row) {
    super({ title: `Panel settings · ${row.key}` });
    [this.cog, this.key] = [cog, row["key"]];
    this.panelId = row.id;
    this.f_title = new ui.TextInput({
      label: "Panel name",
      max_length: 100,
      required: false,
      default: row["title"],
    });
    this.f_banner = new ui.TextInput({
      label: "Banner image URL (clear to remove)",
      required: false,
      default: row["banner_url"],
    });
    this.f_accent = new ui.TextInput({
      label: "Accent color (hex)",
      max_length: 8,
      default: `#${formatValue(row["accent"], `06X`, "")}`,
    });
    this.f_footer = new ui.TextInput({
      label: "Footer text",
      max_length: 200,
      required: false,
      default: row["footer"],
    });
    this.f_home = new ui.TextInput({
      label: "Home page key",
      max_length: 32,
      default: row["home_page"],
    });
    for (const f of [
      this.f_title,
      this.f_banner,
      this.f_accent,
      this.f_footer,
      this.f_home,
    ]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await this.cog.interaction_check(interaction);
    let home, panel;
    const store = this.cog.engine.store;
    try {
      panel = await store.get_panel(interaction.guild_id, this.key);
      if (panel?.id !== this.panelId) throw new PanelError("This panel has changed. Reopen Settings.");
      home = check_key(this.f_home.value, "home page key");
      const page = await store.get_page(panel.id, home);
      if (!page) {
        throw new PanelError(
          `Page \`${asText(home)}\` does not exist in \`${asText(this.key)}\`.`,
        );
      }
      if (!page.visible) throw new PanelError("Choose a visible home page or make that page visible first.");
      await store.update_panel(interaction.guild_id, this.key, {
        title: this.f_title.value.trim(),
        banner_url: check_url(this.f_banner.value),
        accent: parse_accent(this.f_accent.value),
        footer: this.f_footer.value || null,
        home_page: home,
      });
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await this.cog.saved(interaction, this.key, `Panel \`${this.key}\` settings saved.`);
  }
}

export class PanelAdmin extends commands.GroupCog {
  static commandGroup = { name: "panels", description: "Manage TCR panels" };
  static slashCommands = [
    {
      name: "create",
      description: "Create a new panel",
      method: "create",
      permission: "staff",
      options: [
        { name: "key", type: "String", required: true },
        { name: "title", type: "String", required: false },
      ],
    },
    {
      name: "list",
      description: "List panels, pages and button counts",
      method: "list_",
      permission: "staff",
    },
    {
      name: "settings",
      description: "Edit the panel name, banner, color, footer and home page",
      method: "settings",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
      ],
    },
    {
      name: "delete",
      description: "Delete a panel (posted messages stop working)",
      method: "delete",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
      ],
    },
    {
      name: "post",
      description: "Post a panel in a channel",
      method: "post",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        { name: "channel", type: "Channel", required: false },
      ],
    },
    {
      name: "refresh",
      description: "Update every posted copy of a panel",
      method: "refresh",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
      ],
    },
    {
      name: "preview",
      description: "Preview a page privately (works on hidden pages)",
      method: "preview",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        {
          name: "page",
          type: "String",
          required: false,
          autocomplete: "ac_page",
        },
      ],
    },
    {
      name: "page_add",
      description: "Add a page (opens a form)",
      method: "page_add",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        { name: "key", type: "String", required: true },
      ],
    },
    {
      name: "page_edit",
      description: "Edit a page's title/body/image (opens a form)",
      method: "page_edit",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "ac_page",
        },
      ],
    },
    {
      name: "page_set",
      description: "Page visibility, ephemeral/public and order",
      method: "page_set",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "ac_page",
        },
        { name: "visible", type: "Boolean", required: false },
        { name: "ephemeral", type: "Boolean", required: false },
        { name: "position", type: "Integer", required: false },
      ],
    },
    {
      name: "page_delete",
      description: "Delete a page",
      method: "page_delete",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "ac_page",
        },
      ],
    },
    {
      name: "button_add",
      description: "Add a button to a page (opens a form)",
      method: "button_add",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "ac_page",
        },
      ],
    },
    {
      name: "button_edit",
      description: "Choose a button by name and edit its label, style or action",
      method: "button_edit",
      permission: "staff",
      options: [{ name: "button_id", type: "Integer", required: true }],
    },
    {
      name: "button_set",
      description: "Button visibility, ephemeral/public and order",
      method: "button_set",
      permission: "staff",
      options: [
        { name: "button_id", type: "Integer", required: true },
        { name: "visible", type: "Boolean", required: false },
        { name: "ephemeral", type: "Boolean", required: false },
        { name: "position", type: "Integer", required: false },
      ],
    },
    {
      name: "button_delete",
      description: "Remove the selected button from this page",
      method: "button_delete",
      permission: "staff",
      options: [{ name: "button_id", type: "Integer", required: true }],
    },
    {
      name: "buttons",
      description: "List button ids on a page",
      method: "buttons",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
        {
          name: "page",
          type: "String",
          required: true,
          autocomplete: "ac_page",
        },
      ],
    },
    {
      name: "export",
      description: "Export a panel as a JSON file",
      method: "export",
      permission: "staff",
      options: [
        {
          name: "panel",
          type: "String",
          required: true,
          autocomplete: "ac_panel",
        },
      ],
    },
    {
      name: "import",
      description: "Create/overwrite a panel from a JSON file",
      method: "import_",
      permission: "staff",
      options: [
        { name: "file", type: "Attachment", required: true },
        { name: "overwrite", type: "Boolean", required: false },
      ],
    },
  ];
  constructor(bot) {
    super();
    this.bot = bot;
    this.engine = bot.panels;
  }
  async cog_app_command_error(interaction, error) {
    if (error.errcode !== 1811 || !error.message.startsWith("Resolve active character assignments")) throw error;
    const response = interaction.response.is_done() ? interaction.followup.send : interaction.response.send_message;
    await response(error.message, { ephemeral: true });
  }
  async interaction_check(interaction) {
    return await staff_only().predicate(interaction);
  }
  async saved(interaction, key, message) {
    const count = this.bot.db.fetchval(
      "SELECT COUNT(*) FROM panel_messages m JOIN panels p ON p.id = m.panel_id WHERE p.guild_id = ? AND p.key = ?",
      [interaction.guild_id, key],
    );
    if (!count) return interaction.response.send_message(_ok(message), { ephemeral: true });
    await interaction.response.defer({ ephemeral: true });
    let result;
    try {
      const [updated, deleted] = await this.engine.refresh(interaction.guild, key, { dropForbidden: false });
      result = `Updated ${updated} of ${count} posted copies.`;
      if (deleted) result += ` Removed ${deleted} deleted messages from the list.`;
      if (updated + deleted < count) result += " Check channel permissions and use **Panels → Refresh** to retry.";
    } catch (error) {
      console.warn("Panel %s saved but refresh failed: %s", key, error.message);
      result = "Could not update the posted panel. Check the panel and channel permissions, then use **Panels → Refresh**.";
    }
    await interaction.followup.send(_ok(message) + " " + result, { ephemeral: true });
  }

  buttonPanel(guildId, buttonId) {
    return this.bot.db.fetchval(
      `SELECT p.key FROM panels p JOIN panel_pages page ON page.panel_id = p.id
       JOIN panel_buttons b ON b.page_id = page.id WHERE p.guild_id = ? AND b.id = ?`, [guildId, buttonId],
    );
  }

  async pickTarget(interaction, command, title, done) {
    const store = this.engine.store;
    const gid = interaction.guild_id;
    const panels = await store.list_panels(gid);
    if (!panels.length) {
      return interaction.response.send_message("No panels yet. Use **Panels → Create** or **RP Setup → Create new RP** first.", { ephemeral: true });
    }
    const needsButton = command.options.some(({ name }) => name === "button_id");
    const needsPage = needsButton || command.options.some(({ name }) => name === "page");
    const name = (row) => row.title || row.key;
    const show = async (current, panel = null, page = null, offset = 0) => {
      const rows = page ? await store.list_buttons(page.id) : panel ? await store.list_pages(panel.id) : panels;
      const kind = page ? "button" : panel ? "page" : "panel";
      const path = [panel, page].filter(Boolean).map((row) => escapeMarkdown(name(row))).join(" → ");
      const visible = rows.slice(offset, offset + 25);
      const controls = [];
      if (visible.length) {
        const select = new ui.Select({
          placeholder: `Choose a ${kind}`, min_values: 1, max_values: 1,
          options: visible.map((row, index) => ({
            label: (page ? row.label || row.emoji || "Unnamed button" : name(row)).slice(0, 100),
            value: String(row.id),
            description: (page
              ? `${offset + index + 1} · ${row.visible ? "" : "Hidden · "}${row.action} ${row.target || ""}`
              : `${row.key}${row.visible === 0 ? " · Hidden" : ""}${panel?.home_page === row.key ? " · Home" : ""}`
            ).slice(0, 100),
          })),
        });
        select.callback = async (click, [id]) => {
          const row = visible.find((item) => String(item.id) === id);
          if (!row) throw new app_commands.CheckFailure("Choose an item from this menu.");
          if (!panel && needsPage) return show(click, row);
          if (panel && !page && needsButton) return show(click, panel, row);
          const selection = new Map();
          if (page) {
            selection.set("button_id", { value: row.id, display: [name(panel), name(page), row.label || row.emoji].join(" → ") });
          } else {
            selection.set("panel", { value: (panel ?? row).key });
            if (panel) selection.set("page", { value: row.key });
          }
          await done(click, selection);
        };
        controls.push([select]);
      }
      const navigation = [];
      if (page || (panel && panels.length > 1)) navigation.push(sessionButton("Back", (click) => show(click, page ? panel : null)));
      if (offset) navigation.push(sessionButton("Previous", (click) => show(click, panel, page, offset - 25)));
      if (offset + 25 < rows.length) navigation.push(sessionButton("Next", (click) => show(click, panel, page, offset + 25)));
      if (navigation.length) controls.push(navigation);
      const prompt = visible.length ? `Choose a ${kind}.` : `No ${kind}s here yet.`;
      const view = sessionView(title, [path, prompt].filter(Boolean).join("\n"), { rows: controls });
      view.interaction_check = (click) => click.guild_id === gid && click.user.id === interaction.user.id && this.interaction_check(click);
      if (current === interaction) await current.response.send_message({ view, ephemeral: true });
      else await current.response.edit_message({ view });
    };
    if (panels.length === 1) {
      if (needsPage) return show(interaction, panels[0]);
      return done(interaction, new Map([["panel", { value: panels[0].key }]]));
    }
    return show(interaction);
  }
  async ac_panel(interaction, current) {
    const rows = await this.engine.store.list_panels(interaction.guild_id);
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
  async ac_page(interaction, current) {
    const key = interaction.namespace?.["panel"] ?? null;
    const panel = hasValue(key)
      ? await this.engine.store.get_panel(interaction.guild_id, key)
      : key;
    if (!hasValue(panel)) {
      return [];
    }
    const rows = await this.engine.store.list_pages(panel["id"]);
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
  async create(interaction, key, title = null) {
    try {
      await this.engine.store.create_panel(
        interaction.guild_id,
        key,
        title || "",
      );
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await interaction.response.send_message(
      _ok(
        `Panel \`${asText(key.toLowerCase())}\` created with a \`home\` page.`,
      ),
      { ephemeral: true },
    );
  }
  async list_(interaction) {
    let pages;
    const store = this.engine.store;
    const lines = [];
    for (const p of iterable(await store.list_panels(interaction.guild_id))) {
      pages = await store.list_pages(p["id"]);
      lines.push(
        `**${asText(p["key"])}** - ` +
          [
            ...iterable(
              [...iterable(pages)].map(
                (pg) =>
                  `\`${asText(pg["key"])}\`${asText(hasValue(pg["visible"]) ? "" : " (hidden)")}`,
              ),
            ),
          ].join(", "),
      );
    }
    await interaction.response.send_message(
      [...iterable(lines)].join("\n") ||
        "No panels yet. Use `/admin → Panels → Create`.",
      { ephemeral: true },
    );
  }
  async settings(interaction, panel) {
    const row = await this.engine.store.get_panel(interaction.guild_id, panel);
    if (!hasValue(row)) {
      return await interaction.response.send_message("Panel not found.", {
        ephemeral: true,
      });
    }
    await interaction.response.send_modal(new SettingsModal(this, row));
  }
  async delete(interaction, panel) {
    const ok = await this.engine.store.delete_panel(
      interaction.guild_id,
      panel,
    );
    await interaction.response.send_message(
      hasValue(ok) ? _ok("Deleted.") : "Panel not found.",
      { ephemeral: true },
    );
  }
  async post(interaction, panel, channel = null) {
    let msg;
    const target = hasValue(channel) ? channel : interaction.channel;
    await interaction.response.defer({ ephemeral: true });
    try {
      msg = await this.engine.post(target, interaction.guild, panel);
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.followup.send(asText(e), { ephemeral: true });
      } else if (isInstance(error, discord.Forbidden)) {
        return await interaction.followup.send(
          "I can't send messages in that channel.",
          { ephemeral: true },
        );
      } else {
        throw error;
      }
    }
    await interaction.followup.send(_ok(`Posted: ${asText(msg.jump_url)}`), {
      ephemeral: true,
    });
  }
  async refresh(interaction, panel) {
    let dropped, updated;
    await interaction.response.defer({ ephemeral: true });
    try {
      [updated, dropped] = await this.engine.refresh(interaction.guild, panel, { dropForbidden: false });
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.followup.send(asText(e), { ephemeral: true });
      } else {
        throw error;
      }
    }
    await interaction.followup.send(
      _ok(
        `Updated ${asText(updated)} message(s); forgot ${asText(dropped)} deleted one(s).`,
      ),
      { ephemeral: true },
    );
  }
  async preview(interaction, panel, page = null) {
    let view;
    try {
      view = await this.engine.build_view(
        interaction.guild,
        interaction.user,
        panel,
        page,
        { include_hidden: true },
      );
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await interaction.response.send_message({ view, ephemeral: true });
  }
  async page_add(interaction, panel, key) {
    try {
      key = check_key(key, "page key");
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await interaction.response.send_modal(new PageModal(this, panel, key));
  }
  async page_edit(interaction, panel, page) {
    const p = await this.engine.store.get_panel(interaction.guild_id, panel);
    const row = hasValue(p)
      ? await this.engine.store.get_page(p["id"], page)
      : p;
    if (!hasValue(row)) {
      return await interaction.response.send_message("Page not found.", {
        ephemeral: true,
      });
    }
    await interaction.response.send_modal(
      new PageModal(this, panel, page, row),
    );
  }
  async page_set(
    interaction,
    panel,
    page,
    visible = null,
    ephemeral = null,
    position = null,
  ) {
    const fields = (() => {
      const _results12 = {};
      for (const [k, v] of Object.entries({ visible, ephemeral, position })) {
        if (!(v !== null)) continue;
        Object.defineProperty(_results12, k, {
          value: v,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return _results12;
    })();
    try {
      await this.engine.store.update_page(interaction.guild_id, panel, page, {
        ...fields,
      });
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await this.saved(interaction, panel, "Page updated.");
  }
  async page_delete(interaction, panel, page) {
    let ok;
    try {
      ok = await this.engine.store.delete_page(
        interaction.guild_id,
        panel,
        page,
      );
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    if (!ok) return interaction.response.send_message("Page not found.", { ephemeral: true });
    await this.saved(interaction, panel, "Page deleted.");
  }
  async button_add(interaction, panel, page) {
    await interaction.response.send_modal(new ButtonModal(this, panel, page));
  }
  async button_edit(interaction, button_id) {
    const row = await this.engine.store.get_button(button_id);
    if (!hasValue(row) || row["guild_id"] !== interaction.guild_id) {
      return await interaction.response.send_message("Button not found.", {
        ephemeral: true,
      });
    }
    await interaction.response.send_modal(
      new ButtonModal(this, this.buttonPanel(interaction.guild_id, button_id), undefined, button_id, row),
    );
  }
  async button_set(
    interaction,
    button_id,
    visible = null,
    ephemeral = null,
    position = null,
  ) {
    const fields = (() => {
      const _results15 = {};
      for (const [k, v] of Object.entries({ visible, ephemeral, position })) {
        if (!(v !== null)) continue;
        Object.defineProperty(_results15, k, {
          value: v,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return _results15;
    })();
    try {
      await this.engine.store.update_button(interaction.guild_id, button_id, {
        ...fields,
      });
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    await this.saved(interaction, this.buttonPanel(interaction.guild_id, button_id), "Button updated.");
  }
  async button_delete(interaction, button_id) {
    const panel = this.buttonPanel(interaction.guild_id, button_id);
    const ok = await this.engine.store.delete_button(
      interaction.guild_id,
      button_id,
    );
    if (!ok) return interaction.response.send_message("Button not found.", { ephemeral: true });
    await this.saved(interaction, panel, "Button deleted.");
  }
  async buttons(interaction, panel, page) {
    const p = await this.engine.store.get_panel(interaction.guild_id, panel);
    const row = hasValue(p)
      ? await this.engine.store.get_page(p["id"], page)
      : p;
    if (!hasValue(row)) {
      return await interaction.response.send_message("Page not found.", {
        ephemeral: true,
      });
    }
    const lines = await (async () => {
      const _results17 = [];
      for (const b of iterable(
        await this.engine.store.list_buttons(row["id"]),
      )) {
        _results17.push(
          `\`#${asText(b["id"])}\` ${asText(b["emoji"] || "")} **${asText(b["label"])}** -> \`${asText(b["action"])}:${asText(b["target"] || "")}\`${asText(hasValue(b["visible"]) ? "" : " (hidden)")}`,
        );
      }
      return _results17;
    })();
    await interaction.response.send_message(
      [...iterable(lines)].join("\n") || "No buttons.",
      { ephemeral: true },
    );
  }
  async export(interaction, panel) {
    let data;
    try {
      data = await export_panel(this.engine.store, interaction.guild_id, panel);
    } catch (error) {
      if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.response.send_message(asText(e), {
          ephemeral: true,
        });
      } else {
        throw error;
      }
    }
    const buf = Buffer.from(
      Buffer.from(encodeJSON(data, { indent: 2, ensure_ascii: false }), "utf8"),
    );
    await interaction.response.send_message({
      file: new discord.File(buf, `${asText(panel)}.json`),
      ephemeral: true,
    });
  }
  async import_(interaction, file, overwrite = false) {
    let data, key;
    if (file.size > MAX_IMPORT_BYTES) {
      return await interaction.response.send_message(
        "That file is too large.",
        { ephemeral: true },
      );
    }
    await interaction.response.defer({ ephemeral: true });
    try {
      data = parseJSON((await file.read()).toString("utf8"));
      key = await import_panel(this.engine.store, interaction.guild_id, data, {
        overwrite,
      });
    } catch (error) {
      if (isInstance(error, SyntaxError)) {
        const e = error;
        return await interaction.followup.send(
          `That isn't valid JSON: ${asText(e)}`,
          { ephemeral: true },
        );
      } else if (isInstance(error, PanelError)) {
        const e = error;
        return await interaction.followup.send(asText(e), { ephemeral: true });
      } else {
        throw error;
      }
    }
    await interaction.followup.send(
      _ok(
        `Imported panel \`${asText(key)}\`. Use \`/admin → Panels → Refresh\` to update posted copies.`,
      ),
      { ephemeral: true },
    );
  }
}

export async function setup(bot) {
  await bot.add_cog(new PanelAdmin(bot));
}
