import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/index.ts";

test("a fresh app answers a liveness check without configured services", async () => {
  const response = await createApp().request("/api/health");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(await response.text(), "ok");
});

test("an unknown API route and a write to the health route are rejected", async () => {
  const app = createApp();
  assert.equal((await app.request("/api/missing")).status, 404);
  assert.equal((await app.request("/api/health", { method: "POST" })).status, 404);
});
