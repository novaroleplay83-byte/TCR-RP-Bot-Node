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

4. Set `DISCORD_TOKEN` in `.env`. Commands register globally for server installations. In development, `DEV_GUILD_ID` registers commands in the test server instead.
5. Start the bot.

   ```bash
   npm start
   ```

## Command categories

| Command | Categories | Examples |
|---|---|---|
| `/rp` | **My Realm** shows your nation, registration, points, and open trades | Use the shortcuts or choose any player category |
| `/admin` | **Needs Review** shows pending applications and trades awaiting staff confirmation | Open either queue or choose any staff category |

The menus share 112 actions with the direct slash commands under `/points`, `/profile`, `/progress`, `/recap`, `/register`, `/rules`, `/trade`, `/war`, `/tcr`, and `/panel`. For example, `/points me` shows your points privately and `/register pending` opens the staff review queue.

Open **Server Settings → Neutral role** in `/admin` to select the server's Neutral Admin role. Discord server admins and Neutral Admins can run staff commands. Some settings require Discord server administrator or Manage Server permissions. See [the feature specification](SPEC.md) and [the live test checklist](TEST_CHECKLIST.md).

Grind (`269168478278254592`), Ghost (`832827672287641630`), and MG (`1103379062891741205`) have full bot admin access in every server where they are members and the bot is installed. In `/admin`, pick members, roles, channels, and files using Discord's form controls. Enter the exact key for actions that ask for a panel, page, or another saved item.

When updating an existing installation, restart the bot with the same Discord application to register the menus and slash command groups. If an older version set `COMMAND_GUILD_ID`, keep that setting during the upgrade so the bot can remove duplicate server commands.

Run `npm run sync:commands` to refresh the Discord command list without restarting the bot. The script uses the same Discord application and registration scope settings as startup. Keep the bot running with `npm start` to respond to commands.

## Switching from the Python bot

Stop the old process and back up its SQLite database. Set `DATABASE_PATH` in `.env` to the path of the existing database or a copy. The default path is `data/tcr.db`. Use the same Discord application if you want existing messages and persistent buttons to stay associated with the bot.

The Node.js version uses the existing migration versions, table names, and persistent button IDs. After switching, reopen any forms that were already open in Discord.

## MongoDB backups

The live bot uses SQLite. Set `MONGODB_URI` in `.env` or in your hosting environment to also keep database backups in MongoDB. Set `MONGODB_DATABASE` to select a database, or use the default `tcr_rp_bot`. Use a dedicated MongoDB database for each bot deployment.

With MongoDB configured, the bot takes a consistent snapshot after startup and every hour while it is running. The `sqlite_backups` GridFS bucket keeps the seven most recent snapshots. The bot continues using its local database if a backup fails.

```sh
npm run db:backup
npm run db:restore -- data/restored.db
```

Restore downloads the latest backup into a **new** SQLite file and checks its integrity. To run the bot on that restored data, stop it, set `DATABASE_PATH` to the restored file, and restart. Keep the original database until you have checked the restored data.

## Test locally

```bash
npm test
```

The suite runs without a Discord token. It checks command definitions, persistent button routing, permissions, SQLite updates, timer recovery, event delivery, and registration forms. To exercise the Discord API and server permissions, follow [the live test checklist](TEST_CHECKLIST.md).
