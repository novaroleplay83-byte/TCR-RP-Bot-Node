import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  Client,
  Events,
  GatewayIntentBits,
  InteractionContextType,
  MessageFlags,
} from "discord.js";
import { readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Database } from "./core/db.js";
import { EventBus } from "./core/events.js";
import { PanelEngine } from "./core/panel_engine.js";
import { NotAuthorized, admin_only, staff_only } from "./core/perms.js";
import { Scheduler } from "./core/scheduler.js";
import {
  Components,
  app_commands,
  channel,
  commandOption,
  guild,
  optionValue,
  user,
} from "./runtime/discord.js";
import { setup as setupPanel } from "./core/panel_admin.js";
import { setup as setupSettings } from "./core/settings.js";

const commandRoots = [
  { name: "rp", description: "Player commands for The Celestial Realm" },
  {
    name: "adminpanel",
    description: "Server configuration and role-play moderation",
  },
];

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
    this.dynamicItems = new Set();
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

  commandDefinitions() {
    return commandRoots.map((root) => {
      const groups = [];
      for (const {
        commandGroup,
        slashCommands,
      } of this.slashCommands.values()) {
        const commands = slashCommands.filter(
          (command) => commandRoot(command) === root.name,
        );
        if (commands.length === 0) continue;
        groups.push({
          ...commandGroup,
          type: ApplicationCommandOptionType.SubcommandGroup,
          options: commands.map(({ name, description, options = [] }) => ({
            name,
            description,
            type: ApplicationCommandOptionType.Subcommand,
            options: options.map((option) => ({
              ...commandOption(option),
              type: ApplicationCommandOptionType[option.type],
            })),
          })),
        });
      }
      return {
        ...root,
        type: ApplicationCommandType.ChatInput,
        ...(this.devGuildId
          ? {}
          : { contexts: [InteractionContextType.Guild] }),
        options: groups,
      };
    });
  }

  async handleInteraction(raw) {
    let cog;
    let interaction;
    try {
      const autocomplete = raw.isAutocomplete();
      if (raw.isChatInputCommand() || autocomplete) {
        const group = this.slashCommands.get(raw.options.getSubcommandGroup());
        const commandName = raw.options.getSubcommand(false);
        const command = group?.slashCommands.find(
          (entry) => entry.name === commandName,
        );
        if (!command || commandRoot(command) !== raw.commandName) {
          if (autocomplete) await raw.respond([]);
          return;
        }
        cog = group.cog;
        const options = command.options ?? [];

        const namespace = autocomplete
          ? Object.fromEntries(
              options.map(({ name }) => [name, raw.options.get(name)?.value]),
            )
          : undefined;
        interaction = this.components.adapt(raw, this, namespace);
        if (!raw.guildId)
          throw new NotAuthorized("Use this command in a server.");
        if (command.permission === "admin")
          await admin_only().predicate(interaction);
        if (command.permission === "staff")
          await staff_only().predicate(interaction);
        if (autocomplete) {
          const focused = raw.options.getFocused(true);
          const method = options.find(
            ({ name }) => name === focused.name,
          )?.autocomplete;
          const choices = method
            ? await cog[method](interaction, focused.value)
            : [];
          await raw.respond(choices.slice(0, 25));
          return;
        }
        const values = await Promise.all(
          options.map((option) => optionValue(raw, option, this.components)),
        );
        await cog[command.method](interaction, ...values);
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
      if (raw.isAutocomplete()) {
        if (!(error instanceof NotAuthorized))
          console.error("Autocomplete failed", error);
        if (!raw.responded) await raw.respond([]).catch(console.error);
        return;
      }
      try {
        if (
          cog?.cog_app_command_error &&
          !(error instanceof app_commands.CheckFailure)
        ) {
          await cog.cog_app_command_error(interaction, error);
          return;
        }
      } catch (cause) {
        error = cause;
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

async function main() {
  const {
    DISCORD_TOKEN,
    DEV_GUILD_ID,
    DATABASE_PATH = "data/tcr.db",
  } = process.env;
  if (!DISCORD_TOKEN || DISCORD_TOKEN === "your-bot-token-here") {
    console.error("Set DISCORD_TOKEN in .env or in your hosting environment.");
    process.exitCode = 1;
    return;
  }
  if (DEV_GUILD_ID && !/^\d{17,20}$/.test(DEV_GUILD_ID)) {
    console.error("DEV_GUILD_ID must be a Discord server ID.");
    process.exitCode = 1;
    return;
  }

  const bot = new RPBot(DATABASE_PATH, DEV_GUILD_ID || undefined);
  let closing;
  const stop = () => (closing ??= bot.close());
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      void stop().catch(console.error);
    });
  try {
    await bot.load();
    bot.once(Events.ClientReady, async (ready) => {
      try {
        await ready.application.commands.set(
          bot.commandDefinitions(),
          DEV_GUILD_ID || undefined,
        );
        bot.components.start();
        bot.scheduler.start();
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
