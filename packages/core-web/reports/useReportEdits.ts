import { useEffect, useReducer, useRef, useState } from "react";
import type { ReportMethod, ReportPart } from "@project-management/core-server";
import { useLeave, useUnsaved } from "../shell/context";

export interface UnsavedReport {
  stamp: string;
  version: number;
  client: string;
  period: string;
  jobId: string;
  originalVersion: number;
  revision: number;
  approvedAt: string | null;
  /** The whole text with what the owner wrote in its places. */
  parts: readonly ReportPart[];
}

/** A text that cannot be saved any more, kept for copying until the owner gives it up. */
export interface RefusedReport { id: number; client: string; period: string; originalVersion: number; parts: readonly ReportPart[] }

/** What is shown for one extension and client. */
export interface ReportScreen {
  month: string;
  daily: boolean;
  date: string;
  /** The draft whose text is open. */
  opened: string | null;
  /** A draft the owner has asked for and that is still to be requested, for the history with this key. */
  wanted: { key: string; method: ReportMethod } | null;
}

export type ReportEdits = ReturnType<typeof useReportEdits>;

/**
 * Everything of the page that must outlive its parts: unsaved and refused texts by extension, and what is open. The
 * parts go away while the settings are checked, and others take their place. They keep no copy, so whatever the owner
 * decides in the meantime holds for the ones on screen.
 */
export function useReportEdits() {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const leave = useLeave();
  const ask = useRef(leave);
  useEffect(() => { ask.current = leave; }, [leave]);
  const [store] = useState(() => {
    const kept = new Map<string, UnsavedReport>();
    const screens = new Map<string, ReportScreen>();
    const open = new Map<string, boolean>();
    let refused: RefusedReport[] = [], next = 1;
    function refuse(extensionId: string) {
      const draft = kept.get(extensionId);
      if (!draft) return;
      const { client, period, originalVersion, parts } = draft;
      kept.delete(extensionId);
      refused = [...refused, { id: next++, client, period, originalVersion, parts }];
      redraw();
    }
    return {
      entries: () => [...kept],
      get: (extensionId: string) => kept.get(extensionId),
      has: (extensionId: string) => kept.has(extensionId),
      set(extensionId: string, report: UnsavedReport) { kept.set(extensionId, report); redraw(); },
      /** Only for a text that has been saved or that the owner took back. */
      delete(extensionId: string) { if (kept.delete(extensionId)) redraw(); },
      /** The text has lost its place without the owner's doing. */
      refuse,
      refuseAll() { for (const extensionId of [...kept.keys()]) refuse(extensionId); },
      refused: () => refused,
      forget(id: number) { refused = refused.filter(row => row.id !== id); redraw(); },
      unsaved: () => kept.size + refused.length > 0,
      screen: (key: string) => screens.get(key),
      show(key: string, screen: ReportScreen) { screens.set(key, screen); redraw(); },
      /** What the owner has opened or closed in a draft, by the number of the part. */
      isOpen: (jobId: string, part: number) => open.get(jobId + "/" + part),
      setOpen(jobId: string, parts: readonly number[], value: boolean) { for (const part of parts) open.set(jobId + "/" + part, value); redraw(); },
      /** Switch to something else. Ask first if that gives up the text of the extension, or of any without one. */
      giveUp(extensionId: string | null, proceed: () => void) {
        if (extensionId === null ? !kept.size : !kept.has(extensionId)) return proceed();
        ask.current(() => {
          if (extensionId === null) kept.clear(); else kept.delete(extensionId);
          redraw();
          proceed();
        });
      },
    };
  });
  useUnsaved(store.unsaved());
  return store;
}
