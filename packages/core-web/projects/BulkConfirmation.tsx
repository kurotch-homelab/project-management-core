import { useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import DatePicker from "@cloudscape-design/components/date-picker";
import FormField from "@cloudscape-design/components/form-field";
import Modal from "@cloudscape-design/components/modal";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import Table from "@cloudscape-design/components/table";
import type { ProjectDirectory } from "@project-management/core-server/projects";
import { sameScope } from "@project-management/core-server/projects/history";
import { useUnsaved } from "../shell/context";
import { Loading } from "../src/states";
import { confirmAll, type Outcome } from "./confirmAll";
import { clientName, isDate, projectNames } from "./names";

const endpoint = "/v1/projects";
const outcomes = {
  saved: ["success", "確定しました"], conflict: ["warning", "所属が先に変更されていました"], refused: ["error", "保存できません"],
  unknown: ["warning", "結果を確認できません"], notSent: ["stopped", "送信していません"],
} as const satisfies Record<Outcome, readonly [string, string]>;

export type BulkKind = "confirm" | "earlier";
type Project = ProjectDirectory["projects"][number];

const actions = {
  confirm: {
    title: "取込時の取引先でまとめて確定", table: "確定する案件", select: "を確定する", submit: "件を確定",
    done: (count: number, from: string) => `${count} 件の所属を ${from} から確定しました。`,
    partly: (all: number, count: number) => `${all} 件のうち ${count} 件を確定しました`,
    finished: (all: number, count: number) => `${all} 件のうち ${count} 件の所属を確定しました。`,
    hint: "この日より前の時間は未確定のまま残ります。過去の月も取引先別に集計するときは、その月の初日以前を選んでください。",
    empty: "まとめて確定できる案件はありません。", excluded: "まとめて確定できない案件",
    reason: "取込時の取引先がありません。一覧の「所属を編集」で取引先を選んでください。",
    offered: (project: Project) => project.periods.length === 0,
    client: (project: Project) => project.observedClientId,
  },
  earlier: {
    title: "適用日をまとめて早める", table: "適用日を早める案件", select: "の適用日を早める", submit: "件の適用日を早める",
    done: (count: number, from: string) => `${count} 件の適用日を ${from} に早めました。`,
    partly: (all: number, count: number) => `${all} 件のうち ${count} 件の適用日を早めました`,
    finished: (all: number, count: number) => `${all} 件のうち ${count} 件の適用日を早めました。`,
    hint: "この日から現在の適用日の前日までを、最初の所属と同じ取引先にします。現在の適用日以降の所属は変わりません。",
    empty: "この日より後に所属が始まる案件はありません。", excluded: "まとめて早められない案件",
    reason: "最初の期間が所属の終了か、その取引先が一覧にありません。一覧の「所属を編集」で変更してください。",
    offered: (project: Project) => project.periods.length > 0,
    client: (project: Project) => project.periods[0]?.clientId ?? null,
  },
} as const satisfies Record<BulkKind, unknown>;

function ProjectName({ name, archived }: { name: string | undefined; archived: boolean }) {
  return <SpaceBetween direction="horizontal" size="xs">
    <span>{name}</span>{archived && <StatusIndicator type="stopped">終了済み</StatusIndicator>}
  </SpaceBetween>;
}

export function BulkConfirmation({ kind, directory, viewTag, checking, readError, retry, close, finished }: {
  kind: BulkKind; directory: ProjectDirectory; viewTag: string | null; checking: boolean; readError: string; retry(): void;
  close(): void; finished(note: string): void;
}) {
  const action = actions[kind];
  // The reviewed list stays as it was opened. The server compares each version and the view with the current ones.
  const [{ data, tag, targets, excluded }] = useState(() => {
    const open = directory.projects.filter(action.offered);
    const known = (id: string | null) => id !== null && directory.clients.some(client => client.id === id);
    return { data: directory, tag: viewTag, targets: open.filter(project => known(action.client(project))),
      excluded: open.filter(project => !known(action.client(project))) };
  });
  const names = projectNames(data);
  const [previousMonth] = useState(() => {
    const first = new Date(data.localDate.slice(0, 7) + "-01T00:00:00Z");
    first.setUTCMonth(first.getUTCMonth() - 1);
    return first.toISOString().slice(0, 10);
  });
  const [chosen, setFrom] = useState<string | null>(null);
  const [history, setHistory] = useState<{ projectId: string; firstDates: string[] }[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      const response = await fetch(endpoint + "?include=unconfirmedMonths", { cache: "no-store", signal: controller.signal });
      if (!response.ok || response.headers.get("Project-View-Scope") !== tag) throw new Error();
      const result = await response.json();
      if (!controller.signal.aborted) setHistory(sameScope(data.scope, result.scope) ? result.unconfirmedMonths ?? null : null);
    }
    void read().catch(() => { if (!controller.signal.aborted) setHistory(null); });
    return () => controller.abort();
  }, [data, tag]);
  // Every month with a record can become complete from the first day of the oldest one.
  const oldest = history?.filter(row => targets.some(project => project.id === row.projectId)).flatMap(row => row.firstDates).sort()[0];
  const from = chosen ?? (kind === "confirm" ? previousMonth : history === undefined ? "" : oldest ? oldest.slice(0, 8) + "01" : previousMonth);
  const applies = (project: Project) => kind === "confirm" || !isDate(from) || project.periods[0]!.from > from;
  const [marked, setSelected] = useState(targets);
  const selected = marked.filter(applies);
  const [results, setResults] = useState<ReadonlyMap<string, Outcome> | null>(null);
  const [running, setRunning] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useUnsaved(running);

  async function confirm() {
    if (running || results || !isDate(from) || !selected.length) return;
    setRunning(true);
    const headers = { "Content-Type": "application/json", ...(tag ? { "Project-View-Scope": tag } : {}) };
    const outcome = await confirmAll(selected.map(project => ({
      scope: data.scope, projectId: project.id, from, clientId: action.client(project), version: project.version,
    })), {
      async send(change) {
        return (await fetch(endpoint, { method: "PUT", headers, body: JSON.stringify(change), signal: AbortSignal.timeout(30_000) })).status;
      },
      async sameView() {
        const response = await fetch(endpoint, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
        return response.ok && response.headers.get("Project-View-Scope") === tag &&
          sameScope(data.scope, (await response.json() as ProjectDirectory).scope);
      },
      proceed(progress) {
        if (mounted.current) setResults(progress);
        return mounted.current;
      },
    });
    if (!mounted.current) return;
    setResults(outcome);
    setRunning(false);
  }

  const saved = results ? [...results.values()].filter(result => result === "saved").length : 0;
  const complete = results !== null && !running && saved === results.size;
  const finish = () => finished(action.finished(results!.size, saved));
  const dismiss = () => { if (!running) { if (results) finish(); else close(); } };
  const rows = results ? targets.filter(project => results.has(project.id)) : targets.filter(applies);
  const selectedIds = new Set(selected.map(p => p.id));
  const months = new Set(history?.filter(p => selectedIds.has(p.projectId))
    .flatMap(p => p.firstDates.filter(day => day < from).map(day => day.slice(0, 7))));
  return <Modal visible size="large" onDismiss={dismiss} header={action.title}
    footer={<div className="project-actions">
      {results ? <Button variant="primary" loading={running} onClick={finish}>一覧を再読み込み</Button> : <>
        <Button variant="link" onClick={close}>取消</Button>
        <Button variant="primary" disabled={checking || Boolean(readError) || !isDate(from) || !selected.length} onClick={() => void confirm()}>
          {selected.length} {action.submit}
        </Button>
      </>}
    </div>}>
    {!results && checking && <Loading>案件を再確認中</Loading>}
    {!results && readError && <Alert type="warning" action={<Button onClick={retry}>再試行</Button>}>{readError}</Alert>}
    <div hidden={!results && (checking || Boolean(readError))}><SpaceBetween size="m">
      {results ? <div role="status">
        {running ? `${results.size} 件を順に保存しています`
          : complete ? action.done(saved, from)
          : <Alert type="warning" header={action.partly(results.size, saved)}>
            残りは自動で再送しません。一覧を再読み込みして、現在の所属を確認してからやり直してください。
          </Alert>}
      </div> : <FormField label={`適用日（${data.timeZone}）`} controlId="bulk-from"
        constraintText={<><span aria-live="polite">{history === undefined ? "過去の請求実績を確認中です。" : history === null
          ? "未確定で残る月数を取得できません。" : isDate(from) && `選択した案件で未確定の請求実績が残る過去の月は ${months.size} か月です。`}</span>
          {action.hint}</>}>
        <DatePicker controlId="bulk-from" value={from} format="iso" inputFormat="iso" onChange={({ detail }) => setFrom(detail.value)} />
      </FormField>}
      <Table variant="embedded" wrapLines trackBy="id" items={rows} selectionType={results ? undefined : "multi"} selectedItems={selected}
        onSelectionChange={({ detail }) => setSelected(targets.filter(project =>
          applies(project) ? detail.selectedItems.some(item => item.id === project.id) : marked.includes(project)))}
        ariaLabels={{ tableLabel: action.table, selectionGroupLabel: action.table, allItemsSelectionLabel: () => "すべて選択",
          itemSelectionLabel: (_, project) => `${names.get(project.id)}${action.select}` }}
        empty={<Box textAlign="center">{action.empty}</Box>}
        columnDefinitions={[
          { id: "project", header: "案件", isRowHeader: true, minWidth: 80, cell: project => <ProjectName name={names.get(project.id)} archived={project.archived} /> },
          { id: "client", header: kind === "earlier" && !results ? "最初の所属" : "取引先", minWidth: 110, cell: project => <>
            {clientName(data, action.client(project))}
            {kind === "earlier" && !results && <Box color="text-body-secondary" fontSize="body-s">{project.periods[0]!.from} から</Box>}
          </> },
          ...(results ? [{ id: "result", header: "結果", minWidth: 120, cell: (project: Project) => {
            const result = results.get(project.id)!;
            return running && result === "notSent" ? <StatusIndicator type="pending">待機中</StatusIndicator>
              : <StatusIndicator type={outcomes[result][0]}>{outcomes[result][1]}</StatusIndicator>;
          } }] : []),
        ]} />
      {!results && rows.length < targets.length && <Box color="text-body-secondary">
        所属がこの日以前に始まる {targets.length - rows.length} 件は変更しません。
      </Box>}
      {!results && excluded.length > 0 && <div>
        <Box variant="h3">{action.excluded}（{excluded.length}）</Box>
        <Box color="text-body-secondary">{action.reason}</Box>
        <ul>{excluded.map(project => <li key={project.id}><ProjectName name={names.get(project.id)} archived={project.archived} /></li>)}</ul>
      </div>}
    </SpaceBetween></div>
  </Modal>;
}
