import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  ButtonStyle,
  ChannelType,
  Collection,
  ComponentType,
  GuildMember,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  Routes,
} from "discord.js";
import { RPBot } from "../bot.js";
import { export_panel, import_panel } from "../core/panel_engine.js";
import { get_neutral_role_id, is_staff, NEUTRAL_ADMIN_ROLE_ID, set_neutral_role_id } from "../core/perms.js";
import { parse_nation_file } from "../cogs/registration.js";
import { ApplyView } from "../ui/registration_ui.js";
import { sessionPanel } from "../ui/session_setup.js";
import { clockTime } from "../cogs/clock.js";
import { openCommandMenu } from "../core/command_menu.js";

const GUILD_ID = 123456789012345678n;
const PLAYER = 222222222222222222n;
const NEUTRAL_ROLE = 555555555555555555n;
const guild = {
  id: GUILD_ID,
  name: "The Celestial Realm",
  get_channel: () => null,
  get_member: () => null,
};

function member(id = PLAYER, roles = [], admin = false) {
  return {
    member: true,
    id,
    roles,
    name: "Player",
    display_name: "Player",
    mention: `<@${id}>`,
    guild,
    guild_permissions: { administrator: admin, manage_guild: admin },
  };
}

async function withBot(t, path = ":memory:") {
  const bot = new RPBot(path);
  await bot.load();
  t.after(() => bot.close());
  return bot;
}

function mockInteraction(user = member()) {
  const replies = [];
  const interaction = {
    guild_id: GUILD_ID,
    guild,
    user,
    channel_id: 10,
    response: {
      is_done: () => replies.length > 0,
      send_message: (...args) => replies.push(args),
      edit_message: (...args) => replies.push(args),
      defer: () => {},
    },
    followup: { send: (...args) => replies.push(args) },
  };
  return { interaction, replies };
}

function readText(components) {
  return components
    .flatMap((node) =>
      node.content ? [node.content] : readText(node.components ?? []),
    )
    .join("\n");
}

test("startup publishes only the two menu commands", async (t) => {
  const bot = await withBot(t);
  const roots = bot.commandDefinitions();
  assert.deepEqual(roots.map(({ name }) => name), ["rp", "admin"]);
  for (const root of roots) {
    assert.equal(root.type, ApplicationCommandType.ChatInput);
    assert.equal(root.options, undefined);
  }
  for (const id of [
    "tcr:pb:7",
    "tcr:registration:a:3",
    "tcr:trade:d:5",
    "tcr:war:wa:9",
    "tcr:ticket:close",
  ]) {
    assert.equal(
      [...bot.dynamicItems].filter((item) => item.template.test(id)).length,
      1,
    );
  }
});

test("command sync registers one scope and deletes legacy server duplicates", async (t) => {
  const bot = await withBot(t);
  const applicationId = String(PLAYER);
  const legacyGuildId = String(GUILD_ID);
  const devGuildId = String(NEUTRAL_ROLE);
  const publish = t.mock.method(bot.rest, "put", async (_route, { body }) => body);
  const list = t.mock.method(bot.rest, "get", async () => [
    { id: "1", name: "rp", type: ApplicationCommandType.ChatInput },
    { id: "2", name: "adminpanel", type: ApplicationCommandType.ChatInput },
    { id: "3", name: "admin", type: ApplicationCommandType.ChatInput },
    { id: "4", name: "rp", type: ApplicationCommandType.User },
    { id: "5", name: "other", type: ApplicationCommandType.ChatInput },
    { id: "6", name: "register", type: ApplicationCommandType.ChatInput },
    { id: "7", name: "clock", type: ApplicationCommandType.ChatInput },
    { id: "8", name: "panel", type: ApplicationCommandType.ChatInput },
  ]);
  const remove = t.mock.method(bot.rest, "delete", async () => undefined);

  await bot.syncCommands(applicationId, legacyGuildId);
  assert.equal(publish.mock.callCount(), 1);
  const [globalRoute, { body: globalCommands }] = publish.mock.calls[0].arguments;
  assert.equal(globalRoute, Routes.applicationCommands(applicationId));
  assert.deepEqual(globalCommands, bot.commandDefinitions());
  for (const command of globalCommands) {
    assert.deepEqual(command.contexts, [InteractionContextType.Guild]);
    assert.deepEqual(command.integration_types, [ApplicationIntegrationType.GuildInstall]);
  }
  assert.deepEqual(list.mock.calls[0].arguments, [
    Routes.applicationGuildCommands(applicationId, legacyGuildId),
  ]);
  assert.deepEqual(
    remove.mock.calls.map(({ arguments: [route] }) => route),
    ["1", "2", "3", "6", "7", "8"].map((id) => Routes.applicationGuildCommand(applicationId, legacyGuildId, id)),
  );

  publish.mock.resetCalls();
  list.mock.resetCalls();
  remove.mock.resetCalls();
  bot.devGuildId = devGuildId;
  await bot.syncCommands(applicationId, legacyGuildId);
  assert.equal(list.mock.callCount(), 0);
  assert.equal(remove.mock.callCount(), 0);
  assert.equal(publish.mock.callCount(), 1);
  assert.deepEqual(publish.mock.calls[0].arguments, [
    Routes.applicationGuildCommands(applicationId, devGuildId),
    { body: globalCommands.map(({ contexts, integration_types, ...command }) => command) },
  ]);
});

test("events feed profile facts and open recap statistics with precise Discord IDs", async (t) => {
  const { db, events } = await withBot(t);
  db.execute(
    "INSERT INTO recap_events (guild_id, name, status, started_at) VALUES (?, 'Test', 'open', 0)",
    [GUILD_ID],
  );
  const user_id = PLAYER;
  await events.publish("registration_approved", GUILD_ID, {
    user_id,
    nation_name: "Ardent",
  });
  await events.publish("points_changed", GUILD_ID, {
    user_id,
    delta: 30,
    total: 30,
  });
  await events.publish("points_win_recorded", GUILD_ID, { user_id, wins: 1 });
  await events.publish("trade_completed", GUILD_ID, {
    proposer_id: user_id,
    recipient_id: 11,
  });
  await events.publish("war_declared", GUILD_ID, {
    attacker: user_id,
    defender: 12,
    visibility: "public",
  });
  await events.publish("progress_completed", GUILD_ID, {
    user_id,
    track: "siege",
    value: 5,
    surprise: false,
  });

  const facts = db.fetchall(
    "SELECT guild_id, user_id, key FROM profiles_facts WHERE guild_id = ? AND user_id = ?",
    [GUILD_ID, PLAYER],
  );
  assert.ok(
    facts.every((row) => row.guild_id === GUILD_ID && row.user_id === PLAYER),
  );
  assert.deepEqual(facts.map((row) => row.key).sort(), [
    "last_trade",
    "last_war",
    "milestone:siege",
    "nation",
    "points",
    "wins",
  ]);
  assert.deepEqual(
    db
      .fetchall(
        "SELECT DISTINCT category FROM recap_event_stats ORDER BY category",
      )
      .map((row) => row.category),
    ["milestones", "points", "registrations", "trades", "wars", "wins"],
  );
});

test("existing database reopens and timers finish after a restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "tcr-rp-bot-"));
  const path = join(root, "bot.db");
  const first = new RPBot(path);
  await first.load();
  const { db, scheduler } = first;
  const war = db.execute(
    "INSERT INTO war_items (guild_id,kind,status,visibility,party_a,party_b,requester_id,summary,created_at) " +
      "VALUES (?,'war','active','private',1,2,1,'x',0)",
    [GUILD_ID],
  );
  const trade = db.execute(
    "INSERT INTO trades_offers (guild_id,proposer_id,recipient_id,status,gives,wants,large,created_at) " +
      "VALUES (?,1,2,'open','a','b',0,0)",
    [GUILD_ID],
  );
  scheduler.schedule(GUILD_ID, "war", "ceasefire", {
    delay: -5,
    payload: { item_id: war },
  });
  scheduler.schedule(GUILD_ID, "trades", "expire", {
    delay: -5,
    payload: { offer_id: trade },
  });
  const diplomacy = first.get_cog("War");
  const procedure = diplomacy.reserveProcedure(mockInteraction().interaction, {
    panelId: 1, kind: "peace", target: String(PLAYER + 1n), visibility: "secret",
    notes: "Private agreement", surprise: false, reviewers: [String(NEUTRAL_ROLE)],
  });
  const threadId = 333333333333333333n;
  diplomacy.finishProcedure({ ...(await diplomacy.item(GUILD_ID, procedure)), cooldown_until: 1 }, threadId, 12n);
  await first.close();

  const second = new RPBot(path);
  try {
    await second.load();
    const pings = [];
    t.mock.method(second.channels, "fetch", async (id) => {
      assert.equal(id, String(threadId));
      return { type: ChannelType.PrivateThread, guildId: String(GUILD_ID), send: async (message) => pings.push(message) };
    });
    second.scheduler.start();
    for (let pass = 0; pass < 30; pass++) {
      if (
        !second.db.fetchval(
          "SELECT COUNT(*) FROM timers WHERE status = 'pending'",
        )
      )
        break;
      await setTimeout(25);
    }
    await second.scheduler.stop();
    assert.equal(
      second.db.fetchval("SELECT status FROM war_items WHERE id = ?", [war]),
      "ceasefire_over",
    );
    assert.equal(
      second.db.fetchval("SELECT status FROM trades_offers WHERE id = ?", [
        trade,
      ]),
      "expired",
    );
    assert.equal(
      second.db.fetchval(
        "SELECT COUNT(*) FROM timers WHERE status = 'pending'",
      ),
      0,
    );
    assert.equal(pings.length, 1);
    assert.deepEqual(pings[0].allowedMentions.users, [String(PLAYER), String(PLAYER + 1n)]);
  } finally {
    await second.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent point awards keep the log and running total in order", async (t) => {
  const bot = await withBot(t);
  const points = bot.get_cog("Points");
  await Promise.all(
    Array.from({ length: 50 }, () =>
      points.change(guild, PLAYER, 2, {
        source: "award",
        reason: "Test",
        actor_id: 9,
      }),
    ),
  );
  assert.equal((await points.total(GUILD_ID, PLAYER)).points, 100);
  assert.deepEqual(
    bot.db
      .fetchall("SELECT total FROM points_log ORDER BY id")
      .map((row) => row.total),
    Array.from({ length: 50 }, (_, index) => (index + 1) * 2),
  );
  const { interaction, replies } = mockInteraction();
  await points.me(interaction);
  const rendered = bot.components.payload(...replies[0]);
  assert.ok(readText(rendered.components).includes("+2"));
});

test("Neutral Admin permissions enable review and updated labels come from SQLite", async (t) => {
  const bot = await withBot(t);
  await set_neutral_role_id(bot.db, GUILD_ID, NEUTRAL_ROLE);
  const staff = member(7, [{ id: NEUTRAL_ROLE, name: "Neutral Admin" }]);
  assert.equal(await is_staff(bot.db, member()), false);
  assert.equal(await is_staff(bot.db, staff), true);
  assert.equal(await is_staff(bot.db, member(8, [], true)), true);
  const trades = bot.get_cog("Trades");
  assert.equal(await trades.t(GUILD_ID, "btn_accept"), "Accept");
  bot.db.execute(
    "INSERT INTO trades_texts (guild_id,key,value) VALUES (?,'btn_accept','Agree')",
    [GUILD_ID],
  );
  assert.equal(await trades.t(GUILD_ID, "btn_accept"), "Agree");
  const war = bot.get_cog("War");
  const id = bot.db.execute(
    "INSERT INTO war_items (guild_id,kind,status,visibility,party_a,party_b,requester_id,summary,created_at) " +
      "VALUES (?,'war','pending','public',10,11,10,'x',0)",
    [GUILD_ID],
  );
  const { interaction } = mockInteraction(staff);
  await war.review_action(interaction, "wa", id, "");
  assert.equal(
    bot.db.fetchval("SELECT status FROM war_items WHERE id = ?", [id]),
    "active",
  );
});

test("panel import round-trips, and old persistent buttons route after edits", async (t) => {
  const bot = await withBot(t);
  const { store } = bot.panels;
  const source = {
    key: "start",
    title: "Welcome",
    pages: [
      {
        key: "home",
        title: "Home",
        body: "Hello {user}. {progress:5/10}",
        buttons: [
          {
            label: "Details",
            action: "page",
            target: "details",
            ephemeral: true,
          },
        ],
      },
      { key: "details", title: "Details", body: "Hello there." },
    ],
  };
  await import_panel(store, GUILD_ID, source);
  const panel = await store.get_panel(GUILD_ID, source.key);
  const home = await store.get_page(panel.id, "home");
  const [button] = await store.list_buttons(home.id);
  await import_panel(
    store,
    GUILD_ID,
    await export_panel(store, GUILD_ID, "start"),
    { overwrite: true },
  );
  assert.equal((await store.list_buttons(home.id))[0].id, button.id);

  const { interaction, replies } = mockInteraction();
  interaction.client = bot;
  const homeView = await bot.panels.build_view(
    guild,
    interaction.user,
    "start",
  );
  const homePayload = bot.components.payload({ view: homeView });
  assert.equal(homePayload.flags, MessageFlags.IsComponentsV2);
  assert.ok(readText(homePayload.components).includes(`<@${PLAYER}>`));

  const buttonGroup = Array.from({ length: 20 }, (_, index) => ({
    label: "Button " + index,
    action: "text",
    text: "Message",
  }));
  await import_panel(store, GUILD_ID, {
    key: "full",
    pages: [{ key: "home", buttons: buttonGroup }],
  });
  const fullView = await bot.panels.build_view(guild, interaction.user, "full");
  assert.deepEqual(
    bot.components
      .payload({ view: fullView })
      .components[0].components.filter((item) => item.components)
      .map((row) => row.components.length),
    [5, 5, 5, 5],
  );

  await bot.components.route(
    {
      customId: "tcr:pb:" + button.id,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isMessageComponent: () => true,
    },
    interaction,
    bot.dynamicItems,
  );
  const payload = bot.components.payload(...replies[0]);
  assert.ok(readText(payload.components).includes("Hello there."));
  assert.ok(payload.flags & MessageFlags.Ephemeral);
});

test("registration uploads and controls preserve ranked choices", async (t) => {
  const bot = await withBot(t);
  assert.equal(
    parse_nation_file(
      '[{"name":"Ardent","role_id":555555555555555555}]',
      "nations.json",
    )[0].role_id,
    NEUTRAL_ROLE,
  );
  assert.equal(
    parse_nation_file('"Ardent, East",ARD,1', "nations.csv")[0].name,
    "Ardent, East",
  );
  const calls = [];
  const apply = new ApplyView(
    {
      submit: (interaction, choices) => calls.push(choices),
    },
    PLAYER,
    [
      { id: 1, name: "Ardent", slots: "open" },
      { id: 2, name: "Eris", slots: "open" },
    ],
    2,
    {
      title: "Pick a nation",
      intro: "In order",
      placeholder: "Rank {rank}",
      submit: "Submit",
      cancel: "Cancel",
    },
  );
  let payload = bot.components.payload({ view: apply, ephemeral: true });
  const rows = () => payload.components[0].components.filter((item) => item.components);
  const { interaction } = mockInteraction();
  interaction.user = { id: PLAYER };
  interaction.response.edit_message = (body) => {
    payload = bot.components.payload(body);
  };

  const route = (customId, values) =>
    bot.components.route(
      {
        customId,
        values,
        isModalSubmit: () => false,
        isMessageComponent: () => true,
        isStringSelectMenu: () => !!values,
      },
      interaction,
      bot.dynamicItems,
    );
  await route(rows()[0].components[0].custom_id, ["2"]);
  await route(rows()[0].components[0].custom_id, ["1"]);
  await route(rows().at(-1).components[0].custom_id);
  assert.deepEqual(calls, [[2, 1]]);
});

test("progress, rules, recap and profile commands render their views", async (t) => {
  const bot = await withBot(t);
  const { interaction, replies } = mockInteraction();
  const rules = bot.get_cog("Rules");
  await rules.save_page(interaction, "welcome", "Welcome", "Be kind", "", true);
  const recap = bot.get_cog("Recap");
  await recap.save_map(
    interaction,
    null,
    "Realm",
    "The realm map",
    "https://example.org/video",
  );
  assert.equal((await recap.map_row(GUILD_ID, "Realm")).name, "Realm");
  const profile = bot.get_cog("Profiles");
  await profile.save_bio(interaction, "Player bio");
  const progress = bot.get_cog("Progress");
  await progress.save_track(
    interaction,
    "journey",
    "Journey",
    "Travel",
    "5",
    "yes | no | yes",
    null,
  );
  const track = await progress.track(GUILD_ID, "journey");
  assert.deepEqual([track.surprise, track.public, track.auto_join], [1, 0, 1]);
  await progress.view(interaction, "journey");
  assert.match(readText(bot.components.payload(replies.at(-1)[0]).components), /0%\s+\(0\/5\)/);
  assert.equal(
    await progress.change_value(guild, track, PLAYER, { delta: 5 }),
    5,
  );
  assert.equal(await progress.value_of(track.id, PLAYER), 5);
  for (let i = 1; i <= 5; i++) await progress.add_entry(GUILD_ID, track.id, PLAYER, `Event ${i}`, { secret: false });
  await progress.add_entry(GUILD_ID, track.id, PLAYER, "Staff note", { secret: true });
  await progress.timeline(interaction, "journey");
  const timeline = replies.at(-1)[0];
  assert.equal(timeline.ephemeral, true);
  assert.match(readText(bot.components.payload(timeline).components), /Event 1[\s\S]*Event 4/);
  await timeline.view.children[0].children[2].children[0].callback({ ...interaction });
  const lastPage = readText(bot.components.payload(replies.at(-1)[0]).components);
  assert.match(lastPage, /Event 5/);
  assert.doesNotMatch(lastPage, /Staff note/);
  const profilePage = await profile.profile_view(guild, member(PLAYER + 10n), member());
  assert.doesNotMatch(readText(bot.components.payload({ view: profilePage }).components), /Facts/);
  await profile.facts(interaction);
  assert.match(readText(bot.components.payload(replies.at(-1)[0]).components), /profile fields such as nation, points, wins, and milestones/);
  assert.ok(
    replies.every((args) => bot.components.payload(...args).components?.length),
  );
});

test("legacy slash interactions redirect to the menus", async (t) => {
  const bot = await withBot(t);
  const replies = [];
  await bot.handleInteraction({
    guild: null,
    guildId: String(GUILD_ID),
    channel: null,
    channelId: "1",
    user: { id: String(PLAYER), username: "Player" },
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    commandName: "clock",
    reply: (payload) => replies.push(payload),
  });
  assert.match(replies[0].content, /`\/rp`.*`\/admin`/);
  assert.ok(replies[0].flags & MessageFlags.Ephemeral);

  await bot.handleInteraction({
    commandName: "panel",
    isAutocomplete: () => true,
    respond: (choices) => replies.push(choices),
  });
  assert.deepEqual(replies[1], []);
});

test("the Neutral Admin role grants full bot admin access without Discord admin permissions", async (t) => {
  const bot = await withBot(t);
  await bot.panels.store.create_panel(GUILD_ID, "guide", "Guide");
  const role = { id: NEUTRAL_ADMIN_ROLE_ID, name: "RP Neutral Admin" };
  const roles = new Map([[role.id, role]]);
  const rawGuild = { id: String(GUILD_ID), ownerId: "123456789012345679", roles: { cache: roles } };
  const user = { id: String(PLAYER), username: "Player" };
  const neutral = Object.create(GuildMember.prototype, {
    id: { value: user.id },
    user: { value: user },
    guild: { value: rawGuild },
    permissions: { value: new PermissionsBitField(0n) },
    roles: {
      value: { cache: new Map(roles) },
    },
  });
  const replies = [];
  const interact = (member, customId, fields, values) => bot.handleInteraction({
    guild: rawGuild,
    guildId: rawGuild.id,
    user,
    member,
    customId,
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isModalSubmit: () => Boolean(fields),
    isMessageComponent: () => !fields,
    isStringSelectMenu: () => Boolean(values),
    fields, values,
    reply: (payload) => replies.push(payload),
    showModal: (payload) => replies.push(payload),
  });
  const click = (category, action, member, customId = `tcr:admin:${GUILD_ID}:${PLAYER}:${category}:${action}`) =>
    interact(member, customId);

  await click("panels", "page_edit");
  assert.match(replies.at(-1).content, /admins and Neutral Admins only/);
  assert.ok(replies.at(-1).flags & MessageFlags.Ephemeral);

  await click("panels", "page_edit", neutral);
  const pages = replies.at(-1).components[0].components.at(-1).components[0];
  assert.equal(pages.placeholder, "Choose a page");
  assert.equal(pages.options[0].label, "Guide");
  await interact(neutral, pages.custom_id, undefined, [pages.options[0].value]);
  assert.equal(replies.at(-1).title, "Page guide/home");

  await click("points", "settings", neutral);
  const run = replies.at(-1).components.find(({ type }) => type === ComponentType.ActionRow).components[0];
  await click(null, null, neutral, run.custom_id);
  assert.equal(replies.at(-1).title, "Points settings");
  await click("server", "neutral_role", neutral);
  assert.equal(replies.at(-1).title, "Neutral role");

  const playerId = PLAYER + 1n;
  const target = Object.create(GuildMember.prototype, {
    id: { value: String(playerId) },
    user: { value: { id: String(playerId), username: "Target" } },
    displayName: { value: "Target" },
    guild: { value: rawGuild },
  });
  bot.db.execute("INSERT INTO profiles_members (guild_id, user_id, bio, is_public) VALUES (?, ?, 'Original bio', 0)", [GUILD_ID, playerId]);
  const profile = () => bot.get_cog("Profiles").member_row(GUILD_ID, playerId);
  const events = [];
  bot.events.subscribe("profile_updated", ({ data }) => events.push(data));
  const openEditor = async () => {
    await click("profile", "edit_player_profile", neutral);
    assert.equal(replies.at(-1).components[0].component.type, ComponentType.UserSelect);
    await interact(neutral, replies.at(-1).custom_id, {
      getSelectedUsers: () => ({ first: () => target.user }),
      getSelectedMembers: () => ({ get: () => target }),
    });
    const confirm = replies.at(-1).components.find(({ type }) => type === ComponentType.ActionRow).components[0];
    await interact(neutral, confirm.custom_id);
    const modal = replies.at(-1);
    assert.equal(modal.title, "Edit bio for Target");
    return modal;
  };
  let modal = await openEditor();
  assert.equal(modal.components[0].components[0].value, "Original bio");
  await interact(neutral, modal.custom_id, { getTextInputValue: () => "New bio" });
  assert.equal((await profile()).bio, "New bio");
  assert.equal((await profile()).is_public, 0);
  assert.deepEqual(events, [{ user_id: playerId, key: "bio", actor_id: PLAYER, reviewNotified: true }]);

  modal = await openEditor();
  bot.db.execute("UPDATE profiles_members SET bio = 'Newer bio' WHERE guild_id = ? AND user_id = ?", [GUILD_ID, playerId]);
  await interact(neutral, modal.custom_id, { getTextInputValue: () => "Stale bio" });
  assert.match(readText(replies.at(-1).components), /changed after you opened the form/);
  assert.equal((await profile()).bio, "Newer bio");
  modal = await openEditor();
  await interact(neutral, modal.custom_id, { getTextInputValue: () => "" });
  assert.equal((await profile()).bio, "");

  modal = await openEditor();
  neutral.roles.cache.clear();
  await interact(neutral, modal.custom_id, { getTextInputValue: () => "Unauthorized bio" });
  assert.match(replies.at(-1).content, /admins and Neutral Admins only/);
  assert.equal((await profile()).bio, "");
  await click("server", "neutral_role", neutral);
  assert.match(replies.at(-1).content, /admins and Neutral Admins only/);
});

test("Neutral Admins adjust scenario Tech Points and players see their available balances privately", async (t) => {
  const bot = await withBot(t);
  const { store } = bot.panels;
  await import_panel(store, GUILD_ID, sessionPanel({ key: "winter", title: "Winter Campaign" }));
  await import_panel(store, GUILD_ID, sessionPanel({ key: "summer", title: "Summer Campaign" }));
  const summer = await store.get_panel(GUILD_ID, "summer");
  bot.db.execute("INSERT INTO registration_requests (guild_id, user_id, status, created_at, panel_id) VALUES (?, ?, 'approved', 0, ?)", [GUILD_ID, PLAYER, summer.id]);

  const role = { id: NEUTRAL_ADMIN_ROLE_ID, name: "RP Neutral Admin" };
  const roles = new Collection([[role.id, role]]);
  const rawGuild = { id: String(GUILD_ID), ownerId: String(PLAYER), name: guild.name, roles: { cache: roles } };
  const staff = { id: String(NEUTRAL_ROLE), username: "Neutral Admin" };
  const player = { id: String(PLAYER), username: "Player" };
  const rawMember = Object.create(GuildMember.prototype, {
    id: { value: staff.id }, user: { value: staff }, guild: { value: rawGuild },
    permissions: { value: new PermissionsBitField(0n) }, roles: { value: { cache: roles } },
  });
  let reply;
  let modal;
  const base = {
    guild: rawGuild, guildId: rawGuild.id, user: staff, member: rawMember,
    isAutocomplete: () => false, isChatInputCommand: () => false, isModalSubmit: () => false,
    isMessageComponent: () => false, isStringSelectMenu: () => false,
    reply: (payload) => { reply = payload; },
    deferUpdate() { this.deferred = true; },
    editReply: (payload) => { reply = payload; },
    showModal: (payload) => { modal = payload; },
  };
  const findButton = (label, nodes = reply.components) => nodes.flatMap((node) =>
    node.type === ComponentType.Button ? [node] : (node.components ? findButton(label, node.components) : []))
    .filter(({ label: text }) => text === label);
  const click = (button) => bot.handleInteraction({ ...base, customId: button.custom_id, isMessageComponent: () => true });
  const adjust = async (action, amount, reason) => {
    await bot.handleInteraction({ ...base, isChatInputCommand: () => true, commandName: "admin" });
    await click(findButton("Tech Points")[0]);
    await click(findButton(action)[0]);
    assert.equal(modal.title, action);
    await bot.handleInteraction({
      ...base, customId: modal.custom_id, isModalSubmit: () => true,
      fields: {
        getSelectedUsers: () => new Collection([[player.id, player]]),
        getSelectedMembers: () => new Collection(),
        getTextInputValue: (key) => ({ panel: "winter", amount: String(amount), reason })[key],
      },
    });
    const confirm = findButton("Run action")[0];
    await click(confirm);
    return confirm;
  };

  const confirm = await adjust("Add Tech Points", 25, "Opening scenario award");
  assert.match(reply.content, /25.*added.*Winter Campaign.*Balance \*\*25\*\*/);
  await click(confirm);
  assert.match(reply.content, /no longer active/);
  await adjust("Remove Tech Points", 7, "Unit research");
  assert.match(reply.content, /7.*removed.*Balance \*\*18\*\*/);
  await adjust("Remove Tech Points", 19, "Building upgrade");
  assert.match(reply.content, /18 Tech Points available/);
  assert.deepEqual(bot.db.fetchall("SELECT delta, balance, reason, actor_id FROM tech_points_log ORDER BY id"), [
    { delta: 25, balance: 25, reason: "Opening scenario award", actor_id: NEUTRAL_ROLE },
    { delta: -7, balance: 18, reason: "Unit research", actor_id: NEUTRAL_ROLE },
  ]);
  const tech = bot.get_cog("TechPoints");
  const denied = mockInteraction(member()).interaction;
  denied.client = bot;
  await assert.rejects(tech.add(denied, "winter", member(), 10), /Neutral Admins only/);
  assert.equal((await bot.get_cog("Points").total(GUILD_ID, PLAYER)).points, 0);

  const profiles = bot.get_cog("Profiles");
  const owner = mockInteraction(member());
  await profiles.view(owner.interaction);
  const rendered = bot.components.payload(...owner.replies[0]);
  assert.ok(rendered.flags & MessageFlags.Ephemeral);
  assert.match(readText(rendered.components), /Tech Points[\s\S]*Summer Campaign\*\* · 0 available[\s\S]*Winter Campaign\*\* · 18 available/);
  const other = await profiles.profile_view(guild, member(), member(PLAYER + 1n));
  assert.doesNotMatch(readText(bot.components.payload({ view: other }).components), /Tech Points/);

  const spend = () => {
    const staffClick = mockInteraction(member(NEUTRAL_ROLE, [{ id: NEUTRAL_ADMIN_ROLE_ID }])).interaction;
    staffClick.client = bot;
    return tech.remove(staffClick, "winter", member(), 10, "Upgrade purchase");
  };
  const attempts = await Promise.allSettled([spend(), spend()]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal(tech.balances(GUILD_ID, PLAYER).find(({ key }) => key === "winter").balance, 8);
});

test("/admin lists all staff actions for the bot admin and runs actions through the menu", async (t) => {
  const bot = await withBot(t);
  const rawGuild = { id: String(GUILD_ID), ownerId: String(PLAYER), members: { cache: new Map() } };
  const user = { id: "832827672287641630", username: "Bot admin" };
  const rawMember = Object.create(GuildMember.prototype, {
    id: { value: user.id },
    user: { value: user },
    guild: { value: rawGuild },
    permissions: { value: new PermissionsBitField(0n) },
  });
  let reply;
  let modal;
  const base = {
    guild: rawGuild,
    guildId: rawGuild.id,
    user,
    member: rawMember,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isModalSubmit: () => false,
    isMessageComponent: () => false,
    reply: (payload) => { reply = payload; },
    update: (payload) => { reply = payload; },
    deferUpdate() { this.deferred = true; },
    editReply: (payload) => { reply = payload; },
    showModal: (payload) => { modal = payload; },
  };
  const open = {
    ...base,
    isChatInputCommand: () => true,
    commandName: "admin",
  };
  const click = (control, value, overrides = {}) =>
    bot.handleInteraction({
      ...base,
      customId: control.custom_id,
      isMessageComponent: () => true,
      isStringSelectMenu: () => value !== undefined,
      values: [value],
      ...overrides,
    });
  const submit = (fields, overrides = {}) =>
    bot.handleInteraction({
      ...base,
      isModalSubmit: () => true,
      customId: modal.custom_id,
      fields,
      ...overrides,
    });
  const controls = (row = 1) => reply.components[row].components;
  const actionRows = () => reply.components.slice(1).map(({ components }) => components);
  const headerPart = (type) => reply.components[0].components.find((component) => component.type === type);
  const menuTitle = () => headerPart(ComponentType.TextDisplay).content;
  const navigation = () => reply.components[0].components
    .filter(({ type }) => type === ComponentType.ActionRow)
    .flatMap(({ components }) => components);
  const navButton = (label) => navigation().find((part) => part.label === label);
  const categoryButton = (key) => navigation().find(({ custom_id }) => custom_id.endsWith(`:${key}:nav_category`));
  const categorySelect = () => navigation().find(({ type }) => type === ComponentType.StringSelect);
  const navigate = (key, overrides) => categorySelect() ? click(categorySelect(), key, overrides) : click(categoryButton(key), undefined, overrides);
  const categoryKeys = () => categorySelect()?.options.map(({ value }) => value) ?? navigation()
    .filter(({ custom_id }) => custom_id.endsWith(":nav_category"))
    .map(({ custom_id }) => custom_id.split(":").at(-2));
  const countComponents = (parts) =>
    parts.reduce((count, part) => count + 1 + countComponents(part.components ?? []), 0);

  await bot.handleInteraction({ ...open, member: undefined });
  assert.match(reply.content, /admins and Neutral Admins only/);
  await bot.handleInteraction(open);
  assert.ok(reply.flags & MessageFlags.Ephemeral);
  assert.equal(reply.components[0].type, ComponentType.Container);
  assert.match(menuTitle(), /Needs Review/);
  assert.match(menuTitle(), /all caught up/);
  assert.deepEqual(actionRows().flat().map(({ label }) => label), ["Create new RP", "Applications (0)", "Trades (0)", "Diplomacy (0)", "Articles (0)", "Participant diaries"]);
  assert.equal(headerPart(ComponentType.MediaGallery).items[0].media.url, "attachment://menu-banner.jpg");
  assert.equal(reply.files[0].name, "menu-banner.jpg");
  assert.equal(categoryButton("home").style, ButtonStyle.Primary);
  assert.equal(categoryButton("home").disabled, true);
  await click(actionRows().flat().find(({ label }) => label === "Participant diaries"));
  assert.match(readText(reply.components), /No participants have written diaries yet/);
  await bot.handleInteraction(open);

  bot.db.execute(
    "INSERT INTO registration_requests (guild_id, user_id, created_at) VALUES (?, ?, 0)",
    [GUILD_ID, NEUTRAL_ROLE],
  );
  bot.db.execute(
    "INSERT INTO registration_requests (guild_id, user_id, created_at) VALUES (?, ?, 0)",
    [GUILD_ID + 1n, NEUTRAL_ROLE],
  );
  bot.db.execute(
    "INSERT INTO trades_offers (guild_id, proposer_id, recipient_id, status, gives, wants, large, created_at) " +
      "VALUES (?, ?, ?, 'accepted', 'Ore', 'Wood', 1, 0)",
    [GUILD_ID, PLAYER, NEUTRAL_ROLE],
  );
  await click(navButton("Refresh"));
  const [, applications, trades] = actionRows().flat();
  assert.equal(applications.label, "Applications (1)");
  assert.equal(trades.label, "Trades (1)");
  const panelsButton = categoryButton("panels");
  await click(applications);
  assert.match(readText(reply.components), /#1/);
  const pending = () => reply.components[0].components.find(({ type }) => type === ComponentType.ActionRow).components[0];
  assert.deepEqual(pending().options.map(({ value }) => value), ["1"]);
  await click(trades);
  const tradeSelect = reply.components[0].components.find(({ type }) => type === ComponentType.ActionRow).components[0];
  assert.equal(tradeSelect.type, ComponentType.StringSelect);
  assert.match(tradeSelect.options[0].description, /Ore/);
  await click(tradeSelect, tradeSelect.options[0].value);
  assert.match(readText(reply.components), /Ore/);
  await click(panelsButton);
  assert.deepEqual(actionRows().map(({ length }) => length), [5, 5, 5, 3]);
  assert.equal(actionRows()[0][0].style, ButtonStyle.Success);
  assert.ok(countComponents(reply.components) <= 40);
  const groups = [...bot.slashCommands.entries()].map(([name, { slashCommands }]) => ({
    name,
    options: slashCommands.filter(({ permission }) => permission),
  }));
  assert.deepEqual(categoryKeys(), ["home", ...groups.map(({ name }) => name)]);
  bot.components.stop();
  const bannerUrl = "https://cdn.discordapp.com/attachments/1/2/menu-banner.jpg";
  await navigate("points", {
    message: {
      id: String(NEUTRAL_ROLE),
      attachments: [{ name: "menu-banner.jpg", url: bannerUrl }],
    },
  });
  assert.match(menuTitle(), /Admin Panel · Points/);
  assert.equal(headerPart(ComponentType.MediaGallery).items[0].media.url, bannerUrl);
  assert.equal(reply.files, undefined);
  assert.equal(categoryButton("points").style, ButtonStyle.Primary);
  await click(categoryButton("home"));
  assert.match(menuTitle(), /Needs Review/);
  await click(categoryButton("points"));
  assert.match(menuTitle(), /Admin Panel · Points/);
  let actionCount = 0;
  for (const group of groups) {
    await navigate(group.name);
    const rows = actionRows();
    assert.ok(rows.every(({ length }) => length <= 5));
    const buttons = rows.flat();
    actionCount += buttons.length;
    const categoryMenu = reply;
    assert.equal(buttons.length, group.options.length);
    assert.ok(buttons.every(({ type }) => type === ComponentType.Button));
    for (const [index, command] of group.options.entries()) {
      if (!command.options?.length) continue;
      await click(buttons[index]);
      if (group.name === "panels" && command.options.some(({ name }) => ["panel", "button_id"].includes(name))) {
        assert.match(reply.content, /No panels yet/);
        reply = categoryMenu;
        continue;
      }
      if (group.name === "progress" && command.options.some(({ name }) => name === "track")) {
        assert.match(readText(reply.components), /No tracks yet/);
        reply = categoryMenu;
        continue;
      }
      assert.equal(modal.components.length, command.options.length);
      assert.ok(modal.components.every(({ type }) => type === ComponentType.Label));
    }
  }
  assert.equal(actionCount, 119);

  await navigate("registration");
  await click(actionRows().flat().find(({ label }) => label === "Approve"));
  assert.deepEqual(pending().options.map(({ value }) => value), ["1"]);

  await bot.handleInteraction(open);
  await click(categoryButton("server"));
  await click(actionRows().flat().find(({ label }) => label === "Neutral role"));
  assert.equal(modal.components[0].component.type, ComponentType.RoleSelect);
  await submit({
    getSelectedRoles: () => ({
      first: () => ({ id: String(NEUTRAL_ROLE), name: "Neutral Admin" }),
    }),
  });
  assert.match(menuTitle(), /Role.*Neutral Admin/);
  const [run] = controls();
  await click(run, undefined, {
    user: { id: String(PLAYER), username: "Player" },
    member: undefined,
  });
  assert.equal(await get_neutral_role_id(bot.db, GUILD_ID), null);
  await click(run);
  assert.equal(await get_neutral_role_id(bot.db, GUILD_ID), NEUTRAL_ROLE);
  assert.match(reply.content, /Neutral Admin role set/);
  await click(run);
  assert.match(reply.content, /no longer active/);

  await bot.handleInteraction(open);
  await click(categoryButton("rules"));
  await click(actionRows().flat().find(({ label }) => label === "Add page"));
  await submit({ getTextInputValue: () => "overview" });
  await click(controls()[0]);
  assert.match(modal.title, /page/i);
  assert.equal(modal.components[0].type, ComponentType.ActionRow);

  const player = { id: String(PLAYER), username: "Player" };
  const playerInput = { user: player, member: undefined };
  const openPlayer = {
    ...open,
    ...playerInput,
    commandName: "rp",
  };
  await bot.handleInteraction(openPlayer);
  assert.ok(reply.flags & MessageFlags.Ephemeral);
  assert.match(menuTitle(), /My Realm/);
  assert.match(menuTitle(), /Not applied/);
  assert.equal(actionRows()[0][0].label, "Apply for a nation");
  const nation = bot.db.execute(
    "INSERT INTO registration_nations (guild_id, name, tag) VALUES (?, 'Northreach', 'NR')",
    [GUILD_ID],
  );
  bot.db.execute(
    "INSERT INTO registration_requests (guild_id, user_id, status, nation_id, created_at) " +
      "VALUES (?, ?, 'approved', ?, 0)",
    [GUILD_ID, PLAYER, nation],
  );
  bot.db.execute("INSERT INTO points_totals (guild_id, user_id, points) VALUES (?, ?, 42)", [GUILD_ID, PLAYER]);
  await click(navButton("Refresh"), undefined, playerInput);
  assert.match(menuTitle(), /Nation\*\* · Northreach/);
  assert.match(menuTitle(), /Registration\*\* · Approved/);
  assert.match(menuTitle(), /Points\*\* · 42/);
  assert.match(menuTitle(), /Open trades\*\* · 1/);
  assert.equal(actionRows()[0][0].label, "Registration status");
  const playerGroups = groups.filter(({ name }) => !["articles", "server", "panels", "session", "clock", "tech_points", "tickets"].includes(name));
  assert.deepEqual(
    categoryKeys(),
    ["home", ...playerGroups.map(({ name }) => name)],
  );
  let playerActionCount = 0;
  for (const { name } of playerGroups) {
    await click(categoryButton(name), undefined, playerInput);
    playerActionCount += actionRows().flat().length;
  }
  assert.equal(playerActionCount, 35);
  await click(categoryButton("profile"), undefined, playerInput);
  await click(actionRows().flat().find(({ label }) => label === "Bio"), undefined, playerInput);
  assert.equal(modal.title, "Your profile bio");
  await submit({
    getTextInputValue: (id) => {
      assert.equal(id, modal.components[0].components[0].custom_id);
      return "Across the mountains";
    },
  }, playerInput);
  assert.equal(
    bot.db.fetchval(
      "SELECT bio FROM profiles_members WHERE guild_id = ? AND user_id = ?",
      [GUILD_ID, PLAYER],
    ),
    "Across the mountains",
  );
});

test("Create new RP guides staff through setup and posts a persistent player panel", async (t) => {
  const bot = await withBot(t);
  const channelId = "333333333333333333";
  const messageId = "444444444444444444";
  const rawGuild = { id: String(GUILD_ID), ownerId: String(PLAYER), name: guild.name };
  const user = { id: String(PLAYER), username: "Admin" };
  const rawMember = Object.create(GuildMember.prototype, {
    id: { value: user.id },
    user: { value: user },
    guild: { value: rawGuild },
    permissions: { value: new PermissionsBitField(PermissionsBitField.Flags.Administrator) },
  });
  let reply;
  let modal;
  let posted;
  const target = {
    id: channelId, guildId: rawGuild.id, type: ChannelType.GuildText,
    permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
    messages: { edit: async (id, payload) => {
      assert.equal(id, messageId);
      return target.send(payload);
    } },
    send(payload) {
      posted = payload;
      return { id: messageId, url: `https://discord.com/channels/${GUILD_ID}/${channelId}/${messageId}` };
    },
  };
  t.mock.method(bot.channels, "fetch", async () => target);
  const base = {
    guild: rawGuild, guildId: rawGuild.id, channelId, user, member: rawMember,
    isAutocomplete: () => false, isChatInputCommand: () => false,
    isModalSubmit: () => false, isMessageComponent: () => false,
    isStringSelectMenu: () => false,
    reply: (payload) => { reply = payload; },
    update: (payload) => { reply = payload; },
    editReply: (payload) => { reply = payload; },
    deferUpdate() { this.deferred = true; },
    deferReply() { this.deferred = true; },
    showModal(payload) { modal = payload; this.replied = true; },
  };
  const buttons = (nodes) => nodes.flatMap((node) =>
    node.type === ComponentType.Button ? [node] : buttons(node.components ?? []));
  const find = (label, payload = reply) => buttons(payload.components).find((button) => button.label === label);
  const click = (button, overrides = {}) => bot.handleInteraction({
    ...base, customId: button.custom_id, isMessageComponent: () => true, ...overrides,
  });
  const step = async (label, fields) => {
    await click(find(label));
    assert.equal(modal.title, label);
    await bot.handleInteraction({ ...base, isModalSubmit: () => true, customId: modal.custom_id, fields });
  };
  const editCharacter = async (oldName, oldDetails, { title, body }) => {
    const select = reply.components[0].components.find(({ type }) => type === ComponentType.ActionRow).components[0];
    const option = select.options.find(({ label }) => label === oldName);
    await click(select, { isStringSelectMenu: () => true, values: [option.value] });
    assert.equal(modal.title, "Edit character");
    assert.deepEqual(modal.components.map(({ component }) => component.value), [oldName, oldDetails]);
    await bot.handleInteraction({
      ...base, isModalSubmit: () => true, customId: modal.custom_id,
      fields: { getTextInputValue: (key) => ({ title, body })[key] },
    });
  };

  await bot.handleInteraction({ ...base, isChatInputCommand: () => true, commandName: "admin" });
  await click(find("Create new RP"));
  assert.equal(find("Publish RP panel").disabled, true);
  await step("RP details", {
    getTextInputValue: (key) => ({ title: "Winter campaign", key: "winter" })[key],
    getSelectedChannels: () => ({ first: () => target }),
  });
  await step("Scenario and rules", {
    getTextInputValue: (key) => ({
      scenario: "The northern roads are frozen.", general: "Respect the borders on the map.",
      fight: "Record battle outcomes.", mechanic2: "Winter supply costs double.",
    })[key] ?? "",
  });
  await step("Add mechanic", { getTextInputValue: (key) => key === "title" ? "Supply depots" : "Supply depots extend logistics range." });
  await step("Add mechanic", { getTextInputValue: (key) => key === "title" ? "Frozen crossings" : "Rivers freeze after three turns." });
  assert.match(readText(reply.components), /Additional mechanics: 2/);
  await step("Add character", { getTextInputValue: (key) => key === "title" ? "Captain Rowan" : "Leads the northern patrol." });
  await click(find("Edit character"));
  await editCharacter("Captain Rowan", "Leads the northern patrol.", { title: "Commander Rowan", body: "Defends the northern pass." });
  await step("Diplomacy procedures", {
    getTextInputValue: () => "",
    getSelectedUsers: () => new Map([[String(NEUTRAL_ROLE), {}]]),
  });
  await step("Trades and roster", { getTextInputValue: (key) => key === "trade" ? "List both sides of a deal." : "" });
  const publish = find("Publish RP panel");
  assert.equal(publish.disabled, false);
  await click(publish);
  assert.match(reply.content, /Published.*Winter campaign/);
  assert.equal(posted.flags, MessageFlags.IsComponentsV2);
  assert.match(readText(posted.components), /Day 1 progress\*\* ▱{10} 0% · Ready to start/);
  assert.equal(buttons(posted.components).length, 13);
  assert.equal(bot.db.fetchval("SELECT message_id FROM panel_messages WHERE guild_id = ?", [GUILD_ID]), BigInt(messageId));
  await click(publish);
  assert.match(reply.content, /already.*posted/);
  assert.equal(bot.db.fetchval("SELECT COUNT(*) FROM panel_messages"), 1);

  const player = { member: undefined, user: { id: String(NEUTRAL_ROLE), username: "Player" } };
  rawGuild.members = { cache: new Collection([[player.user.id, { id: player.user.id }]]) };
  rawGuild.channels = { cache: new Collection([[channelId, target]]) };
  bot.guilds.cache.set(rawGuild.id, rawGuild);
  await click(find("RP scenario", posted), player);
  assert.match(readText(reply.components), /northern roads are frozen/);
  assert.doesNotMatch(readText(reply.components), /Day 1 progress/);
  await click(find("Mechanics", posted), player);
  await click(find("Mechanic 2"), player);
  assert.match(readText(reply.components), /Winter supply costs double/);
  await click(find("Mechanics", posted), player);
  assert.ok(find("Supply depots"));
  await click(find("Frozen crossings"), player);
  assert.match(readText(reply.components), /Rivers freeze after three turns/);
  await click(find("Role Play Characters", posted), player);
  await click(find("Commander Rowan"), player);
  assert.match(readText(reply.components), /Defends the northern pass/);

  await bot.handleInteraction({ ...base, isChatInputCommand: () => true, commandName: "admin" });
  await click(find("RP Setup"));
  await step("Add mechanic", {
    getTextInputValue: (key) => ({ panel: "winter", title: "Rail lines", details: "Rail lines move supplies twice as fast." })[key],
  });
  await click(find("Run action"));
  assert.match(reply.content, /Added \*\*Rail lines\*\*/);
  await click(find("Mechanics", posted), player);
  await click(find("Rail lines"), player);
  assert.match(readText(reply.components), /Rail lines move supplies twice as fast/);

  await bot.handleInteraction({ ...base, isChatInputCommand: () => true, commandName: "admin" });
  await click(find("RP Setup"));
  await step("Add character", {
    getTextInputValue: (key) => ({ panel: "winter", character_name: "Mira", details: "Charts routes through the mountains." })[key],
  });
  await click(find("Run action"));
  assert.match(reply.content, /Added \*\*Mira\*\*/);
  await bot.handleInteraction({ ...base, isChatInputCommand: () => true, commandName: "admin" });
  await click(find("RP Setup"));
  await step("Edit character", { getTextInputValue: () => "winter" });
  await click(find("Run action"));
  await editCharacter("Mira", "Charts routes through the mountains.", { title: "Scout Mira", body: "Guides travelers through the mountain pass." });
  assert.match(reply.content, /Updated \*\*Scout Mira\*\*/);
  await click(find("Role Play Characters", posted), player);
  assert.equal(find("Mira"), undefined);
  await click(find("Scout Mira"), player);
  assert.match(readText(reply.components), /Guides travelers through the mountain pass/);

  await click(find("Trades", posted), player);
  assert.match(readText(reply.components), /List both sides/);
  await click(find("Offer a trade"), player);
  assert.equal(modal.title, "Offer");
  await click(find("War procedures", posted), player);
  await click(find("Court-martial"), player);
  assert.equal(modal.title, "Court-martial");
  assert.equal(modal.components[1].component.custom_id, "nations");
  await click(find("Peace treaty"), player);
  await click(find("Open private discussion"), player);
  assert.equal(modal.title, "Peace treaty");
  assert.equal(modal.components[0].component.type, ComponentType.UserSelect);

  await bot.handleInteraction({ ...base, ...player, isChatInputCommand: () => true, commandName: "rp" });
  await click(find("Rules and mechanics"), player);
  assert.ok(reply.flags & MessageFlags.Ephemeral);
  assert.match(readText(reply.components), /Respect the borders on the map/);
  const section = reply.components[0].components.find(({ type }) => type === ComponentType.ActionRow).components[0];
  assert.ok(section.options.some(({ label }) => label === "Fight rules"));
  assert.ok(section.options.some(({ label }) => label === "Rail lines"));
  await click(section, { ...player, isStringSelectMenu: () => true, values: ["mechanic-5"] });
  assert.match(readText(reply.components), /Rail lines move supplies twice as fast/);

  await bot.handleInteraction({ ...base, ...player, isChatInputCommand: () => true, commandName: "rp" });
  await click(find("RP progress"), player);
  assert.ok(reply.flags & MessageFlags.Ephemeral);
  assert.match(readText(reply.components), /Day progress\*\* ▱{10} 0%/);

  await bot.handleInteraction({ ...base, ...player, isChatInputCommand: () => true, commandName: "rp" });
  await click(find("Diplomacy"), player);
  await click(find("New request"), player);
  assert.match(readText(reply.components), /New diplomacy request.*\n.*Winter campaign/);
  await click(find("Escalation"), player);
  assert.equal(modal.title, "Escalation");

  const oldScenario = find("RP scenario", posted);
  const buttonId = Number(oldScenario.custom_id.split(":").at(-1));
  await bot.panels.store.update_panel(GUILD_ID, "winter", { accent: 0x8b5cf6 });
  await bot.panels.store.update_page(GUILD_ID, "winter", "home", { body: "The winter campaign begins." });
  await bot.panels.store.update_button(GUILD_ID, buttonId, { label: "Campaign scenario" });
  assert.deepEqual(await bot.panels.refresh({ ...guild, get_channel_or_thread: () => null }, "winter"), [1, 0]);
  assert.match(readText(posted.components), /winter campaign begins/);
  assert.equal(posted.components[0].accent_color, 0x8b5cf6);
  assert.equal(find("Campaign scenario", posted).custom_id, oldScenario.custom_id);
  await click(oldScenario, player);
  assert.match(readText(reply.components), /northern roads are frozen/);

  const openPlayer = () => bot.handleInteraction({ ...base, ...player, isChatInputCommand: () => true, commandName: "rp" });
  const selectFromReply = () => reply.components[0].components.find(({ type }) => type === ComponentType.ActionRow).components[0];
  await openPlayer();
  await click(find("Role Play Characters"), player);
  const characters = selectFromReply();
  assert.deepEqual(characters.options.map(({ label }) => label), ["Commander Rowan", "Scout Mira"]);
  await click(characters, { ...player, isStringSelectMenu: () => true, values: [characters.options[1].value] });
  assert.ok(reply.flags & MessageFlags.Ephemeral);
  assert.match(readText(reply.components), /Guides travelers through the mountain pass/);

  const registration = bot.get_cog("Registration");
  registration.initializeRoster(GUILD_ID);
  const canada = bot.db.fetchval("SELECT id FROM registration_nations WHERE guild_id = ? AND name = 'Canada'", [GUILD_ID]);
  const winter = await bot.panels.store.get_panel(GUILD_ID, "winter");
  const direct = mockInteraction(member(NEUTRAL_ROLE)).interaction;
  await assert.rejects(registration.submit(direct, [canada], "", winter.id), /confirm you’ve read/);

  const reviewMaterial = async (lastProfileDetails) => {
    await openPlayer();
    await click(find("Apply for a nation"), player);
    for (const details of [
      /northern roads are frozen/, /Respect the borders/, /Record battle outcomes/, /List both sides/,
      /Winter supply costs double/, /Supply depots extend/, /Rivers freeze/, /Rail lines move/,
      /Defends the northern pass/, lastProfileDetails,
    ]) {
      assert.match(readText(reply.components), details);
      assert.equal(find("Submit"), undefined);
      await click(find("I’ve read this"), player);
    }
    const nations = reply.components[0].components.flatMap(({ components }) => components ?? [])
      .find(({ options }) => options?.some(({ label }) => label === "Canada"));
    const option = nations.options.find(({ label }) => label === "Canada");
    await click(nations, { ...player, isStringSelectMenu: () => true, values: [option.value] });
  };
  await reviewMaterial(/Guides travelers through the mountain pass/);
  await bot.panels.store.update_page(GUILD_ID, "winter", "character-2", { body: "Leads the summer expedition." });
  await click(find("Submit"), player);
  assert.match(readText(reply.components), /confirm you’ve read the current RP material/);
  assert.equal(bot.db.fetchval("SELECT COUNT(*) FROM registration_requests"), 0);
  await reviewMaterial(/Leads the summer expedition/);
  await click(find("Submit"), player);
  assert.equal(bot.db.fetchval("SELECT panel_id FROM registration_requests"), winter.id);
});

test("older RP panels gain a character section without replacing existing buttons", async (t) => {
  const bot = await withBot(t);
  const { db, panels: { store } } = bot;
  const legacy = sessionPanel({ key: "legacy", title: "Legacy campaign" });
  legacy.pages = legacy.pages.filter(({ key }) => key !== "role-play-characters");
  const home = legacy.pages.find(({ key }) => key === "home");
  home.buttons = home.buttons.filter(({ target }) => !["role-play-characters", "clock_progress"].includes(target));
  while (home.buttons.length < 20) home.buttons.push({ label: "Custom info", action: "text", text: "More information" });
  await import_panel(store, GUILD_ID, legacy);
  await store.create_panel(GUILD_ID, "guide", "Server guide");
  const panel = await store.get_panel(GUILD_ID, "legacy");
  const homePage = await store.get_page(panel.id, "home");
  const before = await store.list_buttons(homePage.id);

  db.execute("UPDATE schema_migrations SET version = 2 WHERE namespace = 'session'");
  db.migrate();
  const after = await store.list_buttons(homePage.id);
  assert.deepEqual(after.slice(0, -1), before);
  assert.equal(after.at(-1).label, "Role Play Characters");
  assert.equal(after.at(-1).target, "role-play-characters");
  const exported = await export_panel(store, GUILD_ID, "legacy");
  await import_panel(store, GUILD_ID, exported, { overwrite: true });
  const guide = await store.get_panel(GUILD_ID, "guide");
  assert.equal(await store.get_page(guide.id, "role-play-characters"), null);

  let refreshed;
  t.mock.method(bot, "get_guild", () => ({
    ...guild,
    get_channel_or_thread: () => ({
      get_partial_message: () => ({ edit: async ({ view }) => { refreshed = bot.components.payload({ view }); } }),
    }),
  }));
  db.execute("INSERT INTO panel_messages (guild_id, panel_id, channel_id, message_id) VALUES (?, ?, ?, ?)", [GUILD_ID, panel.id, 10, 11]);
  await bot.get_cog("Clock").restore();
  const buttonIds = refreshed.components[0].components.flatMap(({ components }) => components ?? []).map(({ custom_id }) => custom_id);
  assert.ok(buttonIds.includes(`tcr:pb:${after.at(-1).id}`));

  const session = bot.get_cog("Session");
  const staff = mockInteraction(member(PLAYER, [], true)).interaction;
  staff.client = bot;
  await session.characterAdd(staff, "legacy", "Rowan", "A defender of the northern pass.");
  assert.deepEqual(store.list_linked_pages(GUILD_ID, panel.id, "role-play-characters").map(({ title }) => title), ["Rowan"]);
  await import_panel(store, GUILD_ID, sessionPanel({ key: "summer", title: "Summer campaign" }));
  const summer = await store.get_panel(GUILD_ID, "summer");
  assert.deepEqual(store.list_linked_pages(GUILD_ID, summer.id, "role-play-characters"), []);
  const view = await bot.panels.build_view(guild, member(), "summer", "role-play-characters");
  assert.match(readText(bot.components.payload({ view }).components), /No characters have been added yet/);
});

test("player RP menus list only accessible published campaigns and recheck access when opened", async (t) => {
  const bot = await withBot(t);
  const rules = bot.get_cog("Rules");
  const progress = bot.get_cog("Progress");
  const channels = new Collection();
  const visible = new Set([10, 11]);
  const rawGuild = {
    id: String(GUILD_ID), channels: { cache: channels },
    members: { cache: new Collection([[String(PLAYER), { id: String(PLAYER) }]]) },
  };
  bot.guilds.cache.set(rawGuild.id, rawGuild);
  for (const [key, channelId] of [["winter", 10], ["spring", 11], ["staff-only", 12], ["draft", null]]) {
    await import_panel(bot.panels.store, GUILD_ID, sessionPanel({
      key, title: key, general: `Rules for ${key}`, mechanic1: "A mechanic for players", mechanic2: "A hidden mechanic",
      characters: [{ title: `${key} character`, body: `Profile for ${key}` }],
    }));
    const id = bot.get_cog("Session").panelId(GUILD_ID, key);
    bot.db.execute("UPDATE panel_pages SET visible = 0 WHERE panel_id = ? AND key = 'mechanic-2'", [id]);
    if (channelId === null) continue;
    channels.set(String(channelId), {
      type: ChannelType.GuildText,
      permissionsFor: () => new PermissionsBitField(visible.has(channelId)
        ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] : []),
    });
    bot.db.execute("INSERT INTO panel_messages (guild_id, panel_id, channel_id, message_id) VALUES (?, ?, ?, ?)",
      [GUILD_ID, id, channelId, channelId + 100]);
  }
  bot.db.execute("INSERT INTO rules_pages (guild_id, key, title, body) VALUES (?, 'server', 'Server conduct', 'Be respectful.')", [GUILD_ID]);

  const response = mockInteraction();
  const recentView = () => response.replies.at(-1)[0].view;
  const selector = () => recentView().children[0].children
    .flatMap((item) => item.children ?? []).find((item) => item.builder?.data.type === ComponentType.StringSelect);

  await rules.list_(response.interaction);
  assert.deepEqual(selector().toJSON().options.map(({ label }) => label), ["Server rules", "spring", "winter"]);
  await selector().callback(response.interaction, ["winter"]);
  assert.match(readText(bot.components.payload({ view: recentView() }).components), /Rules for winter/);
  assert.ok(selector().toJSON().options.some(({ value }) => value === "mechanic-1"));
  assert.ok(!selector().toJSON().options.some(({ value }) => value === "mechanic-2"));
  await assert.rejects(rules.show(response.interaction, "staff-only/general"), /doesn't exist/);
  await rules.show(response.interaction, "server");
  assert.match(readText(bot.components.payload({ view: recentView() }).components), /Be respectful/);

  await rules.characters(response.interaction);
  const characterPanelPicker = selector();
  assert.deepEqual(characterPanelPicker.toJSON().options.map(({ value }) => value), ["spring", "winter"]);
  await characterPanelPicker.callback(response.interaction, ["spring"]);
  assert.deepEqual(selector().toJSON().options.map(({ label }) => label), ["spring character"]);
  const characterPicker = selector();
  visible.delete(11);
  await assert.rejects(characterPicker.callback(response.interaction, [characterPicker.toJSON().options[0].value]), /no longer available/);
  visible.add(11);

  await progress.rpProgress(response.interaction);
  const progressPicker = selector();
  assert.deepEqual(progressPicker.toJSON().options.map(({ value }) => value), ["spring", "winter"]);
  visible.delete(11);
  await assert.rejects(progressPicker.callback(response.interaction, ["spring"]), /no longer available/);
  await progressPicker.callback(response.interaction, ["winter"]);
  assert.match(readText(bot.components.payload({ view: recentView() }).components), /winter · RP progress[\s\S]*Day progress/);
});

test("RP character approval grants a dedicated role and unlocks only that RP’s configured tools", async (t) => {
  const bot = await withBot(t);
  const characters = bot.get_cog("Characters");
  const registration = bot.get_cog("Registration");
  const session = bot.get_cog("Session");
  const trades = bot.get_cog("Trades");
  const otherId = PLAYER + 1n;
  const roleId = "712345678901234567";
  const rawRole = { id: roleId, editable: true, permissions: new PermissionsBitField() };
  let grantFails = true;
  const members = new Collection([PLAYER, otherId].map((id) => {
    const cache = new Collection();
    return [String(id), { user: { bot: false }, roles: {
      cache,
      async add(role) {
        if (grantFails) throw new Error("Discord role delivery failed");
        cache.set(role, rawRole);
      },
      async remove(role) { cache.delete(role); },
    } }];
  }));
  const roleCache = new Collection();
  const channels = new Collection();
  const rawGuild = {
    id: String(GUILD_ID), channels: { cache: channels },
    members: { cache: members, fetch: async ({ user }) => members.get(user) },
    roles: {
      cache: roleCache,
      fetch: async (id) => roleCache.get(id),
      create: async ({ name, permissions }) => {
        assert.equal(name, "Winter Banking Union");
        assert.deepEqual(permissions, []);
        roleCache.set(roleId, rawRole);
        return rawRole;
      },
    },
  };
  bot.guilds.cache.set(rawGuild.id, rawGuild);
  t.mock.method(bot, "get_user", () => ({ send: async () => {} }));
  t.mock.method(trades.threads, "sync", async () => null);
  const panels = [];
  for (const [key, channelId] of [["winter", 10], ["summer", 11]]) {
    await import_panel(bot.panels.store, GUILD_ID, sessionPanel({
      key, title: key, characters: [{ title: "Banking Union", body: `Banking for ${key}` }],
    }));
    const panel = await bot.panels.store.get_panel(GUILD_ID, key);
    panels.push(panel);
    channels.set(String(channelId), { type: ChannelType.GuildText, permissionsFor: () =>
      new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]) });
    bot.db.execute("INSERT INTO panel_messages (guild_id, panel_id, channel_id, message_id) VALUES (?, ?, ?, ?)",
      [GUILD_ID, panel.id, channelId, channelId + 100]);
  }
  const [winter, summer] = panels;
  const [character] = characters.pages(winter);
  const staff = member(otherId + 1n, [], true);
  staff.guild = { ...guild, me: { guild_permissions: { manage_roles: true } } };

  function actor(user) {
    const { interaction, replies } = mockInteraction(user);
    interaction.client = bot;
    interaction.guild = user.guild;
    interaction.response.send_modal = (modal) => replies.push([{ modal }]);
    return { interaction, last: () => replies.at(-1)?.[0] };
  }
  const controls = ({ view }) => view.children[0].children.flatMap((item) => item.children ?? []);
  const fields = (values) => ({
    getTextInputValue: (id) => values[id] ?? "",
    getStringSelectValues: (id) => values[id] ?? [],
    getSelectedRoles: () => null,
    getSelectedUsers: (id) => new Map(values[id].map((userId) => [String(userId), {}])),
  });
  const admin = actor(staff);
  await session.configureCharacter(admin.interaction);
  await controls(admin.last())[0].callback(admin.interaction, [winter.key]);
  await controls(admin.last())[0].callback(admin.interaction, [String(character.id)]);
  const config = admin.last().modal;
  assert.equal(config.toJSON().components.length, 5);
  await config.on_submit(admin.interaction, fields({ newRole: "Winter Banking Union", seats: "1", tools: ["fees", "loans"] }));
  assert.equal(String(characters.config(character.id).role_id), roleId);
  assert.equal(characters.openCharacters(summer).length, 0);

  const applicant = member();
  const player = actor(applicant);
  await openCommandMenu(player.interaction, "player");
  const homeLabels = () => player.last().view.children.slice(1).flatMap((row) => row.children.map(({ builder }) => builder.data.label));
  assert.ok(!homeLabels().includes("Character tools"));
  await registration.applyForCharacter(player.interaction);
  await controls(player.last())[0].callback(player.interaction, [String(character.id)]);
  await player.last().modal.on_submit(player.interaction, fields({ note: "I can manage campaign loans." }));
  const application = characters.activeApplication(GUILD_ID, winter.id, PLAYER);
  assert.equal(application.status, "pending");
  await assert.rejects(characters.submitApplication(player.interaction, winter.id, character.id, ""), /already have/);
  await assert.rejects(characters.requireTool(player.interaction, winter.id, "fees"), /does not have/);
  await session.characterApplications(admin.interaction);
  await controls(admin.last())[0].callback(admin.interaction, [String(application.id)]);
  const approve = controls(admin.last()).find(({ builder }) => builder.data.label === "Approve");
  await assert.rejects(approve.callback(admin.interaction), /role delivery failed/);
  assert.equal(characters.application(GUILD_ID, application.id).status, "pending");
  grantFails = false;
  await approve.callback(admin.interaction);
  assert.ok(members.get(String(PLAYER)).roles.cache.has(roleId));
  assert.equal(characters.application(GUILD_ID, application.id).status, "approved");
  await assert.rejects(bot.panels.store.delete_panel(GUILD_ID, winter.key), /Resolve active character assignments/);
  applicant.roles = [{ id: roleId }];
  const outsider = actor(member(otherId, [{ id: roleId }]));
  await assert.rejects(characters.requireTool(outsider.interaction, winter.id, "fees"), /does not have/);
  await assert.rejects(characters.requireTool(player.interaction, summer.id, "fees"), /does not have/);
  await openCommandMenu(player.interaction, "player");
  assert.ok(homeLabels().includes("Character tools"));
  await registration.characterTools(player.interaction);
  const tools = controls(player.last());
  assert.deepEqual(tools.map(({ builder }) => builder.data.label), ["Set trade fees", "Issue loans"]);
  await tools[0].callback(player.interaction);
  const fee = player.last().modal;
  await fee.on_submit(player.interaction, fields({ terms: "2 coins per shipment" }));
  assert.equal(characters.feeTerms(winter.id), "2 coins per shipment");
  assert.equal(characters.feeTerms(summer.id), "");

  await trades.offer_cmd(player.interaction, member(otherId), winter.key);
  const offer = player.last().modal;
  assert.match(readText(offer.toJSON().components), /2 coins per shipment/);
  await offer.on_submit(player.interaction, fields({ gives: "Ore", wants: "Grain" }));
  const savedOffer = await trades.offer(GUILD_ID, 1);
  assert.equal(savedOffer.panel_id, winter.id);
  await fee.on_submit(player.interaction, fields({ terms: "3 coins per shipment" }));
  assert.match(trades.rpTerms(await trades.offer(GUILD_ID, savedOffer.id)), /2 coins per shipment/);
  await assert.rejects(trades.create_offer(player.interaction, otherId, "Ore", "Grain", "",
    { panelId: winter.id, fee: "2 coins per shipment" }), /fee changed/);

  await tools[1].callback(player.interaction);
  const loan = player.last().modal;
  await loan.on_submit(player.interaction, fields({ borrower: [otherId], amount: "100 coins", terms: "110 coins on day 10" }));
  await registration.myRPLoans(outsider.interaction);
  assert.match(readText(bot.components.payload(outsider.last()).components), /110 coins on day 10/);
  await characters.decide(admin.interaction, application.id, "revoked");
  assert.ok(!members.get(String(PLAYER)).roles.cache.has(roleId));
  await assert.rejects(fee.on_submit(player.interaction, fields({ terms: "10 coins" })), /does not have/);
  await openCommandMenu(player.interaction, "player");
  assert.ok(!homeLabels().includes("Character tools"));
});

test("RP timeline and map snapshots remain isolated to their panel", async (t) => {
  const bot = await withBot(t);
  const session = bot.get_cog("Session");
  const { interaction, replies } = mockInteraction(member(PLAYER, [], true));
  for (const key of ["winter", "summer"]) {
    await import_panel(bot.panels.store, GUILD_ID, sessionPanel({ title: key, key }));
  }
  await session.timelineAdd(interaction, "winter", "2026-12-16", "Armistice");
  await session.timelineAdd(interaction, "winter", "2026-12-01", "Opening day");
  await session.timelineAdd(interaction, "summer", "2026-05-05", "Summer event");
  await assert.rejects(session.timelineEdit(interaction, "summer", 1, "2026-12-16", "Incorrect panel"), /not found/);
  await assert.rejects(session.timelineAdd(interaction, "winter", "2026-02-31", "Invalid date"), /valid event date/);
  await session.showTimeline({ interaction, panel: "winter" });
  const timeline = readText(bot.components.payload(replies.at(-1)[0]).components);
  assert.match(timeline, /Opening day[\s\S]*Armistice/);
  assert.doesNotMatch(timeline, /Summer event/);

  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/M1sAAAAASUVORK5CYII=", "base64");
  const upload = { size: image.length, read: async () => image };
  await session.mapUpload(interaction, "winter", "Initial map", upload);
  await session.mapUpload(interaction, "winter", "Later map", upload);
  await session.mapMove(interaction, "winter", 2, 1);
  await assert.rejects(session.mapRemove(interaction, "summer", 2), /not found/);
  await session.showMaps({ interaction, panel: "winter" });
  const map = bot.components.payload(replies.at(-1)[0]);
  assert.match(readText(map.components), /Later map.*Snapshot #2/);
  assert.deepEqual(map.files[0].attachment, image);
  const panelId = session.panelId(GUILD_ID, "winter");
  await bot.get_cog("Clock").openControl(interaction, panelId, "map");
  assert.match(readText(bot.components.payload(replies.at(-1)[0]).components), /Initial map.*Snapshot #1/);
});

test("RP diplomacy keeps requests private until approval and keeps secret treaties off public profiles", async (t) => {
  const bot = await withBot(t);
  const session = bot.get_cog("Session");
  const war = bot.get_cog("War");
  const profiles = bot.get_cog("Profiles");
  const target = "444444444444444444";
  const moderator = String(NEUTRAL_ROLE);
  const roleId = "1580491405342671040";
  const threadId = "333333333333333333";
  await import_panel(bot.panels.store, GUILD_ID, sessionPanel({ title: "Winter", key: "winter", admins: [moderator] }));
  const { interaction, replies } = mockInteraction();
  const invited = [];
  const sent = [];
  const decisions = [];
  const requested = [];
  const thread = {
    id: threadId, type: ChannelType.PrivateThread, guildId: String(GUILD_ID), archived: false,
    members: { add: async (id) => invited.push(id) },
    messages: { edit: async (id, message) => decisions.push(message) },
    send: async (message) => { sent.push(message); return { id: String(sent.length) }; },
    setArchived: async (value) => { thread.archived = value; },
  };
  const parent = {
    guildId: String(GUILD_ID), type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    guild: {
      members: { fetch: async () => ({ user: { bot: false } }) },
      roles: { cache: new Collection([[roleId, { members: new Collection([[moderator, {}]]) }]]) },
    },
    threads: { create: async (options) => {
      requested.push(options);
      return thread;
    } },
  };
  t.mock.method(bot.channels, "fetch", async (id) => id === threadId ? thread : parent);
  let modal;
  interaction.response.send_modal = async (value) => { modal = value; };
  await session.openDiscussion({ interaction, panel: "winter" }, "peace");
  assert.equal(modal.toJSON().components[3].component.type, ComponentType.StringSelect);
  await modal.on_submit(interaction, {
    getSelectedUsers: () => new Map([[target, {}]]),
    getTextInputValue: (key) => key === "minutes" ? "1" : "Discuss an in-game armistice. @everyone",
    getStringSelectValues: () => ["secret"],
  });
  assert.equal(requested[0].type, ChannelType.PrivateThread);
  assert.equal(requested[0].invitable, false);
  assert.deepEqual(invited, [String(PLAYER), target, moderator]);
  assert.match(sent[0].content, /<@&1580491405342671040>/);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], roles: ["1580491405342671040"], users: [String(PLAYER), target], repliedUser: false });
  assert.match(readText(sent[1].components), /in-game armistice/);
  assert.equal(sent[1].components.at(-1).components[0].custom_id, "tcr:ticket:close");
  assert.doesNotMatch(sent[0].content, /armistice/);
  assert.doesNotMatch(replies.at(-1)[0], /armistice/);
  const item = await war.item(GUILD_ID, 1);
  assert.equal(item.status, "pending");
  assert.equal(item.visibility, "secret");
  assert.deepEqual(await war.profileEntries(GUILD_ID, PLAYER, member()), []);

  const review = sent[1].components[0].components.find(({ type }) => type === ComponentType.ActionRow);
  const approve = review.components.find(({ label }) => label === "Approve");
  const announcements = [];
  const decision = (viewer, button = approve) => {
    const { interaction } = mockInteraction(viewer);
    interaction.client = bot;
    interaction.guild = { ...guild, get_channel: (id) => id === 10
      ? { id, send: async (message) => announcements.push(message) }
      : { get_partial_message: () => ({ edit: async () => {} }) } };
    return bot.components.route({
      customId: button.custom_id, component: button,
      isModalSubmit: () => false, isMessageComponent: () => true, isStringSelectMenu: () => false,
    }, interaction, bot.dynamicItems);
  };
  await decision(member(PLAYER, [], true));
  assert.equal((await war.item(GUILD_ID, 1)).status, "pending");
  await decision(member(NEUTRAL_ROLE));
  assert.equal((await war.item(GUILD_ID, 1)).status, "pending");
  const reviewer = member(NEUTRAL_ROLE, [{ id: roleId }]);
  await decision(reviewer);
  assert.equal((await war.item(GUILD_ID, 1)).status, "active");
  assert.deepEqual(announcements, []);
  assert.match(readText(decisions[0].components), /in-game armistice[\s\S]*Approved by/);
  assert.equal(decisions[0].components[0].components.some(({ type }) => type === ComponentType.ActionRow), false);
  assert.equal(decisions[0].components.at(-1).components[0].custom_id, "tcr:ticket:close");
  for (const [ownerId, viewer] of [[PLAYER, member()], [BigInt(target), member(BigInt(target))]]) {
    const profile = mockInteraction(viewer);
    await profiles.view(profile.interaction, member(ownerId));
    const payload = bot.components.payload(profile.replies.at(-1)[0]);
    assert.ok(payload.flags & MessageFlags.Ephemeral);
    assert.match(readText(payload.components), /Peace treaty #1.*secret/);
  }
  const outsider = member(PLAYER + 1n);
  assert.deepEqual(await war.profileEntries(GUILD_ID, PLAYER, outsider), []);
  assert.deepEqual(await war.approvedItems(GUILD_ID, outsider, { war: false }), []);

  thread.archived = true;
  bot.db.execute("UPDATE timers SET fire_at = 0 WHERE id = ?", [item.timer_id]);
  bot.scheduler.start();
  for (let tries = 0; tries < 20 && sent.length < 3; tries++) await setTimeout(25);
  assert.equal(thread.archived, false);
  assert.match(sent[2].content, /cooldown.*ended/);
  assert.deepEqual(sent[2].allowedMentions.users, [String(PLAYER), target]);

  const publicThread = { ...thread, id: "333333333333333334", archived: false };
  parent.threads.create = async () => publicThread;
  t.mock.method(bot.channels, "fetch", async (id) => id === publicThread.id ? publicThread : parent);
  await session.createDiscussion(mockInteraction().interaction, "winter", "escalation", {
    participants: [target], notes: "Public escalation reason", minutes: "2",
  });
  assert.deepEqual(await war.profileEntries(GUILD_ID, PLAYER, outsider), []);
  const publicReview = sent.at(-1).components[0].components.find(({ type }) => type === ComponentType.ActionRow);
  await decision(reviewer, publicReview.components[0]);
  assert.equal(announcements.length, 1);
  assert.match(readText(bot.components.payload(announcements[0]).components), /War escalation[\s\S]*Public escalation reason/);
  assert.match((await war.profileEntries(GUILD_ID, PLAYER, outsider))[0].text, /War escalation #2/);
});

test("standard war declarations require an approved, cooled escalation in the same RP", async (t) => {
  const bot = await withBot(t);
  const war = bot.get_cog("War");
  const target = 444444444444444444n;
  const { interaction } = mockInteraction();
  const options = { panelId: 1, target: String(target), notes: "RP event", visibility: "public", reviewers: [String(NEUTRAL_ROLE)] };
  const reserve = (kind, surprise = false) => war.reserveProcedure(interaction, { ...options, kind, surprise });
  assert.throws(() => reserve("war"), /requires an approved war escalation/);
  const surprise = reserve("war", true);
  assert.equal((await war.item(GUILD_ID, surprise)).surprise, 1);
  const escalation = reserve("escalation");
  bot.db.execute("UPDATE war_items SET status = 'active', cooldown_until = ? WHERE id = ?", [Date.now() / 1000 + 60, escalation]);
  assert.throws(() => reserve("war"), /cooldown ends/);
  bot.db.execute("UPDATE war_items SET cooldown_until = 0 WHERE id = ?", [escalation]);
  assert.doesNotThrow(() => reserve("war"));
  assert.throws(() => war.checkProcedure(GUILD_ID, 2, "war", PLAYER, target, false), /requires an approved war escalation/);
  const deescalation = reserve("deescalation");
  bot.db.execute("UPDATE war_items SET status = 'active' WHERE id = ?", [deescalation]);
  assert.throws(() => reserve("war"), /requires an approved war escalation/);
  assert.deepEqual((await war.profileEntries(GUILD_ID, target, member(PLAYER + 1n))).map(({ text }) => text.split(" #")[0]), ["War de-escalation", "War escalation"]);
});

test("players complete distinct offers and staff inspect them when private threads are unavailable", async (t) => {
  const bot = await withBot(t);
  const trades = bot.get_cog("Trades");
  const sent = [];
  const channel = {
    id: 10,
    send: async ({ view }) => {
      sent.push(bot.components.payload({ view }));
      return { id: sent.length };
    },
    get_partial_message: () => ({ edit: async () => {} }),
  };
  const server = { ...guild, get_channel: () => channel };
  const withServer = (user) => {
    const { interaction, replies } = mockInteraction(user);
    interaction.guild = server;
    return { interaction, replies };
  };
  bot.db.execute("INSERT INTO trades_settings (guild_id, channel_id, large_threshold) VALUES (?, 10, 1)", [GUILD_ID]);
  const [first, second] = await Promise.all([
    trades.create_offer(withServer().interaction, NEUTRAL_ROLE, "Gold\nIron", "Grain", "First offer"),
    trades.create_offer(withServer().interaction, NEUTRAL_ROLE, "Tools", "Wood", "Second offer"),
  ]);
  assert.notEqual(first, second);
  assert.equal(sent.length, 0);
  const inbox = withServer(member(NEUTRAL_ROLE));
  await trades.mine(inbox.interaction);
  const selector = inbox.replies[0][0].view.children[0].children[2].children[0];
  assert.deepEqual(new Set(selector.toJSON().options.map(({ value }) => Number(value))), new Set([first, second]));
  assert.equal(inbox.replies[0][0].ephemeral, true);
  await selector.callback(inbox.interaction, [String(first)]);
  const detail = inbox.replies.at(-1)[0].view.children[0].children[2].children;
  await detail.find((button) => button.builder.data.label === "Accept").callback(inbox.interaction);
  await trades.button_action(withServer(member(NEUTRAL_ROLE)).interaction, "a", second);

  const staff = withServer(member(PLAYER + 100n, [{ id: NEUTRAL_ADMIN_ROLE_ID }]));
  await trades.review(staff.interaction);
  const queue = staff.replies[0][0].view.children[0].children[2].children[0];
  assert.equal(queue.toJSON().options.length, 2);
  await queue.callback(staff.interaction, [String(first)]);
  const reviewDetail = staff.replies.at(-1)[0];
  assert.match(readText(bot.components.payload(reviewDetail).components), /Completed[\s\S]*First offer/);
  assert.deepEqual(reviewDetail.view.children[0].children[2].children.map((button) => button.builder.data.label), ["Back to trades"]);
  assert.equal((await trades.offer(GUILD_ID, first)).status, "completed");
  assert.equal((await trades.offer(GUILD_ID, second)).status, "completed");
  assert.equal(sent.length, 0);
  const stranger = withServer(member(PLAYER + 800n));
  await trades.mine(stranger.interaction);
  assert.match(readText(bot.components.payload(stranger.replies.at(-1)[0]).components), /no trades/);
});

test("treaty proposals reach staff and approval preserves visibility", async (t) => {
  const bot = await withBot(t);
  const war = bot.get_cog("War");
  const notifications = [];
  const announcements = [];
  const reviewChannel = {
    id: 11,
    send: async ({ view }) => { notifications.push(bot.components.payload({ view })); return { id: 12 }; },
    get_partial_message: () => ({ edit: async () => {} }),
  };
  const publicChannel = { id: 13, send: async (payload) => announcements.push(payload) };
  const server = { ...guild, get_channel: (id) => id === 11 ? reviewChannel : id === 13 ? publicChannel : null };
  const staff = mockInteraction(member(PLAYER, [], true));
  staff.interaction.guild = server;
  bot.db.execute("INSERT INTO war_settings (guild_id, review_channel_id, public_channel_id) VALUES (?, 11, 13)", [GUILD_ID]);
  await war.propose(staff.interaction, member(NEUTRAL_ROLE), { value: "peace" }, "Private terms stay private.", { value: "private" });
  assert.equal(notifications.length, 1);
  assert.match(readText(notifications[0].components), /Private terms stay private/);
  const proposal = notifications[0].components[0].components.find(({ type }) => type === ComponentType.ActionRow);
  assert.deepEqual(proposal.components.map(({ label }) => label), ["Approve", "Deny"]);
  const id = Number(proposal.components[0].custom_id.split(":").at(-1));
  await war.review_action(staff.interaction, "ta", id, "");
  assert.equal((await war.item(GUILD_ID, id)).status, "active");
  assert.equal(announcements.length, 0);
  assert.match(readText(bot.components.payload(staff.replies.at(-1)[0]).components), /approved and recorded/);

  bot.db.execute("UPDATE war_settings SET review_channel_id = NULL WHERE guild_id = ?", [GUILD_ID]);
  await war.propose(staff.interaction, member(NEUTRAL_ROLE), "alliance", "Mutual defence.");
  const queue = mockInteraction(member(PLAYER, [], true));
  await war.review(queue.interaction);
  const select = queue.replies[0][0].view.children[0].children[2].children[0];
  assert.match(select.toJSON().options[0].label, /Alliance/);
  assert.match(select.toJSON().options[0].description, /Mutual defence/);
});

test("the public RP clock preserves elapsed time and keeps future surprises private", async (t) => {
  const bot = await withBot(t);
  const clock = bot.get_cog("Clock");
  await import_panel(bot.panels.store, GUILD_ID, sessionPanel({ key: "winter", title: "Winter campaign" }));
  const { id: panelId } = await bot.panels.store.get_panel(GUILD_ID, "winter");
  const staff = mockInteraction(member(PLAYER, [], true));
  const edits = [];
  const panelPayloads = [];
  const channel = {
    id: 19,
    send: async ({ view }) => {
      const isPanel = panelPayloads.length === 0;
      const id = isPanel ? 21 : 20;
      (isPanel ? panelPayloads : edits).push(bot.components.payload({ view }));
      return { id, jump_url: `https://discord.com/channels/1/19/${id}` };
    },
    get_partial_message: (id) => ({
      edit: async ({ view }) => (id === 21 ? panelPayloads : edits).push(bot.components.payload({ view })),
    }),
  };
  t.mock.method(bot, "get_channel", () => channel);
  t.mock.method(bot, "get_guild", () => ({ ...guild, get_channel_or_thread: () => channel }));
  await clock.configure(staff.interaction, "winter", 4, 60);
  await clock.setPhase(staff.interaction, "winter", 1, "Opening", "Choose your nation.");
  await clock.setWorld(staff.interaction, "winter", 1, "Summer", { value: "Peace" }, { value: "Closed" });
  await clock.setPhase(staff.interaction, "winter", 3, "Hidden winter invasion", "Secret phase details", true);
  await clock.setTeaser(staff.interaction, "winter", 3, "Cold winds are coming.");
  await clock.start(staff.interaction, "winter");
  assert.equal(clock.state(GUILD_ID, panelId).timer_id, null);
  await bot.panels.post(channel, guild, "winter");
  assert.match(readText(panelPayloads.at(-1).components), /Day 1 progress\*\* ▱{10} 0%/);
  assert.ok(clock.state(GUILD_ID, panelId).timer_id);
  bot.db.execute("DELETE FROM panel_buttons WHERE target = 'clock_progress'");
  await clock.refresh(GUILD_ID, panelId);
  assert.match(readText(panelPayloads.at(-1).components), /Day 1 progress/);
  await clock.start(staff.interaction, "winter");
  assert.equal(bot.db.fetchval("SELECT message_id FROM rp_clock_messages WHERE panel_id = ?", [panelId]), 20);
  const before = readText(edits.at(-1).components);
  assert.match(before, /Day 1.*Running.*4×/);
  assert.match(before, /Day progress.*0%/);
  assert.match(before, /Summer · Peace period · Trades closed/);
  assert.match(before, /Cold winds are coming/);
  assert.doesNotMatch(before, /Hidden winter invasion|Secret phase details/);

  const player = mockInteraction(member(NEUTRAL_ROLE));
  player.interaction.client = bot;
  const timelineButton = edits.at(-1).components[0].components
    .flatMap((component) => component.components ?? []).find(({ label }) => label === "Full timeline");
  assert.equal(await bot.components.route({
    customId: timelineButton.custom_id, component: timelineButton,
    isModalSubmit: () => false, isMessageComponent: () => true, isStringSelectMenu: () => false,
  }, player.interaction, bot.dynamicItems), true);
  const timeline = player.replies.at(-1)[0];
  assert.equal(timeline.ephemeral, true);
  const lines = readText(bot.components.payload(timeline).components);
  assert.match(lines, /Days 1–2.*Opening/);
  assert.doesNotMatch(lines, /Hidden winter invasion|Secret phase details/);

  const initial = clock.state(GUILD_ID, panelId);
  assert.equal(clockTime(initial, initial.anchor + 1800).day, 3);
  const timer = bot.db.fetchone("SELECT id, guild_id, fire_at FROM timers WHERE id = ?", [initial.timer_id]);
  assert.ok(timer.fire_at < clockTime(initial, initial.anchor).nextDayAt);
  bot.db.execute("UPDATE rp_clocks SET anchor = anchor - 450 WHERE panel_id = ?", [panelId]);
  await clock.rollover({ ...timer, payload: { panelId } });
  assert.match(readText(edits.at(-1).components), /Day 1[\s\S]*Day progress.*50%/);
  assert.match(readText(panelPayloads.at(-1).components), /Day 1 progress\*\* ▰{5}▱{5} 50%/);
  const midpoint = clock.state(GUILD_ID, panelId);
  bot.db.execute("UPDATE rp_clocks SET anchor = anchor - 1400 WHERE panel_id = ?", [panelId]);
  await clock.rollover({ id: midpoint.timer_id, guild_id: GUILD_ID, payload: { panelId } });
  assert.match(readText(edits.at(-1).components), /Day 3[\s\S]*Hidden winter invasion/);
  const running = clock.state(GUILD_ID, panelId);
  assert.notEqual(running.timer_id, initial.timer_id);
  await clock.pause(staff.interaction, "winter");
  const paused = clock.state(GUILD_ID, panelId);
  assert.equal(paused.anchor, null);
  assert.equal(paused.timer_id, null);
  assert.equal(clockTime(paused, running.anchor + 10000).day, 3);
  assert.match(readText(panelPayloads.at(-1).components), /Day 3 progress.*Paused/);
  await clock.configure(staff.interaction, "winter", 2, 60);
  await clock.start(staff.interaction, "winter");
  const resumed = clock.state(GUILD_ID, panelId);
  assert.equal(clockTime(resumed, resumed.anchor).day, 3);
  assert.equal(resumed.elapsed_days, paused.elapsed_days);
  const timerBeforeRestore = resumed.timer_id;
  await clock.restore();
  assert.notEqual(clock.state(GUILD_ID, panelId).timer_id, timerBeforeRestore);
  assert.match(readText(edits.at(-1).components), /Day 3[\s\S]*Hidden winter invasion/);
  assert.match(readText(panelPayloads.at(-1).components), /Day 3 progress/);
});

test("diplomacy requests are capped per player, still open without a reachable Neutral Admin, and show the other nation on profiles", async (t) => {
  const bot = await withBot(t);
  const session = bot.get_cog("Session");
  const war = bot.get_cog("War");
  const target = "444444444444444444";
  const threadId = "333333333333333333";
  await import_panel(bot.panels.store, GUILD_ID, sessionPanel({ title: "Winter", key: "winter", admins: [] }));
  const sent = [];
  const invited = [];
  const thread = {
    id: threadId, type: ChannelType.PrivateThread, guildId: String(GUILD_ID), archived: false,
    members: { add: async (id) => invited.push(id) },
    messages: { edit: async () => {} },
    send: async (message) => { sent.push(message); return { id: String(sent.length) }; },
    setArchived: async () => {},
  };
  const parent = {
    guildId: String(GUILD_ID), type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    guild: { members: { fetch: async () => ({ user: { bot: false } }) }, roles: { cache: new Collection() } },
    threads: { create: async () => thread },
  };
  t.mock.method(bot.channels, "fetch", async (id) => id === threadId ? thread : parent);
  const open = (user, kind = "escalation", other = target) => session.createDiscussion(
    mockInteraction(user).interaction, "winter", kind, { participants: [other], notes: "Border incident", minutes: "5" });

  // No Neutral Admin can be reached: the request still opens and tells the opener who decides.
  await open(member());
  assert.deepEqual(invited, [String(PLAYER), target]);
  assert.match(sent[0].content, /No Neutral Admin could be added/);
  assert.equal((await war.item(GUILD_ID, 1)).status, "pending");

  // The opener's profile lists the other nation, not themselves (Discord ids arrive as strings).
  bot.db.execute("UPDATE war_items SET status = 'active', decided_at = 1 WHERE id = 1");
  const [entry] = await war.profileEntries(GUILD_ID, String(PLAYER), member(PLAYER + 1n));
  assert.match(entry.text, new RegExp(`<@${target}>`));

  // Three open requests per player; other players are not blocked by them.
  await open(member()); await open(member()); await open(member());
  await assert.rejects(open(member()), /already have 3 requests/);
  await open(member(PLAYER + 5n));
  assert.equal(war.open_count(GUILD_ID, PLAYER), 3);
});

test("existing RP panels open private court-martial tickets in a dedicated channel", async (t) => {
  const bot = await withBot(t);
  const { db } = bot;
  await import_panel(bot.panels.store, GUILD_ID, sessionPanel({ title: "Winter", key: "winter" }));
  const existing = db.fetchval("SELECT id FROM panel_buttons WHERE label = 'Peace treaty'");
  db.execute("DELETE FROM panel_buttons WHERE target = 'session_court_martial'");
  db.execute("UPDATE schema_migrations SET version = 1 WHERE namespace = 'session'");
  db.migrate();
  assert.equal(db.fetchval("SELECT id FROM panel_buttons WHERE label = 'Peace treaty'"), existing);

  const moderator = "333333333333333334";
  const judge = "333333333333333335";
  const secondJudge = "333333333333333336";
  const otherPlayer = "333333333333333337";
  const threadId = "333333333333333338";
  const botId = "333333333333333339";
  const parentId = "333333333333333340";
  const transcriptId = "333333333333333341";
  const roleId = String(NEUTRAL_ROLE);
  await set_neutral_role_id(db, GUILD_ID, NEUTRAL_ROLE);
  for (const [name, tag, ids] of [["France", "FR", [judge, secondJudge]], ["Canada", "CA", [otherPlayer]]]) {
    const id = db.execute("INSERT INTO registration_nations (guild_id, name, tag) VALUES (?, ?, ?)", [GUILD_ID, name, tag]);
    for (const uid of ids) db.execute("INSERT INTO registration_requests (guild_id, user_id, nation_id, status, created_at) VALUES (?, ?, ?, 'approved', 0)", [GUILD_ID, uid, id]);
  }
  const invited = [];
  const sent = [];
  const created = [];
  const createdChannels = [];
  const textChannels = new Collection();
  const permissionsFor = () => new PermissionsBitField(PermissionsBitField.All)
    .remove(PermissionFlagsBits.Administrator, PermissionFlagsBits.MentionEveryone);
  bot.user = { id: botId };
  const rawGuild = {
    id: String(GUILD_ID), available: true,
    members: { fetch: async () => ({ user: { bot: false } }) },
    roles: { cache: new Collection([[roleId, { members: new Collection([[moderator, {}]]) }]]) },
    channels: {
      fetch: async () => textChannels,
      create: async ({ name, type, permissionOverwrites }) => {
        createdChannels.push(name);
        const id = name === "court-martial" ? parentId : transcriptId;
        const channel = {
          id, name, type, guild: rawGuild, guildId: rawGuild.id, permissionsFor,
          permissionOverwrites: { cache: new Collection(permissionOverwrites.map(({ id, type, allow, deny }) => [id, {
            id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny),
          }])) },
          threads: { create: async (options) => { created.push(options); return thread; } },
        };
        textChannels.set(id, channel);
        return channel;
      },
    },
  };
  bot.guilds.cache.set(rawGuild.id, rawGuild);
  t.mock.method(bot.channels, "fetch", async () => ({
    guildId: rawGuild.id, type: ChannelType.GuildText, guild: rawGuild, permissionsFor,
  }));
  const thread = {
    id: threadId, members: { add: async (id) => invited.push(id) },
    send: async (message) => sent.push(message),
  };
  // Exercise ticket routing without publishing unrelated activity logs in this fixture.
  await bot.logs.stop();
  const { interaction, replies } = mockInteraction();
  interaction.client = bot;
  let modal;
  interaction.response.send_modal = async (value) => { modal = value; };
  const view = await bot.panels.build_view(guild, interaction.user, "winter", "war");
  const button = bot.components.payload({ view }).components[0].components
    .flatMap((component) => component.components ?? []).find(({ label }) => label === "Court-martial");
  await bot.components.route({
    customId: button.custom_id, component: button,
    isModalSubmit: () => false, isMessageComponent: () => true, isStringSelectMenu: () => false,
  }, interaction, bot.dynamicItems);
  assert.equal(modal.toJSON().title, "Court-martial");
  const fields = (nations) => ({ getTextInputValue: (key) => key === "nations" ? nations : "Private case details @everyone" });
  await assert.rejects(modal.on_submit(interaction, fields("Unregistered nation")), /has no approved players/);
  assert.equal(created.length, 0);
  assert.equal(textChannels.size, 0);
  await modal.on_submit(interaction, fields("France\nCanada"));
  assert.deepEqual(created, [{ name: "Court-martial", type: ChannelType.PrivateThread, invitable: false }]);
  assert.deepEqual(invited, [String(PLAYER), judge, secondJudge, otherPlayer, moderator]);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], roles: [roleId], users: [String(PLAYER), judge, secondJudge, otherPlayer], repliedUser: false });
  assert.match(sent[0].content, new RegExp(`<@&${roleId}>`));
  assert.match(readText(sent[1].components), /Private case details/);
  assert.equal(sent[1].components.at(-1).components[0].custom_id, "tcr:ticket:close");
  assert.deepEqual(sent[1].allowedMentions.parse, []);
  assert.match(replies.at(-1)[0], new RegExp(`<#${threadId}>`));
  assert.equal(db.fetchval("SELECT COUNT(*) FROM war_items"), 0);
  assert.equal(textChannels.get(parentId).name, "court-martial");
  rawGuild.roles.cache.get(roleId).mentionable = false;
  const secondTicketStart = sent.length;
  await modal.on_submit(interaction, fields("France"));
  assert.deepEqual(sent[secondTicketStart].allowedMentions.users, [String(PLAYER), judge, secondJudge]);
  assert.deepEqual(sent[secondTicketStart + 1].allowedMentions, { parse: [], users: [moderator], repliedUser: false });
  assert.deepEqual(createdChannels, ["court-martial", "court-martial-transcripts"]);
  assert.equal(textChannels.get(transcriptId).name, "court-martial-transcripts");
  assert.ok(textChannels.get(transcriptId).permissionOverwrites.cache.get(rawGuild.id).deny.has(PermissionFlagsBits.ViewChannel));
});

test("Neutral Admins can close a ticket by link and retry its transcript without reopening it", async (t) => {
  const bot = await withBot(t);
  const tickets = bot.get_cog("Tickets");
  const threadId = "333333333333333338";
  const transcriptId = "333333333333333339";
  const postId = "333333333333333340";
  const closer = "333333333333333341";
  const roleId = String(NEUTRAL_ROLE);
  const permissions = new PermissionsBitField([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ManageThreads,
  ]);
  await set_neutral_role_id(bot.db, GUILD_ID, NEUTRAL_ROLE);
  bot.user = { id: "333333333333333342" };
  t.mock.method(tickets, "hasMessageContent", () => true);
  const admin = mockInteraction(member(BigInt(closer), [{ id: roleId }]));
  const moderator = mockInteraction(member(PLAYER, [], true));
  const posts = [];
  const destination = {
    id: transcriptId, name: "transcripts", type: ChannelType.GuildText,
    permissionOverwrites: { cache: new Collection() },
    permissionsFor: () => permissions,
    send: async (payload) => {
      if (!posts.length) {
        posts.push(null);
        throw new Error("Upload temporarily failed");
      }
      posts.push(payload);
      return { id: postId };
    },
  };
  const rawGuild = {
    id: String(GUILD_ID),
    roles: { cache: new Collection([[roleId, {}]]) },
    members: { fetch: async (id) => ({ id }) },
    channels: { fetch: async (id) => id ? thread : new Collection([[transcriptId, destination]]) },
  };
  bot.guilds.cache.set(rawGuild.id, rawGuild);
  const messages = Array.from({ length: 101 }, (_, index) => ({
    id: String(PLAYER + BigInt(index)), createdTimestamp: Date.UTC(2025, 0, 1) + index,
    author: { tag: "Test Player", id: String(PLAYER) }, content: `Message ${index}`,
    components: index === 0 ? [{ type: ComponentType.TextDisplay, content: "Request details" }] : [],
    embeds: [], stickers: [], attachments: index === 0 ? [{ name: "notes.txt", url: "https://example.org/notes.txt" }] : [],
  })).reverse();
  const thread = {
    id: threadId, name: "Help request", type: ChannelType.PublicThread, guildId: rawGuild.id, guild: rawGuild,
    permissionsFor: () => permissions, archived: false, locked: false,
    async edit({ archived, locked }) {
      assert.equal(this.archived, false);
      Object.assign(this, { archived, locked, archiveTimestamp: Date.UTC(2025, 0, 2) });
      return this;
    },
    messages: { fetch: async ({ before, limit, cache }) => {
      assert.ok(thread.archived && thread.locked);
      assert.equal(cache, false);
      const batch = messages.filter(({ id }) => !before || BigInt(id) < BigInt(before)).slice(0, limit);
      return new Collection(batch.map((message) => [message.id, message]));
    } },
  };
  const link = `https://discord.com/channels/${rawGuild.id}/${threadId}`;
  await assert.rejects(tickets.close(moderator.interaction, link), /Only Neutral Admins/);
  await assert.rejects(tickets.close(admin.interaction, link), /Could not close the ticket/);
  assert.equal(thread.archived, false);
  destination.permissionOverwrites.cache.set(rawGuild.id, {
    id: rawGuild.id, deny: new PermissionsBitField(PermissionFlagsBits.ViewChannel), allow: new PermissionsBitField(),
  });
  await assert.rejects(tickets.close(admin.interaction, link), /Transcript delivery failed/);
  assert.ok(thread.archived && thread.locked);
  await Promise.all([tickets.close(admin.interaction, link), tickets.close(admin.interaction, threadId)]);
  assert.equal(posts.length, 2);
  const transcript = posts[1].files[0].attachment.toString();
  assert.match(transcript, /Request details\nAttachment: notes.txt/);
  assert.equal(transcript.match(/^Message \d+$/gm).length, 101);
  assert.ok(transcript.indexOf("Message 0\n") < transcript.indexOf("Message 100\n"));
  assert.match(transcript, new RegExp(`Closed by: ${closer}`));
  assert.deepEqual(posts[1].allowedMentions.parse, []);
  assert.match(admin.replies.at(-1)[0], new RegExp(`${transcriptId}/${postId}`));
});
