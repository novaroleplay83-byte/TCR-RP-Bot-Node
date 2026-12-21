import * as theme from "../core/theme.js";
import {
  asText,
  getLogger,
  hasValue,
  integer,
  isInstance,
  slice,
} from "../runtime/values.js";
import { discord } from "../runtime/discord.js";
import { ui } from "../runtime/discord.js";
import { is_staff } from "../core/perms.js";

/**
 * Helpers for the trades cog: errors, notices, persistent accept/decline buttons, modals.
 *
 * Imports nothing from cogs. Buttons find the cog at click time through bot.get_cog("Trades").
 * Custom ids: tcr:trade:<a|d|c|f|r>:<id> for player decisions and staff review.
 */

export const log = getLogger("tcr.trades.ui");
export const COG_NAME = "Trades";
/** User-facing error shown as-is. */
export class TradeError extends Error {}

export async function notice(interaction, text, { error = false } = {}) {
  const view = theme.notice_view("Trades", text, {
    accent: hasValue(error) ? theme.CRIMSON : theme.GOLD,
  });
  try {
    if (hasValue(interaction.response.is_done())) {
      await interaction.followup.send({ view, ephemeral: true });
    } else {
      await interaction.response.send_message({ view, ephemeral: true });
    }
  } catch (error) {
    if (isInstance(error, discord.HTTPException)) {
      log.info("Could not deliver a trade notice");
    } else {
      throw error;
    }
  }
}

/** Run an action. TradeError becomes a private message; anything else is logged. */
export async function guarded(interaction, action) {
  try {
    await action();
  } catch (error) {
    if (isInstance(error, TradeError)) {
      const e = error;
      await notice(interaction, asText(e), { error: true });
    } else {
      log.exception(error, "Trade action failed");
      await notice(
        interaction,
        "Something went wrong. Please try again later.",
        { error: true },
      );
    }
  }
}

export function get_cog(interaction) {
  const cog = interaction.client.get_cog(COG_NAME);
  if (cog === null) {
    throw new TradeError("Trading is unavailable right now.");
  }
  return cog;
}

/** Accept / Decline / Cancel on a trade message. Persistent: the offer id is in the custom_id. */
export class TradeButton extends ui.DynamicItem {
  static template = new RegExp("^tcr:trade:(?<k>[adcfr]):(?<id>[0-9]+)$");
  constructor(k, offer_id, { label = "", emoji = null } = {}) {
    const style = {
      a: discord.ButtonStyle.success,
      d: discord.ButtonStyle.danger,
      c: discord.ButtonStyle.secondary,
      f: discord.ButtonStyle.success,
      r: discord.ButtonStyle.danger,
    }[k];
    super(
      new ui.Button({
        label: label || null,
        emoji,
        style,
        custom_id: `tcr:trade:${asText(k)}:${asText(offer_id)}`,
      }),
    );
    [this.k, this.offer_id] = [k, offer_id];
  }
  static async from_custom_id(interaction, item, match) {
    return new this(match["k"], integer(match["id"]));
  }
  async callback(interaction) {
    const run = async () => {
      const cog = get_cog(interaction);
      if (this.k === "f") return cog.staff_confirm(interaction, this.offer_id);
      if (this.k === "r") {
        if (!await is_staff(cog.db, interaction.user)) throw new TradeError(await cog.t(interaction.guild_id, "not_staff"));
        return interaction.response.send_modal(new TradeRejectModal(cog, this.offer_id));
      }
      await cog.button_action(interaction, this.k, this.offer_id);
    };
    await guarded(interaction, run);
  }
}

export function row(...buttons) {
  return new ui.ActionRow(...buttons);
}

const PAGE_SIZE = 25;
const statuses = {
  open: "Open", accepted: "Awaiting staff", completed: "Completed",
  cancelled: "Cancelled", declined: "Declined", rejected: "Rejected", expired: "Expired",
};

function tradeButton(label, callback, style) {
  const button = new ui.Button({ label, style });
  button.callback = (interaction) => guarded(interaction, () => callback(interaction));
  return button;
}

export class TradeBrowser {
  constructor(cog, interaction, mode) {
    this.cog = cog;
    this.userId = interaction.user.id;
    this.guildId = interaction.guild_id;
    this.mode = mode;
  }

  async check(interaction) {
    if (interaction.guild_id !== this.guildId || interaction.user.id !== this.userId) {
      throw new TradeError("Open your own trade menu to use these controls.");
    }
    if (this.mode === "review" && !(await is_staff(this.cog.db, interaction.user))) {
      throw new TradeError(await this.cog.t(this.guildId, "not_staff"));
    }
  }

  async render(interaction, title, text, rows, edit) {
    const view = new ui.LayoutView({ timeout: 600 });
    view.interaction_check = (click) => click.user.id === this.userId && click.guild_id === this.guildId;
    view.add_item(theme.container(theme.text(`## ${title}`), theme.text(text), ...rows));
    if (edit) await interaction.response.edit_message({ view });
    else await interaction.response.send_message({ view, ephemeral: true });
  }

  option(interaction, offer) {
    const party = (id) => interaction.guild.get_member(id)?.display_name ?? this.cog.bot.get_user(id)?.name;
    const outgoing = offer.proposer_id === this.userId;
    const player = party(outgoing ? offer.recipient_id : offer.proposer_id);
    const heading = this.mode === "review"
      ? `${party(offer.proposer_id) ?? "Proposer"} → ${party(offer.recipient_id) ?? "Recipient"}`
      : `${outgoing ? "To" : "From"} ${player ?? "player"} · ${statuses[offer.status] ?? offer.status}`;
    const summarize = (text) => text.replace(/\s+/g, " ").slice(0, 36);
    return {
      value: String(offer.id),
      label: heading.slice(0, 100),
      description: `${summarize(offer.gives)} ↔ ${summarize(offer.wants)} · #${offer.id}`,
    };
  }

  async show(interaction, page = 0, edit = false) {
    await guarded(interaction, async () => {
      await this.check(interaction);
      const offers = this.cog.tradeQueue(this.guildId, this.userId, this.mode, page * PAGE_SIZE, PAGE_SIZE + 1);
      if (!offers.length && page > 0) return await this.show(interaction, page - 1, edit);
      const title = { mine: "My trades", cancel: "Cancel an offer", review: "Trades awaiting review" }[this.mode];
      const order = offers.slice(0, PAGE_SIZE);
      if (!order.length) {
        await this.render(interaction, title, "There are no trades to show here.", [], edit);
        return;
      }
      const menu = new ui.Select({
        placeholder: "Choose a trade", min_values: 1, max_values: 1,
        options: order.map((offer) => this.option(interaction, offer)),
      });
      menu.callback = (click, [value]) => guarded(click, async () => {
        const id = order.find((offer) => String(offer.id) === value)?.id;
        if (id === undefined) throw new TradeError("Choose a trade from this menu.");
        await this.detail(click, id, page);
      });
      const navigation = [];
      if (page > 0) navigation.push(tradeButton("Previous", (click) => this.show(click, page - 1, true)));
      if (offers.length > PAGE_SIZE) navigation.push(tradeButton("Next", (click) => this.show(click, page + 1, true)));
      await this.render(interaction, title, "Select an offer to see its terms and available actions.",
        [row(menu), ...(navigation.length ? [row(...navigation)] : [])], edit);
    });
  }

  async detail(interaction, id, page) {
    await this.check(interaction);
    const offer = await this.cog.offer(this.guildId, id);
    const outgoing = offer.proposer_id === this.userId;
    const incoming = offer.recipient_id === this.userId;
    const review = this.mode === "review";
    if (!review && !outgoing && !incoming) throw new TradeError("This trade belongs to other players.");
    const buttons = [];
    if (review && offer.status === "accepted" && offer.large) {
      buttons.push(
        tradeButton("Confirm", (click) => this.cog.staff_confirm(click, id), discord.ButtonStyle.success),
        tradeButton("Reject", (click) => click.response.send_modal(new TradeRejectModal(this.cog, id)), discord.ButtonStyle.danger),
      );
    } else if (!review && offer.status === "open") {
      if (outgoing) buttons.push(tradeButton("Cancel offer", (click) => this.cog.button_action(click, "c", id), discord.ButtonStyle.danger));
      else buttons.push(
        tradeButton("Accept", (click) => this.cog.button_action(click, "a", id), discord.ButtonStyle.success),
        tradeButton("Decline", (click) => this.cog.button_action(click, "d", id), discord.ButtonStyle.danger),
      );
    }
    buttons.push(tradeButton("Back to trades", (click) => this.show(click, page, true)));
    const terms = await this.cog.t(this.guildId, "offer_body", {
      proposer: `<@${offer.proposer_id}>`, recipient: `<@${offer.recipient_id}>`,
      gives: offer.gives.replaceAll("\n", ", "), wants: offer.wants.replaceAll("\n", ", "), note: offer.note,
    });
    const discussion = offer.thread_parent_id && offer.channel_id && offer.message_id ? `\nOpen <#${offer.channel_id}> to discuss the trade.` : "";
    await this.render(interaction, `Trade #${id}`, `**${statuses[offer.status] ?? offer.status}**${discussion}\n\n${terms}`, [row(...buttons)], true);
  }
}

class TradeRejectModal extends ui.Modal {
  constructor(cog, offerId) {
    super({ title: "Reject trade" });
    this.cog = cog;
    this.offerId = offerId;
    this.reason = new ui.TextInput({ label: "Reason (optional)", max_length: 300, required: false, style: discord.TextStyle.paragraph });
    this.add_item(this.reason);
  }

  async on_submit(interaction) {
    await guarded(interaction, () => this.cog.staff_reject(interaction, this.offerId, this.reason.value));
  }
}

/** Edit one wording key. Leave empty to restore the default. */
export class TextModal extends ui.Modal {
  constructor(cog, key, current) {
    super({ title: slice(`Text: ${asText(key)}`, 0, 45) });
    [this.cog, this.key] = [cog, key];
    this.value = new ui.TextInput({
      label: "Text (empty = default)",
      style: discord.TextStyle.paragraph,
      max_length: 1500,
      required: false,
      default: slice(current, 0, 1500) || null,
    });
    this.add_item(this.value);
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.set_text(interaction, this.key, this.value.value),
    );
  }
}

/** What the proposer writes: what they give and what they want, as free text lists. */
export class OfferModal extends ui.Modal {
  constructor(cog, other_id) {
    super({ title: "Propose a trade" });
    [this.cog, this.other_id] = [cog, other_id];
    this.gives = new ui.TextInput({
      label: "You give (one item per line)",
      style: discord.TextStyle.paragraph,
      max_length: 800,
    });
    this.wants = new ui.TextInput({
      label: "You want (one item per line)",
      style: discord.TextStyle.paragraph,
      max_length: 800,
    });
    this.note = new ui.TextInput({
      label: "Note (optional)",
      style: discord.TextStyle.paragraph,
      max_length: 300,
      required: false,
    });
    for (const f of [this.gives, this.wants, this.note]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.create_offer(
        interaction,
        this.other_id,
        this.gives.value,
        this.wants.value,
        this.note.value,
      ),
    );
  }
}
