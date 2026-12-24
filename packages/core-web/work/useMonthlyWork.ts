import { useCallback, useEffect, useRef, useState } from "react";
import type { MonthlyWork, WorkSource } from "./contracts";

export function useMonthlyWork(source: WorkSource | null, month: string) {
  const [data, setData] = useState<MonthlyWork | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [completedSource, setCompletedSource] = useState<WorkSource | null>(null);
  const latestRequest = useRef(0);
  const refresh = useCallback(async () => {
    if (!source) return null;
    const request = ++latestRequest.current;
    setRefreshing(true);
    try {
      const result = await source.readMonth(month);
      if (latestRequest.current !== request) return null;
      setData(result);
      setFailed(false);
      return result;
    } catch {
      if (latestRequest.current === request) {
        if (source.owner) setData(null);
        setFailed(true);
      }
      return null;
    } finally {
      if (latestRequest.current === request) {
        setCompletedSource(source);
        setRefreshing(false);
      }
    }
  }, [source, month]);

  useEffect(() => {
    if (!source?.owner) {
      setData(null);
      setFailed(false);
    }
    if (!source) { setRefreshing(false); return; }
    void refresh();
    const restored = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener("pageshow", restored);
    window.addEventListener("storage", refresh);
    return () => {
      latestRequest.current++;
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("storage", refresh);
    };
  }, [source, refresh]);
  const awaitingOwnerRead = source?.owner && (refreshing || completedSource !== source);
  return { data: awaitingOwnerRead ? null : data, failed, refreshing: refreshing || !!awaitingOwnerRead, refresh };
}
