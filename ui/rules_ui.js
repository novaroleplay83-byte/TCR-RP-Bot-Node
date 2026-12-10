import * as theme from "../core/theme.js";
import {
  asText,
  getLogger,
  hasValue,
  isInstance,
  slice,
} from "../runtime/values.js";
import { discord } from "../runtime/discord.js";
import { ui as dui } from "../runtime/discord.js";

/**
 * Modals and error helpers for the rules cog. Imports nothing from cogs; the cog is passed in.
 *
 * Labels are passed in from the cog (read from rules_texts), so nothing here is hardcoded wording.
 */

export const log = getLogger("tcr.rules.ui");
/** User-facing error shown as-is. */
export class RulesError extends Error {}

export async function notice(interaction, text, { error = false } = {}) {
  const view = theme.notice_view("Rules", text, {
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
      log.info("Could not deliver a rules notice");
    } else {
      throw error;
    }
  }
}

/** Run an action; turn RulesError into a private message and log anything else. */
export async function guarded(interaction, fn) {
  try {
    await fn();
  } catch (error) {
    if (isInstance(error, RulesError)) {
      const e = error;
      await notice(interaction, asText(e), { error: true });
    } else {
      log.exception(error, "Rules action failed");
      await notice(
        interaction,
        "Something went wrong. Please try again later.",
        { error: true },
      );
    }
  }
}

/** Create (row None) or edit a rules page. Labels come from the cog's texts. */
export class PageModal extends dui.Modal {
  constructor(cog, key, labels, row = null) {
    super({
      title: slice(
        labels["modal_page"].replaceAll("{key}", () => key),
        0,
        45,
      ),
    });
    [this.cog, this.key, this.creating] = [cog, key, row === null];
    this.f_title = new dui.TextInput({
      label: slice(labels["label_title"], 0, 45),
      max_length: 100,
      required: false,
      default: hasValue(row) ? row["title"] : key,
    });
    this.f_body = new dui.TextInput({
      label: slice(labels["label_body"], 0, 45),
      style: discord.TextStyle.paragraph,
      max_length: 3000,
      required: false,
      default: hasValue(row) ? row["body"] : null,
    });
    this.f_pos = new dui.TextInput({
      label: slice(labels["label_position"], 0, 45),
      max_length: 4,
      required: false,
      default: hasValue(row) ? asText(row["position"]) : null,
    });
    for (const f of [this.f_title, this.f_body, this.f_pos]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.save_page(
        interaction,
        this.key,
        this.f_title.value,
        this.f_body.value,
        this.f_pos.value,
        this.creating,
      ),
    );
  }
}

/** Edit the index page shown by `/rp → Rules → List` and the `rules_index` panel provider. */
export class IntroModal extends dui.Modal {
  constructor(cog, labels, row) {
    super({ title: slice(labels["modal_intro"], 0, 45) });
    this.cog = cog;
    this.f_title = new dui.TextInput({
      label: slice(labels["label_intro_title"], 0, 45),
      max_length: 100,
      required: false,
      default: row["intro_title"] || null,
    });
    this.f_body = new dui.TextInput({
      label: slice(labels["label_intro_body"], 0, 45),
      style: discord.TextStyle.paragraph,
      max_length: 3000,
      required: false,
      default: row["intro_body"] || null,
    });
    this.f_banner = new dui.TextInput({
      label: slice(labels["label_banner"], 0, 45),
      max_length: 500,
      required: false,
      default: row["banner_url"] || null,
    });
    for (const f of [this.f_title, this.f_body, this.f_banner]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.save_intro(
        interaction,
        this.f_title.value,
        this.f_body.value,
        this.f_banner.value,
      ),
    );
  }
}

/** Edit one wording key. Leave empty to restore the default. */
export class TextModal extends dui.Modal {
  constructor(cog, key, current, labels) {
    super({
      title: slice(
        labels["modal_text"].replaceAll("{key}", () => key),
        0,
        45,
      ),
    });
    [this.cog, this.key] = [cog, key];
    this.value = new dui.TextInput({
      label: slice(labels["label_text"], 0, 45),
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
