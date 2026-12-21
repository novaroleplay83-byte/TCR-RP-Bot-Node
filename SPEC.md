# The Celestial Realm (TCR) Role Play Bot: SPEC

Discord bot for TCR role-play events. Node.js 24+, discord.js 14 (async, slash commands,
persistent views, Components V2: LayoutView / Container / Section / MediaGallery),
Node SQLite, dark/gold theme.

## 1. Feature list

> The original request's feature list was never filled in (it still reads `[paste your original text here]`).
> Features were built one at a time from the requests that followed. Send the full list to make sure nothing is missing.

### Built features

- **Registration** (`cogs/registration.js`): players rank nation choices, staff approve/deny/reset,
  the bot assigns the nation role and a nickname prefix. Events: `registration_submitted`,
  `registration_approved`, `registration_denied`, `registration_cancelled`, `registration_reset`.
- **Rules** (`cogs/rules.js`): general rules, mechanics and fight rules as admin-editable pages with
  an index, visibility toggles and ordering. Events: `rules_viewed`, `rules_updated`.
- **Maps & recap** (`cogs/recap.js`): maps with an image and a video link, published or hidden. A TCR
  level derived from points, using an editable ladder. Staff run events: while one is open, points,
  wins, registrations, trades, public wars and open milestones are counted. Closing posts a stats card
  that omits private items. Events: `tcr_level_changed`, `recap_event_closed`.
- **Player profiles** (`cogs/profiles.js`): a bio, auto-filled facts from registration, points, wins,
  progress milestones, trades and wars, and a personal diary. Profiles, facts and diary entries can each be
  public or hidden; hidden items are shown only to the owner and admins. Consumes six events and
  publishes `profile_updated`.
- **Points & leaderboard** (`cogs/points.js`): staff award points and record wins; players see
  `/rp → Points → Board` and `/rp → Points → Me`. Every change is logged. Events: `points_changed`,
  `points_win_recorded`.
- **Trades** (`cogs/trades.js`): player-to-player offers with recipient-only acceptance, cancel/decline/expiry,
  and Neutral Admin alerts for review. The recipient's acceptance completes the trade. Items are free text. Events: `trade_proposed`,
  `trade_completed`, `trade_cancelled`.
- **War & diplomacy** (`cogs/war.js`): declare wars and propose treaties with public, private or secret
  visibility. Admins approve or deny from the review queue or its posted buttons. Approval announces only public or (for treaties)
  secret items. Ceasefire timer. Events: `war_declared`, `war_ended`, `treaty_signed`.
  RP panels also let players open private discussion threads for each diplomacy procedure.
- **RP setup** (`cogs/session.js`): guided admin setup for public panels with editable pages and buttons.
  Each panel has its own event timeline and ordered map snapshots with FFmpeg video playback. The roster
  uses approved registrations, and trade offers use the existing trade workflow.
- **RP clock** (`cogs/clock.js`): persistent elapsed game time, configurable speed, and a public tracker that updates at day boundaries. Admins schedule phases with season, diplomacy and trade rules, and can hide future details until the phase begins.
- **Progress** (`cogs/progress.js`): RP progress tracks with a timeline. Surprise tracks hide exact
  numbers from public panels and cards; only the player's ephemeral view shows them. Events:
  `progress_changed`, `progress_completed`, `progress_timeline`. Consumes `registration_approved`.

## 2. Scope of the core (built now)

| File | Responsibility |
|---|---|
| `bot.js` | Startup, `.env` token, cog discovery + migrations, persistent view registration, command sync |
| `core/db.js` | Node SQLite, versioned per-namespace migrations, guild-scoped tables |
| `core/panel_engine.js` | Data-driven panels/pages/buttons (DB), JSON export/import, persistent buttons |
| `core/panel_admin.js` | `Panels in /admin` admin commands and modals |
| `core/theme.js` | Colors, emojis, footer, banner, progress bar helpers |
| `core/events.js` | Async pub/sub bus (`war_declared`, `points_changed`, ...) |
| `core/scheduler.js` | Persistent timers resumed after restart; pings/callbacks |
| `core/perms.js` | Admin / Neutral Admin checks |
| `core/settings.js` | `/admin → Server Settings → Neutral role`, `/admin → Server Settings → Settings` |
| `cogs/_template.js` | Example module for adding a feature |

## 3. Requirements

- **Guild-scoped:** every table has `guild_id`; every query filters on it.
- **Persistence:** panel buttons are `DynamicItem`s keyed by DB id (`tcr:pb:<id>`); timers are DB rows.
- **Panels:** label, emoji, style, text, order, visibility, ephemeral/public are stored per page/button.
  Admins edit via `Panels in /admin` commands + modals, or export/import JSON.
- **Decoupling:** features never import each other; they use the event bus, panel providers and the scheduler.
- **Permissions** grant full `/admin` access to members with the Neutral Admin role, Discord Administrator or
  Manage Server, and configured bot admin accounts. `/admin → Server Settings → Neutral role` sets the role for servers that lack Celestial's role.
- **Secrets:** `DISCORD_TOKEN` from `.env`. Never committed.

## 4. Out of scope for now

Public threads, private channels, and a trade inventory are outside the current scope.
See INTEGRATION.md and TEST_CHECKLIST.md for the live checks still outstanding.
