import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type RefObject } from "react";
import { flushSync } from "react-dom";
import Alert from "@cloudscape-design/components/alert";
import AppLayout, { type AppLayoutProps } from "@cloudscape-design/components/app-layout";
import Box from "@cloudscape-design/components/box";
import BreadcrumbGroup from "@cloudscape-design/components/breadcrumb-group";
import Button from "@cloudscape-design/components/button";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import { I18nProvider } from "@cloudscape-design/components/i18n";
import messages from "@cloudscape-design/components/i18n/messages/all.ja";
import SideNavigation, { type SideNavigationProps } from "@cloudscape-design/components/side-navigation";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { EmptyState } from "../src/states";
import { checkExtensions, sections, type CorePageId, type PageProps, type WebExtensions } from "./contract";
import { noteSession, ShellContext, useSession } from "./context";
import { Loaded } from "./Loaded";
import { resolveRoute, type DemoServer, type SiteKind } from "./routes";
import { SteadyParts } from "./steadyParts";
import { appName, TopBar } from "./TopBar";
import "./shell.css";

const menuLabels = { navigation: "メニュー", navigationToggle: "メニューを開く", navigationClose: "メニューを閉じる" };

interface Props {
  extensions: WebExtensions;
  /** The demo this server was started for. */
  server: DemoServer | null;
  loadPage(id: CorePageId, site: SiteKind): Promise<{ default: ComponentType<PageProps> }>;
}

export function AppShell(props: Props) {
  const [problem] = useState(() => {
    try { checkExtensions(props.extensions); } catch (error) { console.error(error); return (error as Error).message; }
  });
  return <I18nProvider locale="ja" messages={[messages]}>
    {problem === undefined ? <Shell {...props} />
      : <><TopBar home="/" /><main className="shell-problem"><Alert type="error" header="画面の構成に誤りがあります">{problem}</Alert></main></>}
  </I18nProvider>;
}

// Each history entry opened by the shell carries its own key. Entries without one belong to the page that made them.
function entryKey(): string {
  const saved: unknown = history.state?.shellKey;
  if (typeof saved === "string") return saved;
  const shellKey = Math.random().toString(36).slice(2);
  history.replaceState({ ...history.state, shellKey }, "");
  return shellKey;
}

// Report drafts used to be part of the extension settings. An entry that remembers one opens where drafts are now.
function followMovedDraft() {
  const url = new URL(location.href);
  if (url.searchParams.get("view") !== "extensions" || !Object.keys(history.state?.reportDrafts ?? {}).length) return;
  url.searchParams.set("view", "report-drafts");
  history.replaceState(history.state, "", url);
}

function LeaveConfirmation({ onStay, onLeave }: { onStay(): void; onLeave(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // A page may already show a native modal dialog, which a Cloudscape Modal cannot cover.
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="shell-confirmation" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onStay(); }}>
    <SpaceBetween size="m">
      <h2 id={titleId}>保存していない変更があります</h2>
      <Box>移動すると、入力した内容は失われます。</Box>
      <div className="shell-actions">
        <Button onClick={onStay}>編集を続ける</Button>
        <Button variant="primary" onClick={onLeave}>破棄して移動</Button>
      </div>
    </SpaceBetween>
  </dialog>;
}

/**
 * Keeps the frame around the page as tall as the page was when nothing on it was being read. The height is there
 * before a part goes away to be read again, so the browser never has a reason to scroll.
 */
function useRoom(page: RefObject<HTMLDivElement | null>, visit: number) {
  const holds = useRef(0);
  const [steady] = useState(() => new SteadyParts());
  steady.reading = () => holds.current > 0;
  useEffect(() => {
    // These run before the page's own listeners, and whatever the page does then is no wish of the owner.
    const visible = () => { if (document.visibilityState === "visible") steady.keepAll(); };
    window.addEventListener("focus", visible, true);
    window.addEventListener("pageshow", visible, true);
    document.addEventListener("visibilitychange", visible, true);
    window.addEventListener("resize", steady.letGo);
    // Another owner or organization has nothing to keep.
    const owners = new BroadcastChannel("owner-connection");
    owners.onmessage = steady.letGo;
    return () => {
      owners.close();
      window.removeEventListener("focus", visible, true);
      window.removeEventListener("pageshow", visible, true);
      document.removeEventListener("visibilitychange", visible, true);
      window.removeEventListener("resize", steady.letGo);
    };
  }, [steady]);
  const shrinking = useRef<number | undefined>(undefined);
  const keep = useCallback(() => {
    const fit = () => {
      // In the background the page only becomes longer. A shorter one would scroll by itself.
      if (page.current && !holds.current && !(steady.background && page.current.offsetHeight < page.current.parentElement!.offsetHeight)) page.current.parentElement!.style.minHeight = page.current.offsetHeight + "px";
    };
    clearTimeout(shrinking.current);
    // Components can be shorter for a moment while they measure themselves. Only what stays shorter counts.
    if (page.current && page.current.offsetHeight < page.current.parentElement!.offsetHeight) shrinking.current = window.setTimeout(fit, 200);
    else fit();
  }, [page, steady]);
  useLayoutEffect(() => {
    // Another page has a height of its own.
    page.current!.parentElement!.style.minHeight = "";
    steady.forget();
    const observer = new ResizeObserver(keep);
    observer.observe(page.current!);
    return () => { observer.disconnect(); clearTimeout(shrinking.current); };
  }, [page, visit, keep, steady]);
  const hold = useCallback(() => {
    if (!steady.background && !holds.current) steady.letGo();
    holds.current++;
    return () => {
      holds.current--;
      // What takes the place of the part is complete only after this change of the page.
      requestAnimationFrame(() => {
        keep();
        if (!holds.current) for (const measure of steady.measures) measure();
      });
    };
  }, [keep, steady]);
  return { hold, steady };
}

function Shell({ extensions, server, loadPage }: Props) {
  const [visit, setVisit] = useState(() => {
    followMovedDraft();
    return { key: entryKey(), href: location.href, count: 0, leaving: false };
  });
  const signedOut = useSession() === "out";
  const { site, page } = useMemo(() => resolveRoute(visit.href, server, extensions), [visit.href, server, extensions]);
  const layout = useRef<AppLayoutProps.Ref>(null);
  const content = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState<{ proceed(): void } | null>(null);
  const [notice, setNotice] = useState("");

  const dirty = useRef(new Set<string>());
  // The entry being edited. A page can change its own address and state after it was opened.
  const edited = useRef<{ href: string; state: unknown } | null>(null);
  const warn = useCallback((event: BeforeUnloadEvent) => event.preventDefault(), []);
  const track = useCallback((part: string, isDirty: boolean) => {
    if (dirty.current.has(part) === isDirty) return;
    if (isDirty) dirty.current.add(part); else dirty.current.delete(part);
    if (!dirty.current.size) {
      edited.current = null;
      window.removeEventListener("beforeunload", warn);
    } else if (!edited.current) {
      edited.current = { href: location.href, state: history.state };
      window.addEventListener("beforeunload", warn);
    }
  }, [warn]);
  const discard = useCallback(() => {
    for (const part of [...dirty.current]) track(part, false);
  }, [track]);

  const show = useCallback(() => {
    followMovedDraft();
    const entry = { key: entryKey(), href: location.href };
    // On a narrow screen this closes the menu and focuses its button. Let that finish before the heading takes focus.
    flushSync(() => layout.current?.closeNavigationIfNecessary());
    // The address has already changed. Unmount the previous page now, before it can write to the new one.
    flushSync(() => {
      setNotice("");
      setVisit(previous => ({ ...entry, count: previous.count + 1, leaving: false }));
    });
  }, []);
  const leave = useCallback((proceed: () => void) => {
    if (dirty.current.size) setLeaving({ proceed }); else proceed();
  }, []);
  const [notices, setNotices] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!notices) return;
    // What takes focus scrolls to where the notices do not cover it.
    const observer = new ResizeObserver(() => { document.documentElement.style.scrollPaddingBottom = notices.offsetHeight + "px"; });
    observer.observe(notices);
    return () => observer.disconnect();
  }, [notices]);
  const { hold, steady } = useRoom(content, visit.count);
  const more = useSyncExternalStore(steady.subscribe, steady.hasMore);
  const shell = useMemo(() => ({ site, track, leave, hold, notices, steady }), [site, track, leave, hold, notices, steady]);

  const open = useCallback((address: string) => leave(() => {
    discard();
    const { href } = new URL(address, location.href);
    if (href === location.href) history.replaceState(history.state, "");
    else history.pushState(null, "", href);
    window.scrollTo(0, 0);
    show();
  }), [leave, discard, show]);

  useEffect(() => {
    function followed(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
      const url = new URL(link.href);
      if (url.origin !== location.origin || url.pathname !== location.pathname) return;
      // A fragment on the page itself stays with the browser.
      if (url.hash && url.search === location.search) return;
      event.preventDefault();
      open(url.href);
    }
    document.addEventListener("click", followed);
    return () => document.removeEventListener("click", followed);
  }, [open]);

  useEffect(() => {
    function traversed() {
      const key: unknown = history.state?.shellKey;
      if (key === visit.key) return;
      // A followed fragment is a new entry of the page on screen. Mark it as such, to know it again later.
      if (key === undefined && location.hash && resolveRoute(location.href, server, extensions).page?.id === page?.id) {
        history.replaceState({ ...history.state, shellKey: visit.key }, "");
        return;
      }
      if (edited.current) {
        // The browser has already moved. Put the edited entry back above the destination, then ask.
        const { href, state } = edited.current;
        history.pushState(state, "", href);
        // A write to the history while the browser goes back would cancel the move, so the page goes first.
        setLeaving({ proceed() {
          discard();
          flushSync(() => setVisit(previous => ({ ...previous, leaving: true })));
          history.back();
        } });
      } else show();
    }
    window.addEventListener("popstate", traversed);
    return () => window.removeEventListener("popstate", traversed);
  }, [visit.key, show, discard, page, server, extensions]);

  const title = page?.title ?? "ページが見つかりません";
  useEffect(() => { document.title = `${title} | ${appName}`; }, [title]);

  // After a move, focus belongs on the heading. Loading may replace it, so follow it until the next input,
  // but never take focus from a control that received it in the meantime.
  useEffect(() => {
    if (!visit.count) return;
    const origin = document.activeElement;
    function focusHeading() {
      const heading = content.current?.querySelector<HTMLElement>("h1");
      if (!heading || ![origin, document.body].includes(document.activeElement)) return;
      if (content.current!.contains(document.activeElement)) return;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    const observer = new MutationObserver(focusHeading);
    const stop = () => observer.disconnect();
    focusHeading();
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("keydown", stop, true);
    window.addEventListener("pointerdown", stop, true);
    return () => {
      stop();
      window.removeEventListener("keydown", stop, true);
      window.removeEventListener("pointerdown", stop, true);
    };
  }, [visit]);

  async function logout() {
    setNotice("");
    try {
      const response = await fetch("/auth/logout", { method: "POST" });
      if (!response.ok) throw new Error();
    } catch {
      setNotice("ログアウトできません。再度お試しください。");
      return;
    }
    noteSession(401);
    const changes = new BroadcastChannel("owner-connection");
    changes.postMessage("changed");
    changes.close();
    // Open the page anew, so nothing of the former session stays in it.
    show();
  }

  const home = site.href("home") ?? "/";
  const items: SideNavigationProps.Item[] = [{ type: "link", text: "ホーム", href: home }];
  for (const section of sections) {
    const links = site.pages.filter(item => item.section === section.id)
      .map(item => ({ type: "link" as const, text: item.title, href: site.href(item.id)! }));
    if (links.length) items.push({ type: "section-group", title: section.title, items: links });
  }
  const extensionPage = extensions.pages.find(item => item.id === page?.id);

  return <ShellContext value={shell}>
    <TopBar home={home} site={site} signedOut={signedOut} open={open} logout={() => leave(() => void logout())} />
    <AppLayout ref={layout} headerSelector="#app-header" toolsHide maxContentWidth={1280} navigationWidth={260}
      ariaLabels={menuLabels}
      navigation={<div className="shell-navigation"><SideNavigation items={items} activeHref={(page && site.href(page.id)) ?? undefined} /></div>}
      breadcrumbs={<BreadcrumbGroup items={[{ text: "ホーム", href: home },
        ...(page?.id === "home" ? [] : [{ text: title, href: location.href }])]} />}
      content={<div className="shell-content"><div><div ref={content} className="shell-page" onClick={steady.ownerActs} onInput={steady.ownerActs}>{visit.leaving ? null : page ? <Loaded key={visit.count} kind="page" title={title}
        load={extensionPage?.load ?? (() => loadPage(page.id as CorePageId, site.kind))} />
        : <ContentLayout header={<Header variant="h1">{title}</Header>}>
          <EmptyState title="このアドレスのページはありません" action={<Button href={home}>ホームを開く</Button>}>
            メニューからページを選んでください。
          </EmptyState>
        </ContentLayout>}</div></div>
        <section ref={setNotices} className="shell-notices" aria-label="お知らせ">
          <div role="status">{more && <Alert type="info" action={<Button onClick={steady.letGo}>広げて表示</Button>}>内容が増えました。見ていた位置を保つため、増えた分はその場所の中でスクロールできます。</Alert>}</div>
          {notice && <Alert type="error" dismissible onDismiss={() => setNotice("")}>{notice}</Alert>}
          {extensions.banners.map(banner => <Loaded key={banner.id} kind="banner" title="お知らせ" load={banner.load} />)}
        </section></div>} />
    {leaving && <LeaveConfirmation onStay={() => setLeaving(null)} onLeave={() => {
      // The input is given up only when the page goes. A failed logout keeps both.
      setLeaving(null);
      leaving.proceed();
    }} />}
  </ShellContext>;
}
