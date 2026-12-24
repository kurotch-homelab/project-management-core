import { createRoot } from "react-dom/client";
import { applyMode, Mode } from "@cloudscape-design/global-styles";
import "@cloudscape-design/global-styles/index.css";
import { ServiceStatus } from "@project-management/core-web";
import { HomeDashboard } from "@project-management/core-web/home";
import { demoMonth, demoWorkSource, WorkPage } from "@project-management/core-web/work";
import { Settings } from "@project-management/core-web/settings";
import Button from "@cloudscape-design/components/button";
import "./styles.css";

const colorScheme = matchMedia("(prefers-color-scheme: dark)");
function updateMode() {
  applyMode(colorScheme.matches ? Mode.Dark : Mode.Light);
}
updateMode();
colorScheme.addEventListener("change", updateMode);

const params = new URLSearchParams(location.search);
const demo = params.has("demo");
const settings = !demo && params.get("view") === "settings";
const work = demo && params.get("view") === "work";
const stateExample = work && params.get("sample") === "states";

createRoot(document.getElementById("root")!).render(
  <>
    <header className="app-header">案件管理システム</header>
    <main>
      {settings ? <Settings loginResult={params.get("login")} /> : work ? <WorkPage source={demoWorkSource(stateExample)} initialMonth={demoMonth} demo={stateExample ? "states" : "normal"} />
        : <HomeDashboard demo={demo} />}
      <ServiceStatus />
      {!demo && !settings && <Button href="?view=settings">接続設定</Button>}
    </main>
  </>,
);
