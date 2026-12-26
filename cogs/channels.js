import { ChannelType, Events, OverwriteType, PermissionFlagsBits } from "discord.js";
import { KeyedQueue, namedTextChannel } from "../core/discord_channels.js";
import { LOG_CHANNELS, TRANSCRIPT_CHANNELS, staffLogChannel, transcriptChannel } from "../core/rp_logs.js";

/**
 * Creates the channels the bot needs when they are missing. Runs at startup, when the bot joins a server and
 * shortly after a text or announcement channel is deleted. A channel that exists (chosen in the settings, or
 * with the same name) keeps its name and permissions.
 *
 * Log channels go under the "RP Logs" category and the rest under "RP". Only a channel that has no category
 * is moved, so channels that staff placed elsewhere stay there. A category is created when it is first needed.
 */

export const NAMESPACE = "channels";
export const MIGRATIONS = [];
export const MAIN_CATEGORY = "RP";
export const LOG_CATEGORY = "RP Logs";
const LOG_NAMES = [...LOG_CHANNELS, ...Object.values(TRANSCRIPT_CHANNELS)];
const DELETE_DELAY_MS = 5_000;
const { ViewChannel, ReadMessageHistory, SendMessages } = PermissionFlagsBits;

export class Channels {
  constructor(bot) {
    this.bot = bot;
    this.db = bot.db;
    this.queue = new KeyedQueue();
    this.pending = new Set();
    this.timers = new Map();
  }

  cog_load() {
    this.bot.on(Events.GuildCreate, this.check);
    this.bot.on(Events.ChannelDelete, this.onDelete);
  }

  cog_ready() {
    for (const guild of this.bot.guilds.cache.values()) void this.check(guild);
  }

  async cog_unload() {
    this.bot.off(Events.GuildCreate, this.check);
    this.bot.off(Events.ChannelDelete, this.onDelete);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled(this.pending);
  }

  /** Waits a few seconds, so deleting several channels causes one check. */
  onDelete(channel) {
    const { guild, type } = channel;
    const watched = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildCategory];
    if (!guild || !watched.includes(type)) return;
    clearTimeout(this.timers.get(guild.id));
    this.timers.set(guild.id, setTimeout(() => {
      this.timers.delete(guild.id);
      void this.check(guild);
    }, DELETE_DELAY_MS));
  }

  check(guild) {
    const work = this.queue.run(guild.id, () => this.ensure(guild))
      .catch((error) => console.error("Channel setup failed in guild %s: %s", guild.id, error.message));
    this.pending.add(work);
    void work.then(() => this.pending.delete(work));
    return work;
  }

  /** Keep the channel saved in the settings if it still exists; otherwise find or create one and save it. */
  async saved(guild, existing, { table, column, name, create }) {
    const gid = BigInt(guild.id);
    const id = this.db.fetchval(`SELECT ${column} FROM ${table} WHERE guild_id = ?`, [gid]);
    if (id !== null && existing.has(String(id))) return existing.get(String(id));
    const channel = await create(name);
    this.db.execute(
      `INSERT INTO ${table} (guild_id, ${column}) VALUES (?, ?) ON CONFLICT(guild_id) DO UPDATE SET ${column} = excluded.${column}`,
      [gid, BigInt(channel.id)],
    );
    return channel;
  }

  steps(guild, existing) {
    const cog = (name) => this.bot.get_cog(name);
    const gid = BigInt(guild.id);
    const logChannelId = this.db.fetchval("SELECT log_channel_id FROM guild_settings WHERE guild_id = ?", [gid]);
    const staffOnly = (name) => staffLogChannel(this.bot, guild, name);
    return [
      ["applications", () => cog("Registration").reviews.parent(guild, gid)],
      ["trades", () => cog("Trades").threads.parent(guild, gid)],
      ["court-martial", () => cog("Session").courtMartialParent(guild)],
      ["live-map", async () => {
        const channel = await cog("LiveMap").mapChannel(guild);
        // A recreated channel is empty, so post the current map again if one has been published.
        if (!existing.has(channel.id) && cog("LiveMap").settings(gid)) await cog("LiveMap").publishSafely(gid, true);
        return channel;
      }],
      ["articles", (name) => this.saved(guild, existing, {
        table: "articles_settings", column: "channel_id", name,
        create: () => namedTextChannel(guild, name, {
          topic: "Post your RP article and tag the Neutral Admins.",
          reason: "RP articles",
        }),
      })],
      ["diplomacy-review", (name) => this.saved(guild, existing, {
        table: "war_settings", column: "review_channel_id", name, create: staffOnly,
      })],
      ["diplomacy-news", (name) => this.saved(guild, existing, {
        table: "war_settings", column: "public_channel_id", name,
        create: () => namedTextChannel(guild, name, {
          topic: "Approved public declarations and treaties.",
          reason: "Diplomacy announcements",
          permissionOverwrites: [
            { id: guild.id, type: OverwriteType.Role, allow: [ViewChannel, ReadMessageHistory], deny: [SendMessages] },
            { id: this.bot.user.id, type: OverwriteType.Member, allow: [ViewChannel, ReadMessageHistory, SendMessages] },
          ],
        }),
      })],
      // A single log channel saved in the server settings replaces the separate log channels.
      ...LOG_CHANNELS.map((name) => [name, () => staffLogChannel(this.bot, guild, name, { configuredId: logChannelId })]),
      ...Object.entries(TRANSCRIPT_CHANNELS).map(([kind, name]) => [name, () => transcriptChannel(this.bot, guild, kind)]),
    ];
  }

  /** Find the category by name (any capitalisation) or create it. */
  async category(guild, existing, categories, name) {
    if (!categories.has(name)) {
      const found = [...existing.values()].find((channel) =>
        channel?.type === ChannelType.GuildCategory && channel.name.toLowerCase() === name.toLowerCase());
      categories.set(name, found ?? await guild.channels.create({
        name, type: ChannelType.GuildCategory, reason: "RP bot channels",
      }));
    }
    return categories.get(name);
  }

  async ensure(guild) {
    if (!guild.available) return;
    const existing = await guild.channels.fetch();
    const created = new Set();
    const moved = new Set();
    const failed = [];
    const categories = new Map();
    // One at a time: Discord rate-limits channel creation.
    for (const [name, run] of this.steps(guild, existing)) {
      try {
        const channel = await run(name);
        if (!existing.has(channel.id)) created.add(channel.name);
        if (!channel.parentId) {
          const category = await this.category(guild, existing, categories, LOG_NAMES.includes(name) ? LOG_CATEGORY : MAIN_CATEGORY);
          // lockPermissions: false keeps the channel's own permissions instead of the category's.
          await channel.setParent(category.id, { lockPermissions: false, reason: "RP bot channels" });
          if (!created.has(channel.name)) moved.add(channel.name);
        }
      } catch (error) {
        failed.push(`#${name}: ${error.message}`);
        console.warn("Could not set up #%s in guild %s: %s", name, guild.id, error.message);
      }
    }
    if (!created.size && !moved.size && !failed.length) return;
    console.info("Channel setup in guild %s: %s created, %s moved, %s failed", guild.id, created.size, moved.size, failed.length);
    await this.bot.events.publish("channels_checked", BigInt(guild.id), {
      created: [...created], moved: [...moved], failed, reviewNotified: true,
    });
  }
}

export async function setup(bot) {
  await bot.add_cog(new Channels(bot));
}
