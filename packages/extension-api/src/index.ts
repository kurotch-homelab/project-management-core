export const EXTENSION_API_VERSION = 1;
const surfaces = ["screen", "api", "job"] as const;
const monthlyFields = ["actualSeconds", "maximumSeconds"] as const;
export type ExtensionSurface = typeof surfaces[number];
export type MonthlyField = typeof monthlyFields[number];

export interface ClientMonth {
  readonly clientId: string;
  readonly month: string;
}

type MonthlyData = Readonly<Partial<Record<MonthlyField, number | null>>>;

export interface ExtensionContext extends ClientMonth {
  readonly data: MonthlyData;
}

type Handler = (context: ExtensionContext) => string | Promise<string>;

export interface ExtensionV1 {
  readonly id: string;
  readonly apiVersion: typeof EXTENSION_API_VERSION;
  readonly handlers: Readonly<Partial<Record<ExtensionSurface, Handler>>>;
}

export interface ExtensionGrant extends ClientMonth {
  readonly fields: readonly MonthlyField[];
}

type MonthlyRow = ClientMonth & MonthlyData;
export type ReadMonth = (scope: ClientMonth, fields: readonly MonthlyField[]) =>
  MonthlyRow | undefined | Promise<MonthlyRow | undefined>;

function scopeKey({ clientId, month }: ClientMonth) {
  if (typeof clientId !== "string" || !clientId || clientId.includes("\0") ||
      typeof month !== "string" || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error("Invalid client or month");
  }
  return JSON.stringify([clientId, month]);
}

interface Registration {
  handlers: Map<ExtensionSurface, Handler>;
  grants: Map<string, readonly MonthlyField[]>;
}

export class ExtensionHost {
  readonly #registered = new Map<string, Registration>();

  register(extension: ExtensionV1, grants: readonly ExtensionGrant[]): void {
    if (extension.apiVersion !== EXTENSION_API_VERSION) throw new Error("Unsupported extension API version");
    if (typeof extension.id !== "string" || !extension.id || this.#registered.has(extension.id)) {
      throw new Error("Missing or duplicate extension ID");
    }

    const handlers = new Map<ExtensionSurface, Handler>();
    for (const surface of surfaces) {
      const handler = extension.handlers[surface];
      if (handler !== undefined) {
        if (typeof handler !== "function") throw new Error("Invalid extension handler");
        handlers.set(surface, handler);
      }
    }
    const allowed = new Map<string, readonly MonthlyField[]>();
    for (const grant of grants) {
      const key = scopeKey(grant);
      if (allowed.has(key)) throw new Error("Duplicate client and month grant");
      const fields = Object.freeze([...grant.fields]);
      if (fields.some(field => !monthlyFields.includes(field))) throw new Error("Unknown monthly field");
      allowed.set(key, fields);
    }
    this.#registered.set(extension.id, { handlers, grants: allowed });
  }

  async invoke(id: string, surface: ExtensionSurface, target: ClientMonth, read: ReadMonth, checkAccess?: () => void): Promise<string> {
    const scope = Object.freeze({ clientId: target.clientId, month: target.month });
    const registration = this.#registered.get(id);
    const fields = registration?.grants.get(scopeKey(scope));
    const handle = registration?.handlers.get(surface);
    if (!fields || !handle) throw new Error("Extension unavailable for this operation");

    const data: Partial<Record<MonthlyField, number | null>> = {};
    if (fields.length > 0) {
      const row = await read(scope, fields);
      if (!row || row.clientId !== scope.clientId || row.month !== scope.month) {
        throw new Error("Missing data for the authorized client and month");
      }
      for (const field of fields) {
        const value = row[field];
        if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
          throw new Error("Invalid monthly seconds");
        }
        data[field] = value;
      }
    }
    checkAccess?.();
    const result = await handle(Object.freeze({ ...scope, data: Object.freeze(data) }));
    if (typeof result !== "string") throw new Error("Expected a text result from the extension");
    return result;
  }
}
