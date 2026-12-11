import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { encodeJSON, parseJSON, toNumber } from "../runtime/values.js";
import { CORE_MIGRATIONS } from "./migrations.js";

export const SQLiteIntegrityError = {
  matches: (error) =>
    error?.code === "ERR_SQLITE_ERROR" && (error.errcode & 0xff) === 19,
};

export const dumps = encodeJSON;
export const loads = (text) => (text ? parseJSON(text) : {});

function bind(params) {
  return params.map((value) =>
    typeof value === "boolean" ? Number(value) : (value ?? null),
  );
}

function row(values) {
  if (!values) return null;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, toNumber(value)]),
  );
}

export class Database {
  #db;
  #migrations = new Map([["core", CORE_MIGRATIONS]]);

  constructor(path) {
    this.path = path;
    this.conn = {
      execute: (sql, params = []) => {
        const query = this.#prepare(sql);
        if (query.columns().length > 0) {
          return {
            fetchone: () => row(query.get(...bind(params))),
            fetchall: () => query.all(...bind(params)).map(row),
          };
        }
        const result = query.run(...bind(params));
        return {
          rowcount: Number(result.changes),
          lastrowid: toNumber(result.lastInsertRowid),
        };
      },
      commit: () => {},
    };
  }

  connect() {
    if (this.path !== ":memory:")
      mkdirSync(dirname(this.path), { recursive: true });
    this.#db = new DatabaseSync(this.path);
    this.#db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON",
    );
  }

  close() {
    this.#db?.close();
    this.#db = undefined;
  }

  #prepare(sql) {
    const query = this.#db.prepare(sql);
    query.setReadBigInts(true);
    return query;
  }

  transaction(action) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  register_migrations(namespace, scripts) {
    this.#migrations.set(namespace, scripts);
  }

  migrate() {
    this.#db.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (namespace TEXT PRIMARY KEY, version INTEGER NOT NULL)",
    );
    for (const [namespace, scripts] of this.#migrations) {
      this.transaction(() => {
        const current = this.fetchval(
          "SELECT version FROM schema_migrations WHERE namespace = ?",
          [namespace],
          0,
        );
        for (let i = current; i < scripts.length; i++) {
          this.#db.exec(scripts[i]);
          this.execute(
            "INSERT INTO schema_migrations (namespace, version) VALUES (?, ?) " +
              "ON CONFLICT(namespace) DO UPDATE SET version = excluded.version",
            [namespace, i + 1],
          );
        }
      });
    }
  }

  execute(sql, params = []) {
    return this.conn.execute(sql, params).lastrowid;
  }

  executemany(sql, rows) {
    this.transaction(() => {
      const query = this.#prepare(sql);
      for (const params of rows) query.run(...bind(params));
    });
  }

  fetchone(sql, params = []) {
    return row(this.#prepare(sql).get(...bind(params)));
  }

  fetchall(sql, params = []) {
    return this.#prepare(sql)
      .all(...bind(params))
      .map(row);
  }

  fetchval(sql, params = [], fallback = null) {
    const values = this.fetchone(sql, params);
    return values ? Object.values(values)[0] : fallback;
  }
}
