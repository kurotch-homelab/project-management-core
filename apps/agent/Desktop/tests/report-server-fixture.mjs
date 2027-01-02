import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { createApp } from "@project-management/core-server";

const [id, month] = process.argv.slice(2);
const reports = {
  months: () => [month],
  finish(_context, text, sections) {
    assert.equal(sections.length, 2);
    assert.ok(sections.every(section => section.text.trim()));
    return text;
  },
};
const installed = [{ name: "Example", reports, grants: () => [], extension: { id, apiVersion: 1, handlers: {} } }];
const app = createApp(process.env, undefined, { installed, readMonth: () => undefined });
serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, address => {
  console.log("http://127.0.0.1:" + address.port);
});
