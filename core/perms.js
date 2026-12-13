import { app_commands, discord } from "../runtime/discord.js";

export const NEUTRAL_ADMIN_ROLE_ID = "1580491405342671040";
const BOT_ADMIN_USER_IDS = new Set([
  "269168478278254592", // Grind
  "832827672287641630", // Ghost
  "1103379062891741205", // MG
]);
export class NotAuthorized extends app_commands.CheckFailure {}

export function is_admin(member) {
  if (!discord.Member.matches(member)) return false;
  const permissions = member.guild_permissions;
  return BOT_ADMIN_USER_IDS.has(String(member.id)) || Boolean(
    permissions?.administrator || permissions?.manage_guild,
  );
}

export async function get_neutral_role_id(db, guild_id) {
  return db.fetchval("SELECT neutral_admin_role_id FROM guild_settings WHERE guild_id = ?", [guild_id]);
}

export async function set_neutral_role_id(db, guild_id, role_id) {
  db.execute(
    "INSERT INTO guild_settings (guild_id, neutral_admin_role_id) VALUES (?, ?) ON CONFLICT(guild_id) DO UPDATE SET neutral_admin_role_id = excluded.neutral_admin_role_id",
    [guild_id, role_id],
  );
}

export async function neutralRoleId(db, guild_id, roles) {
  if (roles?.has(NEUTRAL_ADMIN_ROLE_ID)) return NEUTRAL_ADMIN_ROLE_ID;
  return String(await get_neutral_role_id(db, guild_id) ?? NEUTRAL_ADMIN_ROLE_ID);
}

export async function neutralReviewMention(db, guild_id, roles) {
  const id = await neutralRoleId(db, guild_id, roles);
  return { mention: `<@&${id}>`, allowedMentions: { parse: [], roles: [id], repliedUser: false } };
}

export async function is_neutral_admin(db, member) {
  if (!discord.Member.matches(member) || !member.guild) return false;
  const configured = await get_neutral_role_id(db, member.guild.id);
  const roleId = member.guild.get_role?.(NEUTRAL_ADMIN_ROLE_ID) ? NEUTRAL_ADMIN_ROLE_ID : String(configured ?? NEUTRAL_ADMIN_ROLE_ID);
  return member.roles?.some((role) => String(role.id) === NEUTRAL_ADMIN_ROLE_ID || String(role.id) === roleId) ?? false;
}

export async function is_staff(db, member) {
  return is_admin(member) || await is_neutral_admin(db, member);
}

export function admin_only() {
  return app_commands.check(async (interaction) => {
    if (!interaction.guild || !is_admin(interaction.user)) {
      throw new NotAuthorized("This command is for server admins only.");
    }
    return true;
  });
}

export function staff_only() {
  return app_commands.check(async (interaction) => {
    if (!interaction.guild || !await is_staff(interaction.client.db, interaction.user)) {
      throw new NotAuthorized("This command is for admins and Neutral Admins only.");
    }
    return true;
  });
}

export async function requireCommandAccess(interaction, permission) {
  if (!interaction.guild_id) throw new NotAuthorized("Use this command in a server.");
  if (permission === "admin") await admin_only().predicate(interaction);
  if (permission === "staff") await staff_only().predicate(interaction);
}
