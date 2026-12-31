import { createRoot } from "react-dom/client";
import { applyMode, Mode } from "@cloudscape-design/global-styles";
import "@cloudscape-design/global-styles/index.css";
import { AppShell, type DemoServer } from "@project-management/core-web/shell";
import { extensions } from "./extensions";
import { loadPage } from "./pages";
import "./styles.css";

const colorScheme = matchMedia("(prefers-color-scheme: dark)");
function updateMode() {
  applyMode(colorScheme.matches ? Mode.Dark : Mode.Light);
}
updateMode();
colorScheme.addEventListener("change", updateMode);

const server = document.querySelector<HTMLMetaElement>('meta[name="demo-mode"]')?.content as DemoServer | undefined;
createRoot(document.getElementById("root")!).render(
  <AppShell extensions={extensions} server={server ?? null} loadPage={loadPage} />,
);
