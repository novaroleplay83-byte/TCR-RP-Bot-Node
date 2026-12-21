import { ChannelType } from "discord.js";

export class KeyedQueue {
  #pending = new Map();

  run(key, action) {
    key = String(key);
    const result = (this.#pending.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
    this.#pending.set(key, result);
    const clear = () => {
      if (this.#pending.get(key) === result) this.#pending.delete(key);
    };
    result.then(clear, clear);
    return result;
  }
}

const channelCreation = new KeyedQueue();

export function namedTextChannel(guild, name, options) {
  return channelCreation.run(`${guild.id}:${name}`, async () => {
    const channels = await guild.channels.fetch();
    return channels.find((channel) => channel?.name === name && channel.type === ChannelType.GuildText) ??
      guild.channels.create({ ...options, name, type: ChannelType.GuildText });
  });
}

export async function fetchChannel(guild, id, type, options) {
  if (!id) return null;
  try {
    const channel = await guild.channels.fetch(String(id), options);
    return channel?.type === type && channel.guildId === guild.id ? channel : null;
  } catch (error) {
    if (error.code === 10003 || error.code === "GuildChannelUnowned") return null;
    throw error;
  }
}
