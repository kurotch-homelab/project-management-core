import { useEffect, useReducer, useState } from "react";
import type { MonthlyWork, WorkSource } from "./contracts";

export function useMonthlyWork(source: WorkSource | null, month: string) {
  const [data, setData] = useState<MonthlyWork | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!source) return;
    let active = true;
    setFailed(false);
    source.readMonth(month).then((result) => {
      if (active) setData(result);
    }, () => {
      if (active) { setData(null); setFailed(true); }
    });
    return () => { active = false; };
  }, [source, month, attempt]);

  useEffect(() => {
    if (!source) return;
    const restored = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener("pageshow", restored);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("storage", refresh);
    };
  }, [source]);
  return { data, failed, refresh };
}
