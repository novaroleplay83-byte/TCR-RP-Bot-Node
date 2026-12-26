# The Celestial Realm RP Bot

A Node.js 24+ Discord bot built with discord.js 14. It includes registration, rules, profiles, progress tracks, points, trades, diplomacy, recaps, a live world map, and configurable panels. The bot stores its data in SQLite using Node's built-in SQLite module.

## Set up and run

1. In the Discord Developer Portal, open your bot application and enable **Server Members Intent** and **Message Content Intent** under **Bot → Privileged Gateway Intents**. The bot needs message content to export ticket transcripts.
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

Discord lists two slash commands, `/rp` and `/admin`. Open **Points → Me** in `/rp` to see your points privately. In `/admin`, open **Applications** from the home screen or **Registration → Approve**. Select a pending application, choose an available nation from the applicant’s ranked choices, then press **Confirm approval**. Staff can also choose another available nation.

Celestial's **RP Neutral Admin** role (`1580491405342671040`) grants full access to `/admin` without requiring Discord's **Administrator** permission. Installations that lack that role can set their own role under **Admin → Server Settings → Neutral role**. Discord Administrator, Manage Server, and configured bot admin accounts also grant access. See [the feature specification](SPEC.md) and [the live test checklist](TEST_CHECKLIST.md).

Grind (`269168478278254592`), Ghost (`832827672287641630`), and MG (`1103379062891741205`) have full bot admin access in every server where they are members and the bot is installed. In `/admin`, pick members, roles, channels, and files using Discord's form controls. The **Panels** menu lets you choose an existing panel, page and button by name.

When updating an existing installation, restart the bot with the same Discord application to replace its registered slash commands with the two menus. If an older version set `COMMAND_GUILD_ID`, keep that setting during the upgrade so the bot can remove the legacy server registrations as well.

Run `npm run sync:commands` to refresh the Discord command list without restarting the bot. The script uses the same Discord application and registration scope settings as startup. Keep the bot running with `npm start` to respond to commands.

## Create an RP

1. Open `/admin` and press **Create new RP**. Choose a name, a panel key and a text channel. Complete the scenario, rules, diplomacy and trade forms. Use **Add mechanic** for each extra mechanic, then press **Publish RP panel**. To add mechanics after publishing, open **RP Setup → Add mechanic**. Players can find each one under **Mechanics** on the panel.
2. Use **Admin → Panels** to change the panel’s pages, buttons, styles and visibility. Saving edits updates posted copies automatically. Each player can have up to three diplomacy requests awaiting a decision. If no Neutral Admin can join a discussion thread, staff can still decide the request under **Admin → Diplomacy**.
3. Use **Admin → RP Setup** to add, edit and remove dated timeline events and to upload, reorder or remove map snapshots for that panel. Timeline and map IDs appear in their player views. Maps accept up to 12 PNG, JPEG or WebP snapshots of up to 5 MB each. **Play map progression** generates an MP4 from two or more snapshots in order. Install FFmpeg with `libx264` on the bot host and put it on `PATH` or set `FFMPEG_PATH` to its executable.
4. Players can request an escalation, declaration, de-escalation or peace treaty from **War procedures** on the RP panel or **RP → Diplomacy → New request**. They select the other nation’s player, enter the reason or terms, and set the cooldown in minutes. The bot opens a private thread in the RP panel’s channel, tags both players and pings the Neutral Admin role. Give the bot **View Channel**, **Create Private Threads**, **Send Messages in Threads** and **Manage Threads** in the panel’s channel. Invitees need **View Channel** and **Send Messages in Threads** there.
5. Reviewers can approve or deny requests inside the thread. Staff can also use **Admin → Diplomacy → Review**. Approval adds the entry to both players’ profiles and publishes public entries in the configured diplomacy channel or the RP panel’s channel. Secret treaties are visible to the two players and reviewers. The bot pings both players in the thread at cooldown expiry. A standard declaration requires an approved escalation between the same players on the same RP panel and its completed cooldown. Players can select **Surprise attack** to skip escalation.

Players can open **Rules and mechanics** from the `/rp` home screen or **RP → Rules → List**. Both display the published panel’s saved rules, mechanics and trade rules. Players who can see multiple published RPs can choose one. Server-wide rules can still be opened from the same menu.

Each panel has its own timeline and map snapshots. **Players and teams** shows approved registrations for the server, and **Offer a trade** uses the server’s existing trade workflow.

Every RP panel has a **Role Play Characters** button. Use **Add character** during setup or under **Admin → RP Setup** to give a character a name and details. Use **Edit character** to update an entry. Players see the characters saved for the scenario they open.

To make a character playable, open **`/admin` → RP Setup → Configure character** and select the RP and character. Enter a new Discord role name to have the bot create it, or have a server admin select an existing dedicated role. Give the bot **Manage Roles** and place its role above any existing role it assigns. Set the maximum number of approved players and choose the character’s tools. Enter **0** to close new applications while preserving existing assignments. A character profile can stay informational until you configure it.

Players apply from **`/rp` → Registration → Apply for a character**. Staff approve or deny applications under **`/admin` → RP Setup → Character applications**. Approval grants the Discord role for that character. Staff can open **Approved assignments** in the same menu to revoke an assignment. Revoke active assignments before changing a character’s Discord role or deleting the RP.

Approved players with enabled tools see **Character tools** in **`/rp`**. **Set trade fees** displays the RP’s in-game fee terms on new trade offers and saves those terms with each offer. **Issue loans** records a borrower, amount, and repayment terms. Lenders and borrowers can see those records under **`/rp` → Registration → My RP loans**. Players handle fee collection and loan settlement in the RP.

Players can also open **Role Play Characters** from `/rp` and select a character to read their description privately. When applying for a nation, players choose an RP they can access and confirm they’ve read its current scenario material, including its rules, mechanics, and characters. After staff approve the application, the assigned nation appears on the player’s profile and the approval notice invites them to add a bio.

Neutral Admins can use `/admin` → **Tech Points** to add or remove points for a player in a specific RP. Use the reason to record a contribution, research expense, or upgrade. Players can see their available balances on their own profiles under `/rp` → **Profiles** → **View**.

Use **Court-martial** under **War procedures** or **RP → Diplomacy** to open a private thread in **#court-martial**. The bot creates or reuses that channel and a staff-only **#court-martial-transcripts** channel when a ticket opens. Enter additional nation names one per line. The bot invites and tags their approved players and pings the Neutral Admin role. Give the bot **Manage Channels** to create the channels, plus **View Channel**, **Read Message History**, **Create Private Threads**, **Send Messages in Threads**, and **Manage Threads** for the tickets.

RP activity creates staff log channels as needed. The bot uses **#registration-logs**, **#diplomacy-logs**, **#trade-logs**, **#points-logs**, and **#rp-logs**, or a shared log channel already configured in the database. The logs notify Neutral Admins about recorded RP activity when a review notice has yet to reach them. Existing log channels must deny **View Channel** to **@everyone** and restrict explicit viewing access to the bot, the owner, the Neutral Admin role, or roles with **Manage Server**. Give the bot **View Channel**, **Read Message History**, and **Send Messages** in existing log channels.

Staff can open **Participant diaries** from `/admin` to browse public and private diaries by participant. **RP → Profiles → Facts** explains the optional profile fields the bot can fill from RP activity, including nation, points, wins, and milestones. Admins can also add custom facts.

Neutral Admins can use **`/admin` → Profiles → Edit player profile** to select a player and edit their current bio. Leave the bio blank to clear it. The staff activity log records who made the edit. Use **Set fact** and **Remove fact** in the same menu to manage custom profile fields.

## Close tickets and save transcripts

Use **Close ticket** on the bot's message inside the ticket. Only a Neutral Admin with access to the thread and its history can use this button. The bot locks and archives the thread, sends a dated text file to the matching staff-only channel, and replies privately with a link to the transcript.

| Ticket | When it closes | Transcript channel |
|---|---|---|
| Court-martial | A Neutral Admin presses **Close ticket** | `#court-martial-transcripts` |
| Diplomacy | Approve or deny the request, then press **Close ticket** | `#diplomacy-transcripts` |
| Nation application | Automatically on approval, denial or cancellation | `#application-transcripts` |
| Trade | Automatically on completion, decline, cancellation or expiry | `#trade-transcripts` |
| Other Discord threads | A Neutral Admin closes the thread through the admin menu | `#transcripts` |

Pressing the button during a pending review or open trade explains what needs to happen first. At startup the bot adds missing buttons to its original messages in active tickets. If the message was deleted or a transcript upload failed, use **`/admin` → Tickets → Close ticket** with the thread link or ID. Leave the field blank to close the current thread.

Enable **Message Content Intent** in the Discord Developer Portal, then restart the bot. It needs **View Channel**, **Read Message History**, and **Manage Threads** in the ticket, and **View Channel**, **Read Message History**, **Send Messages**, and **Attach Files** in each transcript channel. Transcripts include filenames and links for attachments. Discord may expire those links.

## Review nation applications

- Players open **RP → Registration → Apply**, rank the available nations and can leave an application note. The first application form in a guild with an empty roster and no application history loads 64 WW3 nations with one slot each. Existing rosters continue to use their configured capacities. For a nation with shared team slots, the earliest active approval is its primary owner and later approvals are teammates.
- The bot creates or reuses a text channel named **#applications**. Its intake notice pings the Neutral Admin role. The applicant and authorized reviewers are invited to a private, non-invitable thread containing the full application. Staff can review through the thread buttons or **Admin → Registration**. Decisions update the application embed, notify the applicant and lock and archive the thread. When a thread is unavailable, the bot tries a DM. Applicants can always check **RP → Registration → Status**.
- Use **Admin → Registration → Reset** to release a nation. **Upload nations** accepts JSON, CSV, or delimited text. Replace mode keeps matching nation IDs and disables omitted entries so previous approvals remain associated with their nations.
- Give the bot **Manage Channels** to provision channels. In **#applications**, it needs **View Channel**, **Read Message History**, **Send Messages**, **Embed Links**, **Create Private Threads**, **Send Messages in Threads**, and **Manage Threads**. Applicants and invited reviewers need **View Channel**, **Read Message History**, and **Send Messages in Threads** on the parent. Give the bot permission to mention roles in the relevant review channels if the Neutral Admin role is not mentionable. Discord administrators and members with **Manage Threads** in the parent can access private threads under Discord's moderation rules.

## Publish the WW3 live map

- Open **Admin → Live Map → Publish** to create or reuse **#live-map**. The bot also publishes when the guild records its first relevant approval. Subsequent revisions edit the same post. Staff can use **Refresh** on the message. **RP → Live Map** contains the current view, history, individual revisions, the legend and the list of territory codes.
- Use **Territory** to update up to 25 country codes at once. Enter the registered owner for **owned**, or the controlling nation for **occupied**. **Disputed** adds gold crosshatching, **unclaimed** clears ownership on the map, and **auto** returns to registration-based coloring. **Link nation** maps a custom registration name to its home country. Use **Coalition** for membership and **Diplomacy** for verified wars, alliances, peace treaties and trade agreements.
- Registration claims and releases and public diplomacy decisions update the map automatically. **Scope** filters public diplomacy to a selected RP panel, while registration remains server-wide. Private and secret diplomacy stays out of public map history. Manual map updates are public and should describe verified in-game changes.
- The map uses public-domain [Natural Earth country boundaries](https://www.naturalearthdata.com/downloads/110m-cultural-vectors/) at country resolution. The [WW3 scenario reference](https://constacks.com/wiki/scenarios/world-war-3) supplies the standard starter roster. Geographic outlines and live roleplay state are maintained independently of the game client. No authorized public game-state API was identified, and the [publisher's terms](https://www.conflictnations.com/fileadmin/templates/conflictnations/legal/tos.html) restrict automated game-data collection. Staff record verified game changes through the bot.
- Give the bot **View Channel**, **Read Message History**, **Send Messages**, **Embed Links**, and **Attach Files** in **#live-map**. Existing RP panel map uploads and progression videos are still available under **RP Setup**.

## Upgrade an existing deployment

Back up the SQLite database, deploy the updated files with the existing environment and database path, run `npm ci`, and start the bot with `npm start`. On a systemd host, stop the old service before backing up and updating, then run `sudo systemctl restart tcr-rp-bot` and check `sudo journalctl -u tcr-rp-bot -n 50 --no-pager`. Run one bot process for the token. Use the same Discord application so existing messages keep their button routing.

Startup applies registration migration 2 and live-map migration 1. Registration adds roster and Discord-delivery fields and indexes while retaining existing applications and nation IDs. Live Map creates SQLite tables for map settings, territory overrides, nation links, coalitions, diplomacy and snapshots. The upgrade has no new environment variables. Reopen any ephemeral forms left open during restart.

## Automatic channels

At startup, and a few seconds after a channel is deleted, the bot creates whichever of these are missing:

- **Players:** `#applications`, `#trades`, `#court-martial`, `#articles`, `#live-map`, `#diplomacy-news`
- **Staff only:** `#diplomacy-review`, `#registration-logs`, `#diplomacy-logs`, `#trade-logs`, `#points-logs`, `#article-logs`, `#rp-logs`, `#bot-logs`, `#application-transcripts`, `#trade-transcripts`, `#diplomacy-transcripts`, `#court-martial-transcripts`, `#transcripts`

Log and transcript channels go under the **RP Logs** category, and the others under **RP**. An existing channel with the same name, or one you chose in the settings, keeps its name and permissions. It is moved into the category only if it has no category. `#bot-logs` records what was created and what failed. Panels, leaderboards and clock trackers that staff posted are not reposted.

The bot's role needs **Manage Channels**, plus **View Channel**, **Send Messages**, **Read Message History**, **Embed Links**, **Attach Files**, **Add Reactions**, **Create Private Threads**, **Send Messages in Threads** and **Manage Threads**.

## Reward RP articles

1. Open **`/admin` → Articles → Setup** and pick the Articles channel. Give the bot **View Channel**, **Read Message History** and **Add Reactions** there.
2. Players write in that channel, or in a thread under it, and tag the Neutral Admins.
3. A member with the Neutral Admin role reacts ✅ to the article. Reactions from anyone else are ignored. The bot reacts 📩 and the author's profile shows the new **articles** count. Nobody can approve their own article.
4. Open **`/admin` → Articles → Give points** (also the **Articles** button on the admin home screen), choose the article and enter the points. They appear on the normal points leaderboard. Each article can be paid once.

Removing the Neutral Admin's ✅ takes the article off the profile, unless another Neutral Admin's ✅ is still there. Points already given stay; remove them with **Points → Award** and a negative number if needed. Each approved message counts as one article, so approve only one message of a long multi-part article. Reactions added while the bot is offline are missed; remove the ✅ and add it again.

## Edit a posted panel

Open **`/admin` → Panels**. If there’s only one panel, the bot selects it for you.

- **Settings** changes the display name, banner image URL, accent color, footer and home page. Clear the banner field to remove the image. Renaming a panel keeps its key and any custom home page heading.
- **Edit page** changes the heading, body and image on one page.
- **Edit button** lets you choose the page and button by name. To rename a button, change **Label** and leave **Action** as it is. **Set button** controls visibility, whether replies are private, and ordering. **Delete button** asks for confirmation.
- **Refresh** retries updates to existing posts after a permissions issue or a JSON import. Use **Preview** to inspect a page privately.

## Track player goals

A **track** gives each player a goal. For example, open **`/admin` → Progress → Add track**, use `articles` as the key, name it **Articles**, set the goal to **5** and leave **Public** selected.

Staff record progress manually. Use **Add** to give a player 1 more article, or **Set** to enter their exact total. **Event** adds a timeline note without changing the total.

In **`/rp` → Progress**, **View** shows a player's own total, such as 3/5. **Board** counts players who have reached each public goal. If two players reach five articles, the board shows two completions. **Surprise** hides the goal and count there. **Auto-join** adds a timeline note when a nation application is approved. **RP progress** shows the game day and phases.

## Run the RP clock

1. Open **Admin → RP Clock → Setup**. Pick the RP panel key, the speed multiplier and how many real minutes an in-game day takes at 1×. For example, with 60 minutes at 1×, a day takes 15 minutes at 4×. The default is 24 hours at 1×.
2. Use **Set phase** to set a starting day, title and details. A phase continues until the next phase starts. **Phase world** assigns its season, peace or war period, and trade rules. These labels describe the RP rules in effect. For a surprise phase, use **Phase teaser** to add an optional public hint that appears until its starting day.
3. Use **Start** to start at day one or resume a paused clock. Starting posts the tracker beside the RP panel if it has already been published. Use **Post** to choose a different channel or publish a tracker separately. The tracker updates during the day and at day changes, including after a restart.

The public tracker shows progress through the current day, the current and next phases, and registered players and teams. Players can also open it from the **RP progress** shortcut or **RP → Progress → RP progress** for a published RP they can view. **Full timeline** opens a private view of the schedule and revealed details. **Live map** opens the latest snapshot in the panel’s map sequence. Upload new snapshots under **RP Setup** to update it.

## Handle offers and treaties

- Players open **My trades** in `/rp` or from the RP panel’s **Trades** page. Pick an offer from the dropdown to accept, decline or cancel it. Several open offers can go to the same player. If there is no working trade channel, players can still open offers from **My trades**.
- The recipient's acceptance completes the trade. Every new offer alerts Neutral Admins in the trade channel and invites authorized reviewers to the private discussion. Staff can inspect the terms and outcome in **Admin → Trades → Review**.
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

## Nation applications

- Players pick nations from alphabetical lists on a single screen, favourite first.
- **Approve** opens a private picker. Staff choose any open nation, then confirm.
- The bot creates a role named after the nation if needed, assigns it, and renames the member to `[Nation] Name` (the short tag is used if that exceeds 32 characters). Reset removes both.
- The bot needs **Manage Roles** and **Manage Nicknames**, with its role above the members and nation roles. Discord never lets a bot rename the server owner.
