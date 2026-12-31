import { useMemo, useState } from "react";
import { useLeave, useUnsaved } from "../shell/context";
import type { UnsavedReport } from "./ReportEditor";

export type ReportEdits = ReturnType<typeof useReportEdits>;

/**
 * Unsaved report text by extension. It outlives the editor, which goes away while the settings are checked or after
 * a failed save, so the page counts as unsaved for as long as any text is kept here.
 */
export function useReportEdits() {
  const [count, setCount] = useState(0);
  const leave = useLeave();
  useUnsaved(count > 0);
  return useMemo(() => {
    const kept = new Map<string, UnsavedReport>();
    const changed = () => setCount(kept.size);
    return {
      entries: () => [...kept],
      get: (extensionId: string) => kept.get(extensionId),
      has: (extensionId: string) => kept.has(extensionId),
      set(extensionId: string, report: UnsavedReport) { kept.set(extensionId, report); changed(); },
      delete(extensionId: string) { kept.delete(extensionId); changed(); },
      clear() { kept.clear(); changed(); },
      /** Switch to something else. Ask first if that gives up the text of the extension, or of any without one. */
      giveUp(extensionId: string | null, proceed: () => void) {
        if (extensionId === null ? !kept.size : !kept.has(extensionId)) return proceed();
        leave(() => {
          if (extensionId === null) kept.clear(); else kept.delete(extensionId);
          changed();
          proceed();
        });
      },
    };
  }, [leave]);
}
