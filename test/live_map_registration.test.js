import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { ChannelType, Collection, ComponentType, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { RPBot } from "../bot.js";
import { is_staff, NEUTRAL_ADMIN_ROLE_ID, neutralReviewMention } from "../core/perms.js";
import { Database } from "../core/db.js";
import { MIGRATIONS as registrationMigrations } from "../cogs/registration.js";

const GUILD = 123456789032145678n;
const APPLICANT = 223456789032145678n;
const SECOND = APPLICANT + 1n;
const REVIEWER = APPLICANT + 2n;
const OUTSIDER = APPLICANT + 3n;
const BOT = "323456789032145678";

function actor(id, guild, { roles = [], manageGuild = false } = {}) {
  return {
    member: true, id, guild, display_name: "Player " + id, mention: "<@" + id + ">",
    roles: roles.map((role) => ({ id: role })),
    guild_permissions: { administrator: false, manage_guild: manageGuild },
  };
}

function interaction(bot, user, guild) {
  const replies = [];
  let acknowledged = false;
  const respond = (payload) => { replies.push(payload); acknowledged = true; };
  return {
    replies, guild_id: GUILD, guild, user, client: bot,
    response: {
      is_done: () => acknowledged, defer: () => { acknowledged = true; },
      send_message: respond, edit_message: respond,
    },
    followup: { send: respond },
  };
}

function mockDiscord(t, bot, channels = new Collection()) {
  bot.user = { id: BOT };
  const created = [];
  const staffRole = { id: NEUTRAL_ADMIN_ROLE_ID, name: "RP Neutral Admin" };
  const rawGuild = {
    available: true, id: String(GUILD), ownerId: String(REVIEWER), name: "Celestial",
    roles: { cache: new Collection([[staffRole.id, staffRole]]) },
    members: { cache: new Collection() },
  };
  const wrappedGuild = {
    id: GUILD, name: rawGuild.name,
    get_role: (id) => rawGuild.roles.cache.get(String(id)) ?? null,
    get_member: () => null,
  };
  for (const id of [APPLICANT, SECOND, REVIEWER, OUTSIDER]) {
    rawGuild.members.cache.set(String(id), {
      id: String(id), guild: rawGuild, user: { bot: false, username: "Player", toString: () => "<@" + id + ">" },
      roles: { cache: new Collection(id === REVIEWER ? [[staffRole.id, staffRole]] : []) },
      permissions: new PermissionsBitField(),
    });
  }
  rawGuild.members.fetch = async (id) => typeof id === "string" ? rawGuild.members.cache.get(id) : rawGuild.members.cache;

  let next = 900100000000000000n + BigInt(channels.size * 10000);
  function createChannel({ name, type, parentId, invitable, permissionOverwrites }) {
    const id = String(++next);
    const stored = new Collection();
    const deliveries = [];
    const invited = new Set();
    const channel = {
      id, name, type, parentId, invitable, ownerId: BOT, guildId: String(GUILD),
      permissionOverwrites: { cache: new Collection(permissionOverwrites?.map(({ id, type, allow, deny }) => [id, {
        id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny),
      }])) },
      archived: false, locked: false, deliveries, invited,
      permissionsFor: () => ({ has: () => true }),
      members: { add: async (id) => invited.add(id), remove: async (id) => invited.delete(id) },
      messages: {
        edit: (id, payload) => stored.get(id).edit(payload),
        fetch: async (id) => typeof id === "string" ? stored.get(id) : stored,
      },
      send: async (payload) => {
        deliveries.push(payload);
        const message = { id: String(++next), author: { id: BOT } };
        message.edit = async (payload) => {
          Object.assign(message, payload, { embeds: (payload.embeds ?? []).map((embed) => embed.toJSON()), content: payload.content ?? "" });
          return message;
        };
        await message.edit(payload);
        stored.set(message.id, message);
        return message;
      },
      edit: async (changes) => { Object.assign(channel, changes); return channel; },
      setArchived: async (value) => { channel.archived = value; },
      threads: {
        fetchActive: async () => ({ threads: channels.filter((child) => child.parentId === id && !child.archived) }),
        fetchArchived: async () => ({ threads: channels.filter((child) => child.parentId === id && child.archived) }),
        create: async (options) => createChannel({ ...options, parentId: id }),
      },
    };
    channels.set(id, channel);
    created.push(channel);
    return channel;
  }

  rawGuild.channels = {
    fetch: async (id) => id ? channels.get(id) : channels.filter((channel) => channel.type === ChannelType.GuildText),
    create: async (options) => createChannel(options),
  };
  bot.guilds.cache.set(rawGuild.id, rawGuild);
  const dms = [];
  t.mock.method(bot, "get_user", (id) => ({ send: async (message) => dms.push({ id, message }) }));
  return { channels, created, rawGuild, wrappedGuild, dms };
}

test("role IDs authorize channel and thread interactions without a role-name fallback", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const guild = { id: GUILD };
  const user = { id: String(REVIEWER), username: "Reviewer" };
  const raw = { guildId: String(GUILD), channelId: String(SECOND), user, member: { roles: [NEUTRAL_ADMIN_ROLE_ID], permissions: "0" } };
  const click = bot.components.adapt(raw, bot);
  assert.equal(await is_staff(bot.db, click.user), true);
  assert.equal(await is_staff(bot.db, actor(REVIEWER, guild, { manageGuild: true })), true);
  const impostor = actor(REVIEWER, guild, { roles: [SECOND] });
  impostor.roles[0].name = "RP Neutral Admin";
  assert.equal(await is_staff(bot.db, impostor), false);
  assert.equal(await is_staff(bot.db, { ...click.user, roles: [] }), false);
  assert.deepEqual(await neutralReviewMention(bot.db, GUILD), {
    mention: "<@&" + NEUTRAL_ADMIN_ROLE_ID + ">",
    allowedMentions: { parse: [], roles: [NEUTRAL_ADMIN_ROLE_ID], repliedUser: false },
  });
});

test("applications seed and paginate eligible nations, deliver privately, serialize competing decisions and survive restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "celestial-registration-"));
  const path = join(dir, "rp.db");
  const bot = new RPBot(path);
  await bot.load();
  let reopened;
  t.after(async () => {
    if (reopened) await reopened.close();
    else await bot.close();
    await rm(dir, { recursive: true, force: true });
  });
  const discord = mockDiscord(t, bot);
  const guild = discord.wrappedGuild;
  const registration = bot.get_cog("Registration");
  const staff = actor(REVIEWER, guild, { roles: [NEUTRAL_ADMIN_ROLE_ID] });
  const applicant = actor(APPLICANT, guild);
  const second = actor(SECOND, guild);
  const apply = interaction(bot, applicant, guild);
  await bot.events.publish("registration_apply", GUILD, { interaction: apply });
  const firstPage = bot.components.payload(apply.replies.at(-1));
  const rows = firstPage.components[0].components.filter(({ type }) => type === ComponentType.ActionRow);
  // All 64 nations fit on one screen: 25 + 25 + 14, with no page buttons.
  assert.deepEqual(rows.slice(0, -1).map((row) => row.components[0].options.length), [25, 25, 14]);
  assert.ok(!rows.at(-1).components.some(({ label }) => label === "Next"));
  assert.equal(bot.db.fetchval("SELECT COUNT(*) FROM registration_nations WHERE guild_id = ?", [GUILD]), 64);
  const usa = bot.db.fetchval("SELECT id FROM registration_nations WHERE name = 'United States' AND guild_id = ?", [GUILD]);
  await Promise.all([
    registration.submit(interaction(bot, applicant, guild), [usa], "I will play the US."),
    registration.submit(interaction(bot, second, guild), [usa]),
  ]);
  const parent = discord.created.find(({ name }) => name === "applications");
  const threads = discord.created.filter(({ type }) => type === ChannelType.PrivateThread);
  assert.equal(discord.created.filter(({ name }) => name === "applications").length, 1);
  assert.ok(parent.permissionOverwrites.cache.get(String(GUILD)).deny.has(PermissionFlagsBits.ManageThreads));
  assert.equal(threads.length, 2);
  assert.equal(threads[0].invitable, false);
  assert.deepEqual([...threads[0].invited], [String(APPLICANT), String(REVIEWER)]);
  assert.ok(!threads[0].invited.has(String(OUTSIDER)));
  assert.deepEqual(parent.deliveries[0].allowedMentions.roles, [NEUTRAL_ADMIN_ROLE_ID]);
  assert.doesNotMatch(parent.deliveries[0].content, /I will play|223456789032145678/);
  const original = (await threads[0].messages.fetch()).first();
  assert.ok(original.embeds[0].fields.some(({ value }) => value.includes("I will play")));
  assert.deepEqual(original.components[0].components.map(({ custom_id }) => custom_id), ["tcr:registration:a:1", "tcr:registration:d:1"]);
  bot.db.execute("UPDATE registration_requests SET review_channel_id = NULL, review_message_id = NULL, alert_message_id = NULL, review_sync = 1 WHERE id = 1");
  await registration.reviews.sync(GUILD, 1);
  assert.equal(threads[0].deliveries.length, 1);
  assert.equal(parent.deliveries.length, 2);
  assert.equal(discord.created.filter(({ type }) => type === ChannelType.PrivateThread).length, 2);
  await assert.rejects(registration.approve_request(interaction(bot, applicant, guild), 1, usa), /Only staff/);
  await assert.rejects(registration.deny_request(interaction(bot, applicant, guild), 1, ""), /Only staff/);
  const decision = await Promise.allSettled([1, 2].map((id) => registration.approve_request(interaction(bot, staff, guild), id, usa)));
  assert.deepEqual(decision.map(({ status }) => status), ["fulfilled", "rejected"]);
  assert.equal(bot.db.fetchval("SELECT COUNT(*) FROM registration_requests WHERE status = 'approved'"), 1);
  assert.equal(threads[0].archived && threads[0].locked, true);
  assert.equal(original.components.length, 0);
  assert.match(original.embeds[0].fields.at(-1).value, /Approved/);
  assert.deepEqual(threads[0].deliveries.at(-1).allowedMentions.users, [String(APPLICANT)]);
  await registration.reset_user(interaction(bot, staff, guild), applicant);
  assert.equal(registration.nationUsage(GUILD, usa).used, 0);
  const persistedRevision = bot.get_cog("LiveMap").latest(GUILD).id;
  await bot.close();

  reopened = new RPBot(path);
  await reopened.load();
  const restored = mockDiscord(t, reopened, discord.channels);
  const freshGuild = restored.wrappedGuild;
  const reject = "tcr:registration:d:2";
  const freshClick = interaction(reopened, actor(REVIEWER, freshGuild, { roles: [NEUTRAL_ADMIN_ROLE_ID] }), freshGuild);
  let modal;
  freshClick.response.send_modal = (value) => { modal = value; };
  await reopened.components.route({
    customId: reject, isModalSubmit: () => false, isMessageComponent: () => true, isStringSelectMenu: () => false,
  }, freshClick, reopened.dynamicItems);
  modal.reason.value = "Round closed.";
  await modal.on_submit(freshClick);
  assert.equal(reopened.db.fetchval("SELECT status FROM registration_requests WHERE id = 2"), "denied");
  assert.equal(reopened.db.fetchval("SELECT COUNT(*) FROM registration_nations WHERE guild_id = ?", [GUILD]), 64);
  assert.equal(threads[1].archived && threads[1].locked, true);
  assert.equal(reopened.get_cog("LiveMap").latest(GUILD).id, persistedRevision);
  await reopened.get_cog("LiveMap").publishCommand(interaction(reopened, freshClick.user, freshGuild));
  const former = restored.rawGuild.members.cache.get(String(REVIEWER));
  former.roles.cache.delete(NEUTRAL_ADMIN_ROLE_ID);
  await reopened.get_cog("Registration").reviews.reviewAccess(former);
  assert.ok(threads.every((thread) => thread.archived && thread.locked && !thread.invited.has(String(REVIEWER))));
  assert.equal(restored.created.length, 0);
});

test("RP logs reuse staff channels, recreate deleted destinations, and withhold entries from public channels", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const { channels, created, rawGuild } = mockDiscord(t, bot);
  const publish = () => bot.events.publish("registration_cancelled", GUILD, { request_id: 1, user_id: APPLICANT });
  await Promise.all([publish(), publish()]);
  await Promise.all(bot.logs.pending);
  const existing = created[0];
  assert.equal(created.length, 1);
  assert.equal(existing.name, "registration-logs");
  assert.equal(existing.deliveries.length, 2);
  assert.match(existing.deliveries[0].content, /Application #1.*cancelled/);
  assert.deepEqual(existing.deliveries[0].allowedMentions.parse, []);

  channels.delete(existing.id);
  await publish();
  await Promise.all(bot.logs.pending);
  assert.equal(created.length, 2);
  assert.equal(created[1].deliveries.length, 1);
  assert.notEqual(created[1].id, existing.id);

  const publicChannel = await rawGuild.channels.create({ name: "trade-logs", type: ChannelType.GuildText });
  const warn = t.mock.method(console, "warn", () => {});
  await bot.events.publish("trade_proposed", GUILD, { offer_id: 1, proposer_id: APPLICANT, recipient_id: SECOND });
  await Promise.all(bot.logs.pending);
  assert.equal(publicChannel.deliveries.length, 0);
  assert.equal(created.length, 3);
  assert.match(warn.mock.calls[0].arguments.at(-1), /restrict View Channel/);
});

test("registration migration and CSV replacement preserve old approval IDs and configured usage", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "celestial-migrate-"));
  const path = join(dir, "prior.db");
  const old = new Database(path);
  old.connect();
  old.register_migrations("registration", registrationMigrations.slice(0, 1));
  old.migrate();
  const id = old.execute("INSERT INTO registration_nations (guild_id, name, tag, capacity) VALUES (?, 'Old Nation', 'OLD', 1)", [GUILD]);
  old.execute("INSERT INTO registration_requests (guild_id, user_id, nation_id, status, created_at) VALUES (?, ?, ?, 'approved', 1)", [GUILD, APPLICANT, id]);
  old.close();

  const bot = new RPBot(path);
  await bot.load();
  t.after(async () => {
    await bot.close();
    await rm(dir, { recursive: true, force: true });
  });
  const registration = bot.get_cog("Registration");
  const guild = { id: GUILD, get_role: () => null };
  const staff = actor(REVIEWER, guild, { manageGuild: true });
  registration.initializeRoster(GUILD);
  assert.equal((await registration.nations(GUILD)).length, 1);
  await registration.nations_upload(interaction(bot, staff, guild), {
    filename: "roster.csv", size: 40, read: async () => Buffer.from("Old Nation,OLD,1\nNew Nation,NEW,1"),
  }, { value: "replace" });
  assert.equal(registration.nationUsage(GUILD, id).used, 1);
  assert.equal((await registration.find_nation(GUILD, "Old Nation")).id, id);
  assert.equal(bot.db.fetchval("SELECT COUNT(*) FROM registration_requests"), 1);
  assert.equal(bot.db.fetchval("SELECT version FROM schema_migrations WHERE namespace = 'registration'"), 2);
});

test("live map records public approval and manual changes in revisions and reuses one post", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const discord = mockDiscord(t, bot);
  const guild = discord.wrappedGuild;
  const staff = actor(REVIEWER, guild, { roles: [NEUTRAL_ADMIN_ROLE_ID] });
  const player = actor(APPLICANT, guild);
  const map = bot.get_cog("LiveMap");
  const usa = bot.db.execute("INSERT INTO registration_nations (guild_id,name,tag,capacity) VALUES (?,'United States','USA',1)", [GUILD]);
  const canada = bot.db.execute("INSERT INTO registration_nations (guild_id,name,tag,capacity) VALUES (?,'Canada','CAN',1)", [GUILD]);
  bot.db.execute("INSERT INTO registration_requests (guild_id,user_id,status,nation_id,created_at) VALUES (?,?,'approved',?,1)", [GUILD, APPLICANT, usa]);
  bot.db.execute("INSERT INTO registration_requests (guild_id,user_id,status,nation_id,created_at) VALUES (?,?,'approved',?,1)", [GUILD, SECOND, canada]);
  await map.recover(true);
  const start = map.latest(GUILD);
  assert.equal(JSON.parse(start.state).territories.USA.owner, usa);
  await assert.rejects(map.publishCommand(interaction(bot, player, guild)), /Only staff/);
  await Promise.all([
    map.setTerritory(interaction(bot, staff, guild), "CAN", "occupied", "Canada", "United States", "Verified match report"),
    map.setCoalition(interaction(bot, staff, guild), "Atlantic Group", "set", "United States,Canada"),
  ]);
  const gp = discord.created.find(({ name }) => name === "live-map");
  assert.equal(discord.created.filter(({ name }) => name === "live-map").length, 1);
  assert.equal(gp.deliveries.length, 1);
  assert.equal(gp.deliveries[0].files[0].attachment.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.deepEqual(JSON.parse(map.latest(GUILD).state).territories.CAN, { status: "occupied", owner: canada, controller: usa });
  assert.equal(JSON.parse(start.state).territories.CAN.status, "owned");

  const war = bot.get_cog("War");
  for (const visibility of ["secret", "public"]) {
    const id = bot.db.execute(
      "INSERT INTO war_items (guild_id,kind,status,visibility,party_a,party_b,requester_id,summary,created_at) VALUES (?,'peace','pending',?,?,?,?,'CONFIDENTIAL TERMS',0)",
      [GUILD, visibility, APPLICANT, SECOND, APPLICANT],
    );
    await war.review_action(interaction(bot, staff, guild), "ta", id, "");
  }
  await setImmediate();
  const latest = map.latest(GUILD);
  const state = JSON.parse(latest.state);
  assert.equal(state.relations.length, 1);
  assert.equal(state.relations[0].id, 2);
  assert.equal(state.coalitions[0].name, "Atlantic Group");
  assert.doesNotMatch(latest.state, /CONFIDENTIAL TERMS/);
  await map.setDiplomacy(interaction(bot, staff, guild), "war", "United States", "Canada", "active");
  assert.ok(map.activeRelations(JSON.parse(map.latest(GUILD).state).relations).some(({ kind }) => kind === "war"));
  await map.setDiplomacy(interaction(bot, staff, guild), "war", "United States", "Canada", "ended");
  assert.ok(!map.activeRelations(JSON.parse(map.latest(GUILD).state).relations).some(({ kind }) => kind === "war"));
  await map.linkNation(interaction(bot, staff, guild), "Canada", "GRL");
  await map.setTerritory(interaction(bot, staff, guild), "CAN", "disputed", "Canada");
  assert.equal(JSON.parse(map.latest(GUILD).state).territories.CAN.status, "disputed");
  await map.setTerritory(interaction(bot, staff, guild), "CAN", "unclaimed");
  assert.equal(JSON.parse(map.latest(GUILD).state).territories.CAN.status, "unclaimed");
  const message = (await gp.messages.fetch()).first();
  const refresh = message.components[0].components[0];
  assert.equal(refresh.custom_id, "tcr:live-map:refresh");
  const result = await bot.components.route({
    customId: refresh.custom_id, isMessageComponent: () => true, isModalSubmit: () => false, isStringSelectMenu: () => false,
  }, interaction(bot, staff, guild), bot.dynamicItems);
  assert.equal(result, true);
  assert.equal(gp.deliveries.length, 1);
  const publicView = interaction(bot, player, guild);
  await map.snapshot(publicView, start.id);
  const attachment = bot.components.payload(publicView.replies[0]).files[0];
  assert.equal(attachment.name, "live-map.png");
});
