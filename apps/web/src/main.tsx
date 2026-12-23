import { createRoot } from "react-dom/client";
import { applyMode, Mode } from "@cloudscape-design/global-styles";
import "@cloudscape-design/global-styles/index.css";
import { ServiceStatus } from "@project-management/core-web";
import "./styles.css";

const colorScheme = matchMedia("(prefers-color-scheme: dark)");
function updateMode() {
  applyMode(colorScheme.matches ? Mode.Dark : Mode.Light);
}
updateMode();
colorScheme.addEventListener("change", updateMode);

createRoot(document.getElementById("root")!).render(
  <>
    <header className="app-header">案件管理システム</header>
    <main>
      <ServiceStatus />
    </main>
  </>,
);
