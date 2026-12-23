import assert from "node:assert/strict";
import test from "node:test";
import { Collection, PermissionsBitField, PermissionFlagsBits } from "discord.js";
import { RPBot } from "../bot.js";
import { nationNickname } from "../cogs/registration.js";
import { Components, guild as wrapGuild, member as wrapMember } from "../runtime/discord.js";

const GUILD = 123456789032145678n;
const STAFF = 223456789032145678n;
const PLAYER = 323456789032145678n;

test("nickname keeps the player's name and falls back to the tag when too long", () => {
  const legacy = { prefix_format: "[{tag}] {name}" };
  assert.equal(nationNickname(legacy, { name: "France", tag: "FRA" }, "Grindlol"), "[France] Grindlol");
  assert.equal(nationNickname(legacy, { name: "United Kingdom", tag: "GBR" }, "A rather long player name"), "[GBR] A rather long player name");
});

test("a player applies, staff pick a ranked nation from the pending queue, and approval adds the prefix", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const cog = bot.get_cog("Registration");
  cog.initializeRoster(GUILD);

  const makeRole = (id, name, position) => ({
    id: String(id), name, position, managed: false,
    permissions: new PermissionsBitField(), toString: () => name,
  });
  const top = makeRole(900n, "Bot", 50);
  const everyone = makeRole(GUILD, "@everyone", 0);
  const roles = new Collection([[top.id, top]]);
  const created = [];
  const raw = {
    id: String(GUILD), ownerId: "1", name: "RP",
    roles: {
      cache: roles,
      create: async ({ name, permissions }) => {
        assert.deepEqual(permissions, []);
        const role = makeRole(1000n + BigInt(created.length), name, 1);
        created.push(name);
        roles.set(role.id, role);
        return role;
      },
    },
  };
  raw.members = {
    me: {
      id: "900", user: { username: "bot" }, roles: { highest: top },
      permissions: new PermissionsBitField([PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageNicknames]),
    },
  };
  const added = [];
  let nickname = null;
  const player = {
    id: String(PLAYER), guild: raw, user: { username: "grind" },
    get nickname() { return nickname; },
    get displayName() { return nickname ?? "HC | Grindlol"; },
    roles: { highest: everyone, cache: new Collection(), add: async (id) => added.push(id) },
    setNickname: async (value) => { nickname = value; },
  };
  const components = new Components();
  const guild = wrapGuild(raw, components);
  const member = wrapMember(player, components);
  guild.get_member = (id) => id === PLAYER ? member : null;
  const notices = [];
  t.mock.method(cog, "_dm", async (id, text) => notices.push({ id, text }));

  let payload;
  const replies = [];
  const show = (body) => { payload = bot.components.payload(body); };
  const staffInteraction = {
    guild_id: GUILD, guild,
    user: { id: STAFF, member: true, guild: { id: GUILD }, roles: [], guild_permissions: { manage_guild: true } },
    response: { is_done: () => false, send_message: show, edit_message: show, defer: () => {} },
    followup: { send: (body) => replies.push(body) },
  };
  const playerInteraction = { ...staffInteraction, user: member };
  const click = (component, values, interaction = staffInteraction) => bot.components.route({
    customId: component.custom_id, values,
    isModalSubmit: () => false, isMessageComponent: () => true, isStringSelectMenu: () => !!values,
  }, interaction, bot.dynamicItems);
  const rows = () => payload.components[0].components.filter((item) => item.components);
  const choose = (name, interaction) => {
    const select = rows().flatMap(({ components }) => components).find((part) => part.options?.some(({ label }) => label === name));
    const option = select.options.find(({ label }) => label === name);
    return click(select, [option.value], interaction);
  };
  const button = (label) => rows().flatMap(({ components }) => components).find((part) => part.label === label);

  await cog.open_apply(playerInteraction);
  await choose("Canada", playerInteraction);
  let noteModal;
  const rawNoteButton = { user: player.user, showModal: (modal) => { noteModal = modal; } };
  rawNoteButton.user.id = String(PLAYER);
  const noteButton = { ...playerInteraction, response: bot.components.adapt(rawNoteButton, bot).response };
  await click(button("Application note"), undefined, noteButton);
  const note = "I can play on weekends.";
  await bot.components.route({
    customId: noteModal.custom_id,
    user: rawNoteButton.user,
    isModalSubmit: () => true,
    fields: { getTextInputValue: () => note },
  }, { response: { send_message: () => {} } }, bot.dynamicItems);
  await choose("France", playerInteraction);
  await click(button("Submit"), undefined, playerInteraction);
  const request = cog.db.fetchval("SELECT id FROM registration_requests WHERE guild_id = ? AND user_id = ?", [GUILD, PLAYER]);
  assert.ok(request);
  assert.equal(cog.db.fetchval("SELECT application_note FROM registration_requests WHERE id = ?", [request]), note);
  assert.equal(nickname, null);
  for (let i = 1n; i <= 25n; i++) {
    cog.db.execute("INSERT INTO registration_requests (guild_id, user_id, created_at) VALUES (?, ?, 0)", [GUILD, PLAYER + i]);
  }
  cog.db.execute("INSERT INTO registration_requests (guild_id, user_id, created_at) VALUES (?, ?, 0)", [GUILD + 1n, PLAYER]);

  await cog.approve(staffInteraction);
  const queue = () => rows()[0].components[0];
  assert.equal(queue().options.length, 25);
  await click(button("Next"));
  assert.equal(queue().options.length, 1);
  await click(button("Previous"));
  assert.equal(queue().options[0].description, "Canada, France");
  assert.equal(queue().options[0].label, `#${request} · HC | Grindlol`);
  const refresh = button("Refresh");
  assert.equal(await click(queue(), [String(request)], playerInteraction), false);
  await click(queue(), [String(request)]);
  const readNote = () => payload.components[0].components.find(({ content }) => content?.includes("Application note")).content;
  assert.ok(readNote().includes(note));
  assert.deepEqual(queue().options.map(({ label, description }) => [label, description]), [
    ["Canada", "Choice #1"], ["France", "Choice #2"],
  ]);
  assert.equal(cog.db.fetchval("SELECT status FROM registration_requests WHERE id = ?", [request]), "pending");
  await choose("France");
  assert.ok(readNote().includes(note));
  cog.db.execute("INSERT INTO profiles_settings (guild_id, auto_fill) VALUES (?, 0)", [GUILD]);
  await click(button("Confirm approval"));

  const france = cog.db.fetchone("SELECT * FROM registration_nations WHERE name = 'France'");
  assert.equal(String(cog.db.fetchval("SELECT nation_id FROM registration_requests WHERE id = ?", [request])), String(france.id));
  assert.deepEqual(created, ["France"]);
  assert.deepEqual(added, ["1000"]);
  assert.equal(nickname, "[France] HC | Grindlol");
  assert.equal(notices[0].id, PLAYER);
  assert.match(notices[0].text, /accepted into \*\*France\*\*[\s\S]*Profiles.*Bio/);
  const facts = await bot.get_cog("Profiles").facts_for(GUILD, PLAYER, member);
  assert.equal(facts.find(({ key }) => key === "nation").value, "France");
  assert.equal(String(cog.db.fetchval("SELECT role_id FROM registration_nations WHERE id = ?", [france.id])), "1000");
  await click(refresh);
  assert.equal(queue().options.length, 25);
  assert.ok(!queue().options.some(({ value }) => value === String(request)));
});
