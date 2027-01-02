type EntryScope = "member" | "organization";

interface SolidtimeConnection {
  /** Trusted server-side configuration, including the /api/v1 prefix. */
  apiBaseUrl: string;
  organizationId: string;
  expectedUserId?: string;
  entryScope?: EntryScope;
  token: string;
  /** Told when the endpoint answers 401 to this token. */
  rejected?: () => void;
}

type Row = Record<string, unknown>;
type Read = (path: string, query?: Record<string, string>) => Promise<Row>;

function requireResponse(condition: unknown): asserts condition {
  if (!condition) throw new Error("Incomplete or invalid solidtime response");
}

function object(value: unknown): Row {
  requireResponse(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Row;
}

function id(value: unknown): string {
  requireResponse(typeof value === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value));
  return value.toLowerCase();
}

function instant(value: unknown): string {
  requireResponse(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value));
  const date = new Date(value);
  requireResponse(Number.isFinite(date.getTime()) && date.toISOString() === value.replace("Z", ".000Z"));
  return value;
}

function makeReader({ apiBaseUrl, token, rejected, entryScope = "member" }: SolidtimeConnection, until?: AbortSignal): Read {
  let base: URL;
  try {
    base = new URL(apiBaseUrl);
  } catch {
    throw new Error("Invalid solidtime connection");
  }
  const loopback = base.hostname === "127.0.0.1" || base.hostname === "[::1]";
  if ((base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) ||
      base.username || base.password || base.search || base.hash || (entryScope !== "member" && entryScope !== "organization") ||
      typeof token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error("Invalid solidtime connection");
  }
  if (!base.pathname.endsWith("/")) base.pathname += "/";

  return async (path, query) => {
    // Paths are constructed locally. Pagination links and redirects never select a destination.
    const url = new URL(path, base);
    url.search = new URLSearchParams(query).toString();
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(until ? [until] : [])]),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 401) rejected?.();
        throw new Error();
      }
      return object(await response.json());
    } catch {
      // Transport and parser exceptions may contain the URL, headers or response text.
      throw new Error("Unable to read from solidtime");
    }
  };
}

function client(row: Row) {
  requireResponse(typeof row.name === "string" && row.name.length > 0);
  requireResponse(typeof row.is_archived === "boolean");
  return { id: id(row.id), name: row.name, archived: row.is_archived };
}

function project(row: Row) {
  requireResponse(typeof row.is_billable === "boolean");
  return {
    ...client(row),
    clientId: row.client_id === null ? null : id(row.client_id),
    defaultBillable: row.is_billable,
  };
}

function entry(row: Row, organizationId: string, userId: string, memberId: string, scope: EntryScope = "member") {
  requireResponse(id(row.organization_id) === organizationId);
  const rowUser = id(row.user_id);
  const rowMember = row.member_id === undefined ? undefined : id(row.member_id);
  const own = rowUser === userId && (rowMember === undefined || rowMember === memberId);
  requireResponse(scope === "organization" || own);
  requireResponse(row.type === "work" || row.type === "break");
  const billable = row.billable ?? null;
  requireResponse(billable === null || typeof billable === "boolean");
  const start = instant(row.start);
  const end = row.end === null ? null : instant(row.end);
  requireResponse(end === null || start <= end);
  return {
    // Normalize for aggregation, but preserve authorship for registration read-back.
    ...(own ? {} : { otherMember: true as const }),
    id: id(row.id), memberId, projectId: row.project_id === null ? null : id(row.project_id),
    kind: row.type, start, end, billable,
  } as const;
}

async function readCollection<T extends { id: string }>(
  read: Read, path: string, decode: (row: Row) => T, entryFilter?: Record<string, string>,
): Promise<T[]> {
  const rows = new Map<string, T>();
  let total: number | undefined;
  let pageSize: number | undefined;
  for (let page = 1; ; page++) {
    const query: Record<string, string> = entryFilter === undefined
      ? { page: String(page), archived: "all" }
      : { offset: String(rows.size), limit: "100", ...entryFilter };
    const { data, meta: metadata } = await read(path, query);
    const meta = object(metadata);
    requireResponse(Array.isArray(data) && typeof meta.total === "number" &&
      Number.isSafeInteger(meta.total) && meta.total >= 0);
    total ??= meta.total;
    requireResponse(meta.total === total);
    if (entryFilter === undefined) {
      requireResponse(typeof meta.per_page === "number" && Number.isSafeInteger(meta.per_page) && meta.per_page > 0);
      pageSize ??= meta.per_page;
      requireResponse(meta.current_page === page && meta.per_page === pageSize &&
        meta.last_page === Math.max(1, Math.ceil(total / pageSize)));
    } else {
      pageSize = 100;
    }
    requireResponse(data.length === Math.min(pageSize, total - rows.size));
    for (const item of data) {
      const row = decode(object(item));
      requireResponse(!rows.has(row.id));
      rows.set(row.id, row);
    }
    if (rows.size === total) return Array.from(rows.values());
  }
}

/** All rows that meet the conditions. Later pages are read a few at a time, because a report waits with its locks held. */
async function readRange<T extends { id: string }>(read: Read, path: string, decode: (row: Row) => T, filter: Record<string, string>): Promise<T[]> {
  const size = 500;
  const page = async (offset: number) => {
    const { data, meta: metadata } = await read(path, { offset: String(offset), limit: String(size), ...filter });
    const { total } = object(metadata);
    requireResponse(Array.isArray(data) && typeof total === "number" && Number.isSafeInteger(total) && total >= 0);
    requireResponse(data.length === Math.min(size, Math.max(0, total - offset)));
    return { total, rows: data.map(item => decode(object(item))) };
  };
  const first = await page(0);
  const offsets = Array.from({ length: Math.max(0, Math.ceil(first.total / size) - 1) }, (_, index) => (index + 1) * size);
  const rest = new Map<number, T[]>();
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let offset = offsets.shift(); offset !== undefined; offset = offsets.shift()) {
      const { total, rows } = await page(offset);
      requireResponse(total === first.total);
      rest.set(offset, rows);
    }
  }));
  const rows = [...first.rows, ...[...rest].sort(([a], [b]) => a - b).flatMap(([, values]) => values)];
  requireResponse(new Set(rows.map(row => row.id)).size === first.total && rows.length === first.total);
  return rows;
}

async function resolveIdentity(read: Read, selectedOrganization: string, expectedUserId?: string) {
  const organizationId = id(selectedOrganization);
  const userId = id(object((await read("users/me")).data).id);
  if (expectedUserId !== undefined) requireResponse(userId === id(expectedUserId));
  const { data, links, meta } = await read("users/me/memberships");
  requireResponse(Array.isArray(data));
  // This endpoint returns all memberships in one response in v0.25.0.
  requireResponse(links === undefined || object(links).next == null);
  requireResponse(meta === undefined || object(meta).total === data.length);
  const matches = data.map(object).filter(row => id(object(row.organization).id) === organizationId);
  if (matches.length !== 1) throw new Error("Unable to identify solidtime membership");
  const memberId = id(matches[0].id);

  return { organizationId, userId, memberId };
}

function readTimeEntries<T extends { id: string }>(read: Read, identity: Awaited<ReturnType<typeof resolveIdentity>>,
  scope: EntryScope | undefined, projectRow: (work: ReturnType<typeof entry>, row: Row) => T) {
  const { organizationId, userId, memberId } = identity;
  const filter: Record<string, string> = scope === "organization" ? {} : { member_id: memberId };
  return readCollection(read, `organizations/${organizationId}/time-entries`,
    row => projectRow(entry(row, organizationId, userId, memberId, scope), row), filter);
}

/** The verified member of the connection, without reading any work records. */
export async function readSolidtimeIdentity(connection: SolidtimeConnection) {
  return resolveIdentity(makeReader(connection), connection.organizationId, connection.expectedUserId);
}

/** Check the credential and membership without reading any work records. */
export async function checkSolidtimeMembership(connection: SolidtimeConnection) {
  await readSolidtimeIdentity(connection);
}

async function loadCatalog(connection: SolidtimeConnection) {
  const { organizationId: selectedOrganization, token, expectedUserId } = connection;
  const read = makeReader(connection);
  const { organizationId, userId, memberId } = await resolveIdentity(read, selectedOrganization, expectedUserId);
  // Only projected fields leave the adapter. Reject a credential echoed in one of those fields.
  function publicFields<T extends Row>(row: T): T {
    requireResponse(!Object.values(row).some(value => typeof value === "string" && value.includes(token)));
    return row;
  }
  const identity = publicFields({ organizationId, userId, memberId });
  const path = `organizations/${organizationId}/`;
  const clients = await readCollection(read, path + "clients", row => publicFields(client(row)));
  const projects = await readCollection(read, path + "projects", row => publicFields(project(row)));
  return {
    catalog: { ...identity, clients, projects },
    readEntries: () => readTimeEntries(read, identity, connection.entryScope, work => publicFields(work)),
  };
}

export async function readSolidtimeCatalog(connection: SolidtimeConnection) {
  return (await loadCatalog(connection)).catalog;
}

/** Confirm the owner's membership before reading entries within the configured scope. */
export async function openSolidtimeRead(connection: SolidtimeConnection) {
  const { catalog, readEntries } = await loadCatalog(connection);
  return { catalog, async records() {
    const entries = await readEntries();
    // Account for every upstream row before selecting intervals for the domain.
    return { entries, calculationEntries: entries.filter(({ start, end }) => start !== end) };
  } };
}

/** Entries that began from `start` and before `end`, in UTC seconds. */
export interface EntryRange { start?: string; end: string }

/**
 * Completed, billable work entries with their own description, for reports only, and the intervals of all of them.
 * The summary readers never decode descriptions. Callers scope rows by client afterwards.
 */
export async function readSolidtimeMaterials(connection: SolidtimeConnection, ranges?: readonly EntryRange[], until?: AbortSignal) {
  const read = makeReader(connection, until);
  const identity = await resolveIdentity(read, connection.organizationId, connection.expectedUserId);
  const decode = (work: ReturnType<typeof entry>, row: Row) => {
    const description = row.description ?? null;
    requireResponse(description === null || typeof description === "string");
    requireResponse(description === null || !description.includes(connection.token));
    return { ...work, description };
  };
  const { organizationId, userId, memberId } = identity;
  const rows = ranges ? [...new Map((await Promise.all(ranges.map(range => readRange(read, `organizations/${organizationId}/time-entries`,
    row => decode(entry(row, organizationId, userId, memberId, connection.entryScope), row),
    { ...(connection.entryScope === "organization" ? {} : { member_id: memberId }), ...range })))).flat().map(row => [row.id, row])).values()]
    : await readTimeEntries(read, identity, connection.entryScope, decode);
  const work = rows.filter(row => row.kind === "work" && row.billable === true && row.projectId !== null && row.end !== null && row.start < row.end);
  const materials = work.filter(row => typeof row.description === "string" && row.description.trim() !== "");
  return { ...identity, work: work.map(({ id, projectId, start, end }) => ({ id, projectId: projectId!, start, end: end! })), materials: materials.map(({ id, projectId, start, end, description }) =>
    ({ id, projectId: projectId!, start, end: end!, text: description! })) };
}

/**
 * When the entries began that started before one time and lasted beyond a later one. The service only filters by the
 * start, so this looks through everything earlier. Descriptions are not decoded.
 */
export async function findLongEntries(connection: SolidtimeConnection, startedBefore: string, lastedBeyond: string): Promise<string[]> {
  const read = makeReader(connection);
  const { organizationId, userId, memberId } = await resolveIdentity(read, connection.organizationId, connection.expectedUserId);
  const rows = await readRange(read, `organizations/${organizationId}/time-entries`, row => entry(row, organizationId, userId, memberId, connection.entryScope),
    { ...(connection.entryScope === "organization" ? {} : { member_id: memberId }), end: startedBefore });
  return [...new Set(rows.filter(row => row.end !== null && row.end > lastedBeyond).map(row => row.start))].sort();
}

/** The upstream refused the entry: nothing was created, so the caller may ask again. */
export class SolidtimeRefusal extends Error {
  constructor() { super("solidtime refused the time entry"); }
}

/**
 * Create one completed, billable work entry for the connection's own member.
 * A refusal (4xx) means nothing was created. Any other failure, including a lost response,
 * leaves the outcome unknown; callers must keep it pending rather than send it again.
 */
export async function createSolidtimeTimeEntry(connection: SolidtimeConnection,
  input: { memberId: string; projectId: string; start: string; end: string }): Promise<string> {
  const read = makeReader(connection);
  const identity = await resolveIdentity(read, connection.organizationId, connection.expectedUserId);
  if (identity.memberId !== id(input.memberId)) throw new Error("Unable to identify solidtime membership");
  const start = instant(input.start), end = instant(input.end);
  requireResponse(start < end);
  const base = new URL(connection.apiBaseUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const url = new URL(`organizations/${identity.organizationId}/time-entries`, base);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${connection.token}` },
      body: JSON.stringify({ member_id: identity.memberId, project_id: id(input.projectId), start, end,
        billable: true, description: null, tags: [] }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("Unable to write to solidtime");
  }
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 409 && response.status !== 429) {
    await response.body?.cancel();
    if (response.status === 401) connection.rejected?.();
    throw new SolidtimeRefusal();
  }
  try {
    if (response.status !== 201 && response.status !== 200) throw new Error();
    const row = object(object(await response.json()).data);
    const created = entry(row, identity.organizationId, identity.userId, identity.memberId);
    requireResponse(created.projectId === id(input.projectId) && created.start === start && created.end === end &&
      created.kind === "work" && created.billable === true);
    return created.id;
  } catch {
    await response.body?.cancel().catch(() => {});
    throw new Error("Unable to confirm the solidtime entry");
  }
}

export async function readSolidtime(connection: SolidtimeConnection) {
  const read = await openSolidtimeRead(connection);
  return { ...read.catalog, ...await read.records() };
}
