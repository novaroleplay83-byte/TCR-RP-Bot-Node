import * as theme from "./theme.js";
import { get_neutral_role_id, set_neutral_role_id } from "./perms.js";
import { asText, hasValue } from "../runtime/values.js";
import { commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";

/**
 * /admin → Server Settings → Settings (core extension). The Neutral Admin role is created and assigned BY HAND
 * in Discord; here an admin only tells the bot which role it is.
 */

export class Settings extends commands.GroupCog {
  static commandGroup = { name: "server", description: "TCR bot settings" };
  static slashCommands = [
    {
      name: "neutral_role",
      description: "Tell the bot which role is the Neutral Admin role",
      method: "neutral_role",
      permission: "admin",
      options: [{ name: "role", type: "Role", required: true }],
    },
    {
      name: "settings",
      description: "Show current bot settings",
      method: "show",
      permission: "admin",
    },
  ];
  constructor(bot) {
    super();
    this.bot = bot;
  }
  async neutral_role(interaction, role) {
    await set_neutral_role_id(this.bot.db, interaction.guild_id, role.id);
    await interaction.response.send_message(
      `${asText(theme.EMOJI["ok"])} Neutral Admin role set to ${asText(role.mention)}.`,
      { ephemeral: true, allowed_mentions: discord.AllowedMentions.none() },
    );
  }
  async show(interaction) {
    const rid = await get_neutral_role_id(this.bot.db, interaction.guild_id);
    await interaction.response.send_message(
      `Neutral Admin role: ${asText(hasValue(rid) ? `<@&${asText(rid)}>` : 'not set (falls back to a role named "Neutral Admin")')}`,
      { ephemeral: true, allowed_mentions: discord.AllowedMentions.none() },
    );
  }
}

export async function setup(bot) {
  await bot.add_cog(new Settings(bot));
}
