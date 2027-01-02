import { useCallback, useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button, { type ButtonProps } from "@cloudscape-design/components/button";
import Cards from "@cloudscape-design/components/cards";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import ExpandableSection from "@cloudscape-design/components/expandable-section";
import FormField from "@cloudscape-design/components/form-field";
import Header from "@cloudscape-design/components/header";
import Input from "@cloudscape-design/components/input";
import KeyValuePairs from "@cloudscape-design/components/key-value-pairs";
import Modal from "@cloudscape-design/components/modal";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { noteSession, useUnsaved } from "../shell/context";
import type { Directory } from "../shell/search";
import { ConnectionsLink, EmptyState, Loading, Notice, SignedOut } from "../src/states";
import { DevicePairing } from "./DevicePairing";
import { deviceNames, platforms } from "../src/deviceNames";
import { ago, deviceStates, rows, send, type Device, type Workspace } from "./devices";
import { Workspaces } from "./Workspaces";
import "./settings.css";

type Data = { devices: Device[]; workspaces: Workspace[]; directory: (Directory & { timeZone: string }) | null };
type Dialog = { kind: "add" } | { kind: "reconnect" | "rename" | "revoke"; device: Device };
class ReadError extends Error {
  constructor(readonly kind: "guest" | "unconnected" | "failed") { super(kind); }
}

async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { cache: "no-store", redirect: "error", signal });
  noteSession(response.status);
  if (response.ok) return response.json();
  const code = (await response.json().catch(() => null))?.code;
  throw new ReadError(response.status === 401 ? "guest" : code === "unconnected" ? "unconnected" : "failed");
}

function DeviceChange({ kind, device, label, close, settled, signedOut }: {
  kind: "rename" | "revoke"; device: Device; label: string; close(): void; settled(message: string): void; signedOut(): void;
}) {
  const [name, setName] = useState(device.name ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  useUnsaved(kind === "rename" && name !== (device.name ?? ""));
  const length = [...name.trim()].length;
  const problem = length > 60 ? "60文字以内で入力してください。" : "";

  async function confirm() {
    if (inFlight.current || (kind === "rename" && (!length || problem))) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    const path = "/v1/devices/" + encodeURIComponent(device.deviceId);
    try {
      const response = kind === "rename" ? await send(path, "PATCH", { name }) : await send(path + "/revoke", "POST", {});
      noteSession(response.status);
      if (response.status === 401) { signedOut(); return; }
      if (response.status === 404) { settled("この端末は、いまの接続にありません。"); return; }
      if (response.status === 400) { setError("この名前は使えません。"); return; }
      if (!response.ok) throw new Error();
      settled(kind === "rename" ? `名前を「${name.trim()}」に変えました。` : `${label}を取り消しました。`);
    } catch {
      setError(kind === "rename" ? "名前を保存できたか確認できません。もう一度保存してください。" : "取り消せたか確認できません。もう一度試してください。");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <Modal visible onDismiss={() => { if (!inFlight.current) close(); }} closeAriaLabel="閉じる"
    header={kind === "rename" ? "端末の名前を変更" : `${label}を取り消しますか`}
    footer={<div className="device-actions">
      <Button variant="link" disabled={saving} onClick={close}>やめる</Button>
      <Button variant="primary" loading={saving} disabled={kind === "rename" && (!length || Boolean(problem))} onClick={() => void confirm()}>
        {kind === "rename" ? "保存" : "取り消す"}</Button>
    </div>}>
    <SpaceBetween size="m">
      {kind === "rename" ? <form onSubmit={event => { event.preventDefault(); void confirm(); }}>
        <FormField label="名前" errorText={problem} constraintText="60文字まで">
          <Input value={name} onChange={({ detail }) => setName(detail.value)} />
        </FormField>
      </form> : <ul className="device-facts">
        <li>この端末からは送れなくなります。まだ送っていない記録は届きません。</li>
        <li>受け取った記録も、未登録時間の計算から外れます。登録済みの時間は変わりません。</li>
        <li>元に戻せません。もう一度使うときは、新しい端末として追加します。</li>
      </ul>}
      {error && <Alert type="error">{error}</Alert>}
    </SpaceBetween>
  </Modal>;
}

export function DevicesPage({ downloadUrl }: { downloadUrl?: string }) {
  const [data, setData] = useState<Data | null>(null);
  const shown = useRef<Data | null>(null);
  shown.current = data;
  /** Read again in the background, with other rows than the ones on screen. They wait until the owner asks for them. */
  const [other, setOther] = useState<Data | null>(null);
  const [problem, setProblem] = useState<"guest" | "unconnected" | "failed" | null>(null);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const turn = useRef(0);
  const request = useRef<AbortController | null>(null);
  const known = useRef<Device[]>([]);
  const addButton = useRef<ButtonProps.Ref>(null);
  const refocus = useRef(false);

  const forget = useCallback((next: "guest" | "unconnected" | null) => {
    known.current = [];
    setData(null);
    setOther(null);
    setDialog(null);
    setMessage("");
    setProblem(next);
  }, []);
  /** In the background nothing on the screen may move. What the owner did is shown at once. */
  const load = useCallback(async (background = false) => {
    const current = ++turn.current;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
      const [{ devices }, { workspaces }, directory] = await Promise.all([
        read<{ devices: Device[] }>("/v1/devices", signal), read<{ workspaces: Workspace[] }>("/v1/workspaces", signal),
        // Devices can be managed without the names of the projects.
        read<Data["directory"]>("/v1/projects", signal).catch(error => {
          if (error instanceof ReadError && error.kind === "guest") throw error;
          return null;
        }),
      ]);
      if (current !== turn.current) return;
      const next = { devices, workspaces, directory }, before = shown.current;
      const wait = background && before !== null && rows(before.devices, before.workspaces) !== rows(devices, workspaces);
      setOther(wait ? next : null);
      if (!wait) setData(next);
      setProblem(null);
    } catch (error) {
      if (current !== turn.current) return;
      const kind = error instanceof ReadError ? error.kind : "failed";
      if (kind === "failed") setProblem(kind);
      else forget(kind);
    } finally {
      if (current === turn.current) setLoading(false);
    }
  }, [forget]);

  useEffect(() => {
    void load();
    function visible() { if (document.visibilityState === "visible") void load(true); }
    function restored(event: PageTransitionEvent) { if (event.persisted) void load(true); }
    const changes = new BroadcastChannel("owner-connection");
    // Another owner or organization must not see what was read before.
    changes.onmessage = () => { forget(null); void load(); };
    window.addEventListener("focus", visible);
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", visible);
    return () => {
      ++turn.current;
      request.current?.abort();
      changes.close();
      window.removeEventListener("focus", visible);
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [load, forget]);
  useEffect(() => {
    if (!refocus.current || dialog) return;
    refocus.current = false;
    addButton.current?.focus();
  }, [dialog]);

  function open(next: Dialog) {
    known.current = data?.devices ?? [];
    setMessage("");
    setDialog(next);
  }
  function settled(text: string) {
    refocus.current = true;
    setDialog(null);
    setMessage(text);
    void load();
  }
  async function findRegistered(): Promise<Device | undefined> {
    const { devices } = await read<{ devices: Device[] }>("/v1/devices").catch(error => {
      if (error instanceof ReadError && error.kind !== "failed") forget(error.kind);
      throw error;
    });
    return devices.find(device => {
      const before = known.current.find(item => item.deviceId === device.deviceId);
      return dialog?.kind === "reconnect" ? device.deviceId === dialog.device.deviceId && device.expiresAt !== before?.expiresAt : !before;
    });
  }

  const now = Date.now();
  const timeZone = data?.directory?.timeZone ?? "Asia/Tokyo";
  /** Also names a device that was registered after the list was read. */
  const nameOf = (device: Device) => deviceNames([...(data?.devices ?? []).filter(item => item.deviceId !== device.deviceId), device], timeZone).get(device.number)!;
  const times = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "medium", timeStyle: "short" });
  const format = (instant: string) => times.format(new Date(instant));
  const days = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "medium" }), day = (instant: string) => days.format(new Date(instant));
  // The time that has passed has a line of its own. Beside the date it would sometimes need a second one.
  const since = (instant: string | null, never: string) => <div className="device-line">{instant === null ? never : format(instant)}
    <div className="device-note">{instant === null ? "\u00a0" : ago(instant, now)}</div></div>;
  const active = data?.devices.filter(device => device.revokedAt === null) ?? [];
  const revoked = data?.devices.filter(device => device.revokedAt !== null) ?? [];
  const failure = problem === "failed" && <Alert type="error" action={<SpaceBetween direction="horizontal" size="xs">
    <ConnectionsLink>接続を確認</ConnectionsLink><Button onClick={() => void load()}>再試行</Button>
  </SpaceBetween>}>{data ? "最新の状態を取得できません。前に取得した内容を表示しています。" : "端末の一覧を取得できません。"}</Alert>;
  return <><ContentLayout header={<Header variant="h1" description="作業時間の候補を送る端末と、作業場所ごとの案件を管理します。"
    actions={data && <Button variant="primary" ref={addButton} onClick={() => open({ kind: "add" })}>端末を追加</Button>}>端末</Header>}>
    <div className="device-page">
      <Notice>{message && <Alert type="success">{message}</Alert>}{data && failure}{data && other && <Alert type="info"
        action={<Button onClick={() => { setData(other); setOther(null); }}>最新の一覧を表示</Button>}>端末か作業場所の一覧が変わりました。</Alert>}</Notice>
      {!data && failure}
      {problem === "guest" && <Container><SignedOut>端末を表示するには、本人確認のためログインしてください。</SignedOut></Container>}
      {problem === "unconnected" && <Container><EmptyState title="時間記録の組織を選んでいません" action={<ConnectionsLink />}>
        「接続」で組織を選ぶと、端末を追加できます。</EmptyState></Container>}
      {!data && loading && <Container><Loading>端末を読み込み中</Loading></Container>}
      {data && <>
        <Cards items={active} trackBy="deviceId" cardsPerRow={[{ cards: 1 }, { minWidth: 760, cards: 2 }]}
          ariaLabels={{ cardsLabel: "端末", itemSelectionLabel: () => "", selectionGroupLabel: "" }}
          header={<Header variant="h2" counter={`（${active.length}）`}>使用中の端末</Header>}
          empty={<EmptyState title="端末はまだありません。">「端末を追加」でコードを発行し、端末のアプリに入力してください。</EmptyState>}
          cardDefinition={{
            header: device => <SpaceBetween size="xxs">
              <span className="device-name">{nameOf(device)}</span>
              <div className="device-states">{deviceStates(device, now).map(state => <StatusIndicator key={state.text} type={state.type}>{state.text}</StatusIndicator>)}</div>
            </SpaceBetween>,
            sections: [
              { id: "facts", content: device => <KeyValuePairs columns={2} items={[
                { label: "最終通信", value: since(device.lastSeenAt, "不明") },
                { label: "最後の記録", value: since(device.latestCapture, "まだありません") },
                { label: "未送信", value: device.pending === null ? "不明" : `${device.pending.toLocaleString("ja-JP")}件` },
                { label: "アプリの版", value: <div className="device-line" title={device.appVersion ?? undefined}>{device.appVersion ?? "不明"}</div> },
                { label: "期限", value: device.expiresAt === null ? "なし" : format(device.expiresAt) },
                { label: "種類", value: device.platform ? platforms[device.platform] : "不明" },
              ]} /> },
              { id: "actions", content: device => {
                const name = nameOf(device);
                const urgent = deviceStates(device, now).some(state => state.reconnect);
                return <SpaceBetween direction="horizontal" size="xs">
                  <Button ariaLabel={`${name}の名前を変更`} onClick={() => open({ kind: "rename", device })}>名前を変更</Button>
                  <Button variant={urgent ? "primary" : "normal"} ariaLabel={`${name}を再接続`} onClick={() => open({ kind: "reconnect", device })}>再接続</Button>
                  <Button ariaLabel={`${name}を取り消す`} onClick={() => open({ kind: "revoke", device })}>取り消す</Button>
                </SpaceBetween>;
              } },
            ],
          }} />
        {revoked.length > 0 && <ExpandableSection variant="container" headerText={`取り消した端末（${revoked.length}）`}>
          <ul className="device-facts">{revoked.map(device => <li key={device.deviceId}>
            {nameOf(device)}　{format(device.revokedAt!)} に取り消し</li>)}</ul>
        </ExpandableSection>}
        <Workspaces workspaces={data.workspaces} directory={data.directory} format={format} day={day} reload={load} signedOut={() => forget("guest")} />
      </>}
    </div>
  </ContentLayout>
  {(dialog?.kind === "add" || dialog?.kind === "reconnect") && <DevicePairing device={dialog.kind === "reconnect" ? dialog.device : undefined}
    name={dialog.kind === "reconnect" ? nameOf(dialog.device) : undefined}
    downloadUrl={downloadUrl} check={findRegistered} close={() => { setDialog(null); void load(); }}
    registered={device => settled(`${nameOf(device)}を${dialog.kind === "add" ? "登録" : "再接続"}しました。`)} />}
  {(dialog?.kind === "rename" || dialog?.kind === "revoke") && <DeviceChange key={dialog.kind} kind={dialog.kind} device={dialog.device} label={nameOf(dialog.device)}
    close={() => setDialog(null)} settled={settled} signedOut={() => forget("guest")} />}
  </>;
}
