import { useEffect, useRef, useState } from "react";
import type { ExtensionDirectory } from "@project-management/core-server";
import { noteReports, noteSession, useReports } from "./context";

/**
 * Whether an installed extension offers reports. The answer stays until the owner or the organization changes.
 * Without an answer the next visit asks again.
 */
export function useReportsOffered(ask: boolean, visit: number) {
  const offered = useReports();
  const [changes, setChanges] = useState(0);
  const answered = useRef(0);
  useEffect(() => {
    const channel = new BroadcastChannel("owner-connection");
    channel.onmessage = () => setChanges(count => count + 1);
    return () => channel.close();
  }, []);
  const unanswered = offered === null;
  const attempt = unanswered ? visit : 0;
  useEffect(() => {
    if (!ask || (!unanswered && answered.current === changes)) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/v1/extensions", { cache: "no-store", signal: controller.signal });
        if (response.status === 401) noteSession(401);
        if (!response.ok) return;
        const { extensions }: ExtensionDirectory = await response.json();
        if (controller.signal.aborted) return;
        answered.current = changes;
        noteReports(extensions.some(item => item.reports));
      } catch { /* The menu goes without the page. Its address still works. */ }
    })();
    return () => controller.abort();
  }, [ask, unanswered, attempt, changes]);
  return offered === true;
}
