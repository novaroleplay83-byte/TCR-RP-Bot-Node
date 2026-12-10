import * as theme from "../core/theme.js";
import {
  asText,
  getLogger,
  hasValue,
  isInstance,
  slice,
} from "../runtime/values.js";
import { discord } from "../runtime/discord.js";
import { ui } from "../runtime/discord.js";

/** Helpers for the points cog: errors, notices, modals. Imports nothing from cogs. */

export const log = getLogger("tcr.points.ui");
/** User-facing error shown as-is. */
export class PointsError extends Error {}

export async function notice(interaction, text, { error = false } = {}) {
  const view = theme.notice_view("Points", text, {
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
      log.info("Could not deliver a points notice");
    } else {
      throw error;
    }
  }
}

/** Run an action. PointsError becomes a private message; anything else is logged. */
export async function guarded(interaction, action) {
  try {
    await action();
  } catch (error) {
    if (isInstance(error, PointsError)) {
      const e = error;
      await notice(interaction, asText(e), { error: true });
    } else {
      log.exception(error, "Points action failed");
      await notice(
        interaction,
        "Something went wrong. Please try again later.",
        { error: true },
      );
    }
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

/** Admin: points awarded per recorded win, and the leaderboard size. */
export class SettingsModal extends ui.Modal {
  constructor(cog, win_points, board_size) {
    super({ title: "Points settings" });
    this.cog = cog;
    this.win = new ui.TextInput({
      label: "Points per recorded win (0-1000)",
      max_length: 4,
      default: asText(win_points),
    });
    this.size = new ui.TextInput({
      label: "Leaderboard size (3-25)",
      max_length: 2,
      default: asText(board_size),
    });
    this.add_item(this.win);
    this.add_item(this.size);
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.save_settings(interaction, this.win.value, this.size.value),
    );
  }
}
