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

test("staff choose the nation; the bot creates the role, assigns it and renames", async (t) => {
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
      permissions: new PermissionsBitField(PermissionFlagsBits.ManageRoles),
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
  guild.get_member = () => member;

  const ids = cog.db.fetchall("SELECT id FROM registration_nations ORDER BY id LIMIT 3").map((row) => row.id);
  const france = cog.db.fetchone("SELECT * FROM registration_nations WHERE name = 'France'");
  const request = cog.db.execute(
    "INSERT INTO registration_requests (guild_id, user_id, choices, created_at) VALUES (?, ?, ?, 0)",
    [GUILD, PLAYER, JSON.stringify(ids.map(Number))],
  );

  let payload;
  const replies = [];
  const show = (body) => { payload = bot.components.payload(body); };
  const interaction = {
    guild_id: GUILD, guild,
    user: { id: STAFF, member: true, guild: { id: GUILD }, roles: [], guild_permissions: { manage_guild: true } },
    response: { is_done: () => false, send_message: show, edit_message: show, defer: () => {} },
    followup: { send: (body) => replies.push(body) },
  };
  const click = (component, values) => bot.components.route({
    customId: component.custom_id, values,
    isModalSubmit: () => false, isMessageComponent: () => true, isStringSelectMenu: () => !!values,
  }, interaction, bot.dynamicItems);
  const rows = () => payload.components[0].components.filter((item) => item.components);

  await cog.open_assign(interaction, request);
  assert.equal(rows()[0].components[0].options.length, 3);
  assert.equal(cog.db.fetchval("SELECT status FROM registration_requests WHERE id = ?", [request]), "pending");

  // Give a nation the applicant did not ask for.
  const list = rows().slice(1, -1).map((row) => row.components[0])
    .find((select) => select.options.some((option) => option.label === "France"));
  await click(list, [String(france.id)]);
  await click(rows().at(-1).components[0]);

  assert.equal(String(cog.db.fetchval("SELECT nation_id FROM registration_requests WHERE id = ?", [request])), String(france.id));
  assert.deepEqual(created, ["France"]);
  assert.deepEqual(added, ["1000"]);
  assert.equal(nickname, "[France] HC | Grindlol");
  assert.equal(String(cog.db.fetchval("SELECT role_id FROM registration_nations WHERE id = ?", [france.id])), "1000");
});
