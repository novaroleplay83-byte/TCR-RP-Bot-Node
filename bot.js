import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  Client,
  Events,
  GatewayIntentBits,
  InteractionContextType,
  MessageFlags,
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
import { NotAuthorized, requireCommandAccess } from "./core/perms.js";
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
  { name: "rp", description: "Open the player menu" },
  { name: "admin", description: "Open the administration menu" },
];
const slashGroupNames = new Map([
  ["server", "tcr"],
  ["panels", "panel"],
  ["registration", "register"],
]);

function slashGroupName({ commandGroup: { name } }) {
  return slashGroupNames.get(name) ?? name;
}

function slashOption({ name, type, description = name, required = false, autocomplete, ...constraints }) {
  return {
    ...constraints,
    name,
    type: ApplicationCommandOptionType[type],
    description,
    required,
    ...(autocomplete && { autocomplete: true }),
  };
}

function commandRoot(command) {
  return command.permission ? "adminpanel" : "rp";
}

export class RPBot extends Client {
  constructor(databasePath, devGuildId) {
    super({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
      allowedMentions: { parse: [], repliedUser: false },
    });
    this.devGuildId = devGuildId;
    this.db = new Database(databasePath);
    this.events = new EventBus();
    this.panels = new PanelEngine(this, this.db);
    this.scheduler = new Scheduler(this, this.db);
    this.components = new Components();
    this.cogs = new Map();
    this.dynamicItems = new Set([CommandMenuControl]);
    this.slashCommands = new Map();
    this.activeInteractions = new Set();

    this.on(Events.InteractionCreate, (raw) => {
      const work = this.handleInteraction(raw).finally(() =>
        this.activeInteractions.delete(work),
      );
      this.activeInteractions.add(work);
    });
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
    const groups = [...this.slashCommands.values()].map((group) => ({
      name: slashGroupName(group),
      description: group.commandGroup.description,
      options: group.slashCommands.map(({ name, description, options = [] }) => ({
        name,
        description,
        type: ApplicationCommandOptionType.Subcommand,
        options: options
          .map(slashOption)
          .sort((a, b) => Number(b.required) - Number(a.required)),
      })),
    }));
    return [...commandMenus, ...groups].map((command) => ({
      ...command,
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
      const legacyGuildCommands = new Set(["adminpanel", ...body.map(({ name }) => name)]);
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
      const autocomplete = raw.isAutocomplete();
      if (raw.isChatInputCommand() || autocomplete) {
        if (raw.isChatInputCommand() && (
          raw.commandName === "admin" ||
          (raw.commandName === "rp" && !raw.options.getSubcommand(false))
        )) {
          interaction = this.components.adapt(raw, this);
          await openCommandMenu(interaction, raw.commandName === "admin" ? "admin" : "player");
          return;
        }
        const category = raw.options.getSubcommandGroup(false);
        const group = category
          ? this.slashCommands.get(category)
          : [...this.slashCommands.values()].find((entry) => slashGroupName(entry) === raw.commandName);
        const commandName = raw.options.getSubcommand(false);
        const command = group?.slashCommands.find(
          (entry) => entry.name === commandName,
        );
        if (!command || (category && commandRoot(command) !== raw.commandName)) {
          if (autocomplete) await raw.respond([]);
          return;
        }
        const options = command.options ?? [];

        const namespace = autocomplete
          ? Object.fromEntries(
              options.map(({ name }) => [name, raw.options.get(name)?.value]),
            )
          : undefined;
        interaction = this.components.adapt(raw, this, namespace);
        if (autocomplete) {
          await requireCommandAccess(interaction, command.permission);
          const focused = raw.options.getFocused(true);
          const method = options.find(
            ({ name }) => name === focused.name,
          )?.autocomplete;
          const choices = method
            ? await group.cog[method](interaction, focused.value)
            : [];
          await raw.respond(choices.slice(0, 25));
          return;
        }
        await this.runCommand(
          interaction, group, command, raw.guild, (name) => raw.options.get(name),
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
        if (!(error instanceof NotAuthorized))
          console.error("Autocomplete failed", error);
        if (!raw.responded) await raw.respond([]).catch(console.error);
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
    await this.destroy();
    try {
      await Promise.allSettled(this.activeInteractions);
      await this.scheduler.stop();
      for (const cog of this.cogs.values()) await cog.cog_unload?.();
    } finally {
      this.components.stop();
      this.db.close();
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
