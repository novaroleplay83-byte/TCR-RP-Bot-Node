import assert from "node:assert/strict";
import test from "node:test";
import { ComponentType, MessageFlags } from "discord.js";
import { RPBot } from "../bot.js";
import { NEUTRAL_ADMIN_ROLE_ID } from "../core/perms.js";

const gid = 123456789012345678n;
const staffId = "234567890123456789";
const playerId = "345678901234567890";
const channelId = "456789012345678901";

async function fixture(t) {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const edits = [];
  const channel = { id: channelId, messages: { edit: async (id, payload) => {
    edits.push(payload);
    return { id };
  } } };
  const guild = { id: String(gid), ownerId: staffId, channels: { cache: new Map([[channelId, channel]]) } };
  let reply, modal;
  const dispatch = (fields, id = staffId, staff = id === staffId) => bot.handleInteraction({
    guild, guildId: guild.id, user: { id, username: "Member" },
    member: { roles: staff ? [NEUTRAL_ADMIN_ROLE_ID] : [], permissions: "0" },
    isAutocomplete: () => false, isChatInputCommand: () => false,
    isModalSubmit: () => Boolean(fields.fields), isMessageComponent: () => !fields.fields,
    isStringSelectMenu: () => Boolean(fields.values),
    reply: (data) => { reply = data; }, update: (data) => { reply = data; },
    deferReply() { this.deferred = true; },
    editReply: (data) => { reply = data; }, showModal: (data) => { modal = data; },
    ...fields,
  });
  const flatten = (items) => items.flatMap((item) => [item, ...flatten(item.components ?? [])]);
  const components = () => flatten(reply.components ?? []);
  const select = () => components().find(({ type }) => type === ComponentType.StringSelect);
  const choose = (label, id) => {
    const menu = select();
    const option = menu.options.find((item) => item.label === label);
    assert.ok(option, `Missing option ${label}`);
    return dispatch({ customId: menu.custom_id, values: [option.value] }, id);
  };
  const submit = (values, staff = true) => {
    const fields = modal.components.map((row) => row.component ?? row.components[0]);
    return dispatch({ customId: modal.custom_id, fields: {
      getTextInputValue: (key) => {
        const field = fields.find((item) => item.custom_id === key);
        return values[field.label] ?? values[key] ?? field.value ?? "";
      },
      getStringSelectValues: (key) => [values[key] ?? []].flat(),
      getSelectedUsers: () => ({ first: () => ({ id: playerId, username: "Player" }) }),
      getSelectedMembers: () => new Map(),
    } }, staffId, staff);
  };
  return {
    bot, store: bot.panels.store, edits, select, choose, submit,
    action: (name, id = staffId) => dispatch({ customId: `tcr:${id === staffId ? "admin" : "player"}:${gid}:${id}:${name}` }, id),
    click: (label) => dispatch({ customId: components().find((item) => item.label === label).custom_id }),
    text: () => reply.content ?? components().map((item) => item.content ?? "").join("\n"),
    get modal() { return modal; }, get reply() { return reply; },
  };
}

test("Settings opens by panel name, updates the posted name and banner, and respects custom page titles", async (t) => {
  const app = await fixture(t);
  const panelId = await app.store.create_panel(gid, "winter", "Winter campaign");
  await app.store.create_panel(gid, "other", "Other campaign");
  await app.store.create_panel(gid + 1n, "foreign", "Foreign campaign");
  app.bot.db.execute("INSERT INTO panel_messages (guild_id, panel_id, channel_id, message_id) VALUES (?, ?, ?, ?)",
    [gid, panelId, BigInt(channelId), 567890123456789012n]);
  await app.action("panels:settings");
  assert.ok(app.reply.flags & MessageFlags.Ephemeral);
  assert.deepEqual(app.select().options.map(({ label }) => label), ["Other campaign", "Winter campaign"]);
  await app.choose("Winter campaign");
  assert.match(app.modal.title, /Panel settings/);
  const banner = "https://example.org/banner.png";
  await app.submit({ "Panel name": "Spring campaign", "Banner image URL (clear to remove)": banner,
    "Accent color (hex)": "#00AABB", "Footer text": "Spring footer" });
  assert.match(app.text(), /settings saved.*Updated 1 of 1/);
  const card = app.edits.at(-1).components[0];
  assert.equal(card.accent_color, 0x00aabb);
  assert.equal(card.components[0].items[0].media.url, banner);
  assert.equal(card.components[1].content, "## Spring campaign");
  assert.match(card.components.at(-1).content, /Spring footer/);
  assert.equal((await app.store.get_panel(gid, "other")).title, "Other campaign");
  await app.store.update_page(gid, "winter", "home", { title: "Welcome, players" });
  await app.action("panels:settings");
  await app.choose("Spring campaign");
  await app.submit({ "Panel name": "Summer campaign", "Banner image URL (clear to remove)": "" });
  assert.match(app.edits.at(-1).components[0].components[0].content, /Summer campaign[\s\S]*Welcome, players/);
  assert.equal((await app.store.get_panel(gid, "winter")).banner_url, null);
  await app.action("panels:settings");
  await app.choose("Summer campaign");
  await app.submit({ "Panel name": "Unauthorized" }, false);
  assert.match(app.text(), /admins and Neutral Admins only/);
  assert.equal((await app.store.get_panel(gid, "winter")).title, "Summer campaign");
});

test("button editing, visibility and deletion use names, including hidden buttons and paginated pages", async (t) => {
  const app = await fixture(t);
  await app.store.create_panel(gid, "winter", "Winter");
  for (let i = 1; i <= 25; i++) await app.store.add_page(gid, "winter", `p${i}`, { title: `Page ${i}` });
  const id = await app.store.add_button(gid, "winter", "p25", { label: "Return", action: "page", target: "home" });
  const pick = async (action, label) => {
    await app.action(`panels:button_${action}`);
    assert.equal(app.select().options.length, 25);
    await app.click("Next");
    await app.choose("Page 25");
    await app.choose(label);
  };
  await pick("edit", "Return");
  assert.equal(app.modal.title, "Edit button");
  await app.submit({ Label: "Back home" });
  const edited = await app.store.get_button(id);
  assert.equal(edited.label, "Back home");
  assert.equal(edited.target, "home");
  await pick("set", "Back home");
  assert.deepEqual(app.modal.components.map(({ component }) => component.custom_id), ["visible", "ephemeral", "position"]);
  await app.submit({ visible: "false", position: "2" });
  assert.match(app.text(), /Winter → Page 25 → Back home/);
  assert.doesNotMatch(app.text(), /Button id/i);
  await app.click("Run action");
  assert.equal((await app.store.get_button(id)).visible, 0);
  await pick("delete", "Back home");
  assert.match(app.text(), /Winter → Page 25 → Back home/);
  assert.ok(await app.store.get_button(id));
  await app.click("Run action");
  assert.equal(await app.store.get_button(id), null);
});

test("Progress lets staff choose a track and shows personal totals separately from the Board", async (t) => {
  const app = await fixture(t);
  await app.action("progress:track_add");
  assert.equal(app.modal.title, "Add track");
  const flags = app.modal.components.at(-1).component;
  assert.deepEqual(flags.options.filter((entry) => entry.default).map((entry) => entry.value), ["public"]);
  await app.submit({ key: "Articles", name: "Articles", goal: "5", flags: ["public", "auto_join"] });
  const track = await app.bot.get_cog("Progress").track(gid, "articles");
  assert.deepEqual([track.public, track.surprise, track.auto_join], [1, 0, 1]);
  await app.action("progress:track_edit");
  await app.choose("Articles");
  assert.equal(app.modal.components[0].component.value, "Articles");
  assert.equal(app.modal.components[1].component.value, "5");
  for (const [key, name, goal, surprise, publicTrack] of [
    ["secret", "Surprise", 97, 1, 1], ["private", "Unlisted", 22, 0, 0],
  ]) {
    app.bot.db.execute("INSERT INTO progress_tracks (guild_id, key, name, goal, surprise, public) VALUES (?, ?, ?, ?, ?, ?)",
      [gid, key, name, goal, surprise, publicTrack]);
  }
  await app.action("progress:add");
  await app.choose("Articles");
  await app.submit({ amount: "3" });
  await app.click("Run action");
  await app.action("progress:view", playerId);
  assert.deepEqual(app.select().options.map(({ label }) => label), ["Articles", "Surprise"]);
  assert.doesNotMatch(JSON.stringify(app.select().options), /97/);
  await app.choose("Articles", playerId);
  assert.match(app.text(), /3 ?\/ ?5/);
  await app.action("progress:board", playerId);
  assert.match(app.text(), /Articles.*Goal 5.*0 players/);
  assert.doesNotMatch(app.text(), /97|Unlisted|3 ?\/ ?5/);
  await app.action("progress:set");
  await app.choose("Articles");
  await app.submit({ amount: "5" });
  await app.click("Run action");
  await app.action("progress:board", playerId);
  assert.match(app.text(), /Articles.*1 player reached it/);
});
