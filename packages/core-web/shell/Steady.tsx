import { useContext, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { ShellContext } from "./context";

/**
 * A part of a page whose length can differ after the next read: put one around everything that stands above a heading,
 * also where there may be nothing now. Its height stays when the page is read again in the background. The heading
 * itself stays outside. The ID is unique on the page and includes what the owner selects, such as the client.
 */
export function Steady({ id, children }: { id: string; children?: ReactNode }) {
  const { steady } = useContext(ShellContext);
  const body = useRef<HTMLDivElement>(null);
  const height = useSyncExternalStore(steady.subscribe, () => steady.kept(id));
  useLayoutEffect(() => {
    const element = body.current!;
    const measure = () => {
      // Hidden while the owner is being checked.
      if (!element.offsetParent) return;
      // Whole pixels would move what follows by a part of one.
      const own = element.getBoundingClientRect().height;
      steady.note(id, own);
      steady.setOver(id, height !== undefined && own > height + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    steady.measures.add(measure);
    return () => { observer.disconnect(); steady.measures.delete(measure); };
  }, [steady, id, height]);
  const over = useSyncExternalStore(steady.subscribe, () => steady.isOver(id));
  const grow = () => steady.letGrow(id);
  return <div className="shell-steady" style={height === undefined ? undefined : { height }} data-over={over || undefined} tabIndex={over ? 0 : undefined}
    onClick={grow} onInput={grow}><div ref={body}>{children}</div></div>;
}
