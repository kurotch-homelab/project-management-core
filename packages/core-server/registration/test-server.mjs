import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "@project-management/core-server";
import { mockReceiver } from "./mock-receiver.mjs";

const app = createApp(process.env, undefined, undefined, mockReceiver(Number(process.env.FIXTURE_RECEIVER_PORT)));
app.get("/", serveStatic({ path: "apps/web/dist/index.html" }));
app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, info => console.log("http://127.0.0.1:" + info.port));
