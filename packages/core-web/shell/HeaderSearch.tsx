import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import Autosuggest, { type AutosuggestProps } from "@cloudscape-design/components/autosuggest";
import Button, { type ButtonProps } from "@cloudscape-design/components/button";
import { noteSession } from "./context";
import type { Site } from "./routes";
import { find, searchable, type Directory } from "./search";

type Names = { state: "idle" | "loading" | "unconnected" | "failed" } | { state: "ready"; directory: Directory };

/** Names are read when the search opens and dropped when it closes, so another owner's names never stay here. */
function useNames(available: boolean) {
  const [names, setNames] = useState<Names>({ state: "idle" });
  const request = useRef<AbortController | null>(null);
  const forget = useCallback(() => {
    request.current?.abort();
    request.current = null;
    setNames({ state: "idle" });
  }, []);
  const load = useCallback(async () => {
    if (!available) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setNames({ state: "loading" });
    let next: Names = { state: "failed" };
    try {
      const read = () => fetch("/v1/projects", { signal: controller.signal, cache: "no-store" });
      let response = await read();
      if (response.status === 409) response = await read();
      if (controller.signal.aborted) return;
      if (response.status === 401) noteSession(401);
      const data = await response.json().catch(() => null);
      if (response.ok && data) next = { state: "ready", directory: data };
      else if (data?.code === "unconnected") next = { state: "unconnected" };
    } catch { /* Reported below, with a way to try again. */ }
    if (!controller.signal.aborted) setNames(next);
  }, [available]);
  useEffect(() => {
    const changes = new BroadcastChannel("owner-connection");
    changes.onmessage = () => { if (request.current) void load(); };
    return () => { changes.close(); request.current?.abort(); };
  }, [load]);
  return { names, load, forget };
}

/** True while a dialog has to be answered first. A Cloudscape Modal has the role alone. */
function covered() {
  return [...document.querySelectorAll("dialog[open], [role=dialog]")].some(element => element.checkVisibility());
}

export function HeaderSearch({ site, open }: { site: Site; open(href: string): void }) {
  // The owner's session and the server of the HTTP demo can read names. The other demos have pages only.
  const named = site.kind === "owner" || site.kind === "http";
  const { names, load, forget } = useNames(named);
  const [text, setText] = useState("");
  /** Only a narrow screen shows a difference: the field takes the place of the rest of the bar. */
  const [expanded, setExpanded] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<AutosuggestProps.Ref>(null);
  const opener = useRef<ButtonProps.Ref>(null);

  const start = useCallback(() => {
    flushSync(() => setExpanded(true));
    field.current?.focus();
    field.current?.select();
  }, []);
  function finish(returnFocus: boolean) {
    flushSync(() => { setText(""); setExpanded(false); });
    if (returnFocus) opener.current?.focus();
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== "/" || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const { target } = event;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role=textbox]"))) return;
      if (covered()) return;
      event.preventDefault();
      start();
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [start]);

  const { groups, more } = find(searchable(site, names.state === "ready" ? names.directory : null), text);
  function choose(href: string) {
    finish(false);
    open(href);
  }

  const settled = !named || names.state === "ready" || names.state === "unconnected";
  const note = names.state === "unconnected" ? "取引先と案件は、「接続」で組織を選ぶと検索できます。"
    : more ? `ほかに ${more} 件あります。名前を続けて入力してください。`
    : text.trim() && !groups.length ? `「${text.trim()}」に一致するものはありません。`
    : !text.trim() && names.state === "ready" ? "取引先名と案件名でも検索できます。" : undefined;
  return <div ref={root} role="search" className="shell-search" data-expanded={expanded || undefined}>
    <div className="shell-search-field">
      <Autosuggest ref={field} value={text} onChange={({ detail }) => setText(detail.value)}
        ariaLabel={named ? "ページ、取引先、案件を検索" : "ページを検索"} clearAriaLabel="検索語を消す"
        placeholder={named ? "ページ、取引先、案件を検索" : "ページを検索"}
        filteringType="manual" hideEnteredTextOption disableBrowserAutocorrect
        options={groups.map(({ title, entries }) => ({ label: title,
          options: entries.map(({ title, detail, section, href }) => ({ value: href, label: title, description: detail, labelTag: section })) }))}
        statusType={settled || names.state === "idle" ? "finished" : names.state === "failed" ? "error" : "loading"}
        loadingText="取引先と案件を読み込み中" errorText="取引先と案件を取得できません。" recoveryText="再試行"
        finishedText={note} filteringResultsText={() => note ?? ""}
        onLoadItems={({ detail }) => { if (detail.samePage) void load(); }}
        onFocus={() => void load()} onBlur={forget}
        onKeyDown={event => {
          const { key, isComposing } = event.detail;
          if (key === "Escape" && !isComposing && expanded && opener.current && root.current!.querySelector(".shell-search-close")!.checkVisibility()) {
            event.preventDefault();
            finish(true);
          }
          // Enter opens the first match unless the arrow keys chose another one.
          const first = groups[0]?.entries[0];
          if (key === "Enter" && !isComposing && text.trim() && first &&
              !root.current!.querySelector("input")!.getAttribute("aria-activedescendant")) {
            event.preventDefault();
            choose(first.href);
          }
        }}
        onSelect={({ detail }) => choose(detail.value)} />
      {!text && <kbd aria-hidden="true">/</kbd>}
    </div>
    <span className="shell-search-open"><Button ref={opener} variant="icon" iconName="search" ariaLabel="検索を開く" onClick={start} /></span>
    <span className="shell-search-close"><Button variant="icon" iconName="close" ariaLabel="検索を閉じる" onClick={() => finish(true)} /></span>
  </div>;
}
