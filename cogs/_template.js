import { PageContent } from "../core/panel_engine.js";
import { commands } from "../runtime/discord.js";

export const NAMESPACE = "example";
export const MIGRATIONS = [
  `CREATE TABLE example_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      points INTEGER NOT NULL DEFAULT 0,
      UNIQUE (guild_id, user_id)
    );`,
];

export class Example extends commands.GroupCog {
  static commandGroup = { name: "example", description: "Example feature" };
  static slashCommands = [
    {
      name: "give",
      description: "Give example points",
      method: "give",
      permission: "staff",
      options: [
        { name: "user", type: "User", required: true },
        { name: "amount", type: "Integer", required: true },
      ],
    },
  ];

  constructor(bot) {
    super();
    this.bot = bot;
    this.db = bot.db;
  }

  cog_load() {
    this.bot.panels.register_provider("example_stats", this.stats_page);
    this.bot.scheduler.register(NAMESPACE, "reminder", this.on_reminder);
  }

  cog_unload() {
    this.bot.panels.unregister_provider("example_stats");
    this.bot.scheduler.unregister_owner(NAMESPACE);
  }

  async stats_page({ guild, user }) {
    const points = this.db.fetchval(
      "SELECT points FROM example_items WHERE guild_id = ? AND user_id = ?",
      [guild.id, user.id],
      0,
    );
    return new PageContent({
      title: "Your stats",
      body: `Points: **${points}**\n{progress:${Math.max(0, Math.min(points, 100))}/100}`,
    });
  }

  async on_reminder({ channel_id, payload }) {
    const channel = this.bot.get_channel(channel_id);
    if (channel) await channel.send(payload.content ?? "Reminder!");
  }

  async give(interaction, member, amount) {
    this.db.execute(
      "INSERT INTO example_items (guild_id, user_id, points) VALUES (?, ?, ?) " +
        "ON CONFLICT(guild_id, user_id) DO UPDATE SET points = points + excluded.points",
      [interaction.guild_id, member.id, amount],
    );
    await this.bot.events.publish(
      "example_points_changed",
      interaction.guild_id,
      { user_id: member.id, delta: amount },
    );
    this.bot.scheduler.schedule(interaction.guild_id, NAMESPACE, "reminder", {
      delay: 3600,
      channel_id: interaction.channel_id,
      payload: { content: "Example points were awarded." },
    });
    await interaction.response.send_message("Done.", { ephemeral: true });
  }
}

export async function setup(bot) {
  await bot.add_cog(new Example(bot));
}
