import * as theme from "../core/theme.js";
import { escapeMarkdown } from "discord.js";
import {
  asText,
  getLogger,
  hasValue,
  integer,
  isInstance,
  iterable,
  slice,
} from "../runtime/values.js";
import { discord } from "../runtime/discord.js";
import { ui as dui } from "../runtime/discord.js";

/**
 * UI pieces for the registration cog (no cog imports; talks to it via bot.get_cog).
 *
 * The cog must provide: t(guild_id, key, **v), say(interaction, text, error=), can_review(member),
 * submit(interaction, choices), approve_request(interaction, request_id, nation_id), open_assign(interaction, request_id),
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

/** One dropdown per 25 nations (Discord's limit), split alphabetically so no paging is needed. */
export function nationSelects(nations, verb, onPick) {
  const sorted = [...nations].sort((x, y) => x.name.localeCompare(y.name));
  const rows = [];
  for (let start = 0; start < sorted.length; start += 25) {
    const group = sorted.slice(start, start + 25);
    const span = group.length > 1 ? `${group[0].name} – ${group.at(-1).name}` : group[0].name;
    rows.push(selectRow(`${verb}: ${span}`, group.map((n) => ({
      label: slice(n.name, 0, 100),
      value: asText(n.id),
      description: slice(n.slots || "", 0, 100) || undefined,
    })), onPick));
  }
  return rows;
}

function selectRow(placeholder, options, onPick) {
  const select = new dui.Select({ placeholder: slice(placeholder, 0, 150), min_values: 1, max_values: 1, options });
  select.callback = (interaction) => onPick(interaction, integer(select.values[0]));
  return new dui.ActionRow(select);
}

/** Ephemeral form: pick nations one by one, in order of preference. Not persistent. */
export class ApplyView extends dui.LayoutView {
  constructor(cog, user_id, nations, max_choices, labels, draft = { picks: [], note: "" }, notice = "") {
    super({ timeout: 600 });
    Object.assign(this, { cog, user_id, nations, labels, draft });
    this.max = Math.min(max_choices, nations.length);
    const chosen = draft.picks.map((id, i) => `${i + 1}. ${nations.find((n) => n.id === id)?.name ?? "?"}`);
    const children = [
      theme.text(`## ${asText(labels.title)}`),
      theme.text(labels.intro),
      theme.separator(),
      theme.text(`**Your choices (${chosen.length}/${this.max})**\n${chosen.join("\n") || "Nothing picked yet."}`),
    ];
    if (notice) children.push(theme.text(notice));
    children.push(...nationSelects(nations, "Add", async (interaction, id) => {
      let problem = "";
      if (draft.picks.includes(id)) problem = "You already picked that nation.";
      else if (draft.picks.length >= this.max) problem = "Your list is full. Press **Clear choices** to start again.";
      else draft.picks.push(id);
      await this._redraw(interaction, problem);
    }));
    const button = (label, style, callback) => {
      const item = new dui.Button({ label, style });
      item.callback = callback;
      return item;
    };
    children.push(new dui.ActionRow(
      button(labels.submit, discord.ButtonStyle.success, this._submit.bind(this)),
      button("Clear choices", discord.ButtonStyle.secondary, async (interaction) => {
        draft.picks.length = 0;
        await this._redraw(interaction);
      }),
      button("Application note", discord.ButtonStyle.secondary,
        (interaction) => interaction.response.send_modal(new ApplicationNoteModal(draft))),
      button(labels.cancel, discord.ButtonStyle.secondary, this._cancel.bind(this)),
    ));
    this.max_choices = max_choices;
    this.add_item(theme.container(...children));
  }
  async _redraw(interaction, notice = "") {
    const view = new ApplyView(this.cog, this.user_id, this.nations, this.max_choices, this.labels, this.draft, notice);
    await interaction.response.edit_message({ view });
    this.stop();
  }
  async interaction_check(interaction) {
    return interaction.user.id === this.user_id;
  }
  async _submit(interaction) {
    const run = async () => {
      if (!this.draft.picks.length) {
        throw new RegError(await this.cog.t(interaction.guild_id || 0, "need_first_choice_msg"));
      }
      await this.cog.submit(interaction, [...this.draft.picks], this.draft.note, this.draft.panelId);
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

/** Shown to staff after Approve: choose which nation the applicant gets, then confirm. */
export class AssignView extends dui.LayoutView {
  constructor(cog, staff_id, request, ranked, others, unavailable, selected = null) {
    super({ timeout: 600 });
    const request_id = request.id;
    const picked = [...ranked, ...others].find((n) => n.id === selected);
    const redraw = async (interaction, id) => {
      await interaction.response.edit_message({ view: new AssignView(cog, staff_id, request, ranked, others, unavailable, id) });
      this.stop();
    };
    this.staff_id = staff_id;
    const children = [
      theme.text(`## Assign a nation · request #${asText(request_id)}`),
      theme.text(`**Application note**\n${escapeMarkdown(request.application_note || "No note provided.")}`),
    ];
    if (!ranked.length && !others.length) {
      this.add_item(theme.container(...children, theme.text(unavailable)));
      return;
    }
    children.push(theme.text(picked ? `Selected: **${picked.name}**` : "Choose the nation to give, then press Confirm."));
    if (ranked.length) {
      children.push(selectRow("Applicant's choices", ranked.map((n) => ({
        label: slice(n.name, 0, 100), value: asText(n.id), description: `Choice #${n.rank}`,
      })), redraw));
    }
    if (others.length) children.push(...nationSelects(others, "Other", redraw));
    const confirm = new dui.Button({ label: "Confirm approval", style: discord.ButtonStyle.success });
    confirm.callback = (interaction) => guarded(interaction, async () => {
      if (!picked) throw new RegError("Pick a nation first.");
      await cog.approve_request(interaction, request_id, picked.id);
      this.stop();
    });
    children.push(new dui.ActionRow(confirm));
    this.add_item(theme.container(...children));
  }
  async interaction_check(interaction) {
    return interaction.user.id === this.staff_id;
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
        await cog.open_assign(interaction, this.request_id);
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
