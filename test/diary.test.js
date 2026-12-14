import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../core/db.js";
import { MIGRATIONS, Profiles } from "../cogs/profiles.js";
import { Components, discord } from "../runtime/discord.js";
import { NEUTRAL_ADMIN_ROLE_ID } from "../core/perms.js";

test("diaries can be edited by the owner and private ones are read by Neutral Admins only", async (t) => {
  const db = new Database(":memory:");
  db.register_migrations("profiles", MIGRATIONS);
  db.connect();
  db.migrate();
  t.after(() => db.close());
  t.mock.method(discord.Member, "matches", () => true);
  const cog = new Profiles({ db });
  const user = (id, roles = []) => ({ id, roles: roles.map((role) => ({ id: role })), guild: { id: "1" }, guild_permissions: {} });
  const act = (who) => ({ guild_id: "1", user: who, response: { is_done: () => false, send_message: async () => {} } });
  const owner = user("10");

  await cog.add_diary(act(owner), "Tanks", true, "Tech");
  const [{ id }] = await cog.diary_for("1", "10", owner);
  await cog.update_diary(act(owner), id, "Tanks II", true, "Tech");

  assert.equal((await cog.diary_for("1", "10", user("20", [NEUTRAL_ADMIN_ROLE_ID])))[0].entry, "Tanks II");
  assert.equal((await cog.diary_for("1", "10", user("30"))).length, 0);
  const sent = [];
  const click = act(owner);
  click.response.send_message = async (message) => sent.push(message);
  await cog.diary(click);
  await cog.open_diary(click, "10", Number(id));
  const registry = new Components();
  for (const message of sent) assert.ok(registry.payload(message).components.length);
  assert.equal(sent.length, 2);
  await assert.rejects(cog.update_diary(act(user("30")), id, "x", false, "x"));
});
