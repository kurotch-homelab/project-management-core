import { useLayoutEffect, useRef, useState } from "react";
import Button from "@cloudscape-design/components/button";

/** Show a long list in steps. The first new row takes focus, because the button can disappear with the last step. */
export function useShown(total: number, step: number, atLeast = 0) {
  const [limit, setLimit] = useState(step);
  const shown = Math.min(total, Math.max(limit, atLeast));
  const list = useRef<HTMLUListElement>(null);
  const next = useRef<number | null>(null);
  useLayoutEffect(() => {
    const row = next.current === null ? null : list.current?.children[next.current] as HTMLElement | undefined;
    next.current = null;
    if (!row) return;
    const control = row.querySelector<HTMLElement>("button");
    if (!control) row.tabIndex = -1;
    (control ?? row).focus();
  }, [shown]);
  const more = shown < total && <div className="shown-more">
    <Button onClick={() => { next.current = shown; setLimit(shown + step); }}>さらに表示</Button>
    <span>{total}件のうち{shown}件を表示中</span>
  </div>;
  return { shown, list, more };
}
