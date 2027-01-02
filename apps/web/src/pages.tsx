import type { ComponentType } from "react";
import type { CorePageId, PageProps, SiteKind } from "@project-management/core-web/shell";
import { extensions } from "./extensions";

type Loaded = { default: ComponentType<PageProps> };

export async function loadPage(id: CorePageId, site: SiteKind): Promise<Loaded> {
  switch (id) {
    case "home": {
      if (site === "owner") return { default: (await import("./OwnerOverview")).OwnerHome };
      if (site === "http") return { default: (await import("./HttpDemo")).HttpHome };
      const { HomeDashboard } = await import("@project-management/core-web/home");
      return { default: () => <HomeDashboard demo={site === "browser"} /> };
    }
    case "work": {
      if (site === "owner") return { default: (await import("./OwnerOverview")).OwnerWork };
      if (site === "http") return { default: (await import("./HttpDemo")).HttpWork };
      const states = new URLSearchParams(location.search).get("sample") === "states";
      const { demoMonth, demoWorkSource, WorkPage } = await import("@project-management/core-web/work");
      const source = demoWorkSource(states);
      return { default: () => <WorkPage source={source} initialMonth={demoMonth} demo={states ? "states" : "normal"} /> };
    }
    case "candidates": return { default: (await import("./OwnerOverview")).OwnerCandidates };
    case "projects": return { default: (await import("@project-management/core-web/projects")).ProjectDirectory };
    case "report-drafts": return { default: (await import("@project-management/core-web/reports")).ReportDraftsPage };
    case "extensions": return { default: (await import("@project-management/core-web/extensions")).ClientExtensions };
    case "connections": {
      const { ConnectionsPage } = await import("@project-management/core-web/settings");
      return { default: () => <ConnectionsPage panels={extensions.connections} /> };
    }
    case "devices": {
      const { DevicesPage } = await import("@project-management/core-web/devices");
      return { default: () => <DevicesPage downloadUrl={extensions.deviceAppUrl} /> };
    }
    case "mail": return { default: (await import("@project-management/core-web/mail")).MailSettings };
    case "mcp": return { default: (await import("@project-management/core-web/mcp")).McpSettings };
  }
}
