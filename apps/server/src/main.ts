import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { ExtensionHost } from "@project-management/extension-api";
import { createApp, publicApp } from "@project-management/core-server";
import { createProjectDemo, createProjectRoutes } from "@project-management/core-server/projects";

const extensionExample = process.argv[2] === "--extension-example";
const summaryDemo = process.argv[2] === "--demo";
const projectsDemo = !extensionExample && process.env.PROJECTS_DEMO === "1";
const demoMode = extensionExample ? "extension" : projectsDemo ? "projects" : summaryDemo ? "summary" : null;
const app = demoMode ? publicApp() : createApp(process.env);
if (extensionExample) {
  const { runExtensionExample } = await import("./extension-example.js");
  await runExtensionExample(new ExtensionHost());
}
if (summaryDemo || projectsDemo) {
  const projects = projectsDemo ? createProjectDemo() : null;
  app.route("/v1/projects", createProjectRoutes(async () => projects));
}
if (demoMode) {
  const html = await readFile(new URL("../../web/dist/index.html", import.meta.url), "utf8");
  const demoHtml = html.replace("<head>", `<head><meta name="demo-mode" content="${demoMode}">`);
  if (summaryDemo) app.get("/demo", c => c.html(demoHtml));
  app.get("/", c => {
    const url = new URL(c.req.url);
    return summaryDemo && !url.searchParams.has("demo") ? c.redirect("/demo" + url.search) : c.html(demoHtml);
  });
}
if (summaryDemo) {
  const { createDemoRoutes } = await import("@project-management/core-server/summary/demo");
  const examples = new URL("../../../spec/v1/examples/", import.meta.url);
  app.route("/v1", await createDemoRoutes(examples, process.argv[3] ?? ""));
}
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

app.get("/", serveStatic({ root: webRoot, path: "index.html" }));
app.get("/assets/*", serveStatic({ root: webRoot }));

const hostname = "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, hostname, port }, (info) => {
  console.log(`http://${hostname}:${info.port}`);
});
