import * as theme from "./theme.js";
import { neutralRoleId, NotAuthorized, set_neutral_role_id } from "./perms.js";
import { asText } from "../runtime/values.js";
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
    if (this.bot.get_cog("Characters")?.usesRole(role.id)) {
      throw new NotAuthorized("Choose a dedicated Neutral Admin role. This role belongs to an RP character.");
    }
    await set_neutral_role_id(this.bot.db, interaction.guild_id, role.id);
    const roles = this.bot.guilds.cache.get(String(interaction.guild_id))?.roles.cache;
    const active = await neutralRoleId(this.bot.db, interaction.guild_id, roles);
    const status = active === String(role.id) ? `Neutral Admin role set to ${role.mention}.` :
      `Saved ${role.mention} as the fallback role. The active role is <@&${active}>.`;
    await interaction.response.send_message(
      `${asText(theme.EMOJI["ok"])} ${status}`,
      { ephemeral: true, allowed_mentions: discord.AllowedMentions.none() },
    );
  }
  async show(interaction) {
    const roles = this.bot.guilds.cache.get(String(interaction.guild_id))?.roles.cache;
    const rid = await neutralRoleId(this.bot.db, interaction.guild_id, roles);
    await interaction.response.send_message(
      `Neutral Admin role: <@&${rid}>`,
      { ephemeral: true, allowed_mentions: discord.AllowedMentions.none() },
    );
  }
}

export async function setup(bot) {
  await bot.add_cog(new Settings(bot));
}
