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
| `/rp` | **My Realm** shows your nation, registration, points, and open trades | Use a shortcut or press a player category button |
| `/admin` | **Needs Review** shows pending applications, trades and diplomacy requests | Open a queue or press a staff category button |

Discord lists two slash commands, `/rp` and `/admin`. Open **Points → Me** in `/rp` to see your points privately or **Registration → Pending** in `/admin` to review applications.

Open **Server Settings → Neutral role** in `/admin` to select the server's Neutral Admin role. Discord server admins and Neutral Admins can run staff commands. Some settings require Discord server administrator or Manage Server permissions. See [the feature specification](SPEC.md) and [the live test checklist](TEST_CHECKLIST.md).

Grind (`269168478278254592`), Ghost (`832827672287641630`), and MG (`1103379062891741205`) have full bot admin access in every server where they are members and the bot is installed. In `/admin`, pick members, roles, channels, and files using Discord's form controls. Enter the exact key for actions that ask for a panel, page, or another saved item.

When updating an existing installation, restart the bot with the same Discord application to replace its registered slash commands with the two menus. If an older version set `COMMAND_GUILD_ID`, keep that setting during the upgrade so the bot can remove the legacy server registrations as well.

Run `npm run sync:commands` to refresh the Discord command list without restarting the bot. The script uses the same Discord application and registration scope settings as startup. Keep the bot running with `npm start` to respond to commands.

## Create an RP

1. Open `/admin` and press **Create new RP**. Choose a name, a panel key and a text channel. Complete the scenario, rules, mechanics, diplomacy and trade forms, then press **Publish RP panel**.
2. Use **Admin → Panels** to change the panel’s pages, buttons, styles and visibility. Use **Refresh** to update posted copies. To change who gets tagged in private discussions, edit the member tags on the `neutral-admins` page. Each player can have up to 3 diplomacy requests awaiting a decision. If no Neutral Admin can be added to a thread (for example, they cannot see the channel), the request still opens and staff decide it under **Admin → Diplomacy**.
3. Use **Admin → RP Setup** to add, edit and remove dated timeline events and to upload, reorder or remove map snapshots for that panel. Timeline and map IDs appear in their player views. Maps accept up to 12 PNG, JPEG or WebP snapshots of up to 5 MB each. **Play map progression** generates an MP4 from two or more snapshots in order. Install FFmpeg with `libx264` on the bot host and put it on `PATH` or set `FFMPEG_PATH` to its executable.
4. Players can use **War procedures** to request an escalation, declaration, de-escalation or peace treaty. They select the other nation’s player, enter the reason or terms, and set the cooldown in minutes. The bot opens a private thread and tags both players and the Neutral Admins listed on the panel. If none are available, it uses the server’s Neutral Admin role. Give the bot **View Channel**, **Create Private Threads**, **Send Messages in Threads** and **Manage Threads** in the panel’s channel. Invitees need **View Channel** and **Send Messages in Threads** there.
5. Reviewers can approve or deny requests inside the thread. Staff can also use **Admin → Diplomacy → Review**. Approval adds the entry to both players’ profiles and publishes public entries in the configured diplomacy channel or the RP panel’s channel. Secret treaties are visible to the two players and reviewers. The bot pings both players in the thread at cooldown expiry. A standard declaration requires an approved escalation between the same players on the same RP panel and its completed cooldown. Players can select **Surprise attack** to skip escalation.

Each panel has its own timeline and map snapshots. **Players and teams** shows approved registrations for the server, and **Offer a trade** uses the server’s existing trade workflow.

## Run the RP clock

1. Open **Admin → RP Clock → Setup**. Pick the RP panel key, the speed multiplier and how many real minutes an in-game day takes at 1×. For example, with 60 minutes at 1×, a day takes 15 minutes at 4×. The default is 24 hours at 1×.
2. Use **Set phase** to set a starting day, title and details. A phase continues until the next phase starts. **Phase world** assigns its season, peace or war period, and trade rules. These labels describe the RP rules in effect. For a surprise phase, use **Phase teaser** to add an optional public hint that appears until its starting day.
3. Use **Start** to start at day one or resume a paused clock. Starting posts the tracker beside the RP panel if it has already been published. Use **Post** to choose a different channel or publish a tracker separately. The tracker updates at each day change, including after a restart.

The public tracker shows the current day and phase, registered players and teams, and the next phase. **Full timeline** opens a private view of the schedule and revealed details. **Live map** opens the latest snapshot in the panel’s map sequence. Upload new snapshots under **RP Setup** to update it.

## Handle offers and treaties

- Players open **My trades** in `/rp` or from the RP panel’s **Trades** page. Pick an offer from the dropdown to accept, decline or cancel it. Several open offers can go to the same player. If there is no working trade channel, players can still open offers from **My trades**.
- Staff open **Admin → Trades → Review** to select a large trade and confirm or reject it. The recipient accepts the offer first.
- Staff open **Admin → Diplomacy → Propose** to submit a treaty and **Review** to select and decide it. The review queue works without a configured review channel. Use a staff-only review channel for review notifications and a public channel for announcements.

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

## Run on Oracle Cloud

Use a Linux Compute VM with Node.js 24 or newer at `/usr/bin/node`. Install the application at `/opt/tcr-rp-bot` and run `npm ci --omit=dev` there. The VM needs outbound access to Discord and, if enabled, MongoDB Atlas.

Create a dedicated system account and writable data directory. Copy the local `.env` securely to the application directory, make it readable only by `tcrbot`, and set `DATABASE_PATH=data/tcr.db` on the VM. Restore the most recent MongoDB snapshot to that filename using `npm run db:restore -- data/tcr.db`, or transfer a consistent SQLite snapshot. Stop the PC instance at cutover so the same Discord token has one running bot and the migrated data includes the latest changes.

```sh
sudo useradd --system --user-group --shell /usr/sbin/nologin tcrbot
sudo install -d -o tcrbot -g tcrbot -m 0700 /opt/tcr-rp-bot/data
sudo chown tcrbot:tcrbot /opt/tcr-rp-bot/.env
sudo chmod 0600 /opt/tcr-rp-bot/.env
sudo install -m 0644 deploy/tcr-rp-bot.service /etc/systemd/system/tcr-rp-bot.service
sudo systemctl daemon-reload
sudo systemctl enable --now tcr-rp-bot
sudo journalctl -u tcr-rp-bot -n 30 --no-pager
```

Perform the database restore or transfer before enabling the service, and make sure `tcrbot` owns the restored file. Verify the log shows the Discord login and, if configured, a successful MongoDB backup. The service starts at boot and restarts if the bot process exits.

## Test locally

```bash
npm test
```

The suite runs without a Discord token. It checks command definitions, persistent button routing, permissions, SQLite updates, timer recovery, event delivery, and registration forms. To exercise the Discord API and server permissions, follow [the live test checklist](TEST_CHECKLIST.md).
