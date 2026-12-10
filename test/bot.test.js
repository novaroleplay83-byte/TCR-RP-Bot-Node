import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  ButtonStyle,
  ChannelType,
  ComponentType,
  CommandInteractionOptionResolver,
  GuildMember,
  InteractionContextType,
  MessageFlags,
  PermissionsBitField,
  Routes,
} from "discord.js";
import { RPBot } from "../bot.js";
import { export_panel, import_panel } from "../core/panel_engine.js";
import { get_neutral_role_id, is_staff, set_neutral_role_id } from "../core/perms.js";
import { parse_nation_file } from "../cogs/registration.js";
import { ApplyView } from "../ui/registration_ui.js";
import { sessionPanel } from "../ui/session_setup.js";
import { clockTime } from "../cogs/clock.js";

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

function commandOptions(bot, category, command, options = []) {
  const subcommand = { type: ApplicationCommandOptionType.Subcommand, name: command, options };
  if (!category) return new CommandInteractionOptionResolver(bot, [subcommand]);
  return new CommandInteractionOptionResolver(bot, [
    {
      type: ApplicationCommandOptionType.SubcommandGroup,
      name: category,
      options: [subcommand],
    },
  ]);
}

test("startup publishes the menu commands and every grouped slash command", async (t) => {
  const bot = await withBot(t);
  const roots = bot.commandDefinitions();
  const expected = {
    tcr: "neutral_role settings",
    panel: "create list settings delete post refresh preview page_add page_edit page_set page_delete button_add button_edit button_set button_delete buttons export import",
    clock: "setup post start pause phase_set phase_world phase_teaser phase_remove",
    points: "board me award win log post settings text texts",
    profile: "view bio visibility diary_add diary facts fact_set fact_remove setup text texts",
    progress: "view timeline board track_add track_edit track_delete track_list add set event post text texts",
    recap: "maps map level map_add map_edit map_image map_publish map_delete event_start event_stop event_status levels levels_set text texts",
    register: "apply status cancel pending approve deny reset setup nations nation_add nation_edit nation_remove nations_upload text texts",
    rules: "list show page_add page_edit page_delete page_move page_visible intro post text texts",
    session: "create_rp timeline_add timeline_edit timeline_remove map_upload map_move map_remove",
    trade: "offer mine cancel review confirm reject setup text texts",
    war: "declare propose wars treaties status review setup end text texts",
  };
  assert.deepEqual(roots.map(({ name }) => name), ["rp", "admin", ...Object.keys(expected)]);
  for (const root of roots.slice(0, 2)) assert.equal(root.options, undefined);
  for (const { name, options } of roots.slice(2)) {
    assert.deepEqual(options.map((command) => command.name), expected[name].split(" "));
    assert.ok(options.every(({ type }) => type === ApplicationCommandOptionType.Subcommand));
  }
  const panel = roots.find(({ name }) => name === "panel");
  const pageEdit = panel.options.find(({ name }) => name === "page_edit");
  assert.deepEqual(
    pageEdit.options.map(({ type, required, autocomplete }) => [type, required, autocomplete]),
    [
      [ApplicationCommandOptionType.String, true, true],
      [ApplicationCommandOptionType.String, true, true],
    ],
  );
  const trade = roots.find(({ name }) => name === "trade");
  for (const { options } of trade.options.filter(({ name }) => ["cancel", "confirm", "reject"].includes(name))) {
    assert.deepEqual(options, []);
  }
  for (const id of [
    "tcr:pb:7",
    "tcr:registration:a:3",
    "tcr:trade:d:5",
    "tcr:war:wa:9",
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
    ["1", "2", "3", "6"].map((id) => Routes.applicationGuildCommand(applicationId, legacyGuildId, id)),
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
  await first.close();

  const second = new RPBot(path);
  try {
    await second.load();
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
  const payload = bot.components.payload({ view: apply, ephemeral: true });
  const [first, second, actions] = payload.components[0].components.filter(
    (item) => item.components,
  );
  const { interaction } = mockInteraction();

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
  await route(first.components[0].custom_id, ["2"]);
  await route(second.components[0].custom_id, ["1"]);
  await route(actions.components[0].custom_id);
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
    "public",
    null,
  );
  const track = await progress.track(GUILD_ID, "journey");
  assert.equal(
    await progress.change_value(guild, track, PLAYER, { delta: 5 }),
    5,
  );
  assert.equal(await progress.value_of(track.id, PLAYER), 5);
  assert.ok(
    replies.every((args) => bot.components.payload(...args).components?.length),
  );
});

test("slash dispatch opens a modal and sends its submission to the right feature", async (t) => {
  const bot = await withBot(t);
  const replies = [];
  const user = {
    id: String(PLAYER),
    username: "Player",
    displayName: "Player",
  };
  let modal;
  const base = {
    guild: null,
    guildId: String(GUILD_ID),
    channel: null,
    channelId: "1",
    user,
    isAutocomplete: () => false,
    isMessageComponent: () => false,
    reply: (payload) => replies.push(payload),
  };
  await bot.handleInteraction({
    ...base,
    isChatInputCommand: () => true,
    commandName: "profile",
    options: commandOptions(bot, null, "bio"),
    showModal: (body) => {
      modal = body;
    },
  });
  assert.equal(modal.title, "Your profile bio");
  const textId = modal.components[0].components[0].custom_id;

  await bot.handleInteraction({
    ...base,
    isChatInputCommand: () => false,
    isModalSubmit: () => true,
    customId: modal.custom_id,
    fields: {
      getTextInputValue: (id) => {
        assert.equal(id, textId);
        return "Across the mountains";
      },
    },
  });
  assert.equal(
    bot.db.fetchval(
      "SELECT bio FROM profiles_members WHERE guild_id = ? AND user_id = ?",
      [GUILD_ID, PLAYER],
    ),
    "Across the mountains",
  );
  assert.ok(replies[0].flags & MessageFlags.Ephemeral);
});

test("grouped slash commands enforce permissions and offer authorized autocomplete", async (t) => {
  const bot = await withBot(t);
  await bot.panels.store.create_panel(GUILD_ID, "guide", "Guide");
  await bot.panels.store.add_page(GUILD_ID, "guide", "overview");
  await set_neutral_role_id(bot.db, GUILD_ID, NEUTRAL_ROLE);

  const rawGuild = { id: String(GUILD_ID), ownerId: "123456789012345679" };
  const user = { id: String(PLAYER), username: "Player" };
  const neutral = Object.create(GuildMember.prototype, {
    id: { value: user.id },
    user: { value: user },
    guild: { value: rawGuild },
    permissions: { value: new PermissionsBitField(0n) },
    roles: {
      value: {
        cache: new Map([
          [
            String(NEUTRAL_ROLE),
            { id: String(NEUTRAL_ROLE), name: "Neutral Admin" },
          ],
        ]),
      },
    },
  });
  const replies = [];
  const base = {
    guild: rawGuild,
    guildId: rawGuild.id,
    user,
    commandName: "panel",
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    reply: (payload) => replies.push(payload),
  };
  await bot.handleInteraction({
    ...base,
    options: commandOptions(bot, null, "list"),
  });
  assert.match(replies.at(-1).content, /admins and Neutral Admins only/);
  assert.ok(replies.at(-1).flags & MessageFlags.Ephemeral);

  await bot.handleInteraction({
    ...base,
    member: neutral,
    commandName: "tcr",
    options: commandOptions(bot, null, "settings"),
  });
  assert.match(replies.at(-1).content, /server admins only/);

  await bot.handleInteraction({
    ...base,
    member: neutral,
    commandName: "points",
    options: commandOptions(bot, null, "settings"),
  });
  assert.match(replies.at(-1).content, /server admins only/);

  const autocomplete = {
    ...base,
    isChatInputCommand: () => false,
    isAutocomplete: () => true,
    options: commandOptions(bot, null, "page_edit", [
      {
        type: ApplicationCommandOptionType.String,
        name: "panel",
        value: "guide",
      },
      {
        type: ApplicationCommandOptionType.String,
        name: "page",
        value: "over",
        focused: true,
      },
    ]),
    respond: async (choices) => replies.push(choices),
  };
  await bot.handleInteraction(autocomplete);
  assert.deepEqual(replies.at(-1), []);
  await bot.handleInteraction({ ...autocomplete, member: neutral });
  assert.deepEqual(
    replies.at(-1).map(({ value }) => value),
    ["overview"],
  );
  await bot.handleInteraction({
    ...autocomplete,
    commandName: "adminpanel",
    member: neutral,
    options: commandOptions(bot, "panels", "page_edit", autocomplete.options.data[0].options),
  });
  assert.deepEqual(replies.at(-1).map(({ value }) => value), ["overview"]);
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
  const submit = (fields) =>
    bot.handleInteraction({
      ...base,
      isModalSubmit: () => true,
      customId: modal.custom_id,
      fields,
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
  const categoryKeys = () => navigation()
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
  assert.deepEqual(actionRows().flat().map(({ label }) => label), ["Create new RP", "Applications (0)", "Trades (0)", "Diplomacy (0)"]);
  assert.equal(headerPart(ComponentType.MediaGallery).items[0].media.url, "attachment://menu-banner.jpg");
  assert.equal(reply.files[0].name, "menu-banner.jpg");
  assert.equal(categoryButton("home").style, ButtonStyle.Primary);
  assert.equal(categoryButton("home").disabled, true);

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
  await click(categoryButton("points"), undefined, {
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
    await click(categoryButton(group.name));
    const rows = actionRows();
    assert.ok(rows.every(({ length }) => length <= 5));
    const buttons = rows.flat();
    actionCount += buttons.length;
    assert.equal(buttons.length, group.options.length);
    assert.ok(buttons.every(({ type }) => type === ComponentType.Button));
    for (const [index, command] of group.options.entries()) {
      if (!command.options?.length) continue;
      await click(buttons[index]);
      assert.equal(modal.components.length, command.options.length);
      assert.ok(modal.components.every(({ type }) => type === ComponentType.Label));
    }
  }
  assert.equal(actionCount, 103);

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
    options: { getSubcommand: () => null },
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
  const playerGroups = groups.filter(({ name }) => !["server", "panels", "session", "clock"].includes(name));
  assert.deepEqual(
    categoryKeys(),
    ["home", ...playerGroups.map(({ name }) => name)],
  );
  let playerActionCount = 0;
  for (const { name } of playerGroups) {
    await click(categoryButton(name), undefined, playerInput);
    playerActionCount += actionRows().flat().length;
  }
  assert.equal(playerActionCount, 25);
  await click(categoryButton("profile"), undefined, playerInput);
  await click(actionRows().flat().find(({ label }) => label === "Bio"), undefined, playerInput);
  assert.equal(modal.title, "Your profile bio");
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
    guild: rawGuild, guildId: rawGuild.id, user, member: rawMember,
    isAutocomplete: () => false, isChatInputCommand: () => false,
    isModalSubmit: () => false, isMessageComponent: () => false,
    isStringSelectMenu: () => false,
    reply: (payload) => { reply = payload; },
    editReply: (payload) => { reply = payload; },
    deferReply() { this.deferred = true; },
    showModal: (payload) => { modal = payload; },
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

  await bot.handleInteraction({ ...base, isChatInputCommand: () => true, commandName: "admin" });
  await click(find("Create new RP"));
  assert.equal(find("Publish RP panel").disabled, true);
  await step("RP details", {
    getTextInputValue: (key) => ({ title: "Winter campaign", key: "winter" })[key],
    getSelectedChannels: () => ({ first: () => target }),
  });
  await step("Scenario and rules", {
    getTextInputValue: (key) => ({ scenario: "The northern roads are frozen.", mechanic2: "Winter supply costs double." })[key] ?? "",
  });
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
  assert.equal(buttons(posted.components).length, 11);
  assert.equal(bot.db.fetchval("SELECT message_id FROM panel_messages WHERE guild_id = ?", [GUILD_ID]), BigInt(messageId));
  await click(publish);
  assert.match(reply.content, /already.*posted/);
  assert.equal(bot.db.fetchval("SELECT COUNT(*) FROM panel_messages"), 1);

  const player = { member: undefined, user: { id: String(NEUTRAL_ROLE), username: "Player" } };
  await click(find("RP scenario", posted), player);
  assert.match(readText(reply.components), /northern roads are frozen/);
  await click(find("Mechanics", posted), player);
  await click(find("Mechanic 2"), player);
  assert.match(readText(reply.components), /Winter supply costs double/);
  await click(find("Trades", posted), player);
  assert.match(readText(reply.components), /List both sides/);
  await click(find("Offer a trade"), player);
  assert.equal(modal.title, "Offer");
  await click(find("War procedures", posted), player);
  await click(find("Peace treaty"), player);
  await click(find("Open private discussion"), player);
  assert.equal(modal.title, "Peace treaty");
  assert.equal(modal.components[0].component.type, ComponentType.UserSelect);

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

test("RP diplomacy discussions invite the selected players and tag only the Neutral Admins", async (t) => {
  const bot = await withBot(t);
  const session = bot.get_cog("Session");
  const target = "444444444444444444";
  const moderator = String(NEUTRAL_ROLE);
  await import_panel(bot.panels.store, GUILD_ID, sessionPanel({ title: "Winter", key: "winter", admins: [moderator] }));
  const { interaction, replies } = mockInteraction();
  const invited = [];
  const sent = [];
  const requested = [];
  t.mock.method(bot.channels, "fetch", async () => ({
    guildId: String(GUILD_ID), type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    guild: { members: { fetch: async () => ({ user: { bot: false } }) } },
    threads: { create: async (options) => {
      requested.push(options);
      return { id: "333333333333333333", members: { add: async (id) => invited.push(id) }, send: async (message) => sent.push(message) };
    } },
  }));
  await session.createDiscussion(interaction, "winter", "peace", { participants: [target], notes: "Discuss an in-game armistice. @everyone" });
  assert.equal(requested[0].type, ChannelType.PrivateThread);
  assert.equal(requested[0].invitable, false);
  assert.deepEqual(invited, [String(PLAYER), target, moderator]);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], users: [moderator], repliedUser: false });
  assert.match(sent[0].content, /in-game armistice/);
  assert.doesNotMatch(replies.at(-1)[0], /armistice/);
});

test("players can act on distinct offers to the same recipient and staff can review them", async (t) => {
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
  assert.equal(sent.length, 2);
  assert.match(readText(sent[0].components), /Gold, Iron|Tools/);
  for (const payload of sent) {
    const row = payload.components[0].components.find(({ type }) => type === ComponentType.ActionRow);
    assert.deepEqual(row.components.map(({ label }) => label), ["Accept", "Decline", "Cancel"]);
  }
  const inbox = withServer(member(NEUTRAL_ROLE));
  await trades.mine(inbox.interaction);
  const selector = inbox.replies[0][0].view.children[0].children[2].children[0];
  assert.deepEqual(new Set(selector.toJSON().options.map(({ value }) => Number(value))), new Set([first, second]));
  assert.equal(inbox.replies[0][0].ephemeral, true);
  await selector.callback(inbox.interaction, [String(first)]);
  const detail = inbox.replies.at(-1)[0].view.children[0].children[2].children;
  await detail.find((button) => button.builder.data.label === "Accept").callback(inbox.interaction);
  await trades.button_action(withServer(member(NEUTRAL_ROLE)).interaction, "a", second);

  const staff = withServer(member(PLAYER + 100n, [], true));
  await trades.review(staff.interaction);
  const queue = staff.replies[0][0].view.children[0].children[2].children[0];
  assert.equal(queue.toJSON().options.length, 2);
  await queue.callback(staff.interaction, [String(first)]);
  const reviewButtons = staff.replies.at(-1)[0].view.children[0].children[2].children;
  await reviewButtons.find((button) => button.builder.data.label === "Confirm").callback(staff.interaction);
  await trades.staff_reject(withServer(member(PLAYER + 100n, [], true)).interaction, second, "Revise the terms.");
  assert.equal((await trades.offer(GUILD_ID, first)).status, "completed");
  assert.equal((await trades.offer(GUILD_ID, second)).status, "rejected");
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
  const panelId = await bot.panels.store.create_panel(GUILD_ID, "winter", "Winter campaign");
  const staff = mockInteraction(member(PLAYER, [], true));
  const edits = [];
  const channel = {
    id: 19,
    send: async () => ({ id: 20, jump_url: "https://discord.com/channels/1/19/20" }),
    get_partial_message: () => ({ edit: async ({ view }) => edits.push(bot.components.payload({ view })) }),
  };
  t.mock.method(bot, "get_channel", () => channel);
  await clock.configure(staff.interaction, "winter", 4, 60);
  await clock.setPhase(staff.interaction, "winter", 1, "Opening", "Choose your nation.");
  await clock.setWorld(staff.interaction, "winter", 1, "Summer", { value: "Peace" }, { value: "Closed" });
  await clock.setPhase(staff.interaction, "winter", 3, "Hidden winter invasion", "Secret phase details", true);
  await clock.setTeaser(staff.interaction, "winter", 3, "Cold winds are coming.");
  bot.db.execute("INSERT INTO panel_messages (guild_id, panel_id, channel_id, message_id) VALUES (?, ?, 19, 21)", [GUILD_ID, panelId]);
  await clock.start(staff.interaction, "winter");
  assert.equal(bot.db.fetchval("SELECT message_id FROM rp_clock_messages WHERE panel_id = ?", [panelId]), 20);
  const before = readText(edits.at(-1).components);
  assert.match(before, /Day 1.*Running.*4×/);
  assert.match(before, /Summer · Peace period · Trades closed/);
  assert.match(before, /Cold winds are coming/);
  assert.doesNotMatch(before, /Hidden winter invasion|Secret phase details/);

  const player = mockInteraction(member(NEUTRAL_ROLE));
  await clock.openControl(player.interaction, panelId, "timeline");
  const timeline = player.replies.at(-1)[0];
  assert.equal(timeline.ephemeral, true);
  const lines = readText(bot.components.payload(timeline).components);
  assert.match(lines, /Days 1–2.*Opening/);
  assert.doesNotMatch(lines, /Hidden winter invasion|Secret phase details/);

  const initial = clock.state(GUILD_ID, panelId);
  assert.equal(clockTime(initial, initial.anchor + 1800).day, 3);
  const timer = bot.db.fetchone("SELECT id, guild_id FROM timers WHERE id = ?", [initial.timer_id]);
  bot.db.execute("UPDATE rp_clocks SET anchor = anchor - 1850 WHERE panel_id = ?", [panelId]);
  await clock.rollover({ ...timer, payload: { panelId } });
  assert.match(readText(edits.at(-1).components), /Day 3[\s\S]*Hidden winter invasion/);
  const running = clock.state(GUILD_ID, panelId);
  assert.notEqual(running.timer_id, initial.timer_id);
  await clock.pause(staff.interaction, "winter");
  const paused = clock.state(GUILD_ID, panelId);
  assert.equal(paused.anchor, null);
  assert.equal(paused.timer_id, null);
  assert.equal(clockTime(paused, running.anchor + 10000).day, 3);
  await clock.configure(staff.interaction, "winter", 2, 60);
  await clock.start(staff.interaction, "winter");
  const resumed = clock.state(GUILD_ID, panelId);
  assert.equal(clockTime(resumed, resumed.anchor).day, 3);
  assert.equal(resumed.elapsed_days, paused.elapsed_days);
  const timerBeforeRestore = resumed.timer_id;
  await clock.restore();
  assert.notEqual(clock.state(GUILD_ID, panelId).timer_id, timerBeforeRestore);
  assert.match(readText(edits.at(-1).components), /Day 3[\s\S]*Hidden winter invasion/);
});
