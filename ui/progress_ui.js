import * as theme from "../core/theme.js";
import {
  asText,
  contains,
  count as lengthOf,
  getLogger,
  hasValue,
  isInstance,
  iterable,
  repeatOrMultiply,
  slice,
  splitLimited,
} from "../runtime/values.js";
import { discord } from "../runtime/discord.js";
import { ui } from "../runtime/discord.js";

/** Shared helpers for the progress cog. Imports nothing from cogs. */

export const log = getLogger("tcr.progress.ui");
/** User-facing error shown as-is. */
export class ProgressError extends Error {}

export async function notice(interaction, text, { error = false } = {}) {
  const view = theme.notice_view("Progress", text, {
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
      log.info("Could not deliver a progress notice");
    } else {
      throw error;
    }
  }
}

export function _yes(raw, default_) {
  const s = (raw || "").trim().toLowerCase();
  if (!hasValue(s)) {
    return default_;
  }
  return contains(["yes", "y", "true", "1", "on"], s);
}

/** Create (row None) or edit a track. Flags are typed as yes/no to keep the form simple. */
export class TrackModal extends ui.Modal {
  constructor(cog, key, row = null) {
    super({ title: slice(`Track: ${asText(key)}`, 0, 45) });
    [this.cog, this.key, this.row] = [cog, key, row];
    this.f_name = new ui.TextInput({
      label: "Name",
      max_length: 100,
      default: hasValue(row) ? row["name"] : key,
    });
    this.f_desc = new ui.TextInput({
      label: "Description",
      style: discord.TextStyle.paragraph,
      max_length: 500,
      required: false,
      default: hasValue(row) ? row["description"] : null,
    });
    this.f_goal = new ui.TextInput({
      label: "Goal (whole number)",
      max_length: 7,
      default: hasValue(row) ? asText(row["goal"]) : "100",
    });
    this.f_flags = new ui.TextInput({
      label: "Surprise? yes/no | Public? yes/no | Auto-join? yes/no",
      max_length: 60,
      required: false,
      default: hasValue(row)
        ? `${asText(hasValue(row) && hasValue(row["surprise"]) ? "yes" : "no")} | ${asText(!hasValue(row) || hasValue(row["public"]) ? "yes" : "no")} | ${asText(hasValue(row) && hasValue(row["auto_join"]) ? "yes" : "no")}`
        : "no | yes | no",
    });
    for (const f of [this.f_name, this.f_desc, this.f_goal, this.f_flags]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    const run = async () => {
      await this.cog.save_track(
        interaction,
        this.key,
        this.f_name.value,
        this.f_desc.value,
        this.f_goal.value,
        this.f_flags.value,
        this.row,
      );
    };
    await guarded(interaction, run);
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

export function parse_flags(raw) {
  let parts = [...iterable(splitLimited(raw || "", "|"))].map((p) => p.trim());
  parts += repeatOrMultiply([""], 3 - lengthOf(parts));
  return [_yes(parts[0], false), _yes(parts[1], true), _yes(parts[2], false)];
}

/** Run an action; ProgressError becomes a private message, anything else is logged. */
export async function guarded(interaction, action) {
  try {
    await action();
  } catch (error) {
    if (isInstance(error, ProgressError)) {
      const e = error;
      await notice(interaction, asText(e), { error: true });
    } else {
      log.exception(error, "Progress action failed");
      await notice(
        interaction,
        "Something went wrong. Please try again later.",
        { error: true },
      );
    }
  }
}
