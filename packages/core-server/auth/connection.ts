import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { isAbsolute } from "node:path";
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

export function connectionSettings(env: NodeJS.ProcessEnv) {
  const config = configuration(env);

  async function status() {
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

  async function update(organizationId: string | null) {
    if (!config || (organizationId !== null && !config.organizations.includes(organizationId))) return null;
    if (organizationId !== null) await checkSolidtimeMembership({ ...config, organizationId });
    const temp = config.file + "." + randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify(organizationId), { mode: 0o600, flag: "wx" });
      await fs.rename(temp, config.file);
    } finally {
      await fs.rm(temp, { force: true });
    }
    return { organizations: config.organizations, organizationId };
  }

  async function readSnapshot() {
    const { organizationId } = await status();
    if (!config || organizationId === null) throw new Error("Connection unavailable");
    return { ...await readSolidtime({ ...config, organizationId }), connectionId: config.connectionId };
  }
  return { status, update, readSnapshot };
}
