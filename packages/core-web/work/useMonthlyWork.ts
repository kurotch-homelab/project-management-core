import { useCallback, useEffect, useRef, useState } from "react";
import type { MonthlyWork, WorkSource } from "./contracts";

export function useMonthlyWork(source: WorkSource | null, month: string) {
  const [data, setData] = useState<MonthlyWork | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const latestRequest = useRef(0);
  const refresh = useCallback(async () => {
    if (!source) return false;
    const request = ++latestRequest.current;
    setRefreshing(true);
    try {
      const result = await source.readMonth(month);
      if (latestRequest.current !== request) return false;
      setData(result);
      setFailed(false);
      return true;
    } catch {
      // Keep the last successful read so an open detail and its draft stay mounted.
      if (latestRequest.current === request) setFailed(true);
      return false;
    } finally {
      if (latestRequest.current === request) setRefreshing(false);
    }
  }, [source, month]);

  useEffect(() => {
    setData(null);
    setFailed(false);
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
  return { data, failed, refreshing, refresh };
}
