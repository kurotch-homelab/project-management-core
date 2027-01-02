import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { ServiceStatus } from "@project-management/core-web";
import { CandidatesPage, type CandidateReport } from "@project-management/core-web/candidates";
import { Dashboard, type HomeSummary } from "@project-management/core-web/home";
import { noteSession, useSite } from "@project-management/core-web/shell";
import { ConnectionsLink, EmptyState, Loading, SignedOut } from "@project-management/core-web/states";
import { WorkPage, type WorkSource } from "@project-management/core-web/work";
import { httpSource, HttpError, request, type ReportScope } from "./reportApi";

type Summary = HomeSummary & { context: ReportScope; candidateReport?: CandidateReport | null };
type Directory = { scope: ReportScope; clients: Named[]; projects: (Named & { periods: { from: string; clientId: string | null }[] })[];
  unconfirmedMonths?: { projectId: string; firstDates: string[] }[] };
type Named = { id: string; name: string };
type Ready = { kind: "ready"; key: string; summary: Summary; source: WorkSource };
type Panel = Ready | { kind: "loading" | "guest" | "unconnected" | "failed" };

function sameScope(a: ReportScope, b: ReportScope) {
  return a.organizationId === b.organizationId && a.memberId === b.memberId && a.connectionId === b.connectionId;
}

async function selection() {
  const { data, headers } = await request<{ organizationId: string | null }>("/v1/settings");
  const tag = headers.get("ETag");
  if (!tag) throw new Error("Missing settings revision");
  return { organization: data.organizationId, tag };
}

function useOwner(withCandidates: boolean) {
  const [panel, setPanel] = useState<Panel>({ kind: "loading" });
  const [checking, setChecking] = useState(true);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++latest.current;
    const current = () => latest.current === version;
    setChecking(true);
    try {
      const selected = await selection();
      if (!current()) return;
      noteSession(200);
      if (!selected.organization) { setPanel({ kind: "unconnected" }); return; }
      const { data: summary } = await request<Summary>(withCandidates ? "/v1/time-summary?include=candidates" : "/v1/time-summary");
      if (!current()) return;
      // The summary also works without the directory. IDs identify rows if it cannot be read, whatever the
      // reason. Only a lost session or a changed scope concerns the rest of the page.
      const directory = await request<Directory>("/v1/projects").catch(error => {
        if (error instanceof HttpError && [401, 409].includes(error.status)) throw error;
        return null;
      });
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
        async projectsBeforeFirstPeriod(month) {
          const { startDate, actual } = summary.periods.month;
          const starts = (projects: Directory["projects"]) => new Map(projects.flatMap(({ id, periods: [first] }) =>
            first && first.clientId !== null ? [[id, first.from] as const] : []));
          if (month === startDate.slice(0, 7)) {
            const first = starts(directory?.data.projects ?? []);
            return new Set(actual.breakdown?.filter(row => row.seconds > 0 && row.projectId !== null && row.date < (first.get(row.projectId) ?? ""))
              .map(row => row.projectId)).size;
          }
          const { data } = await request<Directory>("/v1/projects?include=unconfirmedMonths");
          if (!sameScope(data.scope, summary.context)) return 0;
          const first = starts(data.projects);
          return data.unconfirmedMonths?.filter(row => first.has(row.projectId) && row.firstDates.some(date => date.startsWith(month))).length ?? 0;
        },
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
        summary, source });
    } catch (error) {
      if (!current()) return;
      const guest = error instanceof HttpError && error.status === 401;
      if (guest) noteSession(401);
      setPanel({ kind: guest ? "guest" : "failed" });
    } finally {
      if (current()) setChecking(false);
    }
  }, [withCandidates]);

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

  return { panel, checking, refresh };
}

function OwnerFrame({ title, withCandidates = false, footer, children }: {
  title: string; withCandidates?: boolean; footer?: ReactNode; children(ready: Ready, refresh: () => void): ReactNode;
}) {
  const { panel, checking, refresh } = useOwner(withCandidates);
  const frame = (body: ReactNode) => <ContentLayout header={<Header variant="h1">{title}</Header>}>{body}</ContentLayout>;
  if (panel.kind !== "ready") return frame(<SpaceBetween size="l">
    <Container>
      {panel.kind === "guest" && <SignedOut action={<ConnectionsLink />}>稼働時間を表示するには、本人確認のためログインしてください。</SignedOut>}
      {panel.kind === "unconnected" && <EmptyState title="時間記録の組織を選んでいません" action={<ConnectionsLink />}>
        「接続」で組織を選ぶと、請求実績と契約上限までの残り時間を表示します。
      </EmptyState>}
      {panel.kind === "failed" && <Alert type="error" header="稼働情報を取得できません。" action={<SpaceBetween direction="horizontal" size="xs">
        <ConnectionsLink>接続を確認</ConnectionsLink><Button onClick={refresh}>再試行</Button>
      </SpaceBetween>}>時間記録サービスとの接続と、選んだ組織を確認してください。</Alert>}
      {checking && <Loading>稼働情報を確認中</Loading>}
    </Container>
    {footer}
  </SpaceBetween>);
  // The heading stays where it is while the rest is hidden until the owner is confirmed again.
  return <>
    {checking && frame(<Container><Loading>稼働情報を確認中</Loading></Container>)}
    <div key={panel.key} hidden={checking} className="owner-reports">{children(panel, refresh)}</div>
  </>;
}

export function OwnerHome() {
  const { demoHref } = useSite();
  return <OwnerFrame title="稼働の概要" withCandidates footer={<SpaceBetween size="l">
    {demoHref && <Button href={demoHref}>稼働デモを開く</Button>}
    <ServiceStatus />
  </SpaceBetween>}>{({ summary, source }, refresh) =>
    <Dashboard key={summary.periods.month.startDate} summary={summary} source={source} owner
      candidateReport={summary.candidateReport} retryCandidates={refresh} />}
  </OwnerFrame>;
}

export function OwnerWork() {
  return <OwnerFrame title="稼働一覧">{({ summary, source }) => {
    const params = new URLSearchParams(location.search);
    const month = params.get("month") ?? "";
    return <WorkPage source={source} initialAdjustOnly={params.get("filter") === "adjust"} initialClient={params.get("client")}
      initialMonth={/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : summary.periods.month.startDate.slice(0, 7)} />;
  }}</OwnerFrame>;
}

export function OwnerCandidates() {
  return <OwnerFrame title="未登録時間" withCandidates>{({ summary, source }, refresh) =>
    <CandidatesPage names={source} report={summary.candidateReport ?? null} timeZone={summary.context.timeZone} retry={refresh} />}
  </OwnerFrame>;
}
