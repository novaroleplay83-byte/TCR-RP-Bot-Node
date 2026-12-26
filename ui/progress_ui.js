import * as theme from "../core/theme.js";
import { requireCommandAccess } from "../core/perms.js";
import { SessionForm } from "./session_ui.js";
import {
  asText,
  contains,
  getLogger,
  hasValue,
  isInstance,
  slice,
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

export class TrackModal extends SessionForm {
  constructor(cog, key, row = null) {
    const fields = [
      { key: "name", label: "Track name", description: "What are players working toward? For example, Articles.",
        short: true, required: true, max: 100, value: row?.name ?? key },
      { key: "goal", label: "Goal per player", description: "Enter 5 if each player needs to write five articles.",
        short: true, required: true, max: 7, value: row ? String(row.goal) : "" },
      { key: "description", label: "What counts toward this goal?", max: 500, value: row?.description },
      { key: "flags", type: "choice", label: "Visibility and timeline", multiple: true, options: [
        { label: "Public", value: "public", description: "List the track on the Board.", default: row ? Boolean(row.public) : true },
        { label: "Surprise", value: "surprise", description: "Hide the goal and completion count on the Board.", default: Boolean(row?.surprise) },
        { label: "Auto-join", value: "auto_join", description: "Add a timeline note when a nation application is approved.", default: Boolean(row?.auto_join) },
      ] },
    ];
    if (!row) fields.unshift({ key: "key", label: "Short key", description: "For example, articles. Use letters, numbers, hyphens or underscores.",
      short: true, required: true, max: 32, value: key });
    super(row ? `Edit track · ${key}` : "Add track", fields, async (interaction, values) => {
      await requireCommandAccess(interaction, "staff");
      await guarded(interaction, () => cog.save_track(interaction, row?.key ?? values.key,
        values.name, values.description, values.goal, values.flags, row));
    });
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
  if (Array.isArray(raw)) return ["surprise", "public", "auto_join"].map((flag) => raw.includes(flag));
  const [surprise, public_, autoJoin] = (raw ?? "").split("|");
  return [_yes(surprise, false), _yes(public_, true), _yes(autoJoin, false)];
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
