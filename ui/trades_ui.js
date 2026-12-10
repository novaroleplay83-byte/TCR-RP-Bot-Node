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

/**
 * Helpers for the trades cog: errors, notices, persistent accept/decline buttons, modals.
 *
 * Imports nothing from cogs. Buttons find the cog at click time through bot.get_cog("Trades").
 * Custom ids: tcr:trade:<a|d|c>:<id> where a=accept, d=decline, c=cancel (proposer only).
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
  static template = new RegExp("^tcr:trade:(?<k>[adc]):(?<id>[0-9]+)$");
  constructor(k, offer_id, label = "", emoji = null) {
    const style = {
      a: discord.ButtonStyle.success,
      d: discord.ButtonStyle.danger,
      c: discord.ButtonStyle.secondary,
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
      await cog.button_action(interaction, this.k, this.offer_id);
    };
    await guarded(interaction, run);
  }
}

export function row(...buttons) {
  return new ui.ActionRow(...buttons);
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
