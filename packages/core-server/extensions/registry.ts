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

export function scopedExtension(configuration: ExtensionConfiguration, installed: InstalledExtension,
  scope: ExtensionScope, clientId: string) {
  const { extension } = installed;
  const grants = installed.grants(scope).filter(grant => grant.clientId === clientId);
  const host = new ExtensionHost();
  host.register(extension, grants);
  const months = grants.map(grant => grant.month).sort();
  return {
    screenMonths: extension.handlers.screen ? months : [],
    prepare(month: string, surface: ExtensionSurface) {
      if (!months.includes(month) || !extension.handlers[surface]) return null;
      return async (check: () => void) => {
        check();
        return host.invoke(extension.id, surface, { clientId, month },
          (target, fields) => configuration.readMonth(scope, target, fields), check);
      };
    },
  };
}
