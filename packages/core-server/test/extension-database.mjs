import { disposableDatabase } from "./databases.mjs";

export function extensionDatabase(t) {
  return disposableDatabase(t, ["extensions/001_client_extensions.sql", "extensions/002_running_jobs.sql"]);
}
