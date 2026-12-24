import { useCallback, useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import Header from "@cloudscape-design/components/header";
import { Dashboard, type HomeSummary } from "@project-management/core-web/home";
import type { CandidateReport } from "@project-management/core-web/candidates";
import { WorkPage, type WorkSource } from "@project-management/core-web/work";
import { httpSource, HttpError, request, type ReportScope } from "./reportApi";

type Summary = HomeSummary & { context: ReportScope };
type Directory = { scope: ReportScope; clients: Named[]; projects: Named[] };
type Named = { id: string; name: string };
type Panel = { kind: "ready"; key: string; summary: Summary; candidates: CandidateReport | null; source: WorkSource }
  | { kind: "loading" | "guest" | "unconnected" | "failed" };

function sameScope(a: ReportScope, b: ReportScope) {
  return a.organizationId === b.organizationId && a.memberId === b.memberId && a.connectionId === b.connectionId;
}

async function selection() {
  const { data, headers } = await request<{ organizationId: string | null }>("/v1/settings");
  const tag = headers.get("ETag");
  if (!tag) throw new Error("Missing settings revision");
  return { organization: data.organizationId, tag };
}

export function OwnerOverview({ params }: { params: URLSearchParams }) {
  const [panel, setPanel] = useState<Panel>({ kind: "loading" });
  const [checking, setChecking] = useState(true);
  const home = params.get("view") !== "work";
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++latest.current;
    const current = () => latest.current === version;
    setChecking(true);
    try {
      const selected = await selection();
      if (!current()) return;
      if (!selected.organization) { setPanel({ kind: "unconnected" }); return; }
      const { data: summary } = await request<Summary>("/v1/time-summary");
      if (!current()) return;
      // The summary also works without project storage. IDs identify rows if the catalog is unavailable.
      const directory = await request<Directory>("/v1/projects").catch(error => {
        if (error instanceof HttpError && error.status === 503) return null;
        throw error;
      });
      const candidates = home ? await request<CandidateReport>("/v1/candidates").then(result => result.data).catch(error => {
        if (error instanceof HttpError && [401, 409].includes(error.status)) throw error;
        return null;
      }) : null;
      if (candidates && (!sameScope(candidates.context, summary.context) ||
          candidates.context.timeZone !== summary.context.timeZone)) throw new Error("Candidate scope changed");
      // A midnight rollover or failed read must not attach candidates to the wrong cards.
      const matching = candidates && (["today", "week", "month"] as const).every(period =>
        candidates.periods[period].startDate === summary.periods[period].startDate) ? candidates : null;
      if (home) {
        for (const period of ["today", "week", "month"] as const) {
          summary.periods[period].candidates = { status: matching?.status ?? "unavailable", seconds: matching?.periods[period].seconds ?? null };
        }
      }
      if (selected.organization !== summary.context.organizationId ||
          (directory && !sameScope(directory.data.scope, summary.context)) ||
          (await selection()).tag !== selected.tag) throw new Error("Scope changed");
      if (!current()) return;
      const names = (items: Named[] = []) => new Map(items.map(item => [item.id, item.name]));
      const clients = names(directory?.data.clients);
      const projects = names(directory?.data.projects);
      const source: WorkSource = {
        ...httpSource, owner: true,
        projectName: id => id === null ? "案件未割当" : projects.get(id) ?? id,
        clientName: id => id === null ? "所属履歴不明" : clients.get(id) ?? id,
        async saveContract(change, editScope) {
          if (!current()) throw new HttpError(409);
          try {
            return await httpSource.saveContract(change, editScope);
          } catch (error) {
            if (current() && error instanceof HttpError && error.status === 401) void refresh();
            throw error;
          }
        },
        async readMonth(month) {
          const read = await httpSource.readMonth(month).then(
            result => ({ result, scope: result.context }),
            async error => {
              if (!current()) throw error;
              // A failed monthly response has no scope. Verify the owner and
              // membership independently before keeping an open draft.
              const verified = error instanceof HttpError && [401, 409].includes(error.status)
                ? null : await request<Summary>("/v1/time-summary").catch(() => null);
              return { error, scope: verified?.data.context };
            },
          );
          if (!current()) throw new HttpError(409);
          if (!read.scope || !sameScope(read.scope, summary.context) ||
              (await selection().catch(() => null))?.tag !== selected.tag) {
            if (current()) {
              setPanel({ kind: "loading" });
              void refresh();
            }
            throw new HttpError(409);
          }
          if (!current()) throw new HttpError(409);
          if ("error" in read) throw read.error;
          return read.result;
        },
      };
      const { organizationId, memberId, connectionId } = summary.context;
      setPanel({ kind: "ready", key: JSON.stringify([selected.tag, organizationId, memberId, connectionId]),
        summary, candidates: matching, source });
    } catch (error) {
      if (current()) setPanel({ kind: error instanceof HttpError && error.status === 401 ? "guest" : "failed" });
    } finally {
      if (current()) setChecking(false);
    }
  }, [home]);

  useEffect(() => {
    void refresh();
    function visible() { if (document.visibilityState === "visible") void refresh(); }
    function restored(event: PageTransitionEvent) { if (event.persisted) void refresh(); }
    const changes = new BroadcastChannel("owner-connection");
    changes.onmessage = refresh;
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", visible);
    return () => {
      ++latest.current;
      changes.close();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);

  if (panel.kind !== "ready") return <Container header={<Header variant="h1">稼働の概要</Header>}>
    {panel.kind === "guest" && <p>接続設定から本人確認のためログインしてください。</p>}
    {panel.kind === "unconnected" && <p>solidtime は未接続です。接続設定で組織を選んでください。</p>}
    {panel.kind === "failed" && <Alert type="error" action={<Button onClick={refresh}>再試行</Button>}>
      稼働情報を取得できません。
    </Alert>}
    {checking && <p role="status">稼働情報を確認中</p>}
    <Button href="?demo">稼働デモを開く</Button>
  </Container>;
  const requestedMonth = params.get("month") ?? "";
  const currentMonth = panel.summary.periods.month.startDate.slice(0, 7);
  return <>
    {checking && <p role="status">稼働情報を確認中</p>}
    <div key={panel.key} hidden={checking} className="owner-reports">
      {params.get("view") === "work" ? <WorkPage source={panel.source}
        initialMonth={/^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : currentMonth}
        initialAdjustOnly={params.get("filter") === "adjust"} />
        : <>
          {panel.summary.periods.month.actual.seconds === null && <Alert type="error" action={<Button onClick={refresh}>再試行</Button>}>
            請求実績を取得できません。
          </Alert>}
          <Dashboard key={currentMonth} summary={panel.summary} source={panel.source} owner candidateReport={panel.candidates} retryCandidates={refresh} />
          <Button href="?demo">稼働デモを開く</Button>
        </>}
    </div>
  </>;
}
