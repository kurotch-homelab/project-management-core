import type { ComponentType } from "react";

export type Section = "work" | "clients" | "billing" | "reports" | "settings";

export interface PageProps {
  /** The shell asks before leaving the page while it is dirty. */
  setUnsaved(dirty: boolean): void;
}

export interface ExtensionPage {
  id: string;
  section: Section;
  title: string;
  load: () => Promise<{ default: ComponentType<PageProps> }>;
}

/** The connections page draws the container and heading. The component renders only its body. */
export interface ConnectionPanel {
  id: string;
  title: string;
  load: () => Promise<{ default: ComponentType<PageProps> }>;
}

/** Shown at the lower edge of every page. The component may render null, and may appear or grow at any time. */
export interface Banner {
  id: string;
  load: () => Promise<{ default: ComponentType }>;
}

export interface WebExtensions {
  pages: ExtensionPage[];
  connections: ConnectionPanel[];
  banners: Banner[];
  hiddenPages: string[];
  demo: boolean;
  /** Where the owner gets the device app: an https address, or a path on this site. */
  deviceAppUrl?: string;
}

export const sections: readonly { id: Section; title: string }[] = [
  { id: "work", title: "稼働" }, { id: "clients", title: "取引先と案件" }, { id: "billing", title: "請求" },
  { id: "reports", title: "報告書" }, { id: "settings", title: "設定" },
];

/** In menu order. The home page stands above the sections. */
export const corePages = [
  { id: "home", title: "稼働の概要" },
  { id: "work", section: "work", title: "稼働一覧" },
  { id: "candidates", section: "work", title: "未登録時間" },
  { id: "projects", section: "clients", title: "案件の所属" },
  { id: "report-drafts", section: "reports", title: "報告書の下書き" },
  { id: "connections", section: "settings", title: "接続" },
  { id: "devices", section: "settings", title: "端末" },
  { id: "extensions", section: "settings", title: "クライアント別の拡張機能" },
  { id: "mail", section: "settings", title: "メール" },
  { id: "mcp", section: "settings", title: "MCP連携" },
] as const satisfies readonly { id: string; section?: Section; title: string }[];

export type CorePageId = typeof corePages[number]["id"];
export type Page = { id: string; section?: Section; title: string };

/** Addresses that already mean something else. */
const reserved = [...corePages.map(page => page.id), "settings"];

/** A wrong composition must stop with a message that names the id, before any page is shown. */
export function checkExtensions(extensions: WebExtensions) {
  const { pages, connections, banners, hiddenPages, deviceAppUrl } = extensions;
  if (deviceAppUrl !== undefined && !/^(https:\/\/[^/]|\/(?![/\\]))/.test(deviceAppUrl)) {
    throw new Error(`deviceAppUrl は https のアドレスか "/" で始まるパスにしてください: ${JSON.stringify(deviceAppUrl)}`);
  }
  const seen = new Set<string>(reserved);
  for (const { id } of [...pages, ...connections, ...banners]) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Error(`拡張の ID が不正です: ${JSON.stringify(id)}`);
    if (seen.has(id)) throw new Error(`拡張の ID が重複しています: "${id}"`);
    seen.add(id);
  }
  for (const { id, section } of pages) {
    if (!sections.some(item => item.id === section)) throw new Error(`拡張ページ "${id}" の区分が不正です: ${JSON.stringify(section)}`);
  }
  if (hiddenPages.includes("connections")) {
    throw new Error('hiddenPages に "connections" は指定できません。ログイン後に「接続」へ戻るため、このページは常に必要です。');
  }
  const hideable = new Set<string>([...corePages, ...pages].map(page => page.id).filter(id => id !== "home"));
  for (const id of hiddenPages) {
    if (!hideable.has(id)) throw new Error(`hiddenPages に指定できないページです: ${JSON.stringify(id)}`);
  }
  return extensions;
}
