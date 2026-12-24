// Standalone fixture for checking recovery in a new process on the same disposable database.
import { serve } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { exampleExtensions } from "../test/extension-fixture.mjs";

const { config } = exampleExtensions();
const app = createApp(process.env, undefined, config);
serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) => process.send(port));
