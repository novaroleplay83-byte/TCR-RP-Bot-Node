import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { ApplicationFlagsBitField, ButtonStyle, ChannelType, Collection, ComponentType, MessageFlags, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { RPBot } from "../bot.js";
import { import_panel } from "../core/panel_engine.js";
import { sessionPanel } from "../ui/session_setup.js";
import { is_staff, NEUTRAL_ADMIN_ROLE_ID, neutralReviewMention, set_neutral_role_id } from "../core/perms.js";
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
  bot.application = { flags: new ApplicationFlagsBitField(ApplicationFlagsBitField.Flags.GatewayMessageContentLimited) };
  const created = [];
  const staffRole = { id: NEUTRAL_ADMIN_ROLE_ID, name: "RP Neutral Admin", mentionable: true };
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
  staffRole.members = rawGuild.members.cache.filter((member) => member.roles.cache.has(staffRole.id));

  let next = 900100000000000000n + BigInt(channels.size * 10000);
  function createChannel({ name, type, parentId, invitable, permissionOverwrites }) {
    const id = String(++next);
    const stored = new Collection();
    const deliveries = [];
    const invited = new Set();
    const channel = {
      id, name, type, parentId, invitable, ownerId: BOT, guildId: String(GUILD), guild: rawGuild,
      get parent() { return channels.get(this.parentId); },
      setParent: async (categoryId) => { channel.parentId = categoryId; },
      permissionOverwrites: { cache: new Collection(permissionOverwrites?.map(({ id, type, allow, deny }) => [id, {
        id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny),
      }])) },
      archived: false, locked: false, deliveries, invited,
      permissionsFor: () => ({ has: () => true }),
      members: {
        add: async (id) => invited.add(id),
        remove: async (id) => invited.delete(id),
        fetch: async ({ member }) => {
          if (invited.has(member)) return { id: member };
          throw Object.assign(new Error("Unknown Member"), { code: 10007 });
        },
      },
      messages: {
        edit: (id, payload) => stored.get(id).edit(payload),
        fetch: async (id) => typeof id === "string" ? stored.get(id) : stored,
      },
      send: async (payload) => {
        deliveries.push(payload);
        const message = { id: String(++next), author: { id: BOT }, createdTimestamp: Date.now(), attachments: [], stickers: [] };
        message.edit = async (payload) => {
          Object.assign(message, payload, {
            embeds: payload.embeds?.map((embed) => embed.toJSON()) ?? message.embeds ?? [],
            components: payload.components ?? message.components ?? [], content: payload.content ?? message.content ?? "",
          });
          return message;
        };
        await message.edit(payload);
        stored.set(message.id, message);
        return message;
      },
      edit: async (changes) => {
        if (changes.archived !== channel.archived) channel.archiveTimestamp = Date.now();
        Object.assign(channel, changes);
        return channel;
      },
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

async function clickClose(bot, thread, userId = REVIEWER) {
  const controls = [...(await thread.messages.fetch()).values()].flatMap((message) =>
    message.components.flatMap((row) => row.components ?? []).filter((button) => button.custom_id === "tcr:ticket:close"));
  assert.equal(controls.length, 1);
  assert.equal(controls[0].style, ButtonStyle.Danger);
  let flags, reply;
  const raw = {
    customId: controls[0].custom_id, component: controls[0], guildId: thread.guildId, channelId: thread.id,
    user: { id: String(userId) }, member: { roles: userId === REVIEWER ? [NEUTRAL_ADMIN_ROLE_ID] : [], permissions: "0" },
    isAutocomplete: () => false, isChatInputCommand: () => false, isModalSubmit: () => false,
    isMessageComponent: () => true, isStringSelectMenu: () => false,
    deferReply: (payload) => { raw.deferred = true; flags = payload.flags; },
    reply: (payload) => { flags = payload.flags; reply = payload.content; },
    editReply: (payload) => { reply = payload.content; },
  };
  await bot.handleInteraction(raw);
  assert.ok(flags & MessageFlags.Ephemeral);
  return reply;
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
  await assert.rejects(set_neutral_role_id(bot.db, GUILD, GUILD), /dedicated Neutral Admin role/);
  bot.db.execute("INSERT INTO guild_settings (guild_id, neutral_admin_role_id) VALUES (?, ?)", [GUILD, GUILD]);
  assert.equal(await is_staff(bot.db, actor(REVIEWER, guild, { roles: [GUILD] })), false);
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
  assert.match(await clickClose(bot, threads[0]), /Approve or deny this application/);
  assert.equal(threads[0].archived, false);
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
  assert.match(threads[0].deliveries.at(-1).content, /assigned nation is on your profile.*Bio/);
  const transcripts = discord.created.find(({ name }) => name === "application-transcripts");
  assert.match(transcripts.deliveries[0].files[0].attachment.toString(), /I will play the US/);
  const profiles = bot.get_cog("Profiles");
  assert.equal((await profiles.facts_for(GUILD, APPLICANT, applicant)).find(({ key }) => key === "nation").value, "United States");
  await registration.reset_user(interaction(bot, staff, guild), applicant);
  assert.equal(registration.nationUsage(GUILD, usa).used, 0);
  assert.ok(!(await profiles.facts_for(GUILD, APPLICANT, applicant)).some(({ key }) => key === "nation"));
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
  assert.equal(transcripts.deliveries.length, 2);
  assert.equal(reopened.get_cog("LiveMap").latest(GUILD).id, persistedRevision);
  await reopened.get_cog("LiveMap").publishCommand(interaction(reopened, freshClick.user, freshGuild));
  const former = restored.rawGuild.members.cache.get(String(REVIEWER));
  former.roles.cache.delete(NEUTRAL_ADMIN_ROLE_ID);
  await reopened.get_cog("Registration").reviews.reviewAccess(former);
  assert.ok(threads.every((thread) => thread.archived && thread.locked && !thread.invited.has(String(REVIEWER))));
  assert.equal(restored.created.length, 0);
});

test("application alerts still reach Neutral Admins when Discord blocks private thread delivery", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const { created, rawGuild, wrappedGuild, dms } = mockDiscord(t, bot);
  rawGuild.roles.cache.get(NEUTRAL_ADMIN_ROLE_ID).mentionable = false;
  const parent = await rawGuild.channels.create({ name: "applications", type: ChannelType.GuildText });
  const botPermissions = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.ManageThreads,
  ]);
  const applicantPermissions = new PermissionsBitField();
  parent.permissionsFor = ({ id }) => {
    if (id === BOT) return botPermissions;
    if (id === String(APPLICANT)) return applicantPermissions;
    return new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
  };
  t.mock.method(console, "warn", () => {});

  const registration = bot.get_cog("Registration");
  const nation = bot.db.execute("INSERT INTO registration_nations (guild_id, name, tag) VALUES (?, 'France', 'FRA')", [GUILD]);
  const apply = (id) => registration.submit(interaction(bot, actor(id, wrappedGuild), wrappedGuild), [nation], "A private note.");
  await apply(APPLICANT);
  await apply(SECOND);
  assert.equal(created.filter(({ type }) => type === ChannelType.PrivateThread).length, 0);
  assert.equal(parent.deliveries.length, 2);
  assert.deepEqual(parent.deliveries[0].allowedMentions.users, [String(REVIEWER)]);
  assert.match(parent.deliveries[0].content, /Admin → Applications/);
  assert.doesNotMatch(parent.deliveries[0].content, /A private note/);
  assert.equal(registration.reviews.request(GUILD, 1).review_sync, 1);

  const staff = interaction(bot, actor(REVIEWER, wrappedGuild, { roles: [NEUTRAL_ADMIN_ROLE_ID] }), wrappedGuild);
  await registration.deny_request(staff, 2, "Round closed.");
  const closed = await parent.messages.fetch(String(registration.reviews.request(GUILD, 2).alert_message_id));
  assert.match(closed.content, /has been closed/);
  assert.equal(dms[0].id, SECOND);

  botPermissions.add(PermissionFlagsBits.CreatePrivateThreads);
  await registration.reviews.retry();
  const thread = created.find(({ type }) => type === ChannelType.PrivateThread);
  assert.equal(thread.type, ChannelType.PrivateThread);
  assert.deepEqual([...thread.invited], [String(REVIEWER)]);
  const review = (await thread.messages.fetch()).first();
  assert.equal(review.embeds[0].fields.find(({ name }) => name === "Application note").value, "A private note.");
  assert.equal(parent.deliveries.length, 2);
  const alert = await parent.messages.fetch(String(registration.reviews.request(GUILD, 1).alert_message_id));
  assert.ok(alert.content.includes(`<#${thread.id}>`));
  assert.deepEqual(alert.allowedMentions.parse, []);
  assert.equal(registration.reviews.request(GUILD, 1).review_sync, 1);

  applicantPermissions.add(PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessagesInThreads);
  await registration.reviews.retry();
  assert.equal(created.filter(({ type }) => type === ChannelType.PrivateThread).length, 1);
  assert.equal(thread.deliveries.length, 1);
  assert.equal(parent.deliveries.length, 2);
  assert.ok(thread.invited.has(String(APPLICANT)));
  assert.equal(registration.reviews.request(GUILD, 1).review_sync, 0);

  await thread.members.remove(String(APPLICANT));
  await registration.deny_request(staff, 1, "Round closed.");
  assert.equal(dms.at(-1).id, APPLICANT);
  assert.equal(thread.archived && thread.locked, true);
});

test("every trade offer alerts Neutral Admins, and the recipient can complete it directly", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const { created, rawGuild, wrappedGuild } = mockDiscord(t, bot);
  const trades = bot.get_cog("Trades");
  const proposer = actor(APPLICANT, wrappedGuild);
  const recipient = actor(SECOND, wrappedGuild);
  const submit = (gives, note) => trades.create_offer(interaction(bot, proposer, wrappedGuild), SECOND, gives, "Grain", note);
  const [small, large] = await Promise.all([submit("Iron", "Small private note"), submit("A\nB\nC\nD\nE", "Large private note")]);
  const parents = created.filter(({ name }) => name === "trades");
  assert.equal(parents.length, 1);
  const parent = parents[0];
  const threads = created.filter(({ type }) => type === ChannelType.PrivateThread);
  assert.equal(threads.length, 2);
  assert.equal(parent.deliveries.length, 2);
  for (const alert of parent.deliveries) {
    assert.deepEqual(alert.allowedMentions.roles, [NEUTRAL_ADMIN_ROLE_ID]);
    assert.match(alert.content, /Admin → Trades → Review/);
    assert.doesNotMatch(alert.content, /Grain|private note|<@\d/);
  }
  for (const thread of threads) {
    assert.equal(thread.parentId, parent.id);
    assert.equal(thread.invitable, false);
    assert.deepEqual([...thread.invited], [String(APPLICANT), String(SECOND), String(REVIEWER)]);
    assert.deepEqual(thread.deliveries[0].allowedMentions.users, [String(SECOND)]);
    assert.deepEqual(thread.deliveries[0].components[0].components.find(({ type }) => type === ComponentType.ActionRow)
      .components.map(({ label }) => label), ["Accept", "Decline", "Cancel"]);
  }
  assert.match(JSON.stringify(threads[0].deliveries[0].components), /Small private note/);
  assert.match(JSON.stringify(threads[1].deliveries[0].components), /Large private note/);
  assert.match(await clickClose(bot, threads[0]), /trade is still in progress/);
  assert.equal(threads[0].archived, false);

  const click = (action, id, user) => bot.components.route({
    customId: `tcr:trade:${action}:${id}`,
    isModalSubmit: () => false, isMessageComponent: () => true, isStringSelectMenu: () => false,
  }, interaction(bot, user, wrappedGuild), bot.dynamicItems);
  await click("a", small, actor(OUTSIDER, wrappedGuild));
  assert.equal((await trades.offer(GUILD, small)).status, "open");
  await click("a", small, recipient);
  assert.equal((await trades.offer(GUILD, small)).status, "completed");
  assert.equal(threads[0].archived && threads[0].locked, true);
  await click("a", large, recipient);
  assert.equal((await trades.offer(GUILD, large)).status, "completed");
  assert.equal(threads[1].archived && threads[1].locked, true);
  const review = (await threads[1].messages.fetch()).first();
  assert.ok(!review.components[0].components.some(({ type }) => type === ComponentType.ActionRow));
  assert.equal(parent.deliveries.length, 2);
  const transcripts = created.find(({ name }) => name === "trade-transcripts");
  assert.equal(transcripts.deliveries.length, 2);
  assert.match(transcripts.deliveries[1].files[0].attachment.toString(), /Large private note/);

  const formerReviewer = rawGuild.members.cache.get(String(REVIEWER));
  formerReviewer.roles.cache.delete(NEUTRAL_ADMIN_ROLE_ID);
  await trades.threads.checkReviewer(rawGuild, String(REVIEWER), formerReviewer);
  assert.ok(!threads[1].invited.has(String(REVIEWER)));
  assert.equal(threads[1].archived && threads[1].locked, true);
});

test("trade alerts arrive even when private threads are unavailable, and retries reuse each alert", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const { created, rawGuild, wrappedGuild } = mockDiscord(t, bot);
  const parent = await rawGuild.channels.create({ name: "exchange", type: ChannelType.GuildText });
  const permissions = new PermissionsBitField(PermissionsBitField.All).remove(PermissionFlagsBits.Administrator,
    PermissionFlagsBits.CreatePrivateThreads);
  parent.permissionsFor = ({ id }) => id === BOT ? permissions : new PermissionsBitField(PermissionsBitField.All);
  t.mock.method(console, "warn", () => {});
  const trades = bot.get_cog("Trades");
  bot.db.execute("INSERT INTO trades_settings (guild_id, channel_id, large_threshold) VALUES (?, ?, 1)", [GUILD, BigInt(parent.id)]);
  const id = await trades.create_offer(interaction(bot, actor(APPLICANT, wrappedGuild), wrappedGuild), SECOND, "Iron", "Grain", "Private terms");
  const completed = await trades.create_offer(interaction(bot, actor(APPLICANT, wrappedGuild), wrappedGuild), SECOND, "Gold", "Grain", "");
  await trades.button_action(interaction(bot, actor(SECOND, wrappedGuild), wrappedGuild), "a", completed);
  assert.equal((await trades.offer(GUILD, completed)).status, "completed");
  assert.equal(created.filter(({ type }) => type === ChannelType.PrivateThread).length, 0);
  assert.equal(parent.deliveries.length, 2);
  assert.deepEqual(parent.deliveries[0].allowedMentions.roles, [NEUTRAL_ADMIN_ROLE_ID]);
  assert.equal((await trades.offer(GUILD, id)).thread_sync, 1);
  permissions.add(PermissionFlagsBits.CreatePrivateThreads);
  await trades.threads.retry();
  const thread = created.find(({ type }) => type === ChannelType.PrivateThread);
  assert.equal(thread.parentId, parent.id);
  assert.deepEqual([...thread.invited], [String(APPLICANT), String(SECOND), String(REVIEWER)]);
  assert.equal(parent.deliveries.length, 2);
  assert.ok((await parent.messages.fetch()).first().content.includes(`<#${thread.id}>`));
  assert.equal((await trades.offer(GUILD, id)).thread_sync, 0);

  bot.db.execute("UPDATE trades_offers SET channel_id = NULL, message_id = NULL, thread_sync = 1 WHERE id = ?", [id]);
  await trades.threads.retry();
  assert.equal(created.filter(({ type }) => type === ChannelType.PrivateThread).length, 1);
  assert.equal(thread.deliveries.length, 1);
  assert.equal(parent.deliveries.length, 2);
  assert.equal((await trades.offer(GUILD, id)).thread_sync, 0);

  bot.db.execute("UPDATE trades_offers SET status = 'accepted', large = 1, decided_by = ? WHERE id = ?", [SECOND, id]);
  await trades.threads.retry();
  assert.equal((await trades.offer(GUILD, id)).status, "completed");
  assert.equal(thread.archived && thread.locked, true);
  assert.equal(parent.deliveries.length, 2);

  const expiring = await trades.create_offer(
    interaction(bot, actor(APPLICANT, wrappedGuild), wrappedGuild), SECOND, "Tools", "Wood", "",
  );
  const intent = t.mock.method(bot.get_cog("Tickets"), "hasMessageContent", () => false);
  await trades.on_expire_timer({ guild_id: GUILD, payload: { offer_id: expiring } });
  const expired = created.find(({ name }) => name === `Trade offer #${expiring}`);
  assert.equal((await trades.offer(GUILD, expiring)).status, "expired");
  assert.equal(expired.archived && expired.locked, true);
  assert.equal((await trades.offer(GUILD, expiring)).thread_sync, 1);
  intent.mock.restore();
  await trades.threads.retry();
  assert.equal((await trades.offer(GUILD, expiring)).thread_sync, 0);
  const transcripts = created.find(({ name }) => name === "trade-transcripts");
  assert.equal(transcripts.deliveries.at(-1).files[0].name, `ticket-${expired.id}.txt`);
});

test("channel setup creates and reuses staff-only transcript channels under RP Logs", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const { created, rawGuild } = mockDiscord(t, bot);
  const setup = bot.get_cog("Channels");
  await setup.ensure(rawGuild);
  await setup.ensure(rawGuild);
  const destinations = created.filter(({ name }) => name.endsWith("transcripts"));
  assert.deepEqual(destinations.map(({ name }) => name).sort(), [
    "application-transcripts", "court-martial-transcripts", "diplomacy-transcripts", "trade-transcripts", "transcripts",
  ]);
  for (const channel of destinations) {
    assert.equal(channel.parent.name, "RP Logs");
    const rules = channel.permissionOverwrites.cache;
    assert.ok(rules.get(rawGuild.id).deny.has(PermissionFlagsBits.ViewChannel));
    assert.ok(rules.get(NEUTRAL_ADMIN_ROLE_ID).allow.has(PermissionFlagsBits.ViewChannel));
    assert.ok(rules.get(BOT).allow.has(PermissionFlagsBits.AttachFiles));
  }
});

test("in-thread closes require an NA and send court-martial and diplomacy transcripts to separate staff channels", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const { channels, created, rawGuild, wrappedGuild } = mockDiscord(t, bot);
  const parent = await rawGuild.channels.create({ name: "rp", type: ChannelType.GuildText });
  t.mock.method(bot.channels, "fetch", async (id) => channels.get(id));
  await import_panel(bot.panels.store, GUILD, sessionPanel({ title: "Winter", key: "winter" }));
  const session = bot.get_cog("Session");
  const open = () => ({ ...interaction(bot, actor(APPLICANT, wrappedGuild), wrappedGuild), channel_id: BigInt(parent.id) });
  await session.createDiscussion(open(), "winter", "peace", {
    participants: [String(SECOND)], notes: "Private peace terms", minutes: "5", visibility: "secret",
  });
  const diplomacy = created.find(({ name }) => name === "Diplomacy request #1");
  assert.match(await clickClose(bot, diplomacy), /Approve or deny this diplomacy request/);
  assert.equal(diplomacy.archived, false);
  const staff = actor(REVIEWER, wrappedGuild, { roles: [NEUTRAL_ADMIN_ROLE_ID] });
  await bot.get_cog("War").review_action(interaction(bot, staff, wrappedGuild), "td", 1, "Terms unresolved");
  diplomacy.name = "Renamed discussion";
  const exposed = await rawGuild.channels.create({ name: "diplomacy-transcripts", type: ChannelType.GuildText });
  assert.match(await clickClose(bot, diplomacy), /#diplomacy-transcripts permissions/);
  assert.equal(diplomacy.archived, false);
  assert.equal(exposed.deliveries.length, 0);
  channels.delete(exposed.id);

  await session.createCourtMartial(open(), "winter", { notes: "Confidential case details" });
  const court = created.find(({ name }) => name === "Court-martial");
  assert.match(await clickClose(bot, court, APPLICANT), /Only Neutral Admins/);
  assert.equal(court.archived, false);

  for (const [thread, name, details] of [
    [diplomacy, "diplomacy-transcripts", /Private peace terms[\s\S]*Terms unresolved/],
    [court, "court-martial-transcripts", /Confidential case details/],
  ]) {
    const [first, second] = await Promise.all([clickClose(bot, thread), clickClose(bot, thread)]);
    assert.equal(first, second);
    assert.ok(thread.archived && thread.locked);
    const destination = channels.find((channel) => channel.name === name);
    assert.ok(destination.permissionOverwrites.cache.get(rawGuild.id).deny.has(PermissionFlagsBits.ViewChannel));
    assert.ok(destination.permissionOverwrites.cache.get(NEUTRAL_ADMIN_ROLE_ID).allow.has(PermissionFlagsBits.ViewChannel));
    assert.equal(destination.deliveries.length, 1);
    assert.ok(first.includes(`/channels/${rawGuild.id}/${destination.id}/`));
    const transcript = destination.deliveries[0].files[0].attachment.toString();
    assert.match(transcript, details);
    assert.ok(transcript.includes(`Closed by: ${REVIEWER}`));
  }
  assert.ok(!created.some(({ name }) => name === "transcripts"));
});

test("startup adds missing ticket buttons once without reopening threads or replacing existing reviews", async (t) => {
  const bot = new RPBot(":memory:");
  await bot.load();
  t.after(() => bot.close());
  const { created, rawGuild, wrappedGuild } = mockDiscord(t, bot);
  const parent = await rawGuild.channels.create({ name: "court-martial", type: ChannelType.GuildText });
  const court = await parent.threads.create({ name: "Old case", type: ChannelType.PrivateThread });
  const request = await court.send({ components: [{
    type: ComponentType.Container, components: [{ type: ComponentType.TextDisplay, content: "## Court-martial request" }],
  }] });
  const registration = bot.get_cog("Registration");
  registration.initializeRoster(GUILD);
  const nation = bot.db.fetchval("SELECT id FROM registration_nations WHERE guild_id = ? LIMIT 1", [GUILD]);
  await registration.submit(interaction(bot, actor(APPLICANT, wrappedGuild), wrappedGuild), [nation], "Original note");
  const application = created.find(({ name }) => name === "Nation application #1");
  const review = (await application.messages.fetch()).first();
  review.components = review.components.slice(0, 1);
  const archived = await parent.threads.create({ name: "Archived case", type: ChannelType.PrivateThread });
  archived.archived = true;
  const fetch = t.mock.method(archived.messages, "fetch");
  for (const thread of [court, application, archived]) bot.channels.cache.set(thread.id, thread);
  const tickets = bot.get_cog("Tickets");
  await tickets.cog_ready();
  await tickets.cog_ready();
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(archived.archived);
  assert.equal(request.components.length, 2);
  assert.equal(request.components[1].components[0].custom_id, "tcr:ticket:close");
  assert.equal(review.components.length, 2);
  assert.equal(review.components[0].components[0].custom_id, "tcr:registration:a:1");
  assert.equal(review.components[1].components[0].custom_id, "tcr:ticket:close");
  assert.match(JSON.stringify(review.embeds), /Original note/);
  assert.equal(court.deliveries.length, 1);
  assert.equal(application.deliveries.length, 1);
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
  assert.deepEqual(existing.deliveries[0].allowedMentions.roles, [NEUTRAL_ADMIN_ROLE_ID]);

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
  assert.equal(bot.db.fetchval("SELECT version FROM schema_migrations WHERE namespace = 'registration'"), registrationMigrations.length);
  const profile = await bot.get_cog("Profiles").facts_for(GUILD, APPLICANT, actor(APPLICANT, guild));
  assert.equal(profile.find(({ key }) => key === "nation").value, "Old Nation");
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
