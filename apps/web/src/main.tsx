import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { applyMode, Mode } from "@cloudscape-design/global-styles";
import "@cloudscape-design/global-styles/index.css";
import { ServiceStatus } from "@project-management/core-web";
import { HomeDashboard } from "@project-management/core-web/home";
import { demoMonth, demoWorkSource, WorkPage } from "@project-management/core-web/work";
import { Settings } from "@project-management/core-web/settings";
import Button from "@cloudscape-design/components/button";
import { OwnerOverview } from "./OwnerOverview";
import { HttpDemo } from "./HttpDemo";
import "./styles.css";

const McpSettings = lazy(() => import("@project-management/core-web/mcp")
  .then(({ McpSettings }) => ({ default: McpSettings })));
const ClientExtensions = lazy(() => import("@project-management/core-web/extensions")
  .then(({ ClientExtensions }) => ({ default: ClientExtensions })));
const ProjectDirectory = lazy(() => import("@project-management/core-web/projects")
  .then(({ ProjectDirectory }) => ({ default: ProjectDirectory })));

const colorScheme = matchMedia("(prefers-color-scheme: dark)");
function updateMode() {
  applyMode(colorScheme.matches ? Mode.Dark : Mode.Light);
}
updateMode();
colorScheme.addEventListener("change", updateMode);

const params = new URLSearchParams(location.search);
const demoMode = document.querySelector<HTMLMetaElement>('meta[name="demo-mode"]')?.content;
const demo = params.has("demo") || demoMode === "summary" || demoMode === "projects";
const ownerAvailable = !demoMode && !demo;
const httpDemo = location.pathname === "/demo" && (demoMode === "summary" || demoMode === "projects");
const projectsAvailable = ownerAvailable || httpDemo || demoMode === "projects";
const settings = ownerAvailable && params.get("view") === "settings";
const extensions = ownerAvailable && params.get("view") === "extensions";
const projects = projectsAvailable && params.get("view") === "projects";
const work = demo && params.get("view") === "work";
const stateExample = work && params.get("sample") === "states";

createRoot(document.getElementById("root")!).render(
  <>
    <header className="app-header">案件管理システム</header>
    <main>
      {settings ? <Settings loginResult={params.get("login")} />
        : ownerAvailable && params.get("view") === "mcp" ? <Suspense fallback={<p role="status">設定を読み込み中</p>}><McpSettings /></Suspense>
        : extensions ? <Suspense fallback={<p role="status">拡張機能を読み込み中</p>}><ClientExtensions /></Suspense>
        : projects ? <Suspense fallback={<p role="status">案件を読み込み中</p>}><ProjectDirectory /></Suspense>
        : ownerAvailable ? <OwnerOverview params={params} />
        : httpDemo ? <HttpDemo params={params} />
        : work ? <WorkPage source={demoWorkSource(stateExample)} initialMonth={demoMonth} demo={stateExample ? "states" : "normal"} />
        : <HomeDashboard demo={demo} />}
      <ServiceStatus />
      {projectsAvailable && <nav aria-label="案件メニュー">
        {projects ? <a href={httpDemo ? "/demo" : demo ? "?demo" : "?"}>ホームへ戻る</a>
          : <a href={demo && !httpDemo ? "?demo&view=projects" : "?view=projects"}>案件の所属を開く</a>}
        {ownerAvailable && !settings && <Button href="?view=settings">接続設定</Button>}
      </nav>}
    </main>
  </>,
);
