import * as theme from "../core/theme.js";
import {
  asText,
  count as lengthOf,
  getLogger,
  getValue,
  hasValue,
  integer,
  isInstance,
  iterable,
  largest,
  range,
  slice,
} from "../runtime/values.js";
import { discord } from "../runtime/discord.js";
import { ui as dui } from "../runtime/discord.js";

/**
 * UI pieces for the registration cog (no cog imports; talks to it via bot.get_cog).
 *
 * The cog must provide: t(guild_id, key, **v), say(interaction, text, error=), can_review(member),
 * submit(interaction, choices), approve_request(interaction, request_id, nation_id),
 * deny_request(interaction, request_id, reason), set_text(interaction, key, value).
 */

export const log = getLogger("tcr.registration.ui");
export const COG_NAME = "Registration";
/** User-facing error shown as-is. */
export class RegError extends Error {}

export function get_cog(interaction) {
  const cog = interaction.client.get_cog(COG_NAME);
  if (cog === null) {
    throw new RegError("Registration is unavailable right now.");
  }
  return cog;
}

/** Run a callback, turning RegError / crashes into a private message. */
export async function guarded(interaction, coro_fn) {
  try {
    await coro_fn();
  } catch (error) {
    if (isInstance(error, RegError)) {
      const e = error;
      await _send_error(interaction, asText(e));
    } else {
      log.exception(error, "Registration UI callback failed");
      await _send_error(
        interaction,
        "Something went wrong. Please try again later.",
      );
    }
  }
}

export async function _send_error(interaction, text) {
  const view = theme.notice_view("Registration", text, {
    accent: theme.CRIMSON,
  });
  try {
    if (hasValue(interaction.response.is_done())) {
      await interaction.followup.send({ view, ephemeral: true });
    } else {
      await interaction.response.send_message({ view, ephemeral: true });
    }
  } catch (error) {
    if (!isInstance(error, discord.HTTPException)) throw error;
  }
}

/** Ephemeral form: one select per ranked choice + submit/cancel. Not persistent. */
export class ApplyView extends dui.LayoutView {
  constructor(cog, user_id, nations, max_choices, labels, page = 0, draft = { picks: {}, note: "" }) {
    super({ timeout: 600 });
    [this.cog, this.user_id, this.labels] = [cog, user_id, labels];
    this.draft = draft;
    this.picks = draft.picks;
    const pages = Math.ceil(nations.length / 25);
    const children = [
      theme.text(`## ${asText(labels["title"])}`),
      theme.text(labels["intro"]),
      theme.separator(),
    ];
    if (pages > 1) {
      const names = Object.keys(this.picks).map((rank) => {
        const nation = nations.find(({ id }) => id === this.picks[rank]);
        return nation ? `${rank}. ${nation.name}` : null;
      }).filter(Boolean);
      children.push(theme.text(`Page ${page + 1} of ${pages}${names.length ? `\n${names.join("\n")}` : ""}`));
    }
    const options = nations.slice(page * 25, (page + 1) * 25).map(
      (n) => ({
          label: slice(n["name"], 0, 100),
          value: asText(n["id"]),
          description: slice(n["slots"] || "", 0, 100) || undefined,
      }),
    );
    for (const rank of range(1, Math.min(max_choices, lengthOf(nations)) + 1)) {
      const sel = new dui.Select({
        placeholder: slice(
          labels["placeholder"].replaceAll("{rank}", () => asText(rank)),
          0,
          150,
        ),
        min_values: 0,
        max_values: 1,
        options: options.map((option) => ({ ...option, default: option.value === String(this.picks[rank]) })),
      });
      const on_pick = async (interaction) => {
        this.picks[rank] = hasValue(sel.values) ? integer(sel.values[0]) : null;
        await interaction.response.defer();
      };
      sel.callback = on_pick;
      children.push(new dui.ActionRow(sel));
    }
    const submit = new dui.Button({
      label: labels["submit"],
      style: discord.ButtonStyle.success,
    });
    const cancel = new dui.Button({
      label: labels["cancel"],
      style: discord.ButtonStyle.secondary,
    });
    submit.callback = this._submit.bind(this);
    cancel.callback = this._cancel.bind(this);
    const note = new dui.Button({ label: "Application note", style: discord.ButtonStyle.secondary });
    note.callback = (interaction) => interaction.response.send_modal(new ApplicationNoteModal(this.draft));
    const actions = [submit, cancel, note];
    const navigation = [["Previous", -1], ["Next", 1]];
    for (const [label, step] of navigation) {
      const destination = page + step;
      if (destination < 0 || destination >= pages) continue;
      const button = new dui.Button({ label, style: discord.ButtonStyle.primary });
      button.callback = async (interaction) => {
        const view = new ApplyView(cog, user_id, nations, max_choices, labels, destination, draft);
        await interaction.response.edit_message({ view });
        this.stop();
      };
      actions.push(button);
    }
    children.push(new dui.ActionRow(...actions));
    this.add_item(theme.container(...children));
  }
  async interaction_check(interaction) {
    return interaction.user.id === this.user_id;
  }
  async _submit(interaction) {
    const run = async () => {
      const gid = interaction.guild_id || 0;
      const ordered = [
        ...range(1, largest(this.picks, { default: 0 }) + 1),
      ].map((r) => getValue(this.picks, r));
      if (!hasValue(ordered) || ordered[0] === null) {
        throw new RegError(await this.cog.t(gid, "need_first_choice_msg"));
      }
      const choices = [...iterable(ordered)].filter((c) => c !== null);
      if (lengthOf(new Set(choices)) !== lengthOf(choices)) {
        throw new RegError(await this.cog.t(gid, "duplicate_msg"));
      }
      await this.cog.submit(interaction, choices, this.draft.note);
      this.stop();
    };
    await guarded(interaction, run);
  }
  async _cancel(interaction) {
    await interaction.response.defer();
    this.stop();
    try {
      await interaction.delete_original_response();
    } catch (error) {
      if (!isInstance(error, discord.HTTPException)) throw error;
    }
  }
}

class ApplicationNoteModal extends dui.Modal {
  constructor(draft) {
    super({ title: "Application note" });
    this.draft = draft;
    this.note = new dui.TextInput({
      label: "Details for the review team", style: discord.TextStyle.paragraph,
      max_length: 1000, required: false, default: draft.note,
    });
    this.add_item(this.note);
  }

  async on_submit(interaction) {
    this.draft.note = this.note.value;
    await interaction.response.send_message("Application note saved. Press Submit on the form when ready.", { ephemeral: true });
  }
}

export class DenyModal extends dui.Modal {
  constructor(cog, request_id, title, label) {
    super({ title: slice(title, 0, 45) });
    [this.cog, this.request_id] = [cog, request_id];
    this.reason = new dui.TextInput({
      label: slice(label, 0, 45),
      style: discord.TextStyle.paragraph,
      max_length: 300,
      required: false,
    });
    this.add_item(this.reason);
  }
  async on_submit(interaction) {
    await guarded(interaction, () =>
      this.cog.deny_request(interaction, this.request_id, this.reason.value),
    );
  }
}

/** Staff edit of one wording key. Leave empty to restore the default. */
export class TextModal extends dui.Modal {
  constructor(cog, key, current) {
    super({ title: slice(`Edit text: ${asText(key)}`, 0, 45) });
    [this.cog, this.key] = [cog, key];
    this.value = new dui.TextInput({
      label: "Text (empty = default)",
      style: discord.TextStyle.paragraph,
      max_length: 1500,
      required: false,
      default: slice(current, 0, 1500),
    });
    this.add_item(this.value);
  }
  async on_submit(interaction) {
    await guarded(interaction, async () => {
      if (!await this.cog.can_review(interaction.user)) throw new RegError(await this.cog.t(interaction.guild_id, "not_staff_msg"));
      await this.cog.set_text(interaction, this.key, this.value.value);
    });
  }
}

/** Approve / Deny on a review message. Persistent: the request id is in the custom_id. */
export class ReviewButton extends dui.DynamicItem {
  static template = new RegExp("^tcr:registration:(?<act>[ad]):(?<id>[0-9]+)$");
  constructor(act, request_id, label = "", emoji = null) {
    const style =
      act === "a" ? discord.ButtonStyle.success : discord.ButtonStyle.danger;
    super(
      new dui.Button({
        label: label || null,
        emoji,
        style,
        custom_id: `tcr:registration:${asText(act)}:${asText(request_id)}`,
      }),
    );
    [this.act, this.request_id] = [act, request_id];
  }
  static async from_custom_id(interaction, item, match) {
    return new this(match["act"], integer(match["id"]));
  }
  async callback(interaction) {
    const run = async () => {
      const cog = get_cog(interaction);
      const gid = interaction.guild_id || 0;
      if (!hasValue(await cog.can_review(interaction.user))) {
        throw new RegError(await cog.t(gid, "not_staff_msg"));
      }
      if (this.act === "a") {
        await cog.approve_request(interaction, this.request_id, null);
      } else {
        await interaction.response.send_modal(
          new DenyModal(
            cog,
            this.request_id,
            await cog.t(gid, "deny_button"),
            await cog.t(gid, "deny_reason_label"),
          ),
        );
      }
    };
    await guarded(interaction, run);
  }
}

/** Add (nation_id None) or edit a nation. Role accepts an id or a <@&mention>. */
export class NationModal extends dui.Modal {
  constructor(cog, nation_id = null, row = null) {
    super({ title: hasValue(row) ? "Edit nation" : "Add nation" });
    [this.cog, this.nation_id] = [cog, nation_id];
    this.f_name = new dui.TextInput({
      label: "Name",
      max_length: 80,
      default: hasValue(row) ? row["name"] : null,
    });
    this.f_tag = new dui.TextInput({
      label: "Tag for nicknames (max 8, empty = auto)",
      max_length: 8,
      required: false,
      default: hasValue(row) ? row["tag"] : null,
    });
    this.f_cap = new dui.TextInput({
      label: "Capacity (0 = unlimited)",
      max_length: 6,
      required: false,
      default: hasValue(row) ? asText(row["capacity"]) : "1",
    });
    this.f_role = new dui.TextInput({
      label: "Role id or mention (empty = none)",
      max_length: 40,
      required: false,
      default:
        hasValue(row) && hasValue(row["role_id"])
          ? asText(row["role_id"])
          : null,
    });
    this.f_enabled = new dui.TextInput({
      label: "Enabled? yes / no",
      max_length: 3,
      required: false,
      default: !hasValue(row) || hasValue(row["enabled"]) ? "yes" : "no",
    });
    for (const f of [
      this.f_name,
      this.f_tag,
      this.f_cap,
      this.f_role,
      this.f_enabled,
    ]) {
      this.add_item(f);
    }
  }
  async on_submit(interaction) {
    await guarded(interaction, async () => {
      if (!await this.cog.can_review(interaction.user)) throw new RegError(await this.cog.t(interaction.guild_id, "not_staff_msg"));
      await this.cog.save_nation(interaction, this.nation_id, {
        name: this.f_name.value,
        tag: this.f_tag.value,
        capacity: this.f_cap.value,
        role: this.f_role.value,
        enabled: this.f_enabled.value,
      });
    });
  }
}
