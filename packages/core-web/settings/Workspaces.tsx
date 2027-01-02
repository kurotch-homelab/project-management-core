import { useEffect, useId, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Container from "@cloudscape-design/components/container";
import Header from "@cloudscape-design/components/header";
import Select from "@cloudscape-design/components/select";
import SpaceBetween from "@cloudscape-design/components/space-between";
import Toggle from "@cloudscape-design/components/toggle";
import { noteSession } from "../shell/context";
import { projectNames } from "../projects/names";
import type { Directory } from "../shell/search";
import { EmptyState } from "../src/states";
import { useShown } from "../src/useShown";
import { DeleteMaterials, Materials } from "./Materials";
import { arrange, send, undecided, type Workspace } from "./devices";

type Choice = Pick<Workspace, "projectId" | "excluded">;
const none = { value: "", label: "案件を決めていません" };

export function Workspaces({ workspaces, directory, format, day, reload, signedOut }: {
  workspaces: readonly Workspace[]; directory: Directory | null; format(instant: string): string; day(instant: string): string;
  reload(): Promise<void>; signedOut(): void;
}) {
  const heading = useId();
  const [changed, setChanged] = useState(new Map<string, Workspace>());
  const [notice, setNotice] = useState<{ kind: "saved" | "failed"; text: string } | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const title = useRef<HTMLSpanElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    // The button that was pressed goes with the materials.
    if (asked === null && refocus.current) title.current?.focus();
    refocus.current = false;
  }, [asked]);
  const order = useRef<string[]>([]);
  // Changes are sent one after another, each on the version the one before it returned.
  const queue = useRef(Promise.resolve());
  const waiting = useRef(0);
  const versions = useRef(new Map<string, number>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    // A read that began before a change was saved would undo it on the screen.
    if (waiting.current || workspaces.some(row => row.version < (versions.current.get(row.workspace) ?? 0))) return;
    versions.current = new Map(workspaces.map(row => [row.workspace, row.version]));
    setChanged(new Map());
  }, [workspaces]);
  const rows = arrange(workspaces, order.current).map(row => changed.get(row.workspace) ?? row);
  useEffect(() => { order.current = rows.map(row => row.workspace); });
  const { shown, list, more } = useShown(rows.length, 20);
  const names = directory ? projectNames(directory) : new Map<string, string>();
  const open = rows.filter(undecided).length;

  function save(row: Workspace, choice: Partial<Choice>) {
    const next = { ...row, ...choice };
    setChanged(rows => new Map(rows).set(row.workspace, next));
    setNotice(null);
    waiting.current++;
    queue.current = queue.current.then(async () => {
      let problem = "";
      const version = versions.current.get(row.workspace);
      // An earlier change of this row failed. Its answer already told the owner to look again.
      if (version !== undefined && mounted.current) try {
        const { workspace, projectId, excluded } = next;
        const response = await send("/v1/workspaces", "PUT", { workspace, projectId, excluded, version });
        noteSession(response.status);
        if (response.status === 401) { signedOut(); return; }
        if (response.ok) versions.current.set(workspace, (await response.json()).version);
        else problem = response.status === 409 ? "ほかの画面で設定が変わりました。いまの設定を確認してください。"
          : "保存できません。いまの設定を確認してください。";
      } catch {
        problem = "保存結果を確認できません。いまの設定を確認してください。";
      }
      if (!mounted.current) return;
      if (problem) {
        versions.current.delete(row.workspace);
        setNotice({ kind: "failed", text: problem });
      } else if (version !== undefined) setNotice({ kind: "saved", text: `${row.workspace}の設定を保存しました。` });
    }).finally(() => {
      waiting.current--;
      if (!waiting.current && mounted.current) void reload();
    });
  }

  const options = (row: Workspace) => [none,
    ...(row.projectId !== null && !names.has(row.projectId) ? [{ value: row.projectId, label: `${row.projectId}（一覧にありません）`, disabled: true }] : []),
    ...(directory?.projects ?? []).filter(project => !project.archived || project.id === row.projectId)
      .map(project => ({ value: project.id, label: names.get(project.id)!, ...(project.archived && { description: "終了済み" }) }))];

  return <Container header={<Header variant="h2" counter={`（${rows.length}）`}
    description="端末のアプリで、場所ごとに「時間と報告書の素材」「時間だけ」「送らない」を選びます。届いた時間は決めた案件の候補に、素材（会話の文章とコミット件名）はその案件の下書きになります。素材は120日で自動的に消え、ここでいつでも消せます。変更はすぐに保存します。">
    <span id={heading} ref={title} tabIndex={-1}>作業場所</span></Header>}>
    <SpaceBetween size="m">
      {notice?.kind === "failed" && <Alert type="error">{notice.text}</Alert>}
      {!directory && rows.length > 0 && <Alert type="warning">案件の一覧を取得できないため、案件を変更できません。</Alert>}
      <div role="status" className="device-note">{notice?.kind === "saved" && notice.text}</div>
      {rows.length === 0 ? <EmptyState title="作業場所はまだありません。">端末のアプリで「時間と報告書の素材」か「時間だけ」を選んだ場所が、記録が届くとここに並びます。</EmptyState> : <>
        {open > 0 && <div className="device-note">案件を決めていない場所が{open}件あります。仕事でない場所は「仕事に数えない」をオンにしてください。</div>}
        <ul className="workspace-list" aria-labelledby={heading} ref={list}>{rows.slice(0, shown).map(row => {
          const choices = options(row);
          return <li key={row.workspace}>
            <div><strong>{row.workspace}</strong>
              <div className="device-note">{row.latestCapture ? `最後の記録 ${format(row.latestCapture)}` : "有効な端末からの記録はありません"}</div>
              <Materials workspace={row.workspace} materials={row.materials} day={day} ask={() => setAsked(row.workspace)} /></div>
            <Select options={choices} selectedOption={choices.find(option => option.value === (row.projectId ?? ""))!}
              disabled={!directory} ariaLabel={`${row.workspace}の案件`} filteringType={choices.length > 10 ? "auto" : "none"} filteringAriaLabel="案件を検索"
              onChange={({ detail }) => save(row, { projectId: detail.selectedOption.value || null })} />
            <Toggle checked={row.excluded} ariaLabel={`${row.workspace}を仕事に数えない`}
              onChange={({ detail }) => save(row, { excluded: detail.checked })}>仕事に数えない</Toggle>
          </li>;
        })}</ul>
        {more}
      </>}
    </SpaceBetween>
    {asked !== null && <DeleteMaterials workspace={asked} close={() => setAsked(null)} signedOut={signedOut} deleted={text => {
      setAsked(null);
      setNotice({ kind: "saved", text });
      refocus.current = true;
      void reload();
    }} />}
  </Container>;
}
