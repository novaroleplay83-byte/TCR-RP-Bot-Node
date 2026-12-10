import { backupToMongo, readMongoBackupConfig, restoreFromMongo } from "./core/mongo_backup.js";

const [operation, destination] = process.argv.slice(2);
const config = readMongoBackupConfig();

if (!config) {
  console.error("Set MONGODB_URI in .env or in your hosting environment.");
  process.exitCode = 1;
} else if (operation !== "backup" && (operation !== "restore" || !destination)) {
  console.error("Use npm run db:backup or npm run db:restore -- <new database file>.");
  process.exitCode = 1;
} else {
  try {
    if (operation === "backup") {
      const id = await backupToMongo(config);
      console.info("Saved MongoDB database backup %s", id);
    } else {
      const id = await restoreFromMongo(config, destination);
      if (id) {
        console.info("Restored MongoDB backup %s to %s", id, destination);
      } else {
        console.error("No bot database backup was found in MongoDB.");
        process.exitCode = 1;
      }
    }
  } catch (error) {
    if (error.code === "EEXIST") {
      console.error("The restore destination already exists. Choose a new database file.");
    } else {
      console.error("MongoDB %s failed (%s). Check the connection and database file.", operation, error.code ?? error.name);
    }
    process.exitCode = 1;
  }
}
