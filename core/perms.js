import { app_commands } from "../runtime/discord.js";
import { discord } from "../runtime/discord.js";
import { hasValue, isInstance, iterable } from "../runtime/values.js";

/**
 * Permission checks: Admin and Neutral Admin.
 *
 * * Admin         = Discord Administrator or Manage Server permission.
 * * Neutral Admin = a Discord role created and assigned BY HAND by the server
 *                   owner. The bot never creates or assigns it. It is found by the
 *                   role id stored in guild_settings (set with /adminpanel server neutral_role),
 *                   falling back to a role literally named "Neutral Admin".
 */

export const NEUTRAL_ADMIN_ROLE_NAME = "neutral admin";
export class NotAuthorized extends app_commands.CheckFailure {}

export function is_admin(member) {
  if (!hasValue(isInstance(member, discord.Member))) {
    return false;
  }
  const p = member.guild_permissions;
  return hasValue(p.administrator) ? p.administrator : p.manage_guild;
}

export async function get_neutral_role_id(db, guild_id) {
  const row = db.fetchone(
    "SELECT neutral_admin_role_id FROM guild_settings WHERE guild_id = ?",
    [guild_id],
  );
  return hasValue(row) ? row["neutral_admin_role_id"] : null;
}

export async function set_neutral_role_id(db, guild_id, role_id) {
  db.execute(
    "INSERT INTO guild_settings (guild_id, neutral_admin_role_id) VALUES (?, ?) ON CONFLICT(guild_id) DO UPDATE SET neutral_admin_role_id = excluded.neutral_admin_role_id",
    [guild_id, role_id],
  );
}

export async function is_neutral_admin(db, member) {
  if (!hasValue(isInstance(member, discord.Member))) {
    return false;
  }
  const role_id = await get_neutral_role_id(db, member.guild.id);
  if (role_id !== null) {
    return [
      ...iterable([...iterable(member.roles)].map((r) => r.id === role_id)),
    ].some(hasValue);
  }
  return [
    ...iterable(
      [...iterable(member.roles)].map(
        (r) => r.name.toLowerCase() === NEUTRAL_ADMIN_ROLE_NAME,
      ),
    ),
  ].some(hasValue);
}

/** Admin OR Neutral Admin. */
export async function is_staff(db, member) {
  return await (async (value) =>
    hasValue(value) ? value : await is_neutral_admin(db, member))(
    is_admin(member),
  );
}

/** app_commands check: Administrator / Manage Server only. */
export function admin_only() {
  const predicate = async (interaction) => {
    if (interaction.guild === null || !hasValue(is_admin(interaction.user))) {
      throw new NotAuthorized("This command is for server admins only.");
    }
    return true;
  };
  return app_commands.check(predicate);
}

/** app_commands check: Admin or Neutral Admin. */
export function staff_only() {
  const predicate = async (interaction) => {
    if (
      interaction.guild === null ||
      !hasValue(await is_staff(interaction.client.db, interaction.user))
    ) {
      throw new NotAuthorized(
        "This command is for admins and Neutral Admins only.",
      );
    }
    return true;
  };
  return app_commands.check(predicate);
}
