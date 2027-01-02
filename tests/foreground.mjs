import { withDeadline } from "./deadline.mjs";

// Chromium headless may keep multiple pages visible. Dispatch the lifecycle event
// explicitly so each revalidation path is exercised independently of the compositor.
export async function foreground(page, event) {
  await page.evaluate(type => {
    if (type === "pageshow") window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
    else if (type === "visibilitychange") document.dispatchEvent(new Event(type));
    else window.dispatchEvent(new Event(type));
  }, event);
}

export async function settle(page) {
  await withDeadline(page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))),
    "Browser did not render the refreshed view");
}

/**
 * Waits until the newest read that the page makes of an address from the action on has been answered in full. Returns
 * its status. Another event, such as the focus of a tab brought to the front, can start a read at the same time. A page
 * drops the answer of the older one unread, and the browser never reports such a response as finished. So this follows
 * the page's own reads, and not whichever response comes by first. The action must not load the page anew.
 */
export async function answered(page, url, action) {
  await page.evaluate(url => {
    const original = window.fetch, started = Promise.withResolvers(), reads = [];
    const watching = window.fetch = (resource, init) => {
      const answer = original(resource, init);
      const href = new URL(resource instanceof Request ? resource.url : resource, location.href).href;
      const verb = init?.method ?? (resource instanceof Request ? resource.method : "GET");
      if (href !== url || verb !== "GET") return answer;
      // The copy is made before the page can begin to read. A failed request may keep its body open, so only its status counts.
      reads.push(answer.then(async response => {
        if (response.ok) await response.clone().arrayBuffer();
        return response.status;
      }).catch(error => error));
      started.resolve();
      return answer;
    };
    window.newestAnswer = async () => {
      try {
        await started.promise;
        for (;;) {
          const count = reads.length, result = await reads.at(-1);
          if (count !== reads.length) continue;
          if (result instanceof Error) throw result;
          return result;
        }
      } finally { if (window.fetch === watching) window.fetch = original; }
    };
  }, url);
  await action();
  return await withDeadline(page.evaluate(() => window.newestAnswer()), "The page did not get an answer to its newest read of " + url);
}

/** Lets the page read again as it does when the owner comes back to it. */
export async function revalidate(page, event, url) {
  const status = await answered(page, url, () => foreground(page, event));
  await settle(page);
  return status;
}

// Keep the real request, cookies and response. Delay delivery to React only
// after the server has completed the request and sent its entire body.
export async function holdResponse(page, url, method) {
  await page.evaluate(({ url, method }) => {
    const releases = window.heldHttpResponses ??= new Map();
    const gate = Promise.withResolvers();
    const hold = { release: gate.resolve, status: 0 };
    releases.set(method, hold);
    const original = window.fetch;
    window.fetch = async (resource, init) => {
      const href = new URL(resource instanceof Request ? resource.url : resource, location.href).href;
      const verb = init?.method ?? (resource instanceof Request ? resource.method : "GET");
      if (href !== url || verb !== method) return original(resource, init);
      window.fetch = original;
      const response = await original(resource, init);
      await response.clone().arrayBuffer();
      hold.status = response.status;
      await gate.promise;
      return response;
    };
  }, { url, method });
  return {
    captured: page.waitForFunction(method => window.heldHttpResponses.get(method).status, method)
      .then(handle => handle.jsonValue()),
    async release() {
      await page.evaluate(method => {
        window.heldHttpResponses.get(method).release();
        window.heldHttpResponses.delete(method);
      }, method);
      await settle(page);
    },
  };
}
