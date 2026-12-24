import { ExtensionHost, type ExtensionGrant, type ExtensionSurface, type ExtensionV1,
  type ReadMonth } from "@project-management/extension-api";
import type { ProjectScope } from "../projects/history.ts";

export interface ExtensionScope extends ProjectScope {
  issuer: string;
  subject: string;
}

/** Supplied by trusted application code at startup. No discovery or request-time code loading. */
export interface InstalledExtension {
  name: string;
  extension: ExtensionV1;
  grants(scope: Readonly<ExtensionScope>): readonly ExtensionGrant[];
}

export interface ExtensionConfiguration {
  installed: readonly InstalledExtension[];
  readMonth(scope: Readonly<ExtensionScope>, ...args: Parameters<ReadMonth>): ReturnType<ReadMonth>;
}

export function scopedRegistry(configuration: ExtensionConfiguration, scope: ExtensionScope, clientId: string) {
  const host = new ExtensionHost();
  const entries = new Map(configuration.installed.map(({ extension, name, grants }) => {
    const allowed = grants(scope).filter(grant => grant.clientId === clientId);
    host.register(extension, allowed);
    const months = allowed.map(grant => grant.month).sort();
    return [extension.id, {
      name, screenMonths: extension.handlers.screen ? months : [],
      permits: (month: string, surface: ExtensionSurface) => months.includes(month) && !!extension.handlers[surface],
    }];
  }));
  const read: ReadMonth = (target, fields) => configuration.readMonth(scope, target, fields);
  return { entries, invoke: (id: string, surface: ExtensionSurface, month: string, check: () => void) =>
    host.invoke(id, surface, { clientId, month }, read, check) };
}
