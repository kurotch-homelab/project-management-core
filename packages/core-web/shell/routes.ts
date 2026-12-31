import { corePages, type Page, type WebExtensions } from "./contract.ts";

/** Set by a server started for a demo, in the demo-mode meta element. */
export type DemoServer = "summary" | "projects" | "extension";
/** owner: the signed-in app. browser, http: demos. intro: a server without owner routes, outside its demo. */
export type SiteKind = "owner" | "browser" | "http" | "intro";

export interface Site {
  kind: SiteKind;
  /** Pages with a menu entry and an address, in menu order. */
  pages: Page[];
  /** The address of a page of this site, or null when the page does not exist here. */
  href(id: string, params?: Record<string, string>): string | null;
  /** Where the demo starts, or null when demos are not available. */
  demoHref: string | null;
}

export interface Route {
  site: Site;
  /** null for an address without a page. */
  page: Page | null;
}

function siteKind(url: URL, server: DemoServer | null, { demo }: WebExtensions): SiteKind {
  if (!demo) return "owner";
  if (url.pathname === "/demo" && (server === "summary" || server === "projects")) return "http";
  if (url.searchParams.has("demo") || server === "summary" || server === "projects") return "browser";
  return server ? "intro" : "owner";
}

export function resolveRoute(address: string, server: DemoServer | null, extensions: WebExtensions,
  /** Whether an installed extension offers reports. Until then the page has an address but no menu entry. */
  reports = false): Route {
  const url = new URL(address);
  const kind = siteKind(url, server, extensions);
  const all: Page[] = [...corePages, ...extensions.pages].filter(page => !extensions.hiddenPages.includes(page.id));
  const demoPages = kind === "intro" ? ["home"]
    : ["home", "work", ...(kind === "http" || server === "projects" ? ["projects"] : [])];
  const pages = kind === "owner" ? all.filter(page => reports || page.id !== "report-drafts") : all.filter(page => demoPages.includes(page.id));

  const site: Site = {
    kind, pages, demoHref: extensions.demo ? "/?demo" : null,
    href(id, params) {
      if (!pages.some(page => page.id === id)) return null;
      const query = new URLSearchParams({ ...(id === "home" ? {} : { view: id }), ...params }).toString();
      const path = kind === "http" ? "/demo" : "/";
      if (kind === "browser") return path + "?demo" + (query && "&" + query);
      return path + (query && "?" + query);
    },
  };

  let view = url.searchParams.get("view") || "home";
  if (view === "settings") view = url.searchParams.get("section") === "mail" ? "mail" : "connections";
  const known = all.some(page => page.id === view);
  // A demo opens its own home for the pages that only the signed-in app has.
  const page = (kind === "owner" ? all : pages).find(page => page.id === (known && kind !== "owner" && !site.href(view) ? "home" : view)) ?? null;
  return { site, page };
}
