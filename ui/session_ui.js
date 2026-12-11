import {
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from "discord.js";
import { container, text } from "../core/theme.js";
import { ui } from "../runtime/discord.js";

export class SessionForm extends ui.Modal {
  constructor(title, fields, submit) {
    super({ title });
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
      if (field.type === "choice") {
        return row.setStringSelectMenuComponent(new StringSelectMenuBuilder()
          .setCustomId(key)
          .setRequired(true)
          .addOptions(field.options));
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
      fields.map(({ key, type }) => {
        if (type === "users") return [key, [...(values.getSelectedUsers(key)?.keys() ?? [])]];
        if (type === "channel") return [key, values.getSelectedChannels(key)?.first()?.id];
        if (type === "choice") return [key, values.getStringSelectValues(key)[0]];
        return [key, values.getTextInputValue(key)?.trim() ?? ""];
      }),
    ));
  }

  toJSON() {
    return new ModalBuilder()
      .setTitle(this.title)
      .setCustomId(this.id)
      .addLabelComponents(this.labels)
      .toJSON();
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
