import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ComponentType,
  ContainerBuilder,
  DiscordAPIError,
  GuildMember,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  PermissionsBitField,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  parseEmoji,
} from "discord.js";
import { integer, isRecord } from "./values.js";

const NO_MENTIONS = { parse: [], repliedUser: false };
const TIME_LIMIT = 600_000;
const wrapped = new WeakMap();

function memoize(raw, create) {
  if (!raw) return null;
  if (!wrapped.has(raw)) wrapped.set(raw, create(raw));
  return wrapped.get(raw);
}

export function message(raw) {
  return { raw, id: integer(raw.id), jump_url: raw.url };
}

export function channel(raw, components) {
  return memoize(raw, (value) => ({
    id: integer(value.id),
    get_partial_message: (id) => ({
      edit: async (options) =>
        message(
          await value.messages.edit(String(id), components.payload(options)),
        ),
    }),
    send: async (...args) =>
      message(await value.send(components.payload(...args))),
  }));
}

export function role(raw) {
  if (!raw) return null;
  return memoize(raw, (value) => ({
    id: integer(value.id),
    name: value.name,
    mention: value.toString(),
    get managed() {
      return value.managed;
    },
    get elevated() {
      return value.permissions.any([
        PermissionFlagsBits.Administrator,
        PermissionFlagsBits.ManageGuild,
        PermissionFlagsBits.ManageRoles,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.BanMembers,
        PermissionFlagsBits.KickMembers,
      ], false);
    },
    valueOf: () => BigInt(value.position) * (1n << 64n) - BigInt(value.id),
  }));
}

function permissions(raw) {
  return {
    administrator: raw.has(PermissionFlagsBits.Administrator),
    manage_guild: raw.has(PermissionFlagsBits.ManageGuild),
    manage_roles: raw.has(PermissionFlagsBits.ManageRoles),
  };
}

function interactionMember(raw, components) {
  if (raw.member instanceof GuildMember) return member(raw.member, components);
  const userInfo = user(raw.user, components);
  if (!raw.guildId || !Array.isArray(raw.member?.roles) || !raw.member.permissions) return userInfo;
  return {
    ...userInfo,
    member: true,
    guild: guild(raw.guild, components) ?? { id: integer(raw.guildId) },
    roles: raw.member.roles.map((id) => ({ id })),
    guild_permissions: permissions(new PermissionsBitField(BigInt(raw.member.permissions))),
  };
}

export function user(raw, components) {
  return memoize(raw, (value) => ({
    id: integer(value.id),
    name: value.username,
    display_name: value.displayName,
    bot: value.bot,
    mention: value.toString(),
    send: (...args) => value.send(components.payload(...args)),
  }));
}

export function member(raw, components) {
  return memoize(raw, (value) => ({
    member: true,
    id: integer(value.id),
    name: value.user.username,
    get display_name() {
      return value.displayName;
    },
    get nick() {
      return value.nickname;
    },
    bot: value.user.bot,
    mention: value.toString(),
    get top_role() {
      return role(value.roles.highest);
    },
    get roles() {
      return [...value.roles.cache.values()].map(role);
    },
    get guild_permissions() {
      return permissions(value.permissions);
    },
    get guild() {
      return guild(value.guild, components);
    },
    add_roles: (r, { reason } = {}) => value.roles.add(String(r.id), reason),
    remove_roles: (r, { reason } = {}) =>
      value.roles.remove(String(r.id), reason),
    edit: ({ nick, reason }) => value.setNickname(nick, reason),
    send: (...args) => value.send(components.payload(...args)),
  }));
}

export function guild(raw, components) {
  return memoize(raw, (value) => ({
    id: integer(value.id),
    name: value.name,
    owner_id: integer(value.ownerId),
    get me() {
      return member(value.members.me, components);
    },
    get_role: (id) => role(value.roles?.cache.get(String(id))),
    find_role: (name) =>
      role(value.roles.cache.find((r) => r.name.toLowerCase() === name.toLowerCase())),
    create_role: async ({ name, reason }) =>
      role(await value.roles.create({ name, reason, permissions: [] })),
    get_member: (id) => member(value.members.cache.get(String(id)), components),
    fetch_member: async (id) => member(await value.members.fetch(String(id)), components),
    get_channel: (id) =>
      channel(value.channels.cache.get(String(id)), components),
    get_channel_or_thread: (id) =>
      channel(value.channels.cache.get(String(id)), components),
  }));
}

export function attachment(value) {
  if (!value) return null;
  return {
    size: value.size,
    filename: value.name ?? "",
    url: value.url,
    read: async () => {
      const endpoint = new URL(value.url);
      if (
        endpoint.protocol !== "https:" ||
        !["cdn.discordapp.com", "media.discordapp.net"].includes(
          endpoint.hostname,
        )
      ) {
        throw new Error("Expected a Discord CDN attachment");
      }
      const response = await fetch(endpoint, {
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error("Discord attachment download failed");
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

class TextInput {
  constructor({
    label,
    style = TextInputStyle.Short,
    max_length = 4000,
    required = true,
    default: value,
  }) {
    this.id = randomUUID();
    this.value = value ?? "";
    this.builder = new TextInputBuilder()
      .setCustomId(this.id)
      .setLabel(label.slice(0, 45))
      .setStyle(style)
      .setRequired(required)
      .setMaxLength(max_length);
    if (value) this.builder.setValue(value.slice(0, max_length));
  }
}

class Modal {
  constructor({ title }) {
    this.id = "tcr:modal:" + randomUUID();
    this.title = title;
    this.fields = [];
  }

  add_item(field) {
    this.fields.push(field);
  }

  toJSON() {
    return new ModalBuilder()
      .setTitle(this.title.slice(0, 45))
      .setCustomId(this.id)
      .addComponents(
        this.fields.map((field) =>
          new ActionRowBuilder().addComponents(field.builder),
        ),
      )
      .toJSON();
  }
}

class LayoutView {
  constructor({ timeout = null } = {}) {
    this.timeout = timeout;
    this.children = [];
    this.stopped = false;
  }

  add_item(item) {
    this.children.push(item);
  }
  stop() {
    this.stopped = true;
  }
}

class Button {
  constructor({ custom_id, emoji, label, style = ButtonStyle.Secondary, url }) {
    this.id = custom_id ?? "tcr:view:" + randomUUID();
    this.builder = new ButtonBuilder().setStyle(url ? ButtonStyle.Link : style);
    if (url) this.builder.setURL(url);
    else this.builder.setCustomId(this.id);
    if (label) this.builder.setLabel(label.slice(0, 80));
    if (emoji) this.builder.setEmoji(parseEmoji(emoji));
  }

  toJSON() {
    return this.builder.toJSON();
  }
}

class DynamicItem {
  constructor(item) {
    this.item = item;
  }
  toJSON() {
    return this.item.toJSON();
  }
}

class Select {
  constructor({ custom_id, placeholder, min_values, max_values, options }) {
    this.id = custom_id ?? "tcr:view:" + randomUUID();
    this.values = [];
    this.builder = new StringSelectMenuBuilder()
      .setCustomId(this.id)
      .setPlaceholder(placeholder)
      .setMinValues(min_values)
      .setMaxValues(max_values)
      .addOptions(options);
  }
  toJSON() {
    return this.builder.toJSON();
  }
}

class SelectOption {
  constructor({ label, value, description }) {
    this.label = label;
    this.value = value;
    if (description) this.description = description;
  }
}

class ActionRow {
  constructor(...children) {
    this.children = children;
  }

  toJSON() {
    return new ActionRowBuilder()
      .addComponents(
        this.children.map((item) => item.builder ?? item.item?.builder),
      )
      .toJSON();
  }
}

export function componentOptions(children) {
  return isRecord(children.at(-1)) ? children.pop() : {};
}

class Container {
  constructor(...children) {
    const { accent_colour } = componentOptions(children);
    this.children = children;
    this.accent = accent_colour;
  }

  toJSON() {
    const builder = new ContainerBuilder().setAccentColor(this.accent);
    builder.components.push(
      ...this.children.map(
        (item) =>
          item.builder ?? {
            toJSON: () => item.toJSON(),
          },
      ),
    );
    return builder.toJSON();
  }
}

class TextDisplay {
  constructor(text) {
    this.builder = new TextDisplayBuilder().setContent(text || "\u200b");
  }
}

class Separator {
  constructor({ visible, spacing }) {
    this.builder = new SeparatorBuilder()
      .setDivider(visible)
      .setSpacing(spacing);
  }
}

class MediaGalleryItem {
  constructor(url, { description } = {}) {
    this.builder = new MediaGalleryItemBuilder().setURL(url);
    if (description) this.builder.setDescription(description.slice(0, 1024));
  }
}

class MediaGallery {
  constructor(...items) {
    this.builder = new MediaGalleryBuilder().addItems(
      ...items.map((item) => item.builder),
    );
  }
}

class File extends AttachmentBuilder {
  constructor(data, name) {
    super(data, { name });
  }
}

class Choice {
  constructor({ name, value }) {
    this.name = name.slice(0, 100);
    this.value = value;
  }
}

export const app_commands = {
  Choice,
  CheckFailure: class CheckFailure extends Error {},
  check: (predicate) => ({ predicate }),
};

export const commands = {
  GroupCog: class GroupCog {},
};

export const discord = {
  abc: {
    Messageable: { matches: (value) => typeof value?.send === "function" },
  },
  Member: { matches: (value) => value?.member === true },
  TextChannel: { matches: (value) => typeof value?.send === "function" },
  TextStyle: {
    short: TextInputStyle.Short,
    paragraph: TextInputStyle.Paragraph,
  },
  ButtonStyle: {
    primary: ButtonStyle.Primary,
    secondary: ButtonStyle.Secondary,
    success: ButtonStyle.Success,
    danger: ButtonStyle.Danger,
    link: ButtonStyle.Link,
  },
  SeparatorSpacing: {
    small: SeparatorSpacingSize.Small,
    large: SeparatorSpacingSize.Large,
  },
  AllowedMentions: {
    none: () => NO_MENTIONS,
    all: () => ({ parse: ["roles", "users", "everyone"], repliedUser: true }),
  },
  PartialEmoji: { from_str: (value) => parseEmoji(value) ?? {} },
  HTTPException: {
    matches: (error) =>
      error instanceof DiscordAPIError || error?.status >= 400,
  },
  NotFound: { matches: (error) => error?.status === 404 },
  Forbidden: { matches: (error) => error?.status === 403 },
  File,
  MediaGalleryItem,
  SelectOption,
};

export const ui = {
  ActionRow,
  Button,
  Container,
  DynamicItem,
  LayoutView,
  MediaGallery,
  Modal,
  Select,
  Separator,
  TextDisplay,
  TextInput,
};

export function optionValue(guild, data, option, components) {
  const { type } = option;
  if (!data) return undefined;
  switch (type) {
    case "User": {
      const value =
        data.member instanceof GuildMember
          ? data.member
          : guild?.members.cache.get(data.value);
      if (value) return member(value, components);
      if (guild)
        return guild.members
          .fetch(data.value)
          .then((result) => member(result, components));
      return user(data.user, components);
    }
    case "Channel":
      return channel(data.channel, components);
    case "Role":
      return role(data.role);
    case "Attachment":
      return attachment(data.attachment);
    default:
      return option.choices ? { value: data.value } : data.value;
  }
}

export function commandOption(option) {
  const {
    name,
    type,
    required,
    description,
    choices,
    autocomplete,
    min_value,
    max_value,
  } = option;
  const result = {
    name,
    required,
    description: description ?? name.replaceAll("_", " "),
  };
  if (choices) result.choices = choices;
  if (autocomplete) result.autocomplete = true;
  if (min_value !== undefined) result.min_value = min_value;
  if (max_value !== undefined) result.max_value = max_value;
  if (type === "Channel")
    result.channel_types = [
      ChannelType.GuildText,
      ChannelType.GuildAnnouncement,
    ];
  return result;
}

export class Components {
  #active = new Map();
  #modals = new Map();
  #cleanup = null;

  start() {
    this.#cleanup ??= setInterval(() => {
      for (const [id, item] of this.#active) {
        if (item.expiresAt <= Date.now() || item.view.stopped)
          this.#active.delete(id);
      }
      for (const [id, item] of this.#modals) {
        if (item.expiresAt <= Date.now()) this.#modals.delete(id);
      }
    }, 60_000).unref();
  }

  stop() {
    clearInterval(this.#cleanup);
    this.#cleanup = null;
    this.#active.clear();
    this.#modals.clear();
  }

  payload(content, options = {}) {
    const {
      allowed_mentions = NO_MENTIONS,
      ephemeral,
      view,
      file,
      files,
      embeds,
      attachments,
    } = typeof content === "string" ? options : (content ?? options);
    const result = { allowedMentions: allowed_mentions };
    if (typeof content === "string") result.content = content.slice(0, 2000);
    if (file) result.files = [file];
    if (files) result.files = files;
    if (embeds) result.embeds = embeds;
    if (attachments) result.attachments = attachments;
    let flags = ephemeral ? MessageFlags.Ephemeral : 0;
    if (view) {
      flags |= MessageFlags.IsComponentsV2;
      const serialize = (item) => item.builder?.toJSON() ?? item.toJSON();
      result.components = view.children.map(serialize);
      let remaining = 4000;
      const clip = (components) => {
        for (const item of components) {
          if (item.type === ComponentType.TextDisplay) {
            item.content = item.content.slice(0, remaining) || "\u200b";
            remaining = Math.max(0, remaining - item.content.length);
          }
          if (item.components) clip(item.components);
        }
      };
      // Reserve one character for each text display so long content never yields an empty component.
      const textCount = (items) =>
        items.reduce(
          (n, item) =>
            n +
            (item.type === ComponentType.TextDisplay ? 1 : 0) +
            textCount(item.components ?? []),
          0,
        );
      remaining -= textCount(result.components);
      clip(result.components);
      const track = (items) => {
        for (const item of items) {
          if (item.children) track(item.children);
          if (item.callback && item.id) {
            this.#active.set(item.id, {
              item,
              view,
              expiresAt: Date.now() + (view.timeout ?? 600) * 1000,
            });
          }
        }
      };
      if (view.timeout !== null) track(view.children);
    }
    if (flags) result.flags = flags;
    return result;
  }

  adapt(raw, bot, namespace = {}) {
    let deferredReply = false;
    const response = {
      is_done: () => raw.replied || raw.deferred,
      send_message: (...args) => raw.reply(this.payload(...args)),
      edit_message: (...args) => {
        const body = this.payload(...args);
        return raw.deferred ? raw.editReply(body) : raw.update(body);
      },
      defer: async ({ ephemeral = false } = {}) => {
        if (raw.isMessageComponent() && !ephemeral) return raw.deferUpdate();
        await raw.deferReply(
          ephemeral ? { flags: MessageFlags.Ephemeral } : {},
        );
        deferredReply = true;
      },
      send_modal: async (modal) => {
        const body = modal.toJSON();
        this.#modals.set(modal.id, {
          modal,
          userId: raw.user.id,
          expiresAt: Date.now() + TIME_LIMIT,
        });
        try {
          await raw.showModal(body);
        } catch (error) {
          this.#modals.delete(modal.id);
          throw error;
        }
      },
    };
    return {
      client: bot,
      guild: guild(raw.guild, this) ?? (raw.guildId ? { id: integer(raw.guildId) } : null),
      guild_id: raw.guildId ? integer(raw.guildId) : null,
      channel: channel(raw.channel, this),
      channel_id: raw.channelId ? integer(raw.channelId) : null,
      message: raw.message ? message(raw.message) : null,
      user: interactionMember(raw, this),
      namespace,
      response,
      followup: {
        send: (...args) => {
          const body = this.payload(...args);
          if (!deferredReply) return raw.followUp(body);
          deferredReply = false;
          if (body.flags) body.flags &= ~MessageFlags.Ephemeral;
          return raw.editReply(body);
        },
      },
      delete_original_response: () => raw.deleteReply(),
    };
  }

  async route(raw, interaction, persistentItems) {
    if (raw.isModalSubmit()) {
      const entry = this.#modals.get(raw.customId);
      if (
        !entry ||
        entry.expiresAt <= Date.now() ||
        entry.userId !== raw.user.id
      )
        return false;
      this.#modals.delete(raw.customId);
      for (const field of entry.modal.fields)
        field.value = raw.fields.getTextInputValue(field.id);
      await entry.modal.on_submit(interaction, raw.fields);
      return true;
    }
    if (!raw.isMessageComponent()) return false;

    const active = this.#active.get(raw.customId);
    if (active && active.expiresAt > Date.now() && !active.view.stopped) {
      if (
        active.view.interaction_check &&
        !(await active.view.interaction_check(interaction))
      )
        return false;
      const values = raw.isStringSelectMenu() ? raw.values : undefined;
      if (values) active.item.values = values;
      await active.item.callback(interaction, values);
      return true;
    }
    for (const Item of persistentItems) {
      const match = Item.template.exec(raw.customId);
      if (!match) continue;
      const item = await Item.from_custom_id(
        interaction,
        raw.component,
        match.groups,
      );
      await item.callback(interaction, raw.isStringSelectMenu() ? raw.values : undefined);
      return true;
    }
    return false;
  }
}
