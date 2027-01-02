// A synthetic composition whose parts arrive at different times, also after they were mounted.
import { createElement, useEffect, useState, type ComponentType, type ReactNode } from "react";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import { Loading } from "@project-management/core-web/states";
import type { PageProps, WebExtensions } from "@project-management/core-web/shell";

const after = <T>(milliseconds: number, value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), milliseconds));

/** Arrives in two steps, like a part that reads its own state. A banner shows nothing meanwhile, a page and a connection tell that they are reading. */
function late(text: string, milliseconds: number, waiting: ReactNode = null): ComponentType {
  return function Late() {
    const [shown, setShown] = useState(false);
    useEffect(() => {
      const timer = setTimeout(() => setShown(true), milliseconds);
      return () => clearTimeout(timer);
    }, []);
    return shown ? createElement("div", null, createElement("p", null, text), createElement("p", null, "2行目の説明")) : waiting;
  };
}

const reading = createElement(Loading, null, "読み込み中");
const LateText = late("拡張ページの本文", 200, reading);

function LatePage(_: PageProps) {
  return createElement(ContentLayout, { header: createElement(Header, { variant: "h1" }, "拡張ページの例") },
    createElement(LateText),
    createElement(Header, { variant: "h2" }, "拡張ページの続き"));
}

const sections = ["work", "clients", "billing", "reports", "settings"] as const;

export const extensions: WebExtensions = {
  pages: sections.map(section => ({ id: "example-" + section, section, title: "拡張ページの例",
    load: () => after(250, { default: LatePage }) })),
  connections: [
    { id: "late-panel", title: "遅い接続先の例", load: () => after(300, { default: late("接続先の説明", 200, reading) }) },
    { id: "failed-panel", title: "失敗する接続先の例", load: () => after(150, null).then(() => { throw new Error("Synthetic load failure"); }) },
    { id: "last-panel", title: "最後の接続先の例", load: async () => ({ default: late("最後の説明", 0, reading) }) },
  ],
  banners: [
    { id: "late-banner", load: () => after(350, { default: late("遅いお知らせ", 250) }) },
    { id: "failed-banner", load: () => after(200, null).then(() => { throw new Error("Synthetic load failure"); }) },
    { id: "quick-banner", load: async () => ({ default: late("早いお知らせ", 0) }) },
  ],
  hiddenPages: [],
  demo: false,
};
