import { createContext, useContext, useEffect, useId, useSyncExternalStore } from "react";
import { resolveRoute, type Site } from "./routes.ts";

interface Shell {
  site: Site;
  /** Record whether one part of the page holds unsaved input. */
  track(part: string, dirty: boolean): void;
  /** Go on at once, or after the owner agreed to give up unsaved input. */
  leave(proceed: () => void): void;
}

// Components also work outside the shell, with the plain owner addresses and without the leave confirmation.
export const ShellContext = createContext<Shell>({
  site: resolveRoute("http://localhost/", null, { pages: [], connections: [], banners: [], hiddenPages: [], demo: true }).site,
  track() {},
  leave: proceed => proceed(),
});

/** Addresses of the pages that exist here. A link whose address is null must not be shown. */
export function useSite() {
  return useContext(ShellContext).site;
}

/** For a switch inside a page that gives up unsaved input. It asks the same question as leaving the page. */
export function useLeave() {
  return useContext(ShellContext).leave;
}

export function useUnsaved(dirty: boolean) {
  const { track } = useContext(ShellContext);
  const part = useId();
  useEffect(() => track(part, dirty), [track, part, dirty]);
  useEffect(() => () => track(part, false), [track, part]);
}

let session: "unknown" | "in" | "out" = "unknown";
let reports: boolean | null = null;
const listeners = new Set<() => void>();

/** Pages pass the status of their own reads, so the header needs no request of its own. */
export function noteSession(status: number) {
  const next = status === 401 ? "out" : status >= 200 && status < 300 ? "in" : session;
  if (next === session) return;
  session = next;
  // The next owner can have other extensions.
  if (next === "out") reports = null;
  for (const listener of listeners) listener();
}

/** A page that read the extensions passes on whether one of them offers reports. */
export function noteReports(offered: boolean) {
  if (offered === reports) return;
  reports = offered;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useSession = () => useSyncExternalStore(subscribe, () => session);
export const useReports = () => useSyncExternalStore(subscribe, () => reports);
