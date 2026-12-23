import { Hono } from "hono";

// Liveness only; checking this endpoint never contacts an integration.
export function createApp() {
  const app = new Hono();
  app.get("/api/health", (c) => c.text("ok"));
  return app;
}
