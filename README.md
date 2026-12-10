# The Celestial Realm RP Bot

A Node.js 24+ Discord bot built with discord.js 14. It includes registration, rules, profiles, progress tracks, points, trades, diplomacy, recaps, and configurable panels. The bot stores its data in SQLite using Node's built-in SQLite module.

## Set up and run

1. In the Discord Developer Portal, open your bot application and enable **Server Members Intent** under **Bot → Privileged Gateway Intents**.
2. Install the bot in your server with the **bot** and **applications.commands** scopes. Give it **View Channels**, **Send Messages**, **Read Message History**, **Embed Links**, and **Attach Files** where it needs them. For automatic registration roles and nicknames, also give it **Manage Roles** and **Manage Nicknames** and place its highest role above the roles and members it manages.
3. Install the dependencies and create the environment file.

   ```bash
   npm ci
   cp .env.example .env
   ```

4. Set `DISCORD_TOKEN` in `.env`. Set `DEV_GUILD_ID` to a test server ID to register commands there. Leave it empty to register commands globally.
5. Start the bot.

   ```bash
   npm start
   ```

## Command categories

| Command | Categories | Examples |
|---|---|---|
| `/rp` | Registration, rules, profiles, points, progress, recaps, trades, diplomacy | `/rp registration apply`, `/rp rules show`, `/rp points board` |
| `/adminpanel` | Server settings, panels, and staff actions for each feature | `/adminpanel server neutral_role`, `/adminpanel panels create`, `/adminpanel points award` |

Use `/adminpanel server neutral_role` to select the server's Neutral Admin role. Discord server admins and Neutral Admins can run staff commands. Some settings require Discord server administrator or Manage Server permissions. See [the feature specification](SPEC.md) and [the live test checklist](TEST_CHECKLIST.md).

When updating an existing installation, restart the bot with the same Discord application and command registration scope. Startup replaces the old top-level commands in that scope. Global and test server commands register separately.

## Switching from the Python bot

Stop the old process and back up its SQLite database. Set `DATABASE_PATH` in `.env` to the path of the existing database or a copy. The default path is `data/tcr.db`. Use the same Discord application if you want existing messages and persistent buttons to stay associated with the bot.

The Node.js version uses the existing migration versions, table names, and persistent button IDs. After switching, reopen any forms that were already open in Discord.

## Test locally

```bash
npm test
```

The suite runs without a Discord token. It checks command definitions, persistent button routing, permissions, SQLite updates, timer recovery, event delivery, and registration forms. To exercise the Discord API and server permissions, follow [the live test checklist](TEST_CHECKLIST.md).
