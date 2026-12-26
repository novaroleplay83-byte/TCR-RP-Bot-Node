import { ChannelType, EmbedBuilder, Events, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { fetchChannel, KeyedQueue, namedTextChannel } from "./discord_channels.js";
import { loads } from "./db.js";
import { is_staff } from "./perms.js";
import {
  THREAD_ACCESS, THREAD_BOT_ACCESS, closeReviewAlert, findPrivateThread, privateThreadOverwrites,
  removeThreadMember, syncReviewAlert, threadReviewers,
} from "./private_threads.js";
import { member } from "../runtime/discord.js";
import { now } from "../runtime/values.js";
import { ReviewButton } from "../ui/registration_ui.js";
import { closeTicketRow } from "../ui/tickets_ui.js";

const BOT_PERMISSIONS = [...THREAD_BOT_ACCESS, PermissionFlagsBits.EmbedLinks];

export class ApplicationReview {
  constructor(registration) {
    this.registration = registration;
    this.bot = registration.bot;
    this.db = registration.db;
    this.queue = new KeyedQueue();
    this.accessChecks = new Set();
    this.memberChanged = (_previous, current) => {
      const check = this.reviewAccess(current).catch((error) => {
        console.warn("Could not update application thread access: %s", error.message);
      });
      this.accessChecks.add(check);
      check.then(() => this.accessChecks.delete(check));
    };
  }

  start() {
    const run = () => {
      this.current ??= this.retry().catch((error) => {
        console.error("Application delivery retry failed", error);
      }).finally(() => { this.current = null; });
    };
    this.timer = setInterval(run, 60_000);
    this.timer.unref();
    this.bot.on(Events.GuildMemberUpdate, this.memberChanged);
    run();
  }

  async stop() {
    clearInterval(this.timer);
    this.bot.off(Events.GuildMemberUpdate, this.memberChanged);
    await this.current;
    await Promise.allSettled(this.accessChecks);
  }

  async retry() {
    const requests = this.db.fetchall(
      "SELECT id, guild_id FROM registration_requests WHERE review_sync = 1 ORDER BY review_attempt_at, id LIMIT 20",
    );
    for (const request of requests) await this.sync(request.guild_id, request.id);
    const overdue = this.db.fetchall(
      "SELECT r.guild_id, s.user_id FROM registration_thread_reviewers s JOIN registration_requests r ON r.id = s.request_id " +
      "WHERE s.checked_at < ? GROUP BY r.guild_id, s.user_id ORDER BY MIN(s.checked_at) LIMIT 20", [now() - 300],
    );
    for (const { guild_id, user_id } of overdue) {
      const guild = this.bot.guilds.cache.get(String(guild_id));
      if (!guild?.available) continue;
      await this.queue.run(guild_id, () => this.reconcileReviewer(guild, String(user_id))).catch((error) => {
        console.warn("Application thread access check failed in guild %s: %s", guild_id, error.message);
      });
    }
  }

  sync(guildId, id) {
    return this.queue.run(guildId, async () => {
      const request = this.request(guildId, id);
      if (!request?.review_sync) return request?.review_channel_id ?? null;
      this.db.execute("UPDATE registration_requests SET review_attempt_at = ? WHERE id = ?", [now(), id]);
      try {
        const guild = this.bot.guilds.cache.get(String(guildId));
        if (!guild?.available) return null;
        if (request.status === "pending") await this.open(guild, request);
        const current = this.request(guildId, id);
        if (current.status !== "pending") await this.close(guild, current);
        this.db.execute(
          "UPDATE registration_requests SET review_sync = 0 WHERE id = ? AND status = ?",
          [id, current.status],
        );
        return this.request(guildId, id).review_channel_id;
      } catch (error) {
        console.warn("Application %s in guild %s needs Discord delivery retry: %s", id, guildId, error.message);
        return null;
      }
    });
  }

  request(guildId, id) {
    return this.db.fetchone("SELECT * FROM registration_requests WHERE guild_id = ? AND id = ?", [guildId, id]);
  }

  async parent(guild, guildId) {
    const cfg = await this.registration.settings(guildId);
    const stored = await fetchChannel(guild, cfg.application_channel_id, ChannelType.GuildText);
    if (stored?.name === "applications") return stored;
    const parent = await namedTextChannel(guild, "applications", {
      topic: "Start an application from /rp → Registration. Application discussions take place in private threads.",
      reason: "Nation application intake",
      permissionOverwrites: privateThreadOverwrites(guild, this.bot.user.id, BOT_PERMISSIONS),
    });
    this.db.execute("UPDATE registration_settings SET application_channel_id = ? WHERE guild_id = ?", [BigInt(parent.id), guildId]);
    return parent;
  }

  async reviewAccess(candidate) {
    if (!this.db.fetchval("SELECT 1 FROM registration_thread_reviewers WHERE user_id = ? LIMIT 1", [BigInt(candidate.id)])) return;
    return this.queue.run(candidate.guild.id, () => this.reconcileReviewer(candidate.guild, candidate.id, candidate));
  }

  async reconcileReviewer(guild, id, candidate) {
    const rows = this.db.fetchall(
      "SELECT r.id, r.review_channel_id FROM registration_thread_reviewers s JOIN registration_requests r ON r.id = s.request_id " +
      "WHERE r.guild_id = ? AND s.user_id = ?", [BigInt(guild.id), BigInt(id)],
    );
    if (!rows.length) return;
    if (!candidate) {
      try {
        candidate = await guild.members.fetch(id);
      } catch (error) {
        if (error.code !== 10007) throw error;
      }
    }
    const authorized = candidate && await is_staff(this.db, member(candidate, this.bot.components));
    for (const row of rows) {
      this.db.execute("UPDATE registration_thread_reviewers SET checked_at = ? WHERE request_id = ? AND user_id = ?", [now(), row.id, BigInt(id)]);
      if (authorized) continue;
      try {
        const thread = await fetchChannel(guild, row.review_channel_id, ChannelType.PrivateThread);
        if (thread) await removeThreadMember(thread, id);
        this.db.execute("DELETE FROM registration_thread_reviewers WHERE request_id = ? AND user_id = ?", [row.id, BigInt(id)]);
      } catch (error) {
        console.warn("Could not remove former reviewer from application %s: %s", row.id, error.message);
      }
    }
  }

  async open(guild, request) {
    const { id, guild_id: guildId } = request;
    const stored = await fetchChannel(guild, request.application_channel_id, ChannelType.GuildText);
    const parent = stored ?? await this.parent(guild, guildId);
    if (!stored) {
      const parentId = BigInt(parent.id);
      this.db.execute(
        "UPDATE registration_requests SET application_channel_id = ?, review_channel_id = NULL, review_message_id = NULL, alert_message_id = NULL WHERE id = ?",
        [parentId, id],
      );
      request = { ...request, application_channel_id: parentId, review_channel_id: null, review_message_id: null, alert_message_id: null };
    }

    let threadError;
    try {
      await this.openThread(guild, parent, request);
    } catch (error) {
      threadError = error;
    }
    const current = this.request(guildId, id);
    if (current.status === "pending") await this.alert(guild, parent, current);
    if (threadError) throw threadError;
  }

  async openThread(guild, parent, request) {
    const { id } = request;
    const applicantId = String(request.user_id);
    if (!parent.permissionsFor(this.bot.user)?.has(BOT_PERMISSIONS)) {
      throw new Error("The bot is missing application channel or thread permissions");
    }
    const stored = await fetchChannel(guild, request.review_channel_id, ChannelType.PrivateThread);
    let thread = stored?.parentId === parent.id ? stored : null;
    const existingThread = Boolean(thread);
    if (!thread) {
      const name = "Nation application #" + id;
      thread = await findPrivateThread(parent, name, this.bot.user.id, request.created_at,
        request.review_attempt_at || now() - request.created_at >= 3600) ?? await parent.threads.create({
        name, type: ChannelType.PrivateThread, invitable: false, autoArchiveDuration: 1440,
        reason: "Nation application #" + id,
      });
      this.db.execute(
        "UPDATE registration_requests SET review_channel_id = ?, review_message_id = NULL WHERE id = ?",
        [BigInt(thread.id), id],
      );
    }
    if (thread.archived) await thread.setArchived(false);
    if (!request.review_message_id || !existingThread) {
      const latest = await thread.messages.fetch({ limit: 25 });
      const review = latest.find((message) => message.author.id === this.bot.user.id &&
        message.embeds.some((embed) => embed.footer?.text === "Nation application #" + id));
      const message = review ?? await thread.send({
        ...await this.payload(request), nonce: "ar-" + id, enforceNonce: true,
      });
      this.db.execute("UPDATE registration_requests SET review_message_id = ? WHERE id = ?", [BigInt(message.id), id]);
    }

    let invitationError;
    try {
      const applicant = await guild.members.fetch(applicantId);
      if (!parent.permissionsFor(applicant)?.has(THREAD_ACCESS)) {
        throw new Error("The applicant needs View Channel, Read Message History and Send Messages in Threads in #applications");
      }
      await thread.members.add(applicantId);
    } catch (error) {
      invitationError = error;
    }
    const staff = await threadReviewers(this.bot, guild, parent, [applicantId]);
    for (const reviewerId of staff) {
      this.db.execute(
        "INSERT OR IGNORE INTO registration_thread_reviewers (request_id, user_id, checked_at) VALUES (?, ?, ?)",
        [id, BigInt(reviewerId), now()],
      );
      try {
        await thread.members.add(reviewerId);
      } catch (error) {
        invitationError ??= error;
        console.warn("Could not invite staff to application thread %s: %s", thread.id, error.message);
      }
    }
    if (invitationError) throw invitationError;
  }

  async alert(guild, parent, request) {
    const { id, review_channel_id: threadId, review_message_id: reviewId } = request;
    const link = threadId && reviewId ? `<#${threadId}>` : "";
    const alertId = await syncReviewAlert(this.bot, guild, parent, {
      messageId: request.alert_message_id,
      link,
      summary: `Nation application #${id} is awaiting review in **Admin → Applications**.`,
      additionalSummary: `Nation application #${id} was submitted. Open **Admin → Applications**.`,
      legacySummary: link && `Nation application #${id} is awaiting review in ${link}.`,
      nonce: `aa-${id.toString(36)}`,
    });
    if (!request.alert_message_id) {
      this.db.execute("UPDATE registration_requests SET alert_message_id = ? WHERE id = ?", [alertId, id]);
    }
  }

  async payload(request) {
    const { guild_id: guildId, id, user_id: applicant, status, reviewer_id: reviewer } = request;
    const choices = await this.registration._choice_names(guildId, loads(request.choices));
    const embed = new EmbedBuilder()
      .setTitle((await this.registration.t(guildId, "review_title", { id })).slice(0, 256))
      .setColor(status === "approved" ? 0x238a63 : status === "pending" ? 0xd4af37 : 0x7e4250)
      .setFooter({ text: "Nation application #" + id })
      .setTimestamp(new Date(request.created_at * 1000))
      .addFields(
        { name: "Applicant", value: "<@" + applicant + "> (" + applicant + ")" },
        { name: "Ranked nation choices", value: choices.slice(0, 1024) },
        { name: "Application note", value: escapeMarkdown(request.application_note || "No note provided.").slice(0, 1024) },
      );
    const scenario = request.panel_id && this.db.fetchval("SELECT title FROM panels WHERE guild_id = ? AND id = ?", [guildId, request.panel_id]);
    if (scenario) embed.addFields({ name: "RP scenario", value: escapeMarkdown(scenario).slice(0, 1024) });
    const body = await this.registration.t(guildId, "review_body", { user: "<@" + applicant + ">", choices });
    embed.setDescription((body || "Nation application").slice(0, 1800));
    if (status !== "pending") {
      const nation = this.db.fetchval("SELECT name FROM registration_nations WHERE guild_id = ? AND id = ?", [guildId, request.nation_id]);
      const decision = await this.registration.t(guildId, "review_" + status, {
        reviewer: reviewer ? "staff" : "the applicant", nation: nation ?? "Unknown nation",
        reason: request.note || "No reason given.",
      });
      embed.addFields({ name: "Decision", value: decision.slice(0, 1024) });
    }
    const buttons = status === "pending" ? [
      new ReviewButton("a", id, await this.registration.t(guildId, "approve_button"), "✅").toJSON(),
      new ReviewButton("d", id, await this.registration.t(guildId, "deny_button"), "❌").toJSON(),
    ] : [];
    const components = buttons.length ? [{ type: 1, components: buttons }, closeTicketRow().toJSON()] : [];
    return { embeds: [embed], components, allowedMentions: { parse: [], repliedUser: false } };
  }

  async close(guild, request) {
    const thread = await fetchChannel(guild, request.review_channel_id, ChannelType.PrivateThread);
    const closed = thread && request.application_channel_id ? await this.closeThread(thread, request) : null;
    if (request.alert_message_id) {
      const parent = await fetchChannel(guild, request.application_channel_id, ChannelType.GuildText);
      await closeReviewAlert(parent, request.alert_message_id, `Nation application #${request.id} has been closed.`);
    }
    if (closed) await this.bot.get_cog("Tickets").archiveWorkflow(closed, request.reviewer_id ?? request.user_id);
  }

  async closeThread(thread, request) {
    const payload = await this.payload(request);
    // A retry after Discord archived the thread can finish without reopening it.
    const user = String(request.user_id);
    const notify = request.status !== "cancelled" && !request.decision_notice_id &&
      await thread.members.fetch({ member: user }).catch((error) => {
        if (error.code !== 10007) throw error;
        return null;
      });
    if (!(thread.archived && thread.locked) || notify) {
      if (thread.archived) await thread.setArchived(false);
      if (request.review_message_id) {
        try {
          await thread.messages.edit(String(request.review_message_id), payload);
        } catch (error) {
          if (error.code !== 10008) throw error;
        }
      }
      if (notify) {
        const approved = request.status === "approved";
        const decision = `<@${user}> Your nation application was ${approved ? "approved" : "rejected"}.`;
        const content = approved ? `${decision}\n${await this.registration.t(request.guild_id, "profile_prompt")}`.slice(0, 2000) : decision;
        const recent = await thread.messages.fetch({ limit: 25 });
        const notice = recent.find((message) => message.author.id === this.bot.user.id &&
          (message.content === content || message.content === decision)) ??
          await thread.send({ content, allowedMentions: { parse: [], users: [user], repliedUser: false },
            nonce: "ad-" + request.id, enforceNonce: true });
        this.db.execute("UPDATE registration_requests SET decision_notice_id = ? WHERE id = ?", [BigInt(notice.id), request.id]);
      }
      thread = await thread.edit({ archived: true, locked: true, reason: "Nation application completed" });
    }
    return thread;
  }
}
