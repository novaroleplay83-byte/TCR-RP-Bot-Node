import * as theme from "../core/theme.js";
import {
  asText,
  contains,
  getLogger,
  hasValue,
  isInstance,
  slice,
} from "../runtime/values.js";
import { app_commands, discord, ui } from "../runtime/discord.js";

/** Helpers for the profiles cog: errors, notices, modals. Imports nothing from cogs. */

export const log = getLogger("tcr.profiles.ui");
/** User-facing error shown as-is. */
export class ProfileError extends Error {}

export async function notice(interaction, text, { error = false } = {}) {
  const view = theme.notice_view("Profiles", text, {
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
      log.info("Could not deliver a profile notice");
    } else {
      throw error;
    }
  }
}

/** Run an action. ProfileError becomes a private message; anything else is logged. */
export async function guarded(interaction, action) {
  try {
    await action();
  } catch (error) {
    if (error instanceof app_commands.CheckFailure) throw error;
    if (isInstance(error, ProfileError)) {
      const e = error;
      await notice(interaction, asText(e), { error: true });
    } else {
      log.exception(error, "Profile action failed");
      await notice(
        interaction,
        "Something went wrong. Please try again later.",
        { error: true },
      );
    }
  }
}

/** Edits a player's profile bio. */
export class BioModal extends ui.Modal {
  constructor(cog, current, edit) {
    super({ title: edit ? `Edit bio for ${edit.player.display_name}` : "Your profile bio" });
    this.cog = cog;
    this.edit = edit;
    this.bio = new ui.TextInput({
      label: edit ? "Profile bio (leave blank to clear)" : "Bio (shown on your profile)",
      style: discord.TextStyle.paragraph,
      max_length: 800,
      required: false,
      default: slice(current, 0, 800) || null,
    });
    this.add_item(this.bio);
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.save_bio(interaction, this.bio.value, this.edit),
    );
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
