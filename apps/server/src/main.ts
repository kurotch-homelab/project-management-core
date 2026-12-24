import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "@project-management/core-server";

const app = createApp(process.env);
const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

app.get("/", serveStatic({ root: webRoot, path: "index.html" }));
app.get("/assets/*", serveStatic({ root: webRoot }));

const hostname = "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
serve({ fetch: app.fetch, hostname, port }, (info) => {
  console.log(`http://${hostname}:${info.port}`);
});
