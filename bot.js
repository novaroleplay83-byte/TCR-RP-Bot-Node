import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  Client,
  Events,
  GatewayIntentBits,
  InteractionContextType,
  MessageFlags,
  Partials,
  Routes,
} from "discord.js";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Database } from "./core/db.js";
import { EventBus } from "./core/events.js";
import { readMongoBackupConfig, startMongoBackups } from "./core/mongo_backup.js";
import { PanelEngine } from "./core/panel_engine.js";
import { CommandMenuControl, openCommandMenu } from "./core/command_menu.js";
import { requireCommandAccess } from "./core/perms.js";
import { RPLogs } from "./core/rp_logs.js";
import { Scheduler } from "./core/scheduler.js";
import {
  Components,
  app_commands,
  channel,
  guild,
  optionValue,
  user,
} from "./runtime/discord.js";
import { setup as setupPanel } from "./core/panel_admin.js";
import { setup as setupSettings } from "./core/settings.js";

const commandMenus = [
  { name: "rp", description: "Open the player menu", mode: "player" },
  { name: "admin", description: "Open the administration menu", mode: "admin" },
];
// These names were published by earlier versions and may still exist in a server scope.
const legacyGuildCommands = new Set([
  ...commandMenus.map(({ name }) => name),
  "adminpanel",
  "clock",
  "panel",
  "points",
  "profile",
  "progress",
  "recap",
  "register",
  "rules",
  "session",
  "tcr",
  "trade",
  "war",
]);

export class RPBot extends Client {
  constructor(databasePath, devGuildId) {
    super({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessageReactions],
      // Lets article approvals work on messages posted before the last restart.
      partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
      allowedMentions: { parse: [], repliedUser: false },
    });
    this.devGuildId = devGuildId;
    this.db = new Database(databasePath);
    this.events = new EventBus();
    this.logs = new RPLogs(this);
    this.panels = new PanelEngine(this, this.db);
    this.scheduler = new Scheduler(this, this.db);
    this.components = new Components();
    this.cogs = new Map();
    this.dynamicItems = new Set([CommandMenuControl]);
    this.slashCommands = new Map();
    this.activeInteractions = new Set();

    this.receiveInteraction = (raw) => {
      const work = this.handleInteraction(raw).finally(() =>
        this.activeInteractions.delete(work),
      );
      this.activeInteractions.add(work);
    };
    this.on(Events.InteractionCreate, this.receiveInteraction);
    this.on(Events.Error, (error) =>
      console.error("Discord client error", error),
    );
  }

  async load() {
    this.db.connect();
    const directory = new URL("./cogs/", import.meta.url);
    const files = readdirSync(directory)
      .filter((file) => file.endsWith(".js") && !file.startsWith("_"))
      .sort();
    const features = await Promise.all(
      files.map((file) => import(new URL(file, directory))),
    );
    for (const feature of features)
      this.db.register_migrations(feature.NAMESPACE, feature.MIGRATIONS);
    this.db.migrate();
    this.panels.setup_hook();
    await setupSettings(this);
    await setupPanel(this);
    for (const feature of features) await feature.setup(this);
    this.logs.start();
  }

  async add_cog(cog) {
    const { name: className, commandGroup, slashCommands } = cog.constructor;
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(cog))) {
      if (name !== "constructor" && typeof cog[name] === "function")
        cog[name] = cog[name].bind(cog);
    }
    this.cogs.set(className, cog);
    if (commandGroup)
      this.slashCommands.set(commandGroup.name, {
        cog,
        commandGroup,
        slashCommands,
      });
    await cog.cog_load?.();
  }

  get_cog(name) {
    return this.cogs.get(name) ?? null;
  }
  add_dynamic_items(...types) {
    for (const type of types) this.dynamicItems.add(type);
  }
  remove_dynamic_items(...types) {
    for (const type of types) this.dynamicItems.delete(type);
  }
  get_guild(id) {
    return guild(this.guilds.cache.get(String(id)), this.components);
  }
  get_user(id) {
    return user(this.users.cache.get(String(id)), this.components);
  }
  get_channel(id) {
    return channel(this.channels.cache.get(String(id)), this.components);
  }
  async fetch_user(id) {
    return user(await this.users.fetch(String(id)), this.components);
  }
  async fetch_channel(id) {
    return channel(await this.channels.fetch(String(id)), this.components);
  }

  commandDefinitions(guildId = this.devGuildId) {
    const scope = guildId ? {} : {
      contexts: [InteractionContextType.Guild],
      integration_types: [ApplicationIntegrationType.GuildInstall],
    };
    return commandMenus.map(({ name, description }) => ({
      name,
      description,
      ...scope,
      type: ApplicationCommandType.ChatInput,
    }));
  }

  async syncCommands(applicationId, legacyGuildId) {
    const guildId = this.devGuildId;
    const route = guildId
      ? Routes.applicationGuildCommands(applicationId, guildId)
      : Routes.applicationCommands(applicationId);
    const body = this.commandDefinitions();
    const commands = await this.rest.put(route, { body });
    console.info(
      "Refreshed slash commands in %s: %s",
      guildId ? `server ${guildId}` : "global scope",
      commands.map(({ name }) => `/${name}`).join(", "),
    );

    if (!guildId && legacyGuildId) {
      const oldCommands = await this.rest.get(
        Routes.applicationGuildCommands(applicationId, legacyGuildId),
      );
      for (const { id, name, type } of oldCommands) {
        if (type !== ApplicationCommandType.ChatInput || !legacyGuildCommands.has(name)) continue;
        await this.rest.delete(Routes.applicationGuildCommand(applicationId, legacyGuildId, id));
        console.info("Removed server copy of /%s in %s", name, legacyGuildId);
      }
    }
  }

  async runCommand(interaction, { cog }, command, rawGuild, getOption) {
    await requireCommandAccess(interaction, command.permission);
    try {
      const values = await Promise.all(
        (command.options ?? []).map((option) =>
          optionValue(rawGuild, getOption(option.name), option, this.components),
        ),
      );
      await cog[command.method](interaction, ...values);
    } catch (error) {
      if (!cog.cog_app_command_error || error instanceof app_commands.CheckFailure)
        throw error;
      await cog.cog_app_command_error(interaction, error);
    }
  }

  async handleInteraction(raw) {
    let interaction;
    try {
      if (raw.isAutocomplete()) {
        await raw.respond([]);
        return;
      }
      if (raw.isChatInputCommand()) {
        interaction = this.components.adapt(raw, this);
        const menu = commandMenus.find(({ name }) => name === raw.commandName);
        if (menu) await openCommandMenu(interaction, menu.mode);
        else await interaction.response.send_message(
          "Open `/rp` for player actions or `/admin` for staff actions.",
          { ephemeral: true },
        );
        return;
      }

      if (raw.isModalSubmit() || raw.isMessageComponent()) {
        if (!raw.customId.startsWith("tcr:")) return;
        interaction = this.components.adapt(raw, this);
        if (
          !(await this.components.route(raw, interaction, this.dynamicItems))
        ) {
          await raw.reply({
            content:
              "This control is no longer active. Open it again to continue.",
            flags: MessageFlags.Ephemeral,
          });
        }
      }
    } catch (error) {
      if (error.code === 10062 || error.code === 40060) {
        console.warn("Discord interaction callback expired or was already acknowledged (%s).", error.code);
        return;
      }
      if (raw.isAutocomplete()) {
        console.error("Could not dismiss legacy autocomplete", error);
        return;
      }
      const expected = error instanceof app_commands.CheckFailure;
      if (!expected) console.error("Interaction failed", error);
      const reply = [
        expected
          ? error.message
          : "Something went wrong. Please try again later.",
        { ephemeral: true },
      ];
      try {
        if (interaction?.response.is_done())
          await interaction.followup.send(...reply);
        else if (interaction) await interaction.response.send_message(...reply);
      } catch (cause) {
        console.error("Could not reply to interaction", cause);
      }
    }
  }

  async close() {
    this.off(Events.InteractionCreate, this.receiveInteraction);
    try {
      await Promise.allSettled(this.activeInteractions);
      await this.scheduler.stop();
      for (const cog of this.cogs.values()) await cog.cog_unload?.();
    } finally {
      await this.logs.stop();
      this.components.stop();
      this.db.close();
      await this.destroy();
    }
  }
}

function lockBotInstance(token) {
  const key = createHash("sha256").update(token).digest("hex");
  const lock = new DatabaseSync(join(tmpdir(), `tcr-rp-bot-${key}.db`), { timeout: 0 });
  try {
    // The OS releases the lock if the process exits without shutting down.
    lock.exec("BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    if (error.errcode === 5) return null; // SQLITE_BUSY
    throw error;
  }
}

export async function main() {
  try {
    process.loadEnvFile();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const {
    DISCORD_TOKEN,
    DEV_GUILD_ID,
    COMMAND_GUILD_ID,
    DATABASE_PATH = "data/tcr.db",
  } = process.env;
  if (!DISCORD_TOKEN || DISCORD_TOKEN === "your-bot-token-here") {
    console.error("Set DISCORD_TOKEN in .env or in your hosting environment.");
    process.exitCode = 1;
    return;
  }
  for (const [name, value] of Object.entries({ DEV_GUILD_ID, COMMAND_GUILD_ID })) {
    if (value && !/^\d{17,20}$/.test(value)) {
      console.error("%s must be a Discord server ID.", name);
      process.exitCode = 1;
      return;
    }
  }

  const syncOnly = process.argv.includes("--sync-commands");
  const bot = new RPBot(
    syncOnly ? ":memory:" : DATABASE_PATH,
    DEV_GUILD_ID || undefined,
  );
  if (syncOnly) {
    try {
      await bot.load();
      bot.rest.setToken(DISCORD_TOKEN);
      const application = await bot.rest.get(Routes.currentApplication());
      await bot.syncCommands(application.id, COMMAND_GUILD_ID);
    } catch (error) {
      console.error("Could not refresh slash commands", error);
      process.exitCode = 1;
    } finally {
      await bot.close();
    }
    return;
  }
  let instanceLock;
  let stopBackups;
  let closing;
  const stop = () => (closing ??= bot.close().finally(async () => {
    try {
      await stopBackups?.();
    } finally {
      instanceLock?.close();
    }
  }));
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      void stop().catch(console.error);
    });
  try {
    instanceLock = lockBotInstance(DISCORD_TOKEN);
    if (!instanceLock) {
      console.error("A bot process is already running locally for this Discord token.");
      process.exitCode = 1;
      await stop();
      return;
    }
    await bot.load();
    bot.once(Events.ClientReady, async (ready) => {
      try {
        await bot.syncCommands(ready.application.id, COMMAND_GUILD_ID);
        bot.components.start();
        bot.scheduler.start();
        for (const cog of bot.cogs.values()) cog.cog_ready?.();
        const mongo = readMongoBackupConfig();
        if (mongo) stopBackups = startMongoBackups(mongo);
        console.info(
          "Logged in as %s (%s servers)",
          ready.user.tag,
          ready.guilds.cache.size,
        );
      } catch (error) {
        console.error("Could not register slash commands", error);
        process.exitCode = 1;
        await stop();
      }
    });
    await bot.login(DISCORD_TOKEN);
  } catch (error) {
    console.error("Could not start the Discord bot", error);
    process.exitCode = 1;
    await stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
