import { ChannelType, OverwriteType, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { fetchChannel, KeyedQueue, namedTextChannel } from "./discord_channels.js";
import { neutralRoleId } from "./perms.js";
import { NO_MENTIONS, reviewMentions } from "./private_threads.js";

const view = PermissionFlagsBits.ViewChannel;
const history = PermissionFlagsBits.ReadMessageHistory;

export async function staffLogChannel(bot, guild, name, { configuredId, files = false } = {}) {
  const roles = guild.roles.cache;
  const neutral = await neutralRoleId(bot.db, guild.id, roles);
  const botPermissions = [view, history, PermissionFlagsBits.SendMessages];
  if (files) botPermissions.push(PermissionFlagsBits.AttachFiles);
  const channel = await fetchChannel(guild, configuredId, ChannelType.GuildText, { force: true }) ?? await namedTextChannel(guild, name, {
    reason: "RP bot staff logs",
    permissionOverwrites: [
      { id: guild.id, type: OverwriteType.Role, deny: [view] },
      { id: bot.user.id, type: OverwriteType.Member, allow: botPermissions },
      ...(neutral !== guild.id && roles.has(neutral) ? [{ id: neutral, type: OverwriteType.Role, allow: [view, history] }] : []),
    ],
  });
  const overwrites = channel.permissionOverwrites.cache;
  const everyone = overwrites.get(guild.id);
  const exposed = overwrites.some(({ id, type, allow }) => {
    if (!allow.has(view)) return false;
    if (id === guild.id) return true;
    if (type === OverwriteType.Member) return id !== bot.user.id && id !== guild.ownerId;
    return id !== neutral && !roles.get(id)?.permissions?.has(PermissionFlagsBits.ManageGuild);
  });
  if (!everyone?.deny.has(view) || exposed) {
    throw new Error(`#${channel.name} must restrict View Channel to staff and the bot.`);
  }
  if (!channel.permissionsFor(bot.user)?.has(botPermissions)) {
    throw new Error(`The bot needs View Channel, Read Message History, Send Messages${files ? ", and Attach Files" : ""} in #${channel.name}.`);
  }
  return channel;
}

export const TRANSCRIPT_CHANNELS = {
  application: "application-transcripts",
  trade: "trade-transcripts",
  diplomacy: "diplomacy-transcripts",
  courtMartial: "court-martial-transcripts",
  other: "transcripts",
};

export function transcriptChannel(bot, guild, kind = "other") {
  return staffLogChannel(bot, guild, TRANSCRIPT_CHANNELS[kind], { files: true });
}

const application = ({ request_id, user_id, reviewer_id }) =>
  `Application #${request_id} for <@${user_id}>${reviewer_id ? ` by <@${reviewer_id}>` : ""}`;
const trade = ({ offer_id, proposer_id, recipient_id }) => `Trade #${offer_id} between <@${proposer_id}> and <@${recipient_id}>`;

const logEntries = {
  "registration-logs": {
    registration_submitted: (data) => `${application(data)} submitted.`,
    registration_approved: (data) => `${application(data)} approved.`,
    registration_denied: (data) => `${application(data)} denied.`,
    registration_cancelled: (data) => `${application(data)} cancelled.`,
    registration_reset: (data) => `${application(data)} released.`,
    registration_roster_changed: () => "Nation roster updated.",
  },
  "diplomacy-logs": {
    diplomacy_submitted: ({ itemId }) => `Diplomacy request #${itemId} submitted.`,
    diplomacy_decided: ({ itemId, approved, reviewerId }) => `Diplomacy request #${itemId} ${approved ? "approved" : "denied"} by <@${reviewerId}>.`,
    war_declared: ({ war_id }) => `War #${war_id} declared.`,
    war_ended: ({ war_id }) => `War #${war_id} ended.`,
    treaty_signed: ({ treaty_id }) => `Treaty #${treaty_id} signed.`,
    court_martial_opened: ({ threadId }) => `Court-martial ticket opened in <#${threadId}>.`,
  },
  "trade-logs": {
    trade_proposed: (data) => `${trade(data)} proposed.`,
    trade_completed: (data) => `${trade(data)} completed.`,
    trade_cancelled: ({ offer_id, by_user_id, reason }) =>
      `Trade #${offer_id} ${reason}${by_user_id ? ` by <@${by_user_id}>` : ""}.`,
  },
  "points-logs": {
    points_changed: ({ user_id, delta, total }) => `<@${user_id}> ${delta >= 0 ? "gained" : "lost"} ${Math.abs(delta)} points (${total} total).`,
    points_win_recorded: ({ user_id }) => `Win recorded for <@${user_id}>.`,
    tech_points_changed: ({ userId, actorId, scenario, delta, balance, reason }) =>
      `<@${actorId}> ${delta > 0 ? "awarded" : "deducted"} ${Math.abs(delta)} Tech Points for <@${userId}> in **${escapeMarkdown(scenario)}** (${balance} available).${reason ? `\nReason: ${escapeMarkdown(reason)}` : ""}`,
  },
  "article-logs": {
    article_approved: ({ user_id, approver_id, url }) => `Article by <@${user_id}> approved by <@${approver_id}>: ${url}`,
    article_withdrawn: ({ user_id, approver_id, url }) => `<@${approver_id}> removed the approval of <@${user_id}>'s article: ${url}`,
    article_rewarded: ({ user_id, actor_id, amount, url }) => `<@${actor_id}> gave <@${user_id}> ${amount} points for ${url}`,
  },
  "bot-logs": {
    channels_checked: ({ created, moved, failed }) => [
      created.length ? `Created missing channels: ${created.map((name) => `#${name}`).join(", ")}` : "",
      moved.length ? `Moved into the RP categories: ${moved.map((name) => `#${name}`).join(", ")}` : "",
      failed.length ? `Could not set up:\n${failed.join("\n")}` : "",
    ].filter(Boolean).join("\n").slice(0, 1900),
  },
  "rp-logs": {
    progress_changed: ({ user_id }) => `Progress updated for <@${user_id}>.`,
    progress_completed: ({ user_id }) => `Progress track completed by <@${user_id}>.`,
    progress_timeline: ({ user_id }) => `Progress timeline updated for <@${user_id}>.`,
    profile_updated: ({ user_id, actor_id }) => actor_id
      ? `<@${actor_id}> edited the profile bio for <@${user_id}>.` : `Profile updated for <@${user_id}>.`,
    rules_updated: () => "RP rules updated.",
    recap_event_closed: ({ event_id }) => `Recap event #${event_id} closed.`,
    tcr_level_changed: ({ user_id, level }) => `<@${user_id}> reached level ${level}.`,
  },
};

export const LOG_CHANNELS = Object.keys(logEntries);

export class RPLogs {
  constructor(bot) {
    this.bot = bot;
    this.queue = new KeyedQueue();
    this.pending = new Set();
  }

  start() {
    for (const [name, events] of Object.entries(logEntries)) {
      for (const [event, format] of Object.entries(events)) {
        this.bot.events.subscribe(event, ({ guild_id, data }) =>
          this.enqueue(guild_id, name, format(data), !data.reviewNotified), { owner: this });
      }
    }
  }

  enqueue(guildId, name, content, notify) {
    const guild = this.bot.guilds.cache.get(String(guildId));
    if (!guild?.available) return;
    const deliver = this.queue.run(guildId, async () => {
      const configuredId = this.bot.db.fetchval("SELECT log_channel_id FROM guild_settings WHERE guild_id = ?", [guildId]);
      const channel = await staffLogChannel(this.bot, guild, name, { configuredId });
      if (notify) {
        for (const { mention, allowedMentions } of await reviewMentions(this.bot, guild, channel)) {
          await channel.send({ content: [mention, content].filter(Boolean).join(" "), allowedMentions });
        }
      } else {
        await channel.send({ content, allowedMentions: NO_MENTIONS });
      }
    }).catch((error) => console.warn("Could not write %s in guild %s: %s", name, guildId, error.message));
    this.pending.add(deliver);
    void deliver.then(() => this.pending.delete(deliver));
  }

  async stop() {
    this.bot.events.unsubscribe_owner(this);
    await Promise.allSettled(this.pending);
  }
}
