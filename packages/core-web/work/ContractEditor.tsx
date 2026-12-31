import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import FormField from "@cloudscape-design/components/form-field";
import Input, { type InputProps } from "@cloudscape-design/components/input";
import { useUnsaved } from "../shell/context";
import { DetailPanel } from "../src/DetailPanel";
import { VersionConflict, type ClientWork, type MonthlyWork, type WorkSource } from "./contracts";
import { limitInput, parseLimit } from "./limit";

export type EditTarget = Pick<ClientWork, "clientName" | "contract" | "editScope">;

interface Props {
  client: EditTarget;
  source: WorkSource;
  readFailed: boolean;
  readPending: boolean;
  onBack(): void;
  onSaved(): void;
  onRefresh(): Promise<MonthlyWork | null>;
}

export function ContractEditor({ client, source, readFailed, readPending, onBack, onSaved, onRefresh }: Props) {
  const { contract } = client;
  const [minimum, setMinimum] = useState(limitInput(contract.minimumSeconds));
  const [maximum, setMaximum] = useState(limitInput(contract.maximumSeconds));
  const [attempted, setAttempted] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "conflict" | "reloading" | "unconfirmed" | "interrupted" | "error">("idle");
  const pending = useRef(false);
  // A PUT can finish after a new source is installed or the editor is closed.
  const live = useRef<Pick<Props, "onRefresh" | "onSaved"> | null>(null);
  useLayoutEffect(() => {
    live.current = { onRefresh, onSaved };
    return () => { live.current = null; };
  }, [onRefresh, onSaved]);
  const form = useRef<HTMLFormElement>(null);
  const lastControl = useRef<HTMLElement | null>(null);
  const upperLimit = useRef<InputProps.Ref>(null);
  useLayoutEffect(() => {
    const dialog = form.current?.closest("dialog");
    if (source.owner && dialog && !dialog.closest("[hidden]") &&
        (dialog === document.activeElement || !dialog.contains(document.activeElement))) {
      const previous = lastControl.current;
      if (previous?.isConnected && !previous.matches(":disabled")) previous.focus();
      else upperLimit.current?.focus();
    }
  }, [source, readPending, readFailed]);
  useUnsaved(minimum !== limitInput(contract.minimumSeconds) || maximum !== limitInput(contract.maximumSeconds));
  const busy = status === "saving" || status === "reloading";
  const conflict = status === "conflict" || status === "reloading";
  const unconfirmed = status === "unconfirmed";
  const low = parseLimit(minimum);
  const high = parseLimit(maximum);
  const formatError = "0以上の時間を1秒単位で入力してください。";
  const maximumError = high === undefined ? formatError
    : low != null && high !== null && low > high ? "上限は下限以上にしてください。" : undefined;

  // The GET verifies the current session and membership. Compare only the
  // edit target: the original version must still reach the server on a conflict.
  async function confirmTarget() {
    const latest = await live.current?.onRefresh();
    if (!latest || !live.current) return false;
    const target = latest.clients.find(row => row.contract.clientId === contract.clientId);
    if (!client.editScope || target?.editScope !== client.editScope) {
      onBack();
      return false;
    }
    return true;
  }

  async function retryRead() {
    if (!unconfirmed) return onRefresh();
    if (await confirmTarget()) setStatus("conflict");
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (low === undefined || high === undefined || maximumError || pending.current || readPending || readFailed || conflict || unconfirmed) return;
    pending.current = true;
    setStatus("saving");
    try {
      if (source.owner && !await confirmTarget()) {
        if (live.current) setStatus("interrupted");
        return;
      }
      await source.saveContract({ ...contract, minimumSeconds: low, maximumSeconds: high }, client.editScope);
      live.current?.onSaved();
    } catch (error) {
      if (error instanceof VersionConflict) {
        setStatus(!source.owner || await confirmTarget() ? "conflict" : "unconfirmed");
      } else {
        setStatus("error");
      }
    } finally {
      pending.current = false;
    }
  }

  async function reloadAfterConflict() {
    if (pending.current || readPending || readFailed) return;
    pending.current = true;
    setStatus("reloading");
    try {
      if (await onRefresh()) onBack();
      else setStatus("conflict");
    } finally {
      pending.current = false;
    }
  }

  return (
    <DetailPanel title={`${client.clientName} · ${contract.month} の契約編集`}
      onBack={() => { if (!pending.current) onBack(); }}>
      <form ref={form} className="work-form" onSubmit={save} onFocusCapture={event => { lastControl.current = event.target; }}>
        {readPending && <p role="status">最新の契約を確認中</p>}
        {(readFailed || unconfirmed) && <Alert type="error" action={<Button formAction="none" disabled={readPending || busy} onClick={retryRead}>再試行</Button>}>
          最新の契約を取得できません。編集中の値を保持しています。
        </Alert>}
        <p>編集元の版 {contract.version}</p>
        <p>単位は時間です。小数または「時:分:秒」で入力できます。空欄は制限なし、0は0時間です。</p>
        <FormField label="下限（時間）" errorText={attempted && low === undefined ? formatError : undefined}>
          <Input value={minimum} disabled={busy} onChange={({ detail }) => setMinimum(detail.value)} />
        </FormField>
        <FormField label="上限（時間）" errorText={attempted ? maximumError : undefined}>
          <Input ref={upperLimit} value={maximum} disabled={busy} onChange={({ detail }) => setMaximum(detail.value)} />
        </FormField>
        {conflict && <Alert type="warning" header="契約の版が競合しました">
          編集元の版または接続先が変わりました。入力を破棄して最新の契約を確認してください。
          <div><Button formAction="none" onClick={reloadAfterConflict} loading={status === "reloading"} disabled={readPending || readFailed}>
            最新版を読み直す
          </Button></div>
        </Alert>}
        {status === "interrupted" && !readFailed && !readPending && <Alert type="warning">
          保存前の確認が完了せず、契約は保存されていません。「契約を保存」で再試行してください。
        </Alert>}
        {status === "error" && <Alert type="error">契約を保存できません。再度保存してください。</Alert>}
        <div><Button variant="primary" formAction="submit" loading={status === "saving"} disabled={busy || readPending || readFailed || conflict || unconfirmed}>
          契約を保存
        </Button></div>
      </form>
    </DetailPanel>
  );
}
