import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Stands between a server and the synthetic database, to break a connection right before or after a chosen statement.
 * It reads what the server sends, as far as the SQL goes, and passes everything on unchanged.
 */
export async function databaseRelay(t, url) {
  const directory = await mkdtemp(join(tmpdir(), "relay-"));
  const target = join(url.searchParams.get("host"), ".s.PGSQL.5432");
  const links = new Set();
  let rule = null, server = null;

  function link(front) {
    const back = createConnection(target);
    const end = () => { links.delete(end); front.destroy(); back.destroy(); };
    links.add(end);
    let pending = Buffer.alloc(0), started = false, statements = [], silenced = null;
    for (const socket of [front, back]) { socket.on("error", end); socket.on("close", end); }
    back.on("data", data => {
      if (!silenced) return void front.write(data);
      // ReadyForQuery ends every answer. The server never gets to see it.
      if (data.length >= 6 && data.at(-6) === 0x5a) { const { done } = silenced; end(); done(); }
    });
    front.on("data", data => {
      pending = Buffer.concat([pending, data]);
      for (;;) {
        const head = started ? 1 : 0;
        if (pending.length < head + 4) return;
        const length = head + pending.readInt32BE(head);
        if (pending.length < length) return;
        const message = pending.subarray(0, length);
        pending = pending.subarray(length);
        const type = started ? String.fromCharCode(message[0]) : "";
        started = true;
        if (type === "Q" || type === "P") {
          end.used = true;
          const text = message.subarray(5).toString();
          const sql = type === "Q" ? text.slice(0, -1) : text.split("\0")[1];
          if (/^begin/i.test(sql)) statements = [];
          statements.push(sql);
          if (rule?.match(sql, statements)) {
            const hit = rule;
            rule = null;
            if (hit.when === "before") { end(); hit.done(); return; }
            silenced = hit;
          }
        }
        back.write(message);
      }
    });
  }
  const up = () => new Promise(resolve => { server = createServer(link).listen(join(directory, ".s.PGSQL.5432"), resolve); });
  /** Returns how many connections it broke that the server was already using. */
  const cut = () => { const all = [...links]; for (const end of all) end(); return all.filter(end => end.used).length; };
  async function down() {
    const closed = new Promise(resolve => server.close(resolve));
    cut();
    await closed;
  }
  await up();
  t.after(async () => { await down().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const through = new URL(url);
  through.searchParams.set("host", directory);
  return { href: through.href, up, down, cut,
    /** Breaks the next connection that sends such a statement. Resolves when it has happened. */
    breakAt: (when, match) => new Promise(done => { rule = { when, match, done }; }) };
}
