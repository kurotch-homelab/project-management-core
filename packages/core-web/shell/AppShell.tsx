import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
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
import { appName, TopBar } from "./TopBar";
import { useReportsOffered } from "./useReportsOffered";
import "./shell.css";

const menuLabels = { navigation: "メニュー", navigationToggle: "メニューを開く", navigationClose: "メニューを閉じる", notifications: "お知らせ" };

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

function Shell({ extensions, server, loadPage }: Props) {
  const [visit, setVisit] = useState(() => {
    followMovedDraft();
    return { key: entryKey(), href: location.href, count: 0, leaving: false };
  });
  const session = useSession();
  const signedOut = session === "out";
  const plain = useMemo(() => resolveRoute(visit.href, server, extensions), [visit.href, server, extensions]);
  // Every core page reads the session itself. An added page may not, so there the question goes out at once.
  const added = extensions.pages.some(item => item.id === plain.page?.id);
  const reports = useReportsOffered(plain.site.kind === "owner" && !extensions.hiddenPages.includes("report-drafts") &&
    (session === "in" || (added && !signedOut)), visit.count);
  const { site, page } = useMemo(() => resolveRoute(visit.href, server, extensions, reports), [visit.href, server, extensions, reports]);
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
  const shell = useMemo(() => ({ site, track, leave }), [site, track, leave]);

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
  const hasNotifications = notice !== "" || extensions.banners.length > 0;

  return <ShellContext value={shell}>
    <TopBar home={home} site={site} signedOut={signedOut} open={open} logout={() => leave(() => void logout())} />
    <AppLayout ref={layout} headerSelector="#app-header" toolsHide maxContentWidth={1280} navigationWidth={260}
      ariaLabels={menuLabels}
      navigation={<div className="shell-navigation"><SideNavigation items={items} activeHref={(page && site.href(page.id)) ?? undefined} /></div>}
      breadcrumbs={<BreadcrumbGroup items={[{ text: "ホーム", href: home },
        ...(page?.id === "home" ? [] : [{ text: title, href: location.href }])]} />}
      notifications={hasNotifications && <div className="shell-notifications">
        {notice && <Alert type="error" dismissible onDismiss={() => setNotice("")}>{notice}</Alert>}
        {extensions.banners.map(banner => <Loaded key={banner.id} kind="banner" title="お知らせ" load={banner.load} />)}
      </div>}
      content={<div ref={content}>{visit.leaving ? null : page ? <Loaded key={visit.count} kind="page" title={title}
        load={extensionPage?.load ?? (() => loadPage(page.id as CorePageId, site.kind))} />
        : <ContentLayout header={<Header variant="h1">{title}</Header>}>
          <EmptyState title="このアドレスのページはありません" action={<Button href={home}>ホームを開く</Button>}>
            メニューからページを選んでください。
          </EmptyState>
        </ContentLayout>}</div>} />
    {leaving && <LeaveConfirmation onStay={() => setLeaving(null)} onLeave={() => {
      // The input is given up only when the page goes. A failed logout keeps both.
      setLeaving(null);
      leaving.proceed();
    }} />}
  </ShellContext>;
}
