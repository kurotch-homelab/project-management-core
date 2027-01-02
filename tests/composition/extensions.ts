// A synthetic composition. It takes the place of apps/web/src/extensions.ts.
import { createElement, useEffect, useState } from "react";
import ContentLayout from "@cloudscape-design/components/content-layout";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Input from "@cloudscape-design/components/input";
import type { PageProps, WebExtensions } from "@project-management/core-web/shell";

function ExamplePage({ setUnsaved }: PageProps) {
  const [note, setNote] = useState("");
  useEffect(() => setUnsaved(note !== ""), [note, setUnsaved]);
  // Keeps writing its own query, as a page with a live filter could do. Browsers drop more than about 200 writes in 30 seconds.
  useEffect(() => {
    let turn = 0;
    const timer = setInterval(() => {
      const url = new URL(location.href);
      url.searchParams.set("turn", String(++turn));
      history.replaceState(history.state, "", url);
    }, 100);
    return () => clearInterval(timer);
  }, []);
  return createElement(ContentLayout, { header: createElement(Header, { variant: "h1" }, "拡張ページの例") },
    createElement(FormField, { label: "メモ" }, createElement(Input, { value: note, onChange: ({ detail }) => setNote(detail.value) })),
    createElement("p", null, createElement("a", { href: "/?view=example-slow" }, "遅いページへ"), " ",
      createElement("a", { href: "#example-note" }, "メモの説明へ")),
    createElement("p", { id: "example-note" }, "メモの説明"));
}

function SlowPage() {
  return createElement(ContentLayout, { header: createElement(Header, { variant: "h1" }, "遅いページの例") }, "読み込みを終えました");
}

function BrokenPage(): never {
  throw new Error("Synthetic render failure");
}

let attempts = 0;

export const extensions: WebExtensions = {
  pages: [
    { id: "example-slow", section: "reports", title: "遅いページの例",
      load: () => new Promise(resolve => setTimeout(() => resolve({ default: SlowPage }), 700)) },
    { id: "example-page", section: "billing", title: "拡張ページの例", load: async () => ({ default: ExamplePage }) },
    { id: "example-retry", section: "clients", title: "再試行の例", load: async () => {
      if (++attempts === 1) throw new Error("Synthetic load failure");
      return { default: attempts === 2 ? BrokenPage : SlowPage };
    } },
  ],
  connections: [
    { id: "example-connection", title: "接続先の例", load: async () => ({ default: () => createElement("p", null, "接続先は未設定です") }) },
    { id: "example-connection-failure", title: "失敗する接続先の例", load: async () => ({ default: BrokenPage }) },
  ],
  banners: [
    { id: "example-banner", load: async () => ({ default: () => createElement("p", null, "合成のお知らせ") }) },
    { id: "example-quiet-banner", load: async () => ({ default: () => null }) },
  ],
  hiddenPages: ["mcp"],
  deviceAppUrl: "https://example.test/device-app",
  demo: false,
};
