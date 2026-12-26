# TCR bot: test checklist

## 1. Offline (already automated)

Run `npm test` to check command registration data, button routing, events, timer recovery, SQLite, permissions, and forms. The remaining checks require a test Discord server.

## 2. Live setup

1. Copy `.env.example` to `.env`, set `DISCORD_TOKEN`, and set `DEV_GUILD_ID` to your test server.
2. In the Developer Portal, enable **Server Members Intent** and **Message Content Intent**.
3. Give a test account the Neutral Admin role. In a test guild with a different role ID, select it through **Admin → Server Settings → Neutral role**.
4. Run `npm start`. Check the log for the bot account and its server count.

## 3. Slash commands

- [ ] Discord lists exactly two commands for the bot, `/rp` and `/admin`. Each opens its own category menu.
- [ ] **Points → Me** in `/rp` shows points privately. **Registration → Pending** in `/admin` opens staff review, and **RP Clock** contains the clock actions.
- [ ] A non-admin cannot run staff commands (expect the "admins and Neutral Admins only" message).
- [ ] A member with only the Neutral Admin role can use **Server Settings**, **Points → Settings**, and the other `/admin` actions.
- [ ] A regular player can open the published campaign’s saved rules and mechanics from **RP → Rules → List**, and see its day progress bar from **RP → Progress → RP progress**.

## 4. Persistent buttons (the important part)

- [ ] Open a court-martial ticket and a diplomacy request. Restart the bot and check each ticket has one **Close ticket** button. A player gets a private refusal. A Neutral Admin can close the court-martial immediately and the diplomacy ticket after the decision.
- [ ] Verify the private transcript links, thread locks, and files in **#court-martial-transcripts** and **#diplomacy-transcripts**. Confirm players cannot see the transcript channels.
- [ ] Press **Close ticket** on a pending application and an open trade. Confirm both stay open. Decide the application and complete the trade, then check **#application-transcripts** and **#trade-transcripts** for the corresponding files.
- [ ] Post a war request. Click **Approve** / **Deny** labels read correctly.
- [ ] Restart the bot. Click the same review button again: it still responds (and refuses an already-decided item).
- [ ] Post a trade offer with several items. Confirm Neutral Admins receive the notice and can see the terms under **Admin → Trades → Review**. Restart and have the recipient accept. The trade completes immediately.
- [ ] Change a label with `/admin → Diplomacy → Edit wording btn_approve` (or `/admin → Trades → Edit wording btn_accept`) and post a new message: the new label shows.

## 5. Timers

- [ ] Approve a war with `ceasefire_hours` set to 1 and temporarily shorten it in the DB, or wait the full hour.
- [ ] Stop the bot before it expires, start it after: the ceasefire notice still posts.
- [ ] A trade offer past its expiry closes on restart.

## 6. Permissions and channels

- [ ] The bot can post in the review, public, trade and leaderboard channels it is set to.
- [ ] Private war: nothing appears in the public channel.
- [ ] A secret treaty stays visible to its parties and authorized reviewers. The public channel and live map reveal no treaty details.
- [ ] Nickname and role changes on approval: the bot can rename members below its top role, and reports owner / higher-role members instead of failing.

## 7. Modals and layouts

- [ ] Open **Panels → Settings**, change the name and banner, and verify the existing post updates. Try clearing the banner and check that a custom home page heading stays intact.
- [ ] Use **Edit button**, **Set button** and **Delete button** on a test panel. Select the page and button by name, including a hidden button. Verify that deletion asks for confirmation.
- [ ] Add a public track with a goal of 5 using **Admin → Progress**. Record 3 for a player and check their private **View**. Record 2 more and check that **Board** counts one completion. Verify that a surprise track hides its numbers.
- [ ] `/rp → Trades → Offer`, `/rp → Profiles → Bio`, `/rp → Profiles → Diary add`, `/admin → Points → Settings`, `/admin → Recaps → Add map` open forms and save.
- [ ] Components V2 panels render: banner, progress bar, buttons, footer.
- [ ] `/rp → Profiles → View` on a hidden profile is visible only to its owner and admins.

## 8. Nation applications

- [ ] Apply from **RP → Registration** and from a configured RP panel. In a fresh guild, browse all pages of the 64-nation roster.
- [ ] Submit two applications. Confirm that one **#applications** channel is used, the role receives the alert, and only each applicant and authorized staff can open the corresponding private thread.
- [ ] Restart the bot and decide an existing application using its original button as a Neutral Admin. Confirm the embed changes, the applicant receives a status notice, and the thread is locked and archived.
- [ ] Approve competing applications for a single-slot nation and verify only one succeeds. Use **Reset** to release it and confirm it can be selected again.

## 9. WW3 live map

- [ ] Use **Admin → Live Map → Publish** and verify that the bot creates or reuses **#live-map**.
- [ ] Record a territorial transfer, occupation, dispute and coalition. Confirm the PNG and downloadable legend update on the same message.
- [ ] Approve public and secret diplomatic requests. Confirm the public decision updates the map and the secret one stays private.
- [ ] Restart and use the existing **Refresh** button as staff. Open a historical revision from **RP → Live Map** and confirm it shows the earlier control state.
