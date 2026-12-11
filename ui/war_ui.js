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
 * Helpers for the war cog: errors, notices, persistent review buttons and modals.
 *
 * Imports nothing from cogs. Buttons find the cog at click time through bot.get_cog("War").
 * Custom ids: tcr:war:<k>:<id> where k is wa/wd (war approve/deny) or ta/td (treaty approve/reject).
 */

export const log = getLogger("tcr.war.ui");
export const COG_NAME = "War";
/** User-facing error shown as-is. */
export class WarError extends Error {}

export async function notice(interaction, text, { error = false } = {}) {
  const view = theme.notice_view("War & diplomacy", text, {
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
      log.info("Could not deliver a war notice");
    } else {
      throw error;
    }
  }
}

/** Run an action. WarError becomes a private message; anything else is logged. */
export async function guarded(interaction, action) {
  try {
    await action();
  } catch (error) {
    if (isInstance(error, WarError)) {
      const e = error;
      await notice(interaction, asText(e), { error: true });
    } else {
      log.exception(error, "War action failed");
      await notice(
        interaction,
        "Something went wrong. Please try again later.",
        { error: true },
      );
    }
  }
}

/** Small wrapper so cogs don't build ActionRow directly. */
export function ui_row(...buttons) {
  return new ui.ActionRow(...buttons);
}

export function get_cog(interaction) {
  const cog = interaction.client.get_cog(COG_NAME);
  if (cog === null) {
    throw new WarError("War features are unavailable right now.");
  }
  return cog;
}

/** Optional denial reason, opened by the Deny buttons on review messages. */
export class ReasonModal extends ui.Modal {
  constructor(cog, k, item_id, title, label) {
    super({ title: slice(title, 0, 45) });
    [this.cog, this.k, this.item_id] = [cog, k, item_id];
    this.reason = new ui.TextInput({
      label: slice(label, 0, 45),
      style: discord.TextStyle.paragraph,
      max_length: 300,
      required: false,
    });
    this.add_item(this.reason);
  }
  async on_submit(interaction) {
    const reason = this.reason.value.trim();
    await guarded(interaction, () =>
      this.cog.review_action(interaction, this.k, this.item_id, reason),
    );
  }
}

/** Edit one wording key. Leave empty to restore the default. */
export class TextModal extends ui.Modal {
  constructor(cog, key, current, title, label) {
    super({ title: slice(`${asText(title)}: ${asText(key)}`, 0, 45) });
    [this.cog, this.key] = [cog, key];
    this.value = new ui.TextInput({
      label: slice(label, 0, 45),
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

/** Approve / Deny on a review message. Persistent: the item id is in the custom_id. */
export class ReviewButton extends ui.DynamicItem {
  static template = new RegExp("^tcr:war:(?<k>[wt][ad]):(?<id>[0-9]+)$");
  constructor(k, item_id, { label = "", emoji = null } = {}) {
    const style =
      k[1] === "a" ? discord.ButtonStyle.success : discord.ButtonStyle.danger;
    super(
      new ui.Button({
        label: label || null,
        emoji,
        style,
        custom_id: `tcr:war:${asText(k)}:${asText(item_id)}`,
      }),
    );
    [this.k, this.item_id] = [k, item_id];
  }
  static async from_custom_id(interaction, item, match) {
    return new this(match["k"], integer(match["id"]));
  }
  async callback(interaction) {
    const run = async () => {
      const cog = get_cog(interaction);
      if (this.k[1] === "d") {
        const gid = interaction.guild_id || 0;
        const row = await cog.item(gid, this.item_id);
        if (!await cog.can_review(row, interaction.user)) throw new WarError(await cog.t(gid, "not_staff"));
        if (row.status !== "pending") throw new WarError(await cog.t(gid, "already_decided"));
        await interaction.response.send_modal(
          new ReasonModal(
            cog,
            this.k,
            this.item_id,
            await cog.t(gid, "deny_title"),
            await cog.t(gid, "reason_label"),
          ),
        );
      } else {
        await cog.review_action(interaction, this.k, this.item_id, "");
      }
    };
    await guarded(interaction, run);
  }
}
