import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { GridFSBucket, MongoClient } from "mongodb";

const BUCKET_NAME = "sqlite_backups";
const SNAPSHOT_NAME = "tcr.sqlite";
const BACKUP_INTERVAL_MS = 60 * 60 * 1000;
const BACKUPS_TO_KEEP = 7;
const UPLOAD_ORDER = { uploadDate: -1, _id: -1 };

export function readMongoBackupConfig(env = process.env) {
  if (!env.MONGODB_URI) return null;
  return {
    uri: env.MONGODB_URI,
    database: env.MONGODB_DATABASE || "tcr_rp_bot",
    sqlitePath: env.DATABASE_PATH || "data/tcr.db",
  };
}

async function withBucket({ uri, database }, operation) {
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 15000,
  });
  try {
    await client.connect();
    return await operation(new GridFSBucket(client.db(database), {
      bucketName: BUCKET_NAME,
      writeConcern: { w: "majority" },
    }));
  } finally {
    await client.close();
  }
}

async function withTemporarySnapshot(parent, operation) {
  const folder = await mkdtemp(join(parent, ".tcr-snapshot-"));
  const location = join(folder, SNAPSHOT_NAME);
  try {
    return await operation(location);
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"])
      await rm(location + suffix, { force: true });
    await rmdir(folder);
  }
}

export async function backupToMongo(config) {
  if (config.sqlitePath === ":memory:")
    throw new Error("MongoDB backups require a file-backed SQLite database.");

  return withBucket(config, (bucket) => withTemporarySnapshot(tmpdir(), async (snapshot) => {
    const source = new DatabaseSync(config.sqlitePath, { readOnly: true });
    try {
      await backup(source, snapshot);
    } finally {
      source.close();
    }

    const upload = bucket.openUploadStream(SNAPSHOT_NAME);
    try {
      await pipeline(createReadStream(snapshot), upload);
    } catch (error) {
      await upload.abort().catch(() => {});
      throw error;
    }
    const oldBackups = bucket.find({ filename: SNAPSHOT_NAME }, {
      sort: UPLOAD_ORDER,
      skip: BACKUPS_TO_KEEP,
    });
    for await (const oldBackup of oldBackups) await bucket.delete(oldBackup._id);
    return upload.id.toHexString();
  }));
}

export async function restoreFromMongo(config, destination) {
  const output = resolve(destination);
  return withBucket(config, async (bucket) => {
    const [latest] = await bucket.find({ filename: SNAPSHOT_NAME }, {
      sort: UPLOAD_ORDER,
      limit: 1,
    }).toArray();
    if (!latest) return null;

    await mkdir(dirname(output), { recursive: true });
    await withTemporarySnapshot(dirname(output), async (snapshot) => {
      await pipeline(
        bucket.openDownloadStream(latest._id),
        createWriteStream(snapshot, { flags: "wx", mode: 0o600 }),
      );
      const restored = new DatabaseSync(snapshot, { readOnly: true });
      try {
        const check = restored.prepare("PRAGMA quick_check").get();
        const schema = restored.prepare(
          "SELECT 1 FROM schema_migrations WHERE namespace = 'core'",
        ).get();
        if (check?.quick_check !== "ok" || !schema)
          throw new Error("The MongoDB snapshot did not pass the bot database integrity check.");
      } finally {
        restored.close();
      }
      // Publish the complete file atomically and refuse to overwrite an existing database.
      await link(snapshot, output);
    });
    return latest._id.toHexString();
  });
}

export function startMongoBackups(config) {
  let pending;
  const run = () => {
    if (pending) return;
    pending = backupToMongo(config)
      .then((id) => console.info("Saved MongoDB database backup %s", id))
      .catch((error) => console.error("MongoDB database backup failed (%s)", error.code ?? error.name))
      .finally(() => { pending = undefined; });
  };
  run();
  const timer = setInterval(run, BACKUP_INTERVAL_MS).unref();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
