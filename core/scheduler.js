import { dumps, loads } from "./db.js";
import { discord } from "../runtime/discord.js";
import { now } from "../runtime/values.js";

const MAX_SLEEP = 60_000;

export class Scheduler {
  #handlers = new Map();
  #running = false;
  #timeout;
  #active;

  constructor(bot, db) {
    this.bot = bot;
    this.db = db;
    this.register("core", "ping", this.#sendPing.bind(this));
  }

  register(owner, kind, callback) {
    if (!this.#handlers.has(owner)) this.#handlers.set(owner, new Map());
    this.#handlers.get(owner).set(kind, callback);
    this.#wake();
  }

  unregister_owner(owner) {
    this.#handlers.delete(owner);
  }

  schedule(
    guildId,
    owner,
    kind,
    { delay = null, at = null, channel_id = null, payload = {} } = {},
  ) {
    if ((delay === null) === (at === null))
      throw new Error("Provide exactly one of delay or at");
    const id = this.db.execute(
      "INSERT INTO timers (guild_id, owner, kind, fire_at, channel_id, payload) VALUES (?, ?, ?, ?, ?, ?)",
      [guildId, owner, kind, at ?? now() + delay, channel_id, dumps(payload)],
    );
    this.#wake();
    return id;
  }

  cancel(id, guildId = null) {
    const query =
      "UPDATE timers SET status = 'cancelled' WHERE id = ? AND status = 'pending'";
    const result =
      guildId === null
        ? this.db.conn.execute(query, [id])
        : this.db.conn.execute(query + " AND guild_id = ?", [id, guildId]);
    this.#wake();
    return result.rowcount > 0;
  }

  start() {
    this.#running = true;
    this.#wake();
  }

  async stop() {
    this.#running = false;
    clearTimeout(this.#timeout);
    await this.#active;
  }

  #wake(delay = 0) {
    if (!this.#running) return;
    clearTimeout(this.#timeout);
    this.#timeout = setTimeout(() => {
      if (!this.#active)
        this.#active = this.#tick().finally(() => {
          this.#active = null;
        });
    }, delay);
  }

  async #tick() {
    try {
      const due = this.db.fetchall(
        "SELECT * FROM timers WHERE status = 'pending' AND fire_at <= ? ORDER BY fire_at, id",
        [now()],
      );
      for (const timer of due) {
        if (!this.#running) return;
        const callback = this.#handlers.get(timer.owner)?.get(timer.kind);
        if (!callback) continue;
        const updated = this.db.conn.execute(
          "UPDATE timers SET status = 'fired' WHERE id = ? AND status = 'pending'",
          [timer.id],
        );
        if (updated.rowcount === 0) continue;
        try {
          await callback({ ...timer, payload: loads(timer.payload) });
        } catch (error) {
          console.error(
            "Timer callback failed",
            timer.id,
            timer.owner,
            timer.kind,
            error,
          );
        }
      }
      const next = this.db.fetchval(
        "SELECT MIN(fire_at) FROM timers WHERE status = 'pending'",
      );
      this.#wake(
        next === null
          ? MAX_SLEEP
          : Math.min(MAX_SLEEP, next <= now() ? 5000 : (next - now()) * 1000),
      );
    } catch (error) {
      console.error("Timer check failed", error);
      this.#wake(5000);
    }
  }

  async #sendPing(timer) {
    if (!timer.channel_id) return;
    try {
      const channel =
        this.bot.get_channel(timer.channel_id) ??
        (await this.bot.fetch_channel(timer.channel_id));
      if (channel?.send) {
        await channel.send(timer.payload.content ?? "⏳ Timer finished.", {
          allowed_mentions: discord.AllowedMentions.all(),
        });
      }
    } catch (error) {
      if (!discord.HTTPException.matches(error)) throw error;
    }
  }
}
