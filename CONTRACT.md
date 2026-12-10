# Feature module contract

Feature modules live in `cogs/`. The bot discovers JavaScript files whose names do not begin with an underscore. Copy `cogs/_template.js` to start a feature. Set a distinct namespace, a command group, and a unique panel provider name.

## Database

Export `NAMESPACE`, `MIGRATIONS`, and an async `setup(bot)` that adds the feature to the bot. Tables use the feature namespace as a prefix and have a `guild_id` column. Scope reads and writes to the guild and use SQLite parameters. Each index in `MIGRATIONS` represents the next version. Append new SQL scripts to extend an existing schema.

Use `bot.db.execute`, `fetchone`, `fetchall`, `fetchval`, and `transaction` for database access. A transaction callback runs synchronously. Discord IDs can be BigInts, so pass them directly to SQLite and convert them to strings at API boundaries.

## Commands and components

Set `commandGroup` and `slashCommands` on the feature class. Each action is available as a slash subcommand and through a menu category. Actions without a permission go in `/rp`. Use `"staff"` for bot admins, Discord server admins, and Neutral Admins, or `"admin"` for bot admins and members with Administrator or Manage Server. Both permissions put the action in `/admin` and apply to slash execution and autocomplete. Review buttons and modals check the permissions needed for their callbacks.

Each entry specifies a name, description, method, options, and optional permission. Slash groups normally use the menu category's key. The `registration`, `server`, and `panels` categories publish as `/register`, `/tcr`, and `/panel`.

Persistent messages use `tcr:` custom IDs. A component class with a unique template can register itself through `bot.add_dynamic_items` in `cog_load`. Components that hold temporary form state expire in memory.

## Panels

Register providers in `cog_load` and remove them in `cog_unload`.

```js
bot.panels.register_provider("example_stats", this.stats_page);

async stats_page({ guild, user }) {
  return new PageContent({ title: "Your stats", body: "{progress:3/10}" });
}
```

Panel button actions are `page:<key>`, `text`, `link:<url>`, `event:<name>`, and `provider:<name>`. An event button publishes an event containing `user_id`, `panel`, `button_id`, `channel_id`, and the current `interaction`. The panel engine acknowledges the click when the subscriber leaves the interaction unanswered.

## Events and timers

Features communicate through event subscriptions and panel providers. Subscribe in `cog_load` and remove subscriptions in `cog_unload`. A failing event handler is logged independently of other handlers.

```js
await bot.events.publish("war_declared", guildId, { attacker, defender });
bot.events.subscribe("war_declared", this.on_war, { owner: this });
bot.scheduler.register(NAMESPACE, "reminder", this.on_reminder);
const timerId = bot.scheduler.schedule(guildId, NAMESPACE, "reminder", {
  delay: 3600,
  channel_id: channelId,
  payload: { content: "Your reminder" },
});
bot.scheduler.cancel(timerId, guildId);
```

Use either `delay` in seconds or `at` as Unix time in seconds. Timers survive restarts. The scheduler marks each timer fired before it calls the callback. The built-in `core / ping` callback posts the saved content to the configured channel.
