export class Event {
  constructor(name, guild_id, data) {
    this.name = name;
    this.guild_id = guild_id;
    this.data = data;
    this.ts = Date.now() / 1000;
  }

  get(key, fallback = null) {
    return Object.hasOwn(this.data, key) ? this.data[key] : fallback;
  }
}

export class EventBus {
  #subscriptions = new Map();

  subscribe(name, callback, { owner } = {}) {
    if (!this.#subscriptions.has(name)) this.#subscriptions.set(name, []);
    const entries = this.#subscriptions.get(name);
    if (!entries.some((entry) => entry.callback === callback))
      entries.push({ callback, owner });
  }

  unsubscribe_owner(owner) {
    for (const [name, entries] of this.#subscriptions) {
      this.#subscriptions.set(
        name,
        entries.filter((entry) => entry.owner !== owner),
      );
    }
  }

  async publish(name, guild_id, data = {}) {
    const event = new Event(name, guild_id, data);
    const handlers = [
      ...(this.#subscriptions.get(name) ?? []),
      ...(this.#subscriptions.get("*") ?? []),
    ];
    const results = await Promise.allSettled(
      handlers.map(async ({ callback }) => callback(event)),
    );
    for (const result of results) {
      if (result.status === "rejected")
        console.error("Event handler failed", name, result.reason);
    }
    return event;
  }

  publish_nowait(...args) {
    void this.publish(...args);
  }

  names() {
    return [...this.#subscriptions]
      .filter(([, entries]) => entries.length)
      .map(([name]) => name)
      .sort();
  }
}
