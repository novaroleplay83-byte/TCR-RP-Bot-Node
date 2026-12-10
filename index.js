import { fileURLToPath } from "node:url";

try {
  process.loadEnvFile();
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

// Match a direct launch so bot.js runs even on versions without a main export.
const entry = new URL("./bot.js", import.meta.url);
process.argv[1] = fileURLToPath(entry);
await import(entry.href);
