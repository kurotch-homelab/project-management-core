import { createHash, randomUUID } from "node:crypto";
import { promises as fs, renameSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readProjectCatalog } from "../projects/index.ts";
import { checkSolidtimeMembership, readSolidtime } from "../solidtime/index.ts";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function configuration(env: NodeJS.ProcessEnv) {
  const { SOLIDTIME_API_BASE_URL: apiBaseUrl, SOLIDTIME_TOKEN: token, SOLIDTIME_USER_ID: expectedUserId,
    SOLIDTIME_SELECTION_FILE: file, SOLIDTIME_ORGANIZATION_IDS: ids } = env;
  if (!apiBaseUrl || !URL.canParse(apiBaseUrl) || !token || !expectedUserId || !uuid.test(expectedUserId) ||
      !file || !isAbsolute(file) || !ids) return null;
  const url = new URL(apiBaseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  const organizations = [...new Set(ids.split(",").map(id => id.trim().toLowerCase()))];
  if (!organizations.every(id => uuid.test(id) && !id.includes(token))) return null;
  // An opaque scope key distinguishes trusted endpoints without publishing the API URL.
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  const connectionId = createHash("sha256").update(url.href).digest("hex");
  return { apiBaseUrl, token, expectedUserId, file, organizations, connectionId };
}

export class SelectionConflict extends Error {}

export function connectionSettings(env: NodeJS.ProcessEnv) {
  const config = configuration(env);
  let issued = 0;
  let committed = 0;

  async function readSelection() {
    const organizations = config?.organizations ?? [];
    let organizationId: string | null = null;
    if (config) {
      try {
        const saved: unknown = JSON.parse(await fs.readFile(config.file, "utf8"));
        if (typeof saved === "string" && organizations.includes(saved)) organizationId = saved;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Settings unavailable");
      }
    }
    return { organizations, organizationId };
  }

  async function status() {
    // A file opened before a rename can still return its old contents.
    for (;;) {
      const revision = committed;
      const selection = await readSelection();
      if (revision === committed) return { revision, selection };
    }
  }

  async function update(organizationId: string | null, sessionActive: () => boolean) {
    if (!config || (organizationId !== null && !config.organizations.includes(organizationId))) return null;
    const turn = ++issued;
    if (organizationId !== null) await checkSolidtimeMembership({ ...config, organizationId });
    const temp = config.file + "." + randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify(organizationId), { mode: 0o600, flag: "wx" });
      // The single-server commit point has no await between checking and replacing the file.
      if (turn < committed || !sessionActive()) throw new SelectionConflict();
      renameSync(temp, config.file);
      committed = turn;
    } finally {
      await fs.rm(temp, { force: true });
    }
    return { revision: turn, selection: { organizations: config.organizations, organizationId } };
  }

  async function selectedConnection() {
    const { selection: { organizationId } } = await status();
    if (!config || organizationId === null) throw new Error("Connection unavailable");
    return { ...config, organizationId };
  }
  async function readSnapshot() {
    const connection = await selectedConnection();
    return { ...await readSolidtime(connection), connectionId: connection.connectionId };
  }
  async function readCatalog() {
    return readProjectCatalog(await selectedConnection());
  }
  return { status, update, readSnapshot, readCatalog };
}
