import assert from "node:assert/strict";
import test from "node:test";
import { checkExtensions, type WebExtensions } from "../shell/contract.ts";
import { resolveRoute, type DemoServer } from "../shell/routes.ts";

const load = async () => ({ default: () => null });
const none: WebExtensions = { pages: [], connections: [], banners: [], hiddenPages: [], demo: true };
const page = (id: string, section = "billing") => ({ id, section, title: "例", load }) as WebExtensions["pages"][number];
const route = (address: string, extensions = none, server: DemoServer | null = null) =>
  resolveRoute("http://localhost" + address, server, extensions);

test("extension ids are checked before anything is shown", () => {
  assert.equal(checkExtensions(none), none);
  checkExtensions({ ...none, pages: [page("a"), page("a".repeat(40))], connections: [{ id: "b-1", title: "例", load }],
    banners: [{ id: "c", load }], hiddenPages: ["mcp", "a"] });
  for (const id of ["", "A", "1a", "-a", "a_b", "a".repeat(41), "a\n"]) {
    assert.throws(() => checkExtensions({ ...none, pages: [page(id)] }), /ID が不正/);
  }
  for (const extensions of [
    { pages: [page("a"), page("a")] }, { pages: [page("home")] }, { pages: [page("connections")] }, { pages: [page("settings")] },
    { pages: [page("a")], connections: [{ id: "a", title: "例", load }] }, { banners: [{ id: "b", load }, { id: "b", load }] },
  ]) assert.throws(() => checkExtensions({ ...none, ...extensions }), /重複/);
  assert.throws(() => checkExtensions({ ...none, pages: [page("a", "other")] }), /区分が不正/);
  for (const deviceAppUrl of ["https://example.test/app", "/app/"]) checkExtensions({ ...none, deviceAppUrl });
  for (const deviceAppUrl of ["", "http://example.test/app", "//example.test/app", "/\\example.test", "javascript:alert(1)", "https://"]) {
    assert.throws(() => checkExtensions({ ...none, deviceAppUrl }), /deviceAppUrl/);
  }
  // Login returns to the connections page.
  for (const id of ["home", "settings", "missing", "connections"]) {
    assert.throws(() => checkExtensions({ ...none, hiddenPages: [id] }), new RegExp(`hiddenPages.*${id}`));
  }
});

test("addresses open the same pages as before the shell", () => {
  for (const [address, id] of [["/", "home"], ["/?view=work&month=2025-12&filter=adjust", "work"], ["/?view=settings", "connections"],
    ["/?view=settings&login=denied", "connections"], ["/?view=settings&section=mail", "mail"], ["/?view=mcp", "mcp"],
    ["/?view=projects", "projects"], ["/?view=missing", undefined]]) assert.equal(route(address!).page?.id, id, address);
  const { site } = route("/?view=work");
  assert.equal(site.href("home"), "/");
  assert.equal(site.href("work", { month: "2025-12" }), "/?view=work&month=2025-12");
});

test("hidden pages lose their menu entry, their links and their address", () => {
  const extensions = { ...none, pages: [page("example")], hiddenPages: ["mail", "projects", "example"] };
  for (const id of extensions.hiddenPages) {
    const { site, page } = route("/?view=" + id, extensions);
    assert.equal(page, null);
    assert.equal(site.href(id), null);
    assert.ok(!site.pages.some(item => item.id === id));
  }
  assert.equal(route("/?view=settings&section=mail", extensions).page, null);
  assert.equal(route("/?demo&view=projects", extensions, "projects").page, null);
});

test("report drafts enter the menu once an extension offers reports", () => {
  const address = "http://localhost/?view=report-drafts&client=a";
  const without = resolveRoute(address, null, none);
  assert.deepEqual([without.page?.title, without.site.href("report-drafts")], ["報告書の下書き", null]);
  assert.ok(!without.site.pages.some(item => item.id === "report-drafts"));
  const { page, site } = resolveRoute(address, null, none, true);
  assert.equal(page?.id, "report-drafts");
  assert.equal(site.href("report-drafts", { client: "a" }), "/?view=report-drafts&client=a");
  assert.equal(site.pages.find(item => item.id === "report-drafts")?.section, "reports");
  const hidden = resolveRoute(address, null, { ...none, hiddenPages: ["report-drafts"] }, true);
  assert.deepEqual([hidden.page, hidden.site.href("report-drafts")], [null, null]);
  assert.equal(resolveRoute("http://localhost/?demo&view=report-drafts", null, none, true).page?.id, "home");
});

test("each demo keeps to its own pages and addresses", () => {
  const extensions = { ...none, pages: [page("example")] };
  const browser = route("/?demo&view=work", extensions);
  assert.deepEqual([browser.site.kind, browser.page?.id, browser.site.href("work"), browser.site.href("home")], ["browser", "work", "/?demo&view=work", "/?demo"]);
  for (const id of ["connections", "extensions", "example"]) assert.equal(route("/?demo&view=" + id, extensions).page?.id, "home");
  assert.equal(route("/?demo&view=missing", extensions).page, null);
  const http = route("/demo?view=projects", none, "summary");
  assert.deepEqual([http.site.kind, http.page?.id, http.site.href("home")], ["http", "projects", "/demo"]);
  assert.equal(route("/", none, "projects").site.href("projects"), "/?demo&view=projects");
  const intro = route("/?view=settings", none, "extension");
  assert.deepEqual([intro.site.kind, intro.page?.id, intro.site.pages.length], ["intro", "home", 1]);

  const off = { ...none, demo: false };
  for (const [address, server] of [["/?demo", null], ["/", "summary"], ["/demo", "projects"], ["/", "extension"]] as const) {
    const { site } = route(address, off, server);
    assert.deepEqual([site.kind, site.demoHref], ["owner", null]);
  }
});
