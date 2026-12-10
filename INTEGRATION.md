# Integration notes

Notes on how the features share data and interact. The offline suite runs with `npm test`. See `TEST_CHECKLIST.md` for the live checks.

## Recap cog (`cogs/recap.js`, `ui/recap_ui.js`)

1. **Recap reads `points_totals` directly for the level command.** That's a cross-table read, the
   same kind of violation I fixed in profiles. The clean fix is for the points cog to expose a total
   lookup or to include the running total in `points_changed`. `points_changed` already carries
   `total`, which the level-up check uses. Only `/rp → Recaps → Level` still reads the table. Flagged here.
2. **Maps store the Discord attachment URL.** Attachment URLs can expire on some Discord setups.
   Re-uploading the map image is the safe workaround until images are copied to durable storage.
3. **The public card is built only from counted events.** Private wars and surprise milestones are
   never counted, so they can't appear on the card. `progress_completed` must include `surprise`
   (added earlier) for this to work.
4. **Trades on the card** count both parties. Trades have no privacy setting (see profiles notes).
5. **Only one event can be open per guild**, enforced by a partial unique index.
6. **Not verified live:** the image upload, the map view, the card in a real channel, and the level-up
   notice. Level-ups are published as `tcr_level_changed`, but nothing posts them yet.

## Profiles cog (`cogs/profiles.js`, `ui/profiles_ui.js`)

1. **Progress now sends `surprise` in `progress_completed`.** I made this one-line change in
   `cogs/progress.js`. Without it, every milestone would be hidden. The profiles cog hides any milestone
   whose event doesn't carry an explicit `surprise: false`, so a missing flag fails closed.
2. **Trades have no privacy setting.** `last_trade` is a public fact for both parties on every completed
   trade, even though item lists are never stored in a profile. If members need private trades, the trades
   cog should publish a visibility flag and this handler should honour it.
3. **Wins are public.** `wins` is a public fact because the leaderboard already shows wins.
4. **Auto-fill is per guild.** `/admin → Profiles → Setup with auto fill off` stops all new auto facts. Existing facts stay.
5. **Hidden facts and diary entries** are visible only to the owner and admins. Public profiles still
   hide their hidden facts from other members.
6. **Not verified live:** the bio and diary modals, and ephemeral delivery of the profile view.

## Points cog (`cogs/points.js`, `ui/points_ui.js`)

1. **Wins are recorded by staff, not read from war events.** `war_ended` does not say who won, so the
   points cog cannot award points automatically. A future change could add a winner field to `war_ended`
   and have points consume it; that change belongs in the war cog, not here.
2. **Every change is logged.** `points_log` is append-only and each row stores the running total, so
   totals can be checked against the log. Nothing edits or deletes log rows.
3. **Events:** `points_changed` fires on every change (awards, wins, removals). `points_win_recorded`
   fires only when a win is recorded. Profiles and badges subscribe to these.
4. **Leaderboard order:** points, then wins, then user id. Ties are stable across refreshes.
5. **Not verified live:** the settings modal, the public board in a channel, and the leaderboard post
   permissions.

## Trades cog (`cogs/trades.js`, `ui/trades_ui.js`)

1. **Items are free text.** The bot records what each side gives and wants. It does not move items,
   because no inventory system exists yet. Staff (or a future economy cog) must act on `trade_completed`.
2. **Large trades need staff confirmation.** Threshold is set with `/admin → Trades → Setup (large threshold)`. Accepting
   a large trade leaves it `accepted`; `/admin → Trades → Confirm` completes it or `/admin → Trades → Reject` refuses it.
3. **Completion publishes `trade_completed`** with both parties and the item lists. Points, profiles and
   inventory can subscribe without the trades cog importing them.
4. **Expiry is a scheduler timer** (owner `trades`, kind `expire`). It closes only offers still `open`.
   The callback is registered in `cog_load`, so it survives restarts.
5. **Limits:** 3 open offers per proposer; one open offer per pair; 800 characters per field.
6. **Not verified live:** the modal, the persistent accept/decline buttons after a restart, and the channel
   permissions for the trade channel.

## War cog (`cogs/war.js`, `ui/war_ui.js`)

1. **Threads are not implemented.** The request asked for private and public threads, private and
   public channels. This version announces only to the configured public channel and keeps reviews in the
   review channel. Private items get no public post. Private threads need `create_private_threads` and a
   thread-per-item design, which is a follow-up. Channels work through the existing settings.
2. **Private channels are not created.** Same reason: no channel-creation code yet.
3. **The ceasefire timer uses the scheduler's callback registry.** The cog registers the callback in
   `cog_load`, so it works after a restart. `scheduler.unregister_owner` is called on unload.
4. **`/admin → Diplomacy → End` and the ceasefire expiry both change status.** Ending a war cancels the timer first.
5. **Review buttons are persistent `DynamicItem`s** (`tcr:war:<wa|wd|ta|td>:<id>`). Only admins can act on them.
6. **Admins and Neutral Admins both decide.** Review buttons, `review_action`, and trade confirm/reject
   use `is_staff`, so a Neutral Admin can approve or deny. Settings, wording and the ceasefire/end
   commands stay Admin-only. Covered by the Neutral Admin review test in `test/bot.test.js`.
7. **Not verified live:** the components, the persistent buttons after a restart, and the modals.

## Progress cog (`cogs/progress.js`, `ui/progress_ui.js`)

1. **Surprise is enforced in rendering, not in the data.** `progress_values` stores exact numbers for
   everyone. Only `player_view` (ephemeral, for the player) and staff commands show them. Panels and
   public cards mask surprise tracks. Any new feature that displays progress must follow the same rule.
2. **Player view uses ephemeral messages only.** A future "show my progress" in a public channel would
   leak surprise values. Keep it ephemeral.
3. **Consumes `registration_approved`.** The cog never imports the registration cog; it writes a
   "Joined" timeline entry on tracks marked auto-join. No core change needed.
4. **Publishes `progress_changed` and `progress_completed`.** Profiles can subscribe for points or badges.
5. **`/admin → Progress → Edit wording` uses a modal.** Like other cogs, it doesn't read free-form chat messages.

## Rules cog (`cogs/rules.js`, `ui/rules_ui.js`)

1. **Pages are text-only.** `rules_pages` has no image column, so a page can't have its own banner.
   Only the index has a banner. Adding one is a DB migration in the cog, not a core change.
2. **`/rp → Rules → Show` publishes `rules_viewed` with `publish_nowait`.** Fire-and-forget means a slow
   subscriber can't delay the reply. No core change needed.
3. **Rules and registration have separate categories**, and both use the
   `staff_only()` check from `core.perms`. Fine as-is.
4. **Panels reach the rules index through the `rules_index` provider.** A panel button with
   `provider:rules_index` shows the index. Players choose a page from `/rp → Rules → Show`, independently of
   panel `page:` buttons, because pages live in this cog's table, not the panel's.

## Registration cog (`cogs/registration.js`, `ui/registration_ui.js`)

1. **Nickname prefix needs Manage Nicknames and a role above the member.** Works, but the bot
   can't rename the server owner or anyone with a higher role. The cog reports this instead of failing.
   No core change needed; listed so the owner knows.
2. **Panel `event:` buttons send `interaction` in the event payload.** `registration_apply` relies on this.
   The panel engine already passes it, so this works as-is. A cleaner option for later is a
   `provider:` button pointing at a form; not needed now.
3. **Review buttons are a `DynamicItem` added in `cog_load`.** `core/panel_engine.js` registers only
   `PanelButton`. Works. Suggested: the bot's `setup_hook` could load all persistent item classes
   through one registry to avoid each cog calling `add_dynamic_items`.
4. **Review buttons persist only if the review message survives a restart.** After approval/denial the
   buttons are removed, so no stale button triggers a decision twice (the DB status check also guards this).
5. **Pending requests are unique per user, enforced by a partial unique index.** This relies on SQLite
   3.8+, which is standard. No core change needed.
6. **Limit: 25 nations per guild** (Discord select menus hold 25 options). Enforced in the cog.
7. **Event payloads** are documented in the cog docstring so other features (profiles, points) can subscribe.
