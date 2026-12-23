import { escapeMarkdown } from "discord.js";
import { requireCommandAccess } from "../core/perms.js";
import { app_commands } from "../runtime/discord.js";
import { now } from "../runtime/values.js";
import { chooseRPPanel, sessionView } from "../ui/session_ui.js";
import { MAX_ENTRY, MAX_REASON } from "./points.js";

export const NAMESPACE = "tech_points";
export const MIGRATIONS = [`
  CREATE TABLE tech_points_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id INTEGER NOT NULL,
    panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    actor_id INTEGER NOT NULL,
    delta INTEGER NOT NULL CHECK (delta <> 0),
    balance INTEGER NOT NULL CHECK (balance >= 0),
    reason TEXT NOT NULL,
    created_at REAL NOT NULL
  );
  CREATE INDEX tech_points_member ON tech_points_log (guild_id, user_id, panel_id, id DESC);
`];

const Failure = app_commands.CheckFailure;
const adjustmentOptions = [
  { name: "panel", type: "String", required: true, max_length: 32, description: "The RP panel key from Admin → Panels" },
  { name: "member", type: "User", required: true, description: "The player whose balance will change" },
  { name: "amount", type: "Integer", required: true, min_value: 1, max_value: MAX_ENTRY },
  { name: "reason", type: "String", max_length: MAX_REASON, description: "For example, a contribution or an upgrade purchase" },
];

export class TechPoints {
  static commandGroup = { name: "tech_points", description: "Manage scenario Tech Points balances" };
  static slashCommands = [
    { name: "add_tech_points", description: "Award Tech Points to a player in an RP", method: "add", permission: "staff", options: adjustmentOptions },
    { name: "remove_tech_points", description: "Deduct Tech Points from a player in an RP", method: "remove", permission: "staff", options: adjustmentOptions },
  ];

  constructor(bot) {
    this.bot = bot;
    this.db = bot.db;
  }

  balances(guildId, userId) {
    return this.db.fetchall(`
      WITH member_rps AS (
        SELECT panel_id FROM tech_points_log WHERE guild_id = ? AND user_id = ?
        UNION
        SELECT panel_id FROM registration_requests
        WHERE guild_id = ? AND user_id = ? AND status = 'approved' AND panel_id IS NOT NULL
      )
      SELECT panel.id, panel.key, panel.title, COALESCE((
        SELECT balance FROM tech_points_log
        WHERE guild_id = panel.guild_id AND user_id = ? AND panel_id = panel.id
        ORDER BY id DESC LIMIT 1
      ), 0) AS balance
      FROM member_rps JOIN panels panel ON panel.id = member_rps.panel_id AND panel.guild_id = ?
      ORDER BY panel.title COLLATE NOCASE, panel.id`, [guildId, userId, guildId, userId, userId, guildId]);
  }

  async showBalances(interaction) {
    const balances = this.balances(interaction.guild_id, interaction.user.id);
    if (!balances.length) throw new Failure("You have no RP Tech Points balances yet.");
    await chooseRPPanel(interaction, balances, async (current, { id }, edit) => {
      const entry = this.balances(current.guild_id, current.user.id).find((panel) => panel.id === id);
      if (!entry) throw new Failure("This RP Tech Points balance is no longer available.");
      const view = sessionView("Tech Points", `**${escapeMarkdown(entry.title || entry.key)}** · ${entry.balance} available`);
      if (edit) await current.response.edit_message({ view });
      else await current.response.send_message({ view, ephemeral: true });
    }, "Tech Points");
  }

  async add(interaction, panelKey, member, amount, reason) {
    await this.adjust(interaction, panelKey, member, amount, 1, reason);
  }

  async remove(interaction, panelKey, member, amount, reason) {
    await this.adjust(interaction, panelKey, member, amount, -1, reason);
  }

  async adjust(interaction, panelKey, member, amount, direction, reason = "") {
    await requireCommandAccess(interaction, "staff");
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_ENTRY) {
      throw new Failure(`Enter a whole number of Tech Points between 1 and ${MAX_ENTRY.toLocaleString("en-US")}.`);
    }
    reason = (reason ?? "").trim();
    if (reason.length > MAX_REASON) throw new Failure(`Keep the reason within ${MAX_REASON} characters.`);

    const guildId = interaction.guild_id;
    const delta = direction * amount;
    const { panel, balance } = this.db.transaction(() => {
      const panel = this.db.fetchone("SELECT id, key, title FROM panels WHERE guild_id = ? AND key = ?", [guildId, panelKey.trim().toLowerCase()]);
      if (!panel) throw new Failure("That RP panel was not found. Check its key under Admin → Panels.");
      const scope = [guildId, member.id, panel.id];
      const previous = this.db.fetchval(`
        SELECT balance FROM tech_points_log WHERE guild_id = ? AND user_id = ? AND panel_id = ?
        ORDER BY id DESC LIMIT 1`, scope, 0);
      const balance = previous + delta;
      if (balance < 0) throw new Failure(`This player has ${previous} Tech Points available in this RP.`);
      if (!Number.isSafeInteger(balance)) throw new Failure("This adjustment would exceed the maximum Tech Points balance.");
      this.db.execute(`
        INSERT INTO tech_points_log (guild_id, user_id, panel_id, actor_id, delta, balance, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [...scope, interaction.user.id, delta, balance, reason, now()]);
      return { panel, balance };
    });

    const scenario = panel.title || panel.key;
    const change = delta > 0 ? "added to" : "removed from";
    this.bot.events.publish_nowait("tech_points_changed", guildId, {
      userId: member.id, actorId: interaction.user.id, scenario, delta, balance, reason,
    });
    await interaction.response.send_message(
      `**${amount}** Tech Points ${change} <@${member.id}> in **${escapeMarkdown(scenario)}**. Balance **${balance}**.`,
      { ephemeral: true },
    );
  }
}

export async function setup(bot) {
  await bot.add_cog(new TechPoints(bot));
}
