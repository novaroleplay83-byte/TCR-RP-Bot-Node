import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../core/db.js";
import { MIGRATIONS, Profiles } from "../cogs/profiles.js";
import { MIGRATIONS as REGISTRATION_MIGRATIONS } from "../cogs/registration.js";
import { Components, discord } from "../runtime/discord.js";
import { NEUTRAL_ADMIN_ROLE_ID } from "../core/perms.js";

test("diaries can be edited by the owner and private ones are read by Neutral Admins only", async (t) => {
  const db = new Database(":memory:");
  db.register_migrations("profiles", MIGRATIONS);
  db.register_migrations("registration", REGISTRATION_MIGRATIONS);
  db.connect();
  db.migrate();
  t.after(() => db.close());
  t.mock.method(discord.Member, "matches", () => true);
  const cog = new Profiles({ db });
  const user = (id, roles = []) => ({ id, roles: roles.map((role) => ({ id: role })), guild: { id: "1" }, guild_permissions: {} });
  const act = (who) => ({ client: { db }, guild_id: "1", guild: who.guild, user: who, response: { is_done: () => false, send_message: async () => {} } });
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

  const staff = act(user("20", [NEUTRAL_ADMIN_ROLE_ID]));
  const staffViews = [];
  staff.response.send_message = async (message) => staffViews.push(message);
  staff.response.edit_message = staff.response.send_message;
  for (let i = 100; i < 125; i++) await cog.add_diary(act(user(String(i))), `Entry ${i}`, true, "Log");
  for (let i = 0; i < 25; i++) {
    db.execute("INSERT INTO profiles_diary (guild_id, user_id, entry, hidden, created_at) VALUES (1, 124, ?, 1, ?)", [`Legacy entry ${i}`, i]);
  }
  await cog.add_diary({ ...act(owner), guild_id: "2" }, "Other server", true, "Other server");
  await cog.participantDiaries(staff);
  const directory = staffViews.at(-1);
  assert.equal(directory.ephemeral, true);
  const rows = directory.view.children[0].children.slice(2);
  const selector = rows[0].children[0];
  assert.equal(selector.toJSON().options.length, 25);
  await rows[1].children[0].callback({ ...staff });
  const moreAuthors = staffViews.at(-1).view.children[0].children[2].children[0];
  assert.deepEqual(moreAuthors.toJSON().options.map(({ value }) => value), ["124"]);
  await moreAuthors.callback(staff, ["124"]);
  const legacyRows = staffViews.at(-1).view.children[0].children.slice(2);
  assert.equal(legacyRows[0].children[0].toJSON().options.length, 25);
  await legacyRows[1].children[0].callback(staff);
  const oldest = staffViews.at(-1).view.children[0].children[2].children[0];
  assert.equal(oldest.toJSON().options.length, 1);
  await oldest.callback(staff, [oldest.toJSON().options[0].value]);
  assert.match(JSON.stringify(registry.payload(staffViews.at(-1)).components), /Legacy entry 0/);
  await assert.rejects(selector.callback(act(user("30")), ["10"]), /admins and Neutral Admins only/);
  await selector.callback(staff, ["10"]);
  const diaries = staffViews.at(-1).view.children[0].children[2].children[0];
  assert.deepEqual(diaries.toJSON().options.map(({ label }) => label), ["Tech"]);
  await diaries.callback(staff, [String(id)]);
  assert.match(JSON.stringify(registry.payload(staffViews.at(-1)).components), /Tanks II/);
});
