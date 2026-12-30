import { ExtensionHost, type ExtensionGrant, type ExtensionSurface, type ExtensionV1,
  type ReadMonth } from "@project-management/extension-api";
import { createHash } from "node:crypto";
import type { ReportConfiguration } from "../reports/materials.ts";
import type { ProjectScope } from "../projects/history.ts";

export interface ExtensionScope extends ProjectScope {
  issuer: string;
  subject: string;
}

/** Supplied by trusted application code at startup. No discovery or request-time code loading. */
export interface InstalledExtension {
  name: string;
  reports?: ReportConfiguration;
  extension: ExtensionV1;
  /** Grants for the authenticated scope. The second argument names the one client being resolved. */
  grants(scope: Readonly<ExtensionScope>, clientId: string): readonly ExtensionGrant[];
}

const digest = (...fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export function extensionScopeKey({ issuer, subject, connectionId, organizationId, userId, memberId }: ExtensionScope) {
  return digest(issuer, subject, connectionId, organizationId, userId, memberId);
}
export const extensionView = (scope: string, clientId: string, stamp: string) => digest(scope, clientId, stamp);

export interface ExtensionConfiguration {
  installed: readonly InstalledExtension[];
  readMonth(scope: Readonly<ExtensionScope>, ...args: Parameters<ReadMonth>): ReturnType<ReadMonth>;
}

export function scopedExtension(configuration: ExtensionConfiguration, installed: InstalledExtension,
  scope: ExtensionScope, clientId: string) {
  const { extension } = installed;
  const grants = installed.grants(scope, clientId).filter(grant => grant.clientId === clientId);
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
