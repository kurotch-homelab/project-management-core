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
import { clientName, isDate, projectNames, unconfirmed } from "./names";

const endpoint = "/v1/projects";
const outcomes = {
  saved: ["success", "確定しました"], conflict: ["warning", "所属が先に変更されていました"], refused: ["error", "保存できません"],
  unknown: ["warning", "結果を確認できません"], notSent: ["stopped", "送信していません"],
} as const satisfies Record<Outcome, readonly [string, string]>;

function ProjectName({ name, archived }: { name: string | undefined; archived: boolean }) {
  return <SpaceBetween direction="horizontal" size="xs">
    <span>{name}</span>{archived && <StatusIndicator type="stopped">終了済み</StatusIndicator>}
  </SpaceBetween>;
}

export function BulkConfirmation({ directory, viewTag, checking, readError, retry, close, finished }: {
  directory: ProjectDirectory; viewTag: string | null; checking: boolean; readError: string; retry(): void;
  close(): void; finished(note: string): void;
}) {
  // The reviewed list stays as it was opened. The server compares each version and the view with the current ones.
  const [{ data, tag, targets, excluded }] = useState(() => {
    const open = unconfirmed(directory);
    const known = (id: string | null) => id !== null && directory.clients.some(client => client.id === id);
    return { data: directory, tag: viewTag, targets: open.filter(project => known(project.observedClientId)),
      excluded: open.filter(project => !known(project.observedClientId)) };
  });
  const names = projectNames(data);
  const [from, setFrom] = useState(() => {
    const first = new Date(data.localDate.slice(0, 7) + "-01T00:00:00Z");
    first.setUTCMonth(first.getUTCMonth() - 1);
    return first.toISOString().slice(0, 10);
  });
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
  const [selected, setSelected] = useState(targets);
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
      scope: data.scope, projectId: project.id, from, clientId: project.observedClientId, version: project.version,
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
  const finish = () => finished(`${results!.size} 件のうち ${saved} 件の所属を確定しました。`);
  const dismiss = () => { if (!running) { if (results) finish(); else close(); } };
  const rows = results ? targets.filter(project => results.has(project.id)) : targets;
  const selectedIds = new Set(selected.map(p => p.id));
  const months = new Set(history?.filter(p => selectedIds.has(p.projectId))
    .flatMap(p => p.firstDates.filter(day => day < from).map(day => day.slice(0, 7))));
  return <Modal visible size="large" onDismiss={dismiss} header="取込時の取引先でまとめて確定"
    footer={<div className="project-actions">
      {results ? <Button variant="primary" loading={running} onClick={finish}>一覧を再読み込み</Button> : <>
        <Button variant="link" onClick={close}>取消</Button>
        <Button variant="primary" disabled={checking || Boolean(readError) || !isDate(from) || !selected.length} onClick={() => void confirm()}>
          {selected.length} 件を確定
        </Button>
      </>}
    </div>}>
    {!results && checking && <Loading>案件を再確認中</Loading>}
    {!results && readError && <Alert type="warning" action={<Button onClick={retry}>再試行</Button>}>{readError}</Alert>}
    <div hidden={!results && (checking || Boolean(readError))}><SpaceBetween size="m">
      {results ? <div role="status">
        {running ? `${results.size} 件を順に保存しています`
          : complete ? `${saved} 件の所属を ${from} から確定しました。`
          : <Alert type="warning" header={`${results.size} 件のうち ${saved} 件を確定しました`}>
            残りは自動で再送しません。一覧を再読み込みして、現在の所属を確認してから確定してください。
          </Alert>}
      </div> : <FormField label={`適用日（${data.timeZone}）`} controlId="bulk-from"
        constraintText={<><span aria-live="polite">{history === undefined ? "過去の請求実績を確認中です。" : history === null
          ? "未確定で残る月数を取得できません。" : isDate(from) && `選択した案件で未確定の請求実績が残る過去の月は ${months.size} か月です。`}</span>
          この日より前の時間は未確定のまま残ります。過去の月も取引先別に集計するときは、その月の初日以前を選んでください。</>}>
        <DatePicker controlId="bulk-from" value={from} format="iso" inputFormat="iso" onChange={({ detail }) => setFrom(detail.value)} />
      </FormField>}
      <Table variant="embedded" wrapLines trackBy="id" items={rows} selectionType={results ? undefined : "multi"} selectedItems={selected}
        onSelectionChange={({ detail }) => setSelected(targets.filter(project => detail.selectedItems.some(item => item.id === project.id)))}
        ariaLabels={{ tableLabel: "確定する案件", selectionGroupLabel: "確定する案件", allItemsSelectionLabel: () => "すべて選択",
          itemSelectionLabel: (_, project) => `${names.get(project.id)}を確定する` }}
        empty={<Box textAlign="center">まとめて確定できる案件はありません。</Box>}
        columnDefinitions={[
          { id: "project", header: "案件", isRowHeader: true, minWidth: 80, cell: project => <ProjectName name={names.get(project.id)} archived={project.archived} /> },
          { id: "client", header: "取引先", minWidth: 90, cell: project => clientName(data, project.observedClientId) },
          ...(results ? [{ id: "result", header: "結果", minWidth: 120, cell: (project: typeof targets[number]) => {
            const result = results.get(project.id)!;
            return running && result === "notSent" ? <StatusIndicator type="pending">待機中</StatusIndicator>
              : <StatusIndicator type={outcomes[result][0]}>{outcomes[result][1]}</StatusIndicator>;
          } }] : []),
        ]} />
      {!results && excluded.length > 0 && <div>
        <Box variant="h3">まとめて確定できない案件（{excluded.length}）</Box>
        <Box color="text-body-secondary">取込時の取引先がありません。一覧の「所属を編集」で取引先を選んでください。</Box>
        <ul>{excluded.map(project => <li key={project.id}><ProjectName name={names.get(project.id)} archived={project.archived} /></li>)}</ul>
      </div>}
    </SpaceBetween></div>
  </Modal>;
}
