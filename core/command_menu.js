import {
  ButtonStyle,
  ChannelSelectMenuBuilder,
  FileUploadBuilder,
  LabelBuilder,
  ModalBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  escapeMarkdown,
} from "discord.js";
import { fileURLToPath } from "node:url";
import { app_commands, commandOption, discord, ui } from "../runtime/discord.js";
import { NotAuthorized, requireCommandAccess } from "./perms.js";
import { adminHome, playerHome } from "./menu_home.js";
import { CRIMSON, EMERALD, GOLD, REALM_NAME, SILVER, banner, container } from "./theme.js";

const MENU_TIMEOUT_SECONDS = 600;
const BUTTONS_PER_ROW = 5;
const ADMIN_ACCENT = 0x8b5cf6;
const BANNER_FILENAME = "menu-banner.jpg";
const BANNER_PATH = fileURLToPath(new URL(`../assets/${BANNER_FILENAME}`, import.meta.url));
const CATEGORY_ACCENTS = {
  points: GOLD,
  progress: EMERALD,
  registration: EMERALD,
  rules: SILVER,
  war: CRIMSON,
};

function buttonRows(buttons) {
  const rows = [];
  for (let index = 0; index < buttons.length; index += BUTTONS_PER_ROW)
    rows.push(new ui.ActionRow(...buttons.slice(index, index + BUTTONS_PER_ROW)));
  return rows;
}
const CATEGORY_DETAILS = {
  tickets: { title: "Tickets", summary: "Use Close ticket inside the ticket, or enter a thread link or ID here to close it or retry a transcript." },
  articles: { title: "Articles", emoji: "📰", summary: "Choose the Articles channel and give points for approved articles." },
  clock: { title: "RP Clock", emoji: "⏱️", summary: "Set the game speed, plan phases and post a live RP progress tracker." },
  live_map: { title: "Live Map", emoji: "🌐", summary: "Publish the WW3 map and record verified territory, coalition, and diplomacy changes." },
  panels: { title: "Panels", emoji: "📋", summary: "Use **Settings** for the panel name and banner. Use **Edit page** for its text or **Edit button** to choose a button by name." },
  server: { title: "Server Settings", emoji: "⚙️", summary: "View the bot's server settings and choose the Neutral Admin role." },
  points: { title: "Points", emoji: "🏆", summary: "Award points, record wins, view player logs, and manage the leaderboard." },
  profile: { title: "Profiles", emoji: "👤", summary: "Edit player bios and facts, browse diaries, and manage profile wording." },
  progress: { title: "Progress", emoji: "📈", summary: "A **track** is a goal each player can work toward. Try **Add track** for a goal of 5 articles. Use **Add** to give a player 1 more article or **Set** to enter their exact total.\n**/rp → Progress → Board** shows how many players reached each public goal." },
  recap: { title: "Recaps", emoji: "📜", summary: "Manage maps, run recap events, and configure level thresholds." },
  registration: { title: "Registration", emoji: "📝", summary: "Review applications, manage nations and capacity, and configure registration." },
  rules: { title: "Rules", emoji: "📖", summary: "Edit rule pages, set their visibility and order, and publish the rules panel." },
  session: { title: "RP Setup", emoji: "🧭", summary: "Create RP panels and manage their characters, world maps, and event timelines." },
  tech_points: { title: "Tech Points", emoji: "🔬", summary: "Award Tech Points for RP contributions or deduct them for research and upgrades." },
  trade: { title: "Trades", emoji: "🤝", summary: "Review player trades and configure the trade channel and offer expiry." },
  war: { title: "Diplomacy", emoji: "⚔️", summary: "Manage declarations, agreements, and ceasefires, and configure diplomacy channels." },
};
const PLAYER_SUMMARIES = {
  live_map: "View the current WW3 map, legend and previous revisions.",
  points: "View the leaderboard and check your points and wins.",
  profile: "View profiles, edit your bio and visibility, and write diary entries.",
  progress: "**RP progress** shows the game day. A **track** is a personal goal, like writing 5 articles. **View** shows your total, **Timeline** shows your notes, and **Board** counts players who reached each public goal.",
  recap: "Browse published maps and check player levels.",
  registration: "Apply for a nation or RP character and check your application status.",
  rules: "Read published RP rules and mechanics and browse scenario characters.",
  trade: "Offer a trade and check or cancel your open offers.",
  war: "Open a diplomacy request or court-martial ticket, or browse approved wars and treaties.",
};

function labelFor(name) {
  const label = name.replaceAll("_", " ");
  return label[0].toUpperCase() + label.slice(1);
}

function actionName(name) {
  if (name === "edit_player_profile") return "Edit player profile";
  if (name === "create_rp") return "Create new RP";
  if (name === "rp_progress") return "RP progress";
  if (name === "characters") return "Role Play Characters";
  if (name === "my_rp_loans") return "My RP loans";
  if (name === "add_tech_points") return "Add Tech Points";
  if (name === "remove_tech_points") return "Remove Tech Points";
  if (name === "court_martial") return "Court-martial";
  if (name === "text") return "Edit wording";
  if (name === "texts") return "List wording keys";
  if (name === "track_list") return "List tracks";
  const parts = name.split("_");
  const last = parts.at(-1);
  if (parts.length > 1 && ["add", "edit", "delete", "remove", "set", "move", "publish", "start", "stop", "upload", "link"].includes(last)) {
    return labelFor([last, ...parts.slice(0, -1)].join("_"));
  }
  return labelFor(name);
}

function actionButton(name) {
  const words = name.split("_");
  const has = (...verbs) => verbs.some((verb) => words.includes(verb));
  if (has("delete", "remove", "reset", "deny", "reject", "end", "stop", "close"))
    return { style: ButtonStyle.Danger, emoji: "⛔" };
  if (has("add", "create", "award", "win", "approve", "confirm", "start", "declare", "propose"))
    return { style: ButtonStyle.Success, emoji: "➕" };
  if (has("edit", "set", "setup", "refresh", "publish", "post", "move", "text", "intro", "visible"))
    return { style: ButtonStyle.Primary, emoji: "✏️" };
  if (has("import", "export", "upload", "image"))
    return { style: ButtonStyle.Secondary, emoji: "📁" };
  return { style: ButtonStyle.Secondary, emoji: "📋" };
}

function actionLabel(option) {
  const { name, required, type, choices, description, autocomplete } = option;
  const field = new LabelBuilder().setLabel(labelFor(name).slice(0, 45));
  if (description || autocomplete) {
    const hint = autocomplete ? "Enter the exact name or key." : description;
    field.setDescription(hint.slice(0, 100));
  }
  const select = (builder) =>
    builder
      .setCustomId(name)
      .setMinValues(required ? 1 : 0)
      .setMaxValues(1)
      .setRequired(Boolean(required));

  if (type === "User")
    return field.setUserSelectMenuComponent(select(new UserSelectMenuBuilder()));
  if (type === "Role")
    return field.setRoleSelectMenuComponent(select(new RoleSelectMenuBuilder()));
  if (type === "Channel") {
    const channel = new ChannelSelectMenuBuilder().setChannelTypes(
      commandOption(option).channel_types,
    );
    return field.setChannelSelectMenuComponent(select(channel));
  }
  if (type === "Attachment")
    return field.setFileUploadComponent(select(new FileUploadBuilder()));
  if (choices || type === "Boolean") {
    const entries = choices
      ? choices.map(({ name: label }, index) => ({ label, value: String(index) }))
      : [{ label: "Yes", value: "true" }, { label: "No", value: "false" }];
    return field.setStringSelectMenuComponent(select(new StringSelectMenuBuilder()).addOptions(entries));
  }
  return field.setTextInputComponent(
    new TextInputBuilder()
      .setCustomId(name)
      .setRequired(Boolean(required))
      .setMaxLength(option.max_length ?? 4000)
      .setStyle(type === "String" && !autocomplete ? TextInputStyle.Paragraph : TextInputStyle.Short),
  );
}

function readActionField(fields, option) {
  const { name, type, required, choices, min_value, max_value } = option;
  let data;
  if (type === "User") {
    const user = fields.getSelectedUsers(name)?.first();
    if (user) {
      data = {
        value: user.id,
        user,
        member: fields.getSelectedMembers(name)?.get(user.id),
      };
    }
  } else if (type === "Channel") {
    const channel = fields.getSelectedChannels(
      name, false, commandOption(option).channel_types,
    )?.first();
    if (channel) data = { channel };
  } else if (type === "Role") {
    const role = fields.getSelectedRoles(name)?.first();
    if (role) data = { role };
  } else if (type === "Attachment") {
    const attachment = fields.getUploadedFiles(name)?.first();
    if (attachment) data = { attachment };
  } else if (choices || type === "Boolean") {
    const [selected] = fields.getStringSelectValues(name) ?? [];
    if (selected !== undefined) {
      const value = choices ? choices[Number(selected)]?.value : selected === "true";
      if (value !== undefined) data = { value };
    }
  } else {
    const input = fields.getTextInputValue(name) ?? "";
    const trimmed = input.trim();
    if (trimmed) {
      if (type === "Integer" || type === "Number") {
        const value = Number(trimmed);
        const valid = type === "Integer"
          ? /^[-+]?\d+$/.test(trimmed) && Number.isSafeInteger(value)
          : Number.isFinite(value);
        if (!valid || value < (min_value ?? -Infinity) || value > (max_value ?? Infinity)) {
          const range = [
            min_value === undefined ? "" : `at least ${min_value}`,
            max_value === undefined ? "" : `at most ${max_value}`,
          ].filter(Boolean).join(" and ");
          const kind = type === "Integer" ? "a whole number" : "a number";
          throw new app_commands.CheckFailure(
            `Enter ${kind}${range ? ` ${range}` : ""} for **${labelFor(name)}**. Press the action button again to retry.`,
          );
        }
        data = { value };
      } else {
        data = { value: option.autocomplete ? trimmed : input };
      }
    }
  }
  if (!data && required) {
    throw new app_commands.CheckFailure(
      `Fill in **${labelFor(name)}**. Press the action button again to retry.`,
    );
  }
  return data;
}

function actionPreview(command, data) {
  return (command.options ?? []).flatMap((option) => {
    const input = data.get(option.name);
    if (!input) return [];
    const value = input.display ?? option.choices?.find((choice) => choice.value === input.value)?.name
      ?? input.user?.username
      ?? input.role?.name
      ?? input.channel?.name
      ?? input.attachment?.name
      ?? (option.type === "Boolean" ? (input.value ? "Yes" : "No") : input.value);
    if (value === undefined) return [];
    const text = String(value).replace(/\s+/g, " ");
    const preview = text.length > 120 ? `${text.slice(0, 119)}…` : text;
    return [`**${option.name === "button_id" ? "Button" : labelFor(option.name)}** · ${escapeMarkdown(preview)}`];
  });
}

class CommandActionModal extends ui.Modal {
  constructor(command, onSubmit) {
    super({ title: actionName(command.name) });
    this.options = command.options;
    this.on_submit = onSubmit;
  }

  toJSON() {
    return new ModalBuilder()
      .setTitle(this.title.slice(0, 45))
      .setCustomId(this.id)
      .addLabelComponents(this.options.map(actionLabel))
      .toJSON();
  }
}

class CommandMenu {
  constructor(interaction, mode) {
    this.bot = interaction.client;
    this.userId = interaction.user.id;
    this.guildId = interaction.guild_id;
    this.mode = mode;
    this.categories = new Map(
      [...this.bot.slashCommands.entries()].flatMap(([key, group]) => {
        const commands = group.slashCommands.filter(
          ({ permission, visible }) => mode === "player" ? !permission && (!visible || visible(interaction)) : permission === "staff" || permission === "admin",
        );
        return commands.length ? [[key, { group, commands }]] : [];
      }),
    );
  }

  owns(interaction) {
    return interaction.user.id === this.userId && interaction.guild_id === this.guildId;
  }

  view(title) {
    const view = new ui.LayoutView({ timeout: MENU_TIMEOUT_SECONDS });
    view.interaction_check = (interaction) => this.owns(interaction);
    if (title) view.add_item(new ui.TextDisplay(title));
    return view;
  }

  async panelPayload(interaction, category = "home") {
    const isHome = category === "home";
    const admin = this.mode === "admin";
    const dashboard = isHome
      ? (admin ? adminHome(this.bot.db, this.guildId) : await playerHome(this.bot, this.guildId, this.userId))
      : null;
    const { title, emoji, summary } = dashboard ?? CATEGORY_DETAILS[category] ?? { title: labelFor(category) };
    const heading = isHome ? title : `${admin ? "Admin Panel" : "Player Menu"} · ${title}`;
    const description = dashboard?.description ?? (admin ? summary : PLAYER_SUMMARIES[category]);
    const accent = CATEGORY_ACCENTS[category] ?? (this.mode === "admin" ? ADMIN_ACCENT : GOLD);
    const existingBanner = interaction.message?.raw.attachments.find(
      ({ name }) => name === BANNER_FILENAME,
    );
    const bannerUrl = existingBanner?.url ?? `attachment://${BANNER_FILENAME}`;
    const view = new ui.LayoutView();
    const controlId = `tcr:${this.mode}:${this.guildId}:${this.userId}`;
    const keys = ["home", ...this.categories.keys()];
    const categoryButtons = keys.map((key) => {
      const details = key === "home"
        ? { title: admin ? "Needs Review" : "My Realm", emoji: admin ? "📬" : "🧭" }
        : CATEGORY_DETAILS[key];
      const button = new ui.Button({
        label: details?.title ?? labelFor(key),
        emoji: details?.emoji,
        custom_id: `${controlId}:${key}:nav_category`,
        style: key === category ? ButtonStyle.Primary : ButtonStyle.Secondary,
      });
      button.builder.setDisabled(key === category);
      return button;
    });
    if (isHome) {
      categoryButtons.push(new ui.Button({
        label: "Refresh",
        emoji: "🔄",
        custom_id: `${controlId}:home:nav_refresh`,
      }));
    }
    const actions = dashboard?.shortcuts ?? this.categories.get(category).commands.map(({ name }) => ({
      category,
      name,
      label: actionName(name),
    }));
    if (isHome && !admin && this.categories.get("registration")?.commands.some(({ name }) => name === "character_tools")) {
      actions.push({ category: "registration", name: "character_tools", label: "Character tools" });
    }
    const actionComponentCount = actions.length + Math.ceil(actions.length / BUTTONS_PER_ROW);
    let navigation = buttonRows(categoryButtons);
    let navigationCount = navigation.length + categoryButtons.length;
    if (2 + navigationCount + actionComponentCount > 40) {
      navigation = [new ui.ActionRow(new ui.Select({
        custom_id: controlId, placeholder: "Switch category", min_values: 1, max_values: 1,
        options: keys.map((key) => ({
          label: key === "home" ? (admin ? "Needs Review" : "My Realm") : CATEGORY_DETAILS[key]?.title ?? labelFor(key),
          value: key, default: key === category,
        })),
      }))];
      navigationCount = 2;
    }
    const showBanner = 3 + navigationCount + actionComponentCount <= 40;
    view.add_item(container(
      ...(showBanner ? [banner(bannerUrl, "A golden celestial compass over violet mountains and clouds")] : []),
      new ui.TextDisplay(
        `-# ${REALM_NAME}\n## ${emoji ? `${emoji} ` : ""}${heading}\n${description ?? ""}`,
      ),
      ...navigation,
      { accent },
    ));
    const buttons = actions.map((action) =>
      new ui.Button({
        custom_id: `${controlId}:${action.category}:${action.name}`,
        label: action.label,
        ...actionButton(action.name),
      }),
    );
    for (const row of buttonRows(buttons)) view.add_item(row);
    const file = showBanner && !existingBanner ? new discord.File(BANNER_PATH, BANNER_FILENAME) : undefined;
    return { view, file };
  }

  async openAction(interaction, group, command, initial = new Map()) {
    await requireCommandAccess(interaction, command.permission);
    if (!command.options?.length) {
      const browsing = { articles: ["give_points"], registration: ["pending", "approve"], trade: ["mine", "cancel", "review"], war: ["review"], profile: ["participant_diaries"],
        session: ["configure_character", "character_applications"], progress: ["track_add", "track_list"] };
      if ((this.mode === "player" && command.name !== "cancel") || browsing[group.commandGroup.name]?.includes(command.name) || command.name === "create_rp") {
        const guild = this.bot.guilds.cache.get(String(interaction.guild_id));
        await this.bot.runCommand(interaction, group, command, guild, () => undefined);
        return;
      }
      await this.confirm(interaction, group, command, new Map());
      return;
    }
    if (!initial.size && group.cog.pickTarget &&
        command.options.some(({ name }) => ["panel", "button_id", "track"].includes(name))) {
      return group.cog.pickTarget(interaction, command, actionName(command.name),
        (click, selection) => this.openAction(click, group, command, selection));
    }
    const options = command.options.filter(({ name }) => !initial.has(name));
    if (!options.length) {
      if (actionButton(command.name).style === ButtonStyle.Danger) {
        return this.confirm(interaction, group, command, initial);
      }
      const guild = this.bot.guilds.cache.get(String(interaction.guild_id));
      return this.bot.runCommand(interaction, group, command, guild, (name) => initial.get(name));
    }
    await interaction.response.send_modal(new CommandActionModal({ ...command, options }, async (submit, fields) => {
      if (!this.owns(submit)) return;
      await requireCommandAccess(submit, command.permission);
      const data = new Map([...initial, ...options.map((option) => [option.name, readActionField(fields, option)])]);
      await this.confirm(submit, group, command, data);
    }));
  }

  async confirm(interaction, group, command, data) {
    const view = this.view();
    const dangerous = actionButton(command.name).style === ButtonStyle.Danger;
    const preview = actionPreview(command, data);
    view.add_item(container(
      new ui.TextDisplay([
        `## ${actionName(command.name)}`,
        command.description,
        ...(preview.length ? ["", ...preview] : []),
      ].join("\n")),
      { accent: dangerous ? CRIMSON : this.mode === "admin" ? ADMIN_ACCENT : GOLD },
    ));
    const run = new ui.Button({
      label: "Run action",
      style: dangerous ? ButtonStyle.Danger : ButtonStyle.Primary,
    });
    const cancel = new ui.Button({ label: "Cancel" });
    run.callback = async (click) => {
      if (view.stopped) {
        await click.response.send_message("This action is already closed.", { ephemeral: true });
        return;
      }
      view.stop();
      const guild = this.bot.guilds.cache.get(String(click.guild_id));
      await this.bot.runCommand(click, group, command, guild, (name) => data.get(name));
    };
    cancel.callback = async (click) => {
      view.stop();
      await click.response.edit_message({ view: this.view("Action cancelled.") });
    };
    view.add_item(new ui.ActionRow(run, cancel));
    await interaction.response.send_message({ view, ephemeral: true });
  }
}

export class CommandMenuControl {
  static template = /^tcr:(?<mode>admin|player):(?<guild>\d{17,20}):(?<owner>\d{17,20})(?::(?<category>[\w-]+):(?<action>[\w-]+))?$/;

  static from_custom_id(_interaction, _component, target) {
    return new CommandMenuControl(target);
  }

  constructor(target) {
    this.target = target;
  }

  async callback(interaction, values) {
    const { mode, guild, owner, category, action } = this.target;
    if (String(interaction.guild_id) !== guild || String(interaction.user.id) !== owner) {
      throw new NotAuthorized("Open your own menu to use its controls.");
    }
    await requireCommandAccess(interaction, mode === "admin" ? "staff" : undefined);
    const menu = new CommandMenu(interaction, mode);
    const navigation = action?.startsWith("nav_");
    if (!action || navigation) {
      const selected = navigation ? category : values?.[0];
      if (selected !== "home" && !menu.categories.has(selected))
        throw new NotAuthorized("This category is no longer available to you.");
      await interaction.response.defer();
      await interaction.response.edit_message(await menu.panelPayload(interaction, selected));
      return;
    }
    const entry = menu.categories.get(category);
    const command = entry?.commands.find(({ name }) => name === action);
    if (!command)
      throw new NotAuthorized("This action is no longer available to you.");
    await menu.openAction(interaction, entry.group, command);
  }
}

export async function openCommandMenu(interaction, mode) {
  await requireCommandAccess(interaction, mode === "admin" ? "staff" : undefined);
  const menu = new CommandMenu(interaction, mode);
  const payload = await menu.panelPayload(interaction);
  await interaction.response.send_message({ ...payload, ephemeral: true });
}

export async function openPlayerAction(interaction, category, name, initial) {
  const menu = new CommandMenu(interaction, "player");
  const entry = menu.categories.get(category);
  const command = entry?.commands.find((action) => action.name === name);
  if (!command) throw new NotAuthorized("This action is no longer available.");
  await menu.openAction(interaction, entry.group, command, initial);
}
