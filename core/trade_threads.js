import { ChannelType, Events } from "discord.js";
import { fetchChannel, KeyedQueue, namedTextChannel } from "./discord_channels.js";
import { is_staff } from "./perms.js";
import {
  NO_MENTIONS, THREAD_ACCESS, THREAD_BOT_ACCESS, findPrivateThread, privateThreadOverwrites,
  removeThreadMember, syncReviewAlert, threadReviewers,
} from "./private_threads.js";
import { member } from "../runtime/discord.js";
import { now } from "../runtime/values.js";
import { TradeButton } from "../ui/trades_ui.js";
import { closeTicketRow } from "../ui/tickets_ui.js";

const threadName = (id) => `Trade offer #${id}`;

export class TradeThreads {
  constructor(trades) {
    this.trades = trades;
    this.bot = trades.bot;
    this.db = trades.db;
    this.queue = new KeyedQueue();
    this.accessChecks = new Set();
    this.memberChanged = (_previous, current) => {
      if (!this.db.fetchval("SELECT 1 FROM trade_thread_reviewers WHERE user_id = ? LIMIT 1", [BigInt(current.id)])) return;
      const check = this.checkReviewer(current.guild, current.id, current);
      this.accessChecks.add(check);
      check.then(() => this.accessChecks.delete(check));
    };
  }

  start() {
    const run = () => {
      this.current ??= this.retry().catch((error) => {
        console.warn("Trade thread retry failed: %s", error.message);
      }).finally(() => { this.current = null; });
    };
    this.bot.on(Events.GuildMemberUpdate, this.memberChanged);
    this.timer = setInterval(run, 60_000).unref();
    run();
  }

  async stop() {
    clearInterval(this.timer);
    this.bot.off(Events.GuildMemberUpdate, this.memberChanged);
    await this.current;
    await Promise.allSettled(this.accessChecks);
  }

  async retry() {
    // Offers accepted before the approval step was removed already have both players' consent.
    const accepted = this.db.fetchall("SELECT * FROM trades_offers WHERE status = 'accepted' ORDER BY id LIMIT 20");
    for (const offer of accepted) {
      await this.trades.complete(this.bot.get_guild(offer.guild_id), offer, offer.decided_by);
    }
    const pending = this.db.fetchall(
      "SELECT guild_id, id FROM trades_offers WHERE thread_sync = 1 ORDER BY thread_attempt_at, id LIMIT 20",
    );
    for (const { guild_id, id } of pending) await this.sync(guild_id, id);
    const overdue = this.db.fetchall(
      "SELECT o.guild_id, r.user_id FROM trade_thread_reviewers r JOIN trades_offers o ON o.id = r.offer_id " +
      "WHERE r.checked_at < ? GROUP BY o.guild_id, r.user_id ORDER BY MIN(r.checked_at) LIMIT 20", [now() - 300],
    );
    for (const { guild_id, user_id } of overdue) {
      const guild = this.bot.guilds.cache.get(String(guild_id));
      if (guild?.available) await this.checkReviewer(guild, String(user_id));
    }
  }

  sync(guildId, id) {
    return this.queue.run(guildId, async () => {
      const offer = await this.trades.offer(guildId, id);
      if (!offer.thread_sync) return offer.thread_parent_id && offer.message_id ? offer.channel_id : null;
      this.db.execute("UPDATE trades_offers SET thread_attempt_at = ? WHERE id = ?", [now(), id]);
      const guild = this.bot.guilds.cache.get(String(guildId));
      if (!guild?.available) return null;
      try {
        const thread = await this.updateDiscussion(guild, offer);
        this.db.execute("UPDATE trades_offers SET thread_sync = 0 WHERE id = ? AND status = ?", [id, offer.status]);
        return thread?.id ?? null;
      } catch (error) {
        console.warn("Trade %s in guild %s needs Discord delivery retry: %s", id, guildId, error.message);
        return null;
      }
    });
  }

  async parent(guild, guildId) {
    const cfg = await this.trades.settings(guildId);
    const configured = await fetchChannel(guild, cfg.channel_id, ChannelType.GuildText);
    if (configured) return configured;
    const parent = await namedTextChannel(guild, "trades", {
      topic: "Create an offer from /rp → Trades. Trade discussions take place in private threads.",
      reason: "Private trade discussions",
      permissionOverwrites: privateThreadOverwrites(guild, this.bot.user.id, THREAD_BOT_ACCESS),
    });
    this.db.execute("UPDATE trades_settings SET channel_id = ? WHERE guild_id = ? AND channel_id IS ?",
      [BigInt(parent.id), guildId, cfg.channel_id]);
    return parent;
  }

  async updateDiscussion(guild, offer) {
    const stored = await fetchChannel(guild, offer.thread_parent_id, ChannelType.GuildText);
    const parent = stored ?? await this.parent(guild, offer.guild_id);
    if (!stored) {
      this.db.execute(
        "UPDATE trades_offers SET thread_parent_id = ?, channel_id = NULL, message_id = NULL, review_alert_id = NULL WHERE id = ?",
        [BigInt(parent.id), offer.id],
      );
      offer = { ...offer, channel_id: null, message_id: null, review_alert_id: null };
    }
    let thread, threadError;
    try {
      thread = offer.status === "open"
        ? await this.openThread(guild, parent, offer)
        : await this.close(guild, parent, offer);
    } catch (error) {
      threadError = error;
    }
    await this.alert(guild, parent, await this.trades.offer(offer.guild_id, offer.id));
    if (threadError) throw threadError;
    return thread;
  }

  async openThread(guild, parent, offer) {
    if (!parent.permissionsFor(this.bot.user)?.has(THREAD_BOT_ACCESS)) {
      throw new Error(`The bot is missing thread permissions in #${parent.name}`);
    }
    const participants = [String(offer.proposer_id), String(offer.recipient_id)];
    const players = await Promise.all(participants.map((id) => guild.members.fetch(id)));
    if (!players.every((player) => player && parent.permissionsFor(player)?.has(THREAD_ACCESS))) {
      throw new Error(`Both players need access to #${parent.name} and permission to use threads`);
    }
    let thread = await fetchChannel(guild, offer.channel_id, ChannelType.PrivateThread);
    if (thread?.parentId !== parent.id) {
      const name = threadName(offer.id);
      thread = await findPrivateThread(parent, name, this.bot.user.id, offer.created_at, offer.thread_attempt_at) ??
        await parent.threads.create({ name, type: ChannelType.PrivateThread, invitable: false, autoArchiveDuration: 1440, reason: name });
      this.db.execute("UPDATE trades_offers SET channel_id = ?, message_id = NULL WHERE id = ?", [BigInt(thread.id), offer.id]);
      offer = { ...offer, message_id: null };
    }
    if (thread.archived) await thread.setArchived(false);
    for (const id of participants) await thread.members.add(id);
    await this.postOffer(thread, offer);
    await this.inviteReviewers(guild, parent, thread, offer.id, participants);
    return thread;
  }

  async postOffer(thread, offer) {
    if (offer.message_id && offer.status === "open") return;
    const payload = async (notify = false) => {
      const view = await this.trades._offer_view(offer, { notify });
      if (offer.status === "open") view.add_item(closeTicketRow());
      return this.bot.components.payload({
        view, allowed_mentions: notify ? { ...NO_MENTIONS, users: [String(offer.recipient_id)] } : NO_MENTIONS,
      });
    };
    if (offer.message_id) {
      try {
        await thread.messages.edit(String(offer.message_id), await payload());
        return;
      } catch (error) {
        if (error.code !== 10008) throw error;
      }
    }
    let message = await this.findOfferMessage(thread, offer.id);
    if (message) {
      await message.edit(await payload());
    } else {
      message = await thread.send({
        ...await payload(offer.status === "open"),
        nonce: `to-${offer.id.toString(36)}-${offer.status}`, enforceNonce: true,
      });
    }
    this.db.execute("UPDATE trades_offers SET message_id = ? WHERE id = ?", [BigInt(message.id), offer.id]);
  }

  async findOfferMessage(thread, offerId) {
    const recent = await thread.messages.fetch({ limit: 25 });
    return recent.find((item) => item.author.id === this.bot.user.id && item.components.some((container) =>
      container.components?.some((row) => row.components?.some((button) =>
        TradeButton.template.exec(button.customId ?? button.custom_id)?.groups.id === String(offerId)))));
  }

  async inviteReviewers(guild, parent, thread, offerId, participants) {
    const reviewers = await threadReviewers(this.bot, guild, parent, participants);
    const results = await Promise.allSettled(reviewers.map(async (id) => {
      this.db.execute(
        "INSERT OR IGNORE INTO trade_thread_reviewers (offer_id, user_id, checked_at) VALUES (?, ?, ?)",
        [offerId, BigInt(id), now()],
      );
      await thread.members.add(id);
    }));
    const failed = results.find(({ status }) => status === "rejected");
    if (failed) throw failed.reason;
  }

  async alert(guild, parent, offer) {
    const alertId = await syncReviewAlert(this.bot, guild, parent, {
      messageId: offer.review_alert_id,
      link: offer.channel_id && offer.message_id ? `<#${offer.channel_id}>` : "",
      summary: `Trade offer #${offer.id}. See the terms and status in **Admin → Trades → Review**.`,
      additionalSummary: `Review trade #${offer.id} in **Admin → Trades → Review**.`,
      nonce: `ta-${offer.id.toString(36)}`,
      refresh: true,
    });
    if (alertId !== offer.review_alert_id) {
      this.db.execute("UPDATE trades_offers SET review_alert_id = ? WHERE id = ?", [alertId, offer.id]);
    }
  }

  async close(guild, parent, offer) {
    let thread = await fetchChannel(guild, offer.channel_id, ChannelType.PrivateThread);
    if (!offer.channel_id && parent.permissionsFor(this.bot.user)?.has(THREAD_BOT_ACCESS)) {
      thread = await findPrivateThread(parent, threadName(offer.id), this.bot.user.id, offer.created_at, true);
      if (thread) this.db.execute("UPDATE trades_offers SET channel_id = ? WHERE id = ?", [BigInt(thread.id), offer.id]);
    }
    if (thread) await this.closeThread(thread, offer);
    return thread;
  }

  async closeThread(thread, offer) {
    if (!thread.archived || !thread.locked) {
      if (thread.archived) await thread.setArchived(false);
      const messageId = offer.message_id ?? (await this.findOfferMessage(thread, offer.id))?.id;
      if (messageId) {
        try {
          await thread.messages.edit(String(messageId), this.bot.components.payload({ view: await this.trades._offer_view(offer) }));
          if (!offer.message_id) this.db.execute("UPDATE trades_offers SET message_id = ? WHERE id = ?", [BigInt(messageId), offer.id]);
        } catch (error) {
          if (error.code !== 10008) throw error;
        }
      }
      thread = await thread.edit({ archived: true, locked: true, reason: "Trade closed" });
    }
    await this.bot.get_cog("Tickets").archiveWorkflow(thread, offer.decided_by);
  }

  checkReviewer(guild, id, candidate) {
    return this.queue.run(guild.id, async () => {
      const rows = this.db.fetchall(
        "SELECT o.id, o.channel_id FROM trade_thread_reviewers r JOIN trades_offers o ON o.id = r.offer_id " +
        "WHERE o.guild_id = ? AND r.user_id = ?", [BigInt(guild.id), BigInt(id)],
      );
      if (!rows.length) return;
      if (!candidate) {
        candidate = await guild.members.fetch(id).catch((error) => {
          if (error.code !== 10007) throw error;
          return null;
        });
      }
      const authorized = candidate && await is_staff(this.db, member(candidate, this.bot.components));
      for (const row of rows) {
        this.db.execute("UPDATE trade_thread_reviewers SET checked_at = ? WHERE offer_id = ? AND user_id = ?", [now(), row.id, BigInt(id)]);
        if (authorized) continue;
        try {
          const thread = await fetchChannel(guild, row.channel_id, ChannelType.PrivateThread);
          if (thread) await removeThreadMember(thread, id);
          this.db.execute("DELETE FROM trade_thread_reviewers WHERE offer_id = ? AND user_id = ?", [row.id, BigInt(id)]);
        } catch (error) {
          console.warn("Could not remove former reviewer from trade %s: %s", row.id, error.message);
        }
      }
    }).catch((error) => {
      console.warn("Could not reconcile trade thread access for reviewer %s: %s", id, error.message);
    });
  }
}
