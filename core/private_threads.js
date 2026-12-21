import { ChannelType, OverwriteType, PermissionFlagsBits } from "discord.js";
import { is_staff, neutralReviewMention } from "./perms.js";
import { member } from "../runtime/discord.js";

export const REVIEW_ACCESS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
export const THREAD_ACCESS = [...REVIEW_ACCESS, PermissionFlagsBits.SendMessagesInThreads];
export const THREAD_BOT_ACCESS = [
  ...THREAD_ACCESS, PermissionFlagsBits.SendMessages, PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.ManageThreads,
];

export function privateThreadOverwrites(guild, botId, botPermissions) {
  return [
    {
      id: guild.id, type: OverwriteType.Role, allow: THREAD_ACCESS,
      deny: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads, PermissionFlagsBits.ManageThreads],
    },
    { id: botId, type: OverwriteType.Member, allow: botPermissions },
  ];
}

const memberLists = new WeakMap();

async function loadMembers(guild) {
  if (!memberLists.has(guild)) {
    const request = guild.members.fetch({ time: 8_000 }).catch((error) => {
      memberLists.delete(guild);
      throw error;
    });
    memberLists.set(guild, request);
  }
  await memberLists.get(guild);
}

export async function threadReviewers(bot, guild, parent, participants) {
  await loadMembers(guild);
  const candidates = guild.members.cache.filter((candidate) =>
    !participants.includes(candidate.id) && !candidate.user.bot && parent.permissionsFor(candidate)?.has(REVIEW_ACCESS));
  const staff = await Promise.all(candidates.map(async (candidate) =>
    await is_staff(bot.db, member(candidate, bot.components)) ? candidate.id : null));
  return staff.filter(Boolean);
}

export async function reviewMentions(bot, guild, parent, { guildId = guild.id, invitees } = {}) {
  const roleMention = await neutralReviewMention(bot.db, guildId, guild.roles.cache);
  const role = guild.roles.cache.get(roleMention.allowedMentions.roles[0]);
  if (role?.mentionable !== false || parent.permissionsFor(bot.user)?.has(PermissionFlagsBits.MentionEveryone)) {
    return [roleMention];
  }
  let ids;
  if (invitees) {
    ids = invitees.filter((id) => role.members.has(id));
  } else {
    await loadMembers(guild);
    const members = guild.members.cache.filter((candidate) => !candidate.user.bot && candidate.roles.cache.has(role.id) &&
      parent.permissionsFor(candidate)?.has(PermissionFlagsBits.ViewChannel));
    ids = [...members.keys()];
  }
  ids.sort();
  const mentions = [];
  for (let offset = 0; offset < ids.length; offset += 75) {
    const users = ids.slice(offset, offset + 75);
    mentions.push({ mention: users.map((user) => `<@${user}>`).join(" "), allowedMentions: { parse: [], users, repliedUser: false } });
  }
  return mentions.length ? mentions : [{ mention: "", allowedMentions: NO_MENTIONS }];
}

export const NO_MENTIONS = { parse: [], repliedUser: false };

export async function syncReviewAlert(bot, guild, parent, { messageId, link, summary, additionalSummary, nonce, legacySummary, refresh = false }) {
  const content = link ? `${summary} Private discussion: ${link}.` : summary;
  if (messageId) {
    if (link || refresh) {
      try {
        const message = await parent.messages.fetch(String(messageId));
        if (message && (refresh ? !message.content.endsWith(content) : !message.content.includes(link))) {
          await message.edit({ content, allowedMentions: NO_MENTIONS });
        }
        if (message || !refresh) return messageId;
      } catch (error) {
        if (error.code !== 10008) throw error;
      }
    }
    if (!refresh) return messageId;
  }

  const recent = await parent.messages.fetch({ limit: 100 });
  const alert = recent.find((message) => message.author.id === bot.user.id &&
    (message.content.includes(summary) || (legacySummary && message.content.endsWith(legacySummary))));
  if (alert) {
    if (link && !alert.content.includes(link)) await alert.edit({ content, allowedMentions: NO_MENTIONS });
    return BigInt(alert.id);
  }
  const [primary, ...additional] = await reviewMentions(bot, guild, parent);
  for (const [index, { mention, allowedMentions }] of additional.entries()) {
    const text = `${mention} ${additionalSummary}`;
    if (!recent.some((message) => message.author.id === bot.user.id && message.content === text)) {
      await parent.send({ content: text, allowedMentions, nonce: `${nonce}-${index + 1}`, enforceNonce: true });
    }
  }
  const posted = await parent.send({
    content: [primary.mention, content].filter(Boolean).join(" "),
    allowedMentions: primary.allowedMentions, nonce, enforceNonce: true,
  });
  return BigInt(posted.id);
}

export async function closeReviewAlert(parent, messageId, content) {
  if (!parent || !messageId) return;
  try {
    await parent.messages.edit(String(messageId), { content, allowedMentions: NO_MENTIONS });
  } catch (error) {
    if (error.code !== 10008) throw error;
  }
}

export async function findPrivateThread(parent, name, botId, createdAt, includeArchived) {
  const matches = (thread) => thread.name === name && thread.parentId === parent.id &&
    thread.type === ChannelType.PrivateThread && thread.ownerId === botId;
  const active = (await parent.threads.fetchActive()).threads.find(matches);
  if (active || !includeArchived) return active;
  let before;
  do {
    const { threads, hasMore } = await parent.threads.fetchArchived({ type: "private", fetchAll: true, limit: 100, before });
    const match = threads.find(matches);
    if (match) return match;
    const oldest = threads.last()?.archiveTimestamp;
    if (!hasMore || !oldest || oldest === before || oldest < createdAt * 1000) return null;
    before = oldest;
  } while (before);
  return null;
}

export async function removeThreadMember(thread, id) {
  const archived = thread.archived;
  try {
    if (archived) await thread.setArchived(false);
    await thread.members.remove(id);
  } catch (error) {
    if (error.code !== 10007) throw error;
  } finally {
    if (archived && !thread.archived) await thread.setArchived(true);
  }
}
