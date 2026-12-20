import {
  asText,
  hasValue,
  integer,
  largest,
  repeatOrMultiply,
  round,
} from "../runtime/values.js";
import { componentOptions } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { ui } from "../runtime/discord.js";

/** Dark/gold theme helpers for The Celestial Realm (TCR). */

export const GOLD = 0xd4af37;
export const DARK_GOLD = 0x8a6d1f;
export const DARK = 0x14141a;
export const CRIMSON = 0x9b2335;
export const EMERALD = 0x2e8b57;
export const SILVER = 0xc0c0c0;
export const EMOJI = {
  star: "✨",
  crown: "👑",
  sword: "⚔️",
  shield: "🛡️",
  scroll: "📜",
  home: "🏠",
  back: "◀️",
  ok: "✅",
  warn: "⚠️",
  error: "❌",
  timer: "⏳",
};
export const REALM_NAME = "The Celestial Realm";
export const REALM_SHORT = "TCR";
export const DEFAULT_FOOTER = `${asText(REALM_NAME)} • ${asText(REALM_SHORT)}`;
export const PROGRESS_FULL = "▰";
export const PROGRESS_EMPTY = "▱";
/** Footer line shown as small text at the bottom of every panel. */
export function footer(text = null) {
  return `-# ${asText(hasValue(text) ? text : DEFAULT_FOOTER)}`;
}

/** Return e.g. '▰▰▰▰▰▰▱▱▱▱▱▱ 50%  (5/10)'. */
export function progress_bar(current, maximum, width = 12, { showFraction = true } = {}) {
  maximum = largest(integer(maximum), 1);
  current = largest(0, Math.min(integer(current), maximum));
  const filled = round(repeatOrMultiply(width, current) / maximum);
  const pct = round(repeatOrMultiply(100, current) / maximum);
  const bar = PROGRESS_FULL.repeat(filled) + PROGRESS_EMPTY.repeat(width - filled);
  return `${bar} ${pct}%${showFraction ? `  (${current}/${maximum})` : ""}`;
}

/** A single-image MediaGallery used as a panel banner. */
export function banner(url, description = null) {
  return new ui.MediaGallery(
    new discord.MediaGalleryItem(url, { description }),
  );
}

export function container(...children) {
  const { accent = GOLD } = componentOptions(children);
  return new ui.Container(...children, { accent_colour: accent });
}

export function separator(large = false) {
  const spacing = hasValue(large)
    ? discord.SeparatorSpacing.large
    : discord.SeparatorSpacing.small;
  return new ui.Separator({ visible: true, spacing });
}

/** TextDisplay that never receives an empty string (Discord rejects it). */
export function text(content) {
  return new ui.TextDisplay(hasValue(content.trim()) ? content : "​");
}

/** Small themed message (errors, confirmations). Not persistent. */
export function notice_view(title, body, { accent = GOLD } = {}) {
  const view = new ui.LayoutView({ timeout: null });
  view.add_item(
    container(
      text(`## ${asText(title)}
${asText(body)}`),
      text(footer()),
      { accent },
    ),
  );
  return view;
}
