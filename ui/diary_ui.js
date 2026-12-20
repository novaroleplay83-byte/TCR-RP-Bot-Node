import { discord, ui } from "../runtime/discord.js";
import { guarded } from "./profiles_ui.js";
import { sessionButton, sessionView } from "./session_ui.js";

export class DiaryModal extends ui.Modal {
  constructor(cog, current = null) {
    super({ title: current ? "Edit diary" : "New diary" });
    this.title_input = new ui.TextInput({
      label: "Name (e.g. Tech/Research, Buffs/Bonuses)",
      max_length: 60,
      default: current?.title ?? null,
    });
    this.entry = new ui.TextInput({
      label: "Text",
      style: discord.TextStyle.paragraph,
      max_length: 3000,
      default: current?.entry ?? null,
    });
    this.secret = new ui.TextInput({
      label: "Private? yes / no",
      max_length: 3,
      required: false,
      default: current?.hidden ? "yes" : "no",
    });
    for (const item of [this.title_input, this.entry, this.secret]) this.add_item(item);
    this.on_submit = (interaction) => guarded(interaction, () => {
      const hidden = ["yes", "y"].includes(this.secret.value.trim().toLowerCase());
      const args = [this.entry.value, hidden, this.title_input.value];
      return current ? cog.update_diary(interaction, current.id, ...args) : cog.add_diary(interaction, ...args);
    });
  }
}

/** Private browser: pick a diary to read it. Only its owner gets New and Edit. */
export function diaryList(cog, entries, ownerId, viewerId, heading, empty, index = 0) {
  const own = String(ownerId) === String(viewerId);
  const perPage = 25;
  const pages = Math.ceil(entries.length / perPage);
  const rows = [];
  if (entries.length) {
    const select = new ui.Select({
      placeholder: "Open a diary",
      min_values: 1,
      max_values: 1,
      options: entries.slice(index * perPage, (index + 1) * perPage).map((e) => new discord.SelectOption({
        label: e.title.slice(0, 100),
        value: String(e.id),
        description: e.hidden ? "Private" : "Public",
      })),
    });
    select.callback = (click, [value]) => guarded(click, () => cog.open_diary(click, ownerId, value));
    rows.push([select]);
  }
  const actions = [];
  const goTo = (requested) => async (click) => {
    const current = await cog.diary_for(click.guild_id, ownerId, click.user);
    const page = Math.min(requested, Math.max(0, Math.ceil(current.length / perPage) - 1));
    await click.response.edit_message({ view: diaryList(cog, current, ownerId, viewerId, heading, empty, page) });
  };
  if (index > 0) actions.push(sessionButton("Previous", goTo(index - 1)));
  if (index + 1 < pages) actions.push(sessionButton("Next", goTo(index + 1)));
  if (own) actions.push(sessionButton("New diary", (click) => click.response.send_modal(new DiaryModal(cog))));
  if (actions.length) rows.push(actions);
  return sessionView(heading, entries.length ? "Choose a diary below." : empty, { rows, owner: viewerId });
}

export function diaryPage(cog, entry, viewerId) {
  const rows = entry.user_id === viewerId || String(entry.user_id) === String(viewerId)
    ? [[sessionButton("Edit", (click) => click.response.send_modal(new DiaryModal(cog, entry)))]]
    : [];
  const stamp = Math.floor(entry.updated_at ?? entry.created_at);
  return sessionView(
    entry.title,
    `${entry.entry}\n\n-# ${entry.hidden ? "Private" : "Public"} · Updated <t:${stamp}:f>`,
    { rows, owner: viewerId },
  );
}
