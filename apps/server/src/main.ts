import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp, publicApp } from "@project-management/core-server";

const demo = process.argv[2] === "--demo";
const app = demo ? publicApp() : createApp(process.env);
if (demo) {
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
