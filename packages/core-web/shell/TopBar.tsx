import Badge from "@cloudscape-design/components/badge";
import ButtonDropdown from "@cloudscape-design/components/button-dropdown";
import TopNavigation from "@cloudscape-design/components/top-navigation";
import { HeaderSearch } from "./HeaderSearch";
import type { Site } from "./routes";

export const appName = "案件管理システム";

/** The arc of the working rate on the home page. */
function Mark() {
  return <svg className="shell-mark" width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
    <rect width="28" height="28" rx="7" fill="#0972d3" />
    <circle cx="14" cy="14" r="7.5" fill="none" stroke="#fff" strokeOpacity=".35" strokeWidth="3" />
    <path d="M14 6.5a7.5 7.5 0 1 1-7.5 7.5" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
    <circle cx="14" cy="14" r="2" fill="#f90" />
  </svg>;
}

interface Props {
  home: string;
  /** Missing while the pages cannot be shown at all. */
  site?: Site;
  signedOut?: boolean;
  open?(href: string): void;
  logout?(): void;
}

export function TopBar({ home, site, signedOut = false, open, logout }: Props) {
  const demo = site?.kind === "browser" || site?.kind === "http";
  const settings = site?.pages.filter(page => page.section === "settings") ?? [];
  return <div id="app-header"><TopNavigation><div className="shell-bar">
    <div className="shell-identity">
      <a href={home}><Mark /><span>{appName}</span></a>
      {demo && <Badge color="blue">デモ</Badge>}
    </div>
    {site && open && !signedOut && site.pages.length > 1 && <HeaderSearch site={site} open={open} />}
    {site?.kind === "owner" && open && !signedOut && <div className="shell-utilities">
      {settings.length > 0 && <ButtonDropdown variant="icon" iconName="settings" ariaLabel="設定" nativeTriggerAttributes={{ title: "設定" }}
        items={settings.map(page => ({ id: page.id, text: page.title, href: site.href(page.id)! }))}
        onItemFollow={event => { event.preventDefault(); open(event.detail.href!); }} />}
      <ButtonDropdown variant="icon" iconName="user-profile" ariaLabel="アカウント" nativeTriggerAttributes={{ title: "アカウント" }}
        items={[{ id: "logout", text: "ログアウト" }]} onItemClick={logout} />
    </div>}
  </div></TopNavigation></div>;
}
