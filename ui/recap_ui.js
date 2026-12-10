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

/** Helpers for the recap cog: errors, notices, modals. Imports nothing from cogs. */

export const log = getLogger("tcr.recap.ui");
/** User-facing error shown as-is. */
export class RecapError extends Error {}

export async function notice(interaction, text, { error = false } = {}) {
  const view = theme.notice_view("Recap", text, {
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
      log.info("Could not deliver a recap notice");
    } else {
      throw error;
    }
  }
}

/** Run an action. RecapError becomes a private message; anything else is logged. */
export async function guarded(interaction, action) {
  try {
    await action();
  } catch (error) {
    if (isInstance(error, RecapError)) {
      const e = error;
      await notice(interaction, asText(e), { error: true });
    } else {
      log.exception(error, "Recap action failed");
      await notice(
        interaction,
        "Something went wrong. Please try again later.",
        { error: true },
      );
    }
  }
}

/** Create or edit a map. The image is an attachment; the video is a link (https only). */
export class MapModal extends ui.Modal {
  constructor(cog, row = null, name = "") {
    super({
      title: slice("Edit map: " + (hasValue(row) ? row["name"] : name), 0, 45),
    });
    [this.cog, this.map_id] = [cog, hasValue(row) ? row["id"] : null];
    this.map_name = new ui.TextInput({
      label: "Name",
      max_length: 80,
      default: hasValue(row) ? row["name"] : name || null,
    });
    this.desc = new ui.TextInput({
      label: "Description",
      style: discord.TextStyle.paragraph,
      max_length: 600,
      required: false,
      default: hasValue(row) ? row["description"] : null,
    });
    this.video = new ui.TextInput({
      label: "Video link (https, optional)",
      max_length: 300,
      required: false,
      default: hasValue(row) ? row["video_url"] : null,
    });
    for (const f of [this.map_name, this.desc, this.video]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.save_map(
        interaction,
        this.map_id,
        this.map_name.value,
        this.desc.value,
        this.video.value,
      ),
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
