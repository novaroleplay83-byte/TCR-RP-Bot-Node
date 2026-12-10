# TCR bot: test checklist

## 1. Offline (already automated)

Run `npm test` to check command registration data, button routing, events, timer recovery, SQLite, permissions, and forms. The remaining checks require a test Discord server.

## 2. Live setup

1. Copy `.env.example` to `.env`, set `DISCORD_TOKEN`, and set `DEV_GUILD_ID` to your test server.
2. In the Developer Portal, enable the **Server Members** intent.
3. Create the **Neutral Admin** role by hand and give it to a test account.
4. Run `npm start`. Check the log for the bot account and its server count.

## 3. Slash commands

- [ ] Discord lists exactly two commands for the bot, `/rp` and `/admin`. Each opens its own category menu.
- [ ] **Points → Me** in `/rp` shows points privately. **Registration → Pending** in `/admin` opens staff review, and **RP Clock** contains the clock actions.
- [ ] A non-admin cannot run staff commands (expect the "admins and Neutral Admins only" message).
- [ ] Neutral Admin can run staff actions. **Server Settings** requires full bot admin access.

## 4. Persistent buttons (the important part)

- [ ] Post a war request. Click **Approve** / **Deny** labels read correctly.
- [ ] Restart the bot. Click the same review button again: it still responds (and refuses an already-decided item).
- [ ] Post a trade offer. Accept/Decline/Cancel show their labels. Restart. Accept still works for the recipient only.
- [ ] Change a label with `/admin → Diplomacy → Edit wording btn_approve` (or `/admin → Trades → Edit wording btn_accept`) and post a new message: the new label shows.

## 5. Timers

- [ ] Approve a war with `ceasefire_hours` set to 1 and temporarily shorten it in the DB, or wait the full hour.
- [ ] Stop the bot before it expires, start it after: the ceasefire notice still posts.
- [ ] A trade offer past its expiry closes on restart.

## 6. Permissions and channels

- [ ] The bot can post in the review, public, trade and leaderboard channels it is set to.
- [ ] Private war: nothing appears in the public channel.
- [ ] Secret treaty: the public sees "A secret treaty exists" with no parties.
- [ ] Nickname and role changes on approval: the bot can rename members below its top role, and reports owner / higher-role members instead of failing.

## 7. Modals and layouts

- [ ] `/rp → Trades → Offer`, `/rp → Profiles → Bio`, `/rp → Profiles → Diary add`, `/admin → Points → Settings`, `/admin → Recaps → Add map` open forms and save.
- [ ] Components V2 panels render: banner, progress bar, buttons, footer.
- [ ] `/rp → Profiles → View` on a hidden profile is visible only to its owner and admins.

## 8. Known gaps (not yet built, not bugs)

- Private and public threads are not created. Visibility is enforced by posting rules only.
- Map images are stored as Discord attachment URLs; they may expire.
- Level-up announcements are published as events but not posted to a channel.
