import {
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  LabelBuilder,
  ModalBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  TextDisplayBuilder,
  UserSelectMenuBuilder,
} from "discord.js";
import { container, text } from "../core/theme.js";
import { ui } from "../runtime/discord.js";

export class SessionForm extends ui.Modal {
  constructor(title, fields, submit, { description } = {}) {
    super({ title });
    this.description = description;
    this.labels = fields.map((field) => {
      const { key, label, description, value, required = false } = field;
      const row = new LabelBuilder().setLabel(label);
      if (description) row.setDescription(description);
      if (field.type === "users") {
        const select = new UserSelectMenuBuilder()
          .setCustomId(key)
          .setRequired(required)
          .setMinValues(required ? 1 : 0)
          .setMaxValues(field.max);
        if (value?.length) select.setDefaultUsers(value);
        return row.setUserSelectMenuComponent(select);
      }
      if (field.type === "channel") {
        const select = new ChannelSelectMenuBuilder()
          .setCustomId(key)
          .setChannelTypes(ChannelType.GuildText)
          .setMinValues(1)
          .setMaxValues(1)
          .setRequired(true);
        if (value) select.setDefaultChannels(value);
        return row.setChannelSelectMenuComponent(select);
      }
      if (field.type === "role") {
        return row.setRoleSelectMenuComponent(new RoleSelectMenuBuilder()
          .setCustomId(key)
          .setRequired(required)
          .setMinValues(required ? 1 : 0)
          .setMaxValues(1));
      }
      if (field.type === "choice") {
        const select = new StringSelectMenuBuilder().setCustomId(key).addOptions(field.options);
        if (field.multiple) {
          select.setRequired(false).setMinValues(0).setMaxValues(field.options.length);
        } else {
          select.setRequired(true);
        }
        return row.setStringSelectMenuComponent(select);
      }
      const input = new TextInputBuilder()
        .setCustomId(key)
        .setRequired(required)
        .setMaxLength(field.max ?? 3000)
        .setStyle(field.short ? TextInputStyle.Short : TextInputStyle.Paragraph);
      if (value) input.setValue(value);
      return row.setTextInputComponent(input);
    });
    this.on_submit = (interaction, values) => submit(interaction, Object.fromEntries(
      fields.map(({ key, type, multiple }) => {
        if (type === "users") return [key, [...(values.getSelectedUsers(key)?.keys() ?? [])]];
        if (type === "channel") return [key, values.getSelectedChannels(key)?.first()?.id];
        if (type === "role") return [key, values.getSelectedRoles(key)?.first()?.id];
        if (type === "choice") {
          const selected = values.getStringSelectValues(key) ?? [];
          return [key, multiple ? selected : selected[0]];
        }
        return [key, values.getTextInputValue(key)?.trim() ?? ""];
      }),
    ));
  }

  toJSON() {
    const modal = new ModalBuilder()
      .setTitle(this.title)
      .setCustomId(this.id);
    if (this.description) modal.addTextDisplayComponents(new TextDisplayBuilder().setContent(this.description));
    return modal.addLabelComponents(this.labels).toJSON();
  }
}

export function sessionButton(label, callback, style = ButtonStyle.Secondary) {
  const button = new ui.Button({ label, style });
  button.callback = callback;
  return button;
}

export function sessionView(title, body, { rows = [], media, owner } = {}) {
  const view = new ui.LayoutView({ timeout: 600 });
  if (owner) view.interaction_check = (interaction) => interaction.user.id === owner;
  view.add_item(container(
    text(`## ${title}`),
    text(body),
    ...(media ? [media] : []),
    ...rows.map((row) => new ui.ActionRow(...row)),
  ));
  return view;
}

export async function chooseRPPanel(interaction, panels, open, title) {
  if (panels.length === 1) return open(interaction, panels[0], false);
  const pageSize = 25;
  const owner = interaction.user.id;
  const guildId = interaction.guild_id;
  const show = async (current, page, edit) => {
    const options = panels.slice(page * pageSize, (page + 1) * pageSize);
    const select = new ui.Select({
      placeholder: "Choose an RP", min_values: 1, max_values: 1,
      options: options.map(({ key, title }) => ({ value: key, label: (title || key).slice(0, 100) })),
    });
    select.callback = async (click, [key]) => {
      const panel = options.find((option) => option.key === key);
      if (panel) await open(click, panel, true);
    };
    const navigation = [];
    if (page > 0) navigation.push(sessionButton("Previous", (click) => show(click, page - 1, true)));
    if ((page + 1) * pageSize < panels.length) navigation.push(sessionButton("Next", (click) => show(click, page + 1, true)));
    const view = sessionView(title, "Choose which RP to open.", { rows: [[select], ...(navigation.length ? [navigation] : [])] });
    view.interaction_check = (click) => click.guild_id === guildId && click.user.id === owner;
    if (edit) await current.response.edit_message({ view });
    else await current.response.send_message({ view, ephemeral: true });
  };
  await show(interaction, 0, false);
}
