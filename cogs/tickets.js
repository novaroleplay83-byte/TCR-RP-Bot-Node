import { createHash } from "node:crypto";
import { ApplicationFlagsBitField, ChannelType, ComponentType, Events, MessageFlags, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { KeyedQueue } from "../core/discord_channels.js";
import { is_neutral_admin } from "../core/perms.js";
import { NO_MENTIONS } from "../core/private_threads.js";
import { TRANSCRIPT_CHANNELS, transcriptChannel } from "../core/rp_logs.js";
import { app_commands } from "../runtime/discord.js";
import { CloseTicketButton, closeTicketRow } from "../ui/tickets_ui.js";

export { CloseTicketButton };

export const NAMESPACE = "tickets";
export const MIGRATIONS = [`
  CREATE TABLE ticket_transcripts (
    thread_id INTEGER NOT NULL,
    archived_at INTEGER NOT NULL,
    closed_by INTEGER,
    channel_id INTEGER NOT NULL,
    parts_sent INTEGER NOT NULL DEFAULT 0,
    last_message_id INTEGER,
    first_post_id INTEGER,
    complete INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, archived_at)
  );
`];

const Failure = app_commands.CheckFailure;
const { ViewChannel, ReadMessageHistory, ManageThreads } = PermissionFlagsBits;
const threadTypes = [ChannelType.PrivateThread, ChannelType.PublicThread, ChannelType.AnnouncementThread];
const FILE_LIMIT = 7 * 1024 * 1024;

function threadId(value, guildId) {
  if (/^\d{17,20}$/.test(value)) return value;
  const link = /^https:\/\/(?:www\.)?discord\.com\/channels\/(\d{17,20})\/(\d{17,20})(?:\/\d{17,20})?\/?$/.exec(value);
  if (link?.[1] === String(guildId)) return link[2];
  throw new Failure("Enter a ticket thread link or ID from this server.");
}

function componentText(component) {
  if (component.type === ComponentType.TextDisplay) return [component.content];
  return component.components?.flatMap(componentText) ?? [];
}

function formatMessage(message) {
  const time = new Date(message.createdTimestamp).toISOString();
  const replyTo = message.reference?.messageId;
  const embeds = message.embeds.flatMap((embed) => [
    embed.author?.name, embed.title, embed.description, embed.url,
    ...embed.fields.map(({ name, value }) => `${name}\n${value}`),
    embed.image?.url, embed.footer?.text,
  ]).filter(Boolean);
  return [
    `[${time}] ${message.author.tag} (${message.author.id}) · Message ${message.id}${replyTo ? ` · Reply to ${replyTo}` : ""}`,
    message.content,
    ...embeds,
    ...message.components.flatMap(componentText),
    ...message.attachments.map(({ name, url }) => `Attachment: ${name} — ${url}`),
    ...message.stickers.map(({ name, id }) => `Sticker: ${name} (${id})`),
    ...(message.poll ? [`Poll: ${message.poll.question.text}`, ...message.poll.answers.map(({ text }) => text)] : []),
  ].filter(Boolean).join("\n") + "\n\n";
}

async function transcriptParts(thread, lastSaved) {
  const entries = [];
  let before;
  for (;;) {
    const messages = await thread.messages.fetch({ before, limit: 100, cache: false });
    const ordered = [...messages.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? 1 : -1);
    const unsaved = lastSaved ? ordered.filter(({ id }) => BigInt(id) > lastSaved) : ordered;
    entries.push(...unsaved.map((message) => ({ id: message.id, text: formatMessage(message) })));
    if (ordered.length < 100 || unsaved.length < ordered.length) break;
    before = ordered.at(-1).id;
  }
  const parts = [];
  let lines = [];
  let bytes = 0;
  let lastId;
  for (const entry of entries.reverse()) {
    const length = Buffer.byteLength(entry.text);
    if (lines.length && bytes + length > FILE_LIMIT) {
      parts.push({ text: lines.join(""), lastId });
      lines = [];
      bytes = 0;
    }
    lines.push(entry.text);
    bytes += length;
    lastId = entry.id;
  }
  if (lines.length) parts.push({ text: lines.join(""), lastId });
  return parts;
}

export class Tickets {
  static commandGroup = { name: "tickets", description: "Close ticket threads and save their transcripts" };
  static slashCommands = [{
    name: "close_ticket", permission: "staff", method: "close",
    description: "Lock a ticket thread and save its conversation in the matching staff transcript channel.",
    options: [{ name: "thread", type: "String", required: false, max_length: 125,
      description: "Leave blank for this thread, or enter a Discord thread link or ID." }],
  }];

  constructor(bot) {
    this.bot = bot;
    this.db = bot.db;
    this.queue = new KeyedQueue();
    this.restoring = Promise.resolve();
  }

  cog_load() {
    this.bot.add_dynamic_items(CloseTicketButton);
    this.bot.on(Events.ThreadUpdate, this.onThreadUpdate);
  }

  cog_ready() {
    // Discord includes active threads in the initial guild cache. Leave archived tickets alone.
    for (const channel of this.bot.channels.cache.values()) this.restoreButton(channel);
    return this.restoring;
  }

  onThreadUpdate(previous, thread) {
    if (previous.archived && !thread.archived) this.restoreButton(thread);
  }

  async cog_unload() {
    this.bot.off(Events.ThreadUpdate, this.onThreadUpdate);
    this.bot.remove_dynamic_items(CloseTicketButton);
    await this.restoring;
  }

  restoreButton(thread) {
    if (thread.type !== ChannelType.PrivateThread || thread.ownerId !== this.bot.user.id || thread.archived || thread.locked) return;
    // Check older tickets one at a time, without posting new messages or pinging participants.
    this.restoring = this.restoring
      .then(() => this.queue.run(thread.id, () => this.addMissingButton(thread)))
      .catch((error) => console.warn("Could not update ticket %s: %s", thread.id, error.message));
    return this.restoring;
  }

  async addMissingButton(thread) {
    if (thread.archived || thread.locked) return;
    const ticket = this.ticketInfo(thread);
    let message;
    if (ticket.message_id) {
      message = await thread.messages.fetch(String(ticket.message_id));
    } else if (ticket.kind === "courtMartial") {
      const opening = await thread.messages.fetch({ after: thread.id, limit: 25, cache: false });
      message = opening.find((post) => post.author.id === this.bot.user.id &&
        post.components.flatMap(componentText).includes("## Court-martial request"));
    }
    if (!message || message.author.id !== this.bot.user.id || thread.archived || thread.locked) return;
    if (message.components.some((row) => row.components?.some((button) =>
      CloseTicketButton.template.test(button.customId ?? button.custom_id)))) return;
    // A decision made during the fetch replaces the original controls itself.
    if (ticket.status !== this.ticketInfo(thread).status) return;
    await message.edit({ components: [...message.components, closeTicketRow().toJSON()], allowedMentions: NO_MENTIONS });
  }

  hasMessageContent() {
    return this.bot.application?.flags?.any([
      ApplicationFlagsBitField.Flags.GatewayMessageContent,
      ApplicationFlagsBitField.Flags.GatewayMessageContentLimited,
    ]) ?? false;
  }

  requireMessageContent() {
    if (!this.hasMessageContent()) {
      throw new Failure("Enable Message Content Intent for the bot in the Discord Developer Portal before exporting tickets.");
    }
  }

  async fetchThread(guild, id) {
    const thread = await guild.channels.fetch(id, { force: true }).catch((error) => {
      if ([10003, 50001, "GuildChannelUnowned"].includes(error.code)) return null;
      throw error;
    });
    if (thread?.guildId !== guild.id || !threadTypes.includes(thread?.type)) {
      throw new Failure("Open this action in a ticket thread or enter a ticket thread link or ID.");
    }
    return thread;
  }

  async checkAccess(thread, actorId) {
    const actor = await thread.guild.members.fetch(actorId);
    const permissions = thread.permissionsFor(actor);
    if (permissions?.has([ViewChannel, ReadMessageHistory])) {
      if (thread.type !== ChannelType.PrivateThread || permissions.has(ManageThreads)) return;
      const membership = await thread.members.fetch({ member: actorId, force: true, cache: false }).catch((error) => {
        if ([10007, 50001, 50013].includes(error.code)) return null;
        throw error;
      });
      if (membership?.id === actorId) return;
    }
    throw new Failure("You need access to the ticket and its message history to close it.");
  }

  ticketInfo(thread) {
    // Use the saved thread IDs even if staff renamed the thread or its parent.
    const item = this.db.fetchone(`
      SELECT 'application' AS kind, review_message_id AS message_id, status, review_sync AS syncing
        FROM registration_requests WHERE guild_id = ?1 AND review_channel_id = ?2
      UNION ALL SELECT 'trade', message_id, status, thread_sync
        FROM trades_offers WHERE guild_id = ?1 AND channel_id = ?2
      UNION ALL SELECT 'diplomacy', review_message_id, status, 0
        FROM war_items WHERE guild_id = ?1 AND review_channel_id = ?2
      LIMIT 1`, [BigInt(thread.guildId), BigInt(thread.id)]);
    if (item) return item;
    // Court-martial tickets have a dedicated parent and no separate review record.
    if (thread.parent?.name === "court-martial" || (thread.ownerId === this.bot.user.id && thread.name === "Court-martial")) {
      return { kind: "courtMartial" };
    }
    return { kind: "other" };
  }

  checkReview(thread, { kind, status, syncing } = this.ticketInfo(thread)) {
    if (kind === "diplomacy" && status === "pending") {
      throw new Failure("Approve or deny this diplomacy request before closing the ticket.");
    }
    if (kind === "application" && status === "pending") {
      throw new Failure("Approve or deny this application first. The bot will close the ticket and save the transcript automatically.");
    }
    if (kind === "trade" && ["open", "accepted"].includes(status)) {
      throw new Failure("This trade is still in progress. The bot will close the ticket and save the transcript when the trade ends.");
    }
    if (syncing && !(thread.archived && thread.locked)) {
      throw new Failure("The bot is still updating this ticket. Please try again shortly.");
    }
  }

  async close(interaction, target) {
    if (!await is_neutral_admin(this.db, interaction.user)) throw new Failure("Only Neutral Admins can close tickets.");
    const guild = this.bot.guilds.cache.get(String(interaction.guild_id));
    if (!guild) throw new Failure("Use this action in a server.");
    const id = target?.trim() ? threadId(target.trim(), guild.id) : String(interaction.channel_id);
    const actorId = String(interaction.user.id);
    await interaction.response.defer({ ephemeral: true });
    const url = await this.queue.run(id, async () => {
      const thread = await this.fetchThread(guild, id);
      await this.checkAccess(thread, actorId);
      const ticket = this.ticketInfo(thread);
      this.checkReview(thread, ticket);
      this.requireMessageContent();
      if (!thread.permissionsFor(this.bot.user)?.has([ViewChannel, ReadMessageHistory, ManageThreads])) {
        throw new Failure("The bot needs View Channel, Read Message History and Manage Threads in this ticket.");
      }
      let destination;
      let closed = thread;
      try {
        destination = await transcriptChannel(this.bot, guild, ticket.kind);
        if (!thread.archived || !thread.locked) {
          const reason = `Ticket closed by Neutral Admin ${actorId}`;
          // Discord requires an archived thread to be reopened before changing its lock.
          if (thread.archived) closed = await thread.edit({ archived: false, locked: true, reason });
          closed = await closed.edit({ archived: true, locked: true, reason });
        }
      } catch (error) {
        console.warn("Could not close ticket %s: %s", id, error.message);
        throw new Failure(`Could not close the ticket. Check the ticket and #${TRANSCRIPT_CHANNELS[ticket.kind]} permissions and try again.`);
      }
      try {
        return await this.saveTranscript(closed, destination, actorId);
      } catch (error) {
        console.warn("Could not save transcript for ticket %s: %s", id, error.message);
        throw new Failure(`The ticket is locked. Transcript delivery failed. Run **Close ticket** again with thread ID \`${id}\` to retry.`);
      }
    });
    await interaction.followup.send(`Ticket closed and locked. [View transcript](${url}).`, { ephemeral: true });
  }

  archiveWorkflow(thread, actorId) {
    return this.queue.run(thread.id, async () => {
      // Keep the workflow's delivery retry pending if an export is temporarily unavailable.
      this.requireMessageContent();
      if (!thread.permissionsFor(this.bot.user)?.has([ViewChannel, ReadMessageHistory])) {
        throw new Error(`The bot needs View Channel and Read Message History in #${thread.name}.`);
      }
      const destination = await transcriptChannel(this.bot, thread.guild, this.ticketInfo(thread).kind);
      return this.saveTranscript(thread, destination, actorId);
    });
  }

  async saveTranscript(thread, destination, actorId) {
    const key = [BigInt(thread.id), thread.archiveTimestamp];
    const stored = this.db.fetchone("SELECT * FROM ticket_transcripts WHERE thread_id = ? AND archived_at = ?", key);
    const destinationId = BigInt(destination.id);
    const previous = stored?.channel_id === destinationId ? stored : null;
    const link = (id) => `https://discord.com/channels/${thread.guildId}/${destination.id}/${id}`;
    if (previous?.complete) return link(previous.first_post_id);
    const closer = previous ? previous.closed_by : actorId;
    if (!previous) this.db.execute(`
      INSERT INTO ticket_transcripts (thread_id, archived_at, closed_by, channel_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(thread_id, archived_at) DO UPDATE SET closed_by = excluded.closed_by, channel_id = excluded.channel_id,
        parts_sent = 0, last_message_id = NULL, first_post_id = NULL, complete = 0`,
    [...key, closer ? BigInt(closer) : null, destinationId]);
    const parts = await transcriptParts(thread, previous?.last_message_id);
    let partsSent = previous?.parts_sent ?? 0;
    let firstPost = previous?.first_post_id;
    if (!parts.length && !firstPost) parts.push({ text: "This thread has no messages.\n" });
    const multiple = partsSent + parts.length > 1;
    for (const { text, lastId } of parts) {
      const part = multiple ? ` · Part ${partsSent + 1}` : "";
      const header = `Ticket: ${thread.name} (${thread.id})\nArchived: ${new Date(thread.archiveTimestamp).toISOString()}\n` +
        (closer ? `Closed by: ${closer}\n` : "");
      const nonce = createHash("sha256").update(`${key.join(":")}:${destination.id}:${partsSent}`).digest("hex").slice(0, 24);
      const message = await destination.send({
        content: `**Transcript for ${escapeMarkdown(thread.name)}**${part}\nThread <#${thread.id}>${closer ? ` · Closed by <@${closer}>` : ""}`,
        files: [{ attachment: Buffer.from(`${header}\n${text}`), name: `ticket-${thread.id}${multiple ? `-${partsSent + 1}` : ""}.txt` }],
        allowedMentions: NO_MENTIONS, flags: MessageFlags.SuppressEmbeds, nonce, enforceNonce: true,
      });
      firstPost ??= BigInt(message.id);
      partsSent += 1;
      this.db.execute("UPDATE ticket_transcripts SET parts_sent = ?, last_message_id = ?, first_post_id = ? WHERE thread_id = ? AND archived_at = ?",
        [partsSent, lastId ? BigInt(lastId) : null, firstPost, ...key]);
    }
    this.db.execute("UPDATE ticket_transcripts SET complete = 1 WHERE thread_id = ? AND archived_at = ?", key);
    return link(firstPost);
  }
}

export async function setup(bot) {
  await bot.add_cog(new Tickets(bot));
}
