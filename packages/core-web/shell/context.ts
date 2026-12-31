import { createContext, useContext, useEffect, useId, useSyncExternalStore } from "react";
import { resolveRoute, type Site } from "./routes.ts";

interface Shell {
  site: Site;
  /** Record whether one part of the page holds unsaved input. */
  track(part: string, dirty: boolean): void;
}

// Components also work outside the shell, with the plain owner addresses and without the leave confirmation.
export const ShellContext = createContext<Shell>({
  site: resolveRoute("http://localhost/", null, { pages: [], connections: [], banners: [], hiddenPages: [], demo: true }).site,
  track() {},
});

/** Addresses of the pages that exist here. A link whose address is null must not be shown. */
export function useSite() {
  return useContext(ShellContext).site;
}

export function useUnsaved(dirty: boolean) {
  const { track } = useContext(ShellContext);
  const part = useId();
  useEffect(() => track(part, dirty), [track, part, dirty]);
  useEffect(() => () => track(part, false), [track, part]);
}

let signedOut = false;
const listeners = new Set<() => void>();

/** Pages pass the status of their own reads, so the header needs no request of its own. */
export function noteSession(status: number) {
  const next = status === 401 ? true : status >= 200 && status < 300 ? false : signedOut;
  if (next === signedOut) return;
  signedOut = next;
  for (const listener of listeners) listener();
}

export function useSignedOut() {
  return useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => signedOut);
}
