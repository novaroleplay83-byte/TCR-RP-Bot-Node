import { ChannelType, Events, OverwriteType, PermissionFlagsBits } from "discord.js";
import { KeyedQueue, namedTextChannel } from "../core/discord_channels.js";
import { LOG_CHANNELS, staffLogChannel } from "../core/rp_logs.js";

/**
 * Creates the channels the bot needs when they are missing. Runs at startup, when the bot joins a server and
 * shortly after a text or announcement channel is deleted. A channel that exists (chosen in the settings, or
 * with the same name) is used as it is: nothing about it is renamed, moved or re-permissioned.
 */

export const NAMESPACE = "channels";
export const MIGRATIONS = [];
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
    if (!guild || (type !== ChannelType.GuildText && type !== ChannelType.GuildAnnouncement)) return;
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
    const staffOnly = (name) => staffLogChannel(this.bot, guild, name, { files: name === "transcripts" });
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
      ...[...LOG_CHANNELS, "transcripts"].map((name) => [name, () =>
        staffLogChannel(this.bot, guild, name, { configuredId: logChannelId, files: name === "transcripts" })]),
    ];
  }

  async ensure(guild) {
    if (!guild.available) return;
    const existing = await guild.channels.fetch();
    const created = new Set();
    const failed = [];
    // One at a time: Discord rate-limits channel creation.
    for (const [name, run] of this.steps(guild, existing)) {
      try {
        const channel = await run(name);
        if (!existing.has(channel.id)) created.add(channel.name);
      } catch (error) {
        failed.push(`#${name}: ${error.message}`);
        console.warn("Could not set up #%s in guild %s: %s", name, guild.id, error.message);
      }
    }
    if (!created.size && !failed.length) return;
    console.info("Channel setup in guild %s: %s created, %s failed", guild.id, created.size, failed.length);
    await this.bot.events.publish("channels_checked", BigInt(guild.id), {
      created: [...created], failed, reviewNotified: true,
    });
  }
}

export async function setup(bot) {
  await bot.add_cog(new Channels(bot));
}
