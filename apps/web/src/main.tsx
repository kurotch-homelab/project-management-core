import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { applyMode, Mode } from "@cloudscape-design/global-styles";
import "@cloudscape-design/global-styles/index.css";
import { ServiceStatus } from "@project-management/core-web";
import { HomeDashboard } from "@project-management/core-web/home";
import { demoMonth, demoWorkSource, WorkPage } from "@project-management/core-web/work";
import "./styles.css";

const ProjectDirectory = lazy(() => import("@project-management/core-web/projects")
  .then(({ ProjectDirectory }) => ({ default: ProjectDirectory })));

const colorScheme = matchMedia("(prefers-color-scheme: dark)");
function updateMode() {
  applyMode(colorScheme.matches ? Mode.Dark : Mode.Light);
}
updateMode();
colorScheme.addEventListener("change", updateMode);

const params = new URLSearchParams(location.search);
const demo = params.has("demo");
const projects = params.get("view") === "projects";
const work = demo && params.get("view") === "work";
const stateExample = work && params.get("sample") === "states";

createRoot(document.getElementById("root")!).render(
  <>
    <header className="app-header">案件管理システム</header>
    <main>
      {projects ? <Suspense fallback={<p role="status">案件を読み込み中</p>}><ProjectDirectory /></Suspense>
        : work ? <WorkPage source={demoWorkSource(stateExample)} initialMonth={demoMonth} demo={stateExample ? "states" : "normal"} />
        : <HomeDashboard demo={demo} />}
      <ServiceStatus />
      <nav aria-label="案件メニュー">
        {projects ? <a href={demo ? "?demo" : "?"}>ホームへ戻る</a>
          : <a href={demo ? "?demo&view=projects" : "?view=projects"}>案件の所属を開く</a>}
      </nav>
    </main>
  </>,
);
