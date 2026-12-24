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
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

export async function revalidate(page, event, url) {
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url() === url && res.request().method() === "GET"),
    foreground(page, event),
  ]);
  await response.finished();
  await settle(page);
  return response.status();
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
