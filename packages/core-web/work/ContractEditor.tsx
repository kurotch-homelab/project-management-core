import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import FormField from "@cloudscape-design/components/form-field";
import Input, { type InputProps } from "@cloudscape-design/components/input";
import { DetailPanel } from "../src/DetailPanel";
import { VersionConflict, type ClientWork, type WorkSource } from "./contracts";
import { limitInput, parseLimit } from "./limit";

export type EditTarget = Pick<ClientWork, "clientName" | "contract" | "editScope">;

interface Props {
  client: EditTarget;
  source: WorkSource;
  readFailed: boolean;
  readPending: boolean;
  onBack(): void;
  onSaved(): void;
  onRefresh(): Promise<boolean>;
}

export function ContractEditor({ client, source, readFailed, readPending, onBack, onSaved, onRefresh }: Props) {
  const { contract } = client;
  const [minimum, setMinimum] = useState(limitInput(contract.minimumSeconds));
  const [maximum, setMaximum] = useState(limitInput(contract.maximumSeconds));
  const [attempted, setAttempted] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "conflict" | "reloading" | "error">("idle");
  const pending = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const upperLimit = useRef<InputProps.Ref>(null);
  useLayoutEffect(() => {
    const dialog = form.current?.closest("dialog");
    if (source.owner && !readPending && dialog && !dialog.closest("[hidden]") &&
        (dialog === document.activeElement || !dialog.contains(document.activeElement))) upperLimit.current?.focus();
  }, [source, readPending, readFailed]);
  const busy = status === "saving" || status === "reloading";
  const conflict = status === "conflict" || status === "reloading";
  const low = parseLimit(minimum);
  const high = parseLimit(maximum);
  const formatError = "0以上の時間を1秒単位で入力してください。";
  const maximumError = high === undefined ? formatError
    : low != null && high !== null && low > high ? "上限は下限以上にしてください。" : undefined;

  async function save(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (low === undefined || high === undefined || maximumError || pending.current || readPending || readFailed || conflict) return;
    pending.current = true;
    setStatus("saving");
    try {
      await source.saveContract({ ...contract, minimumSeconds: low, maximumSeconds: high }, client.editScope);
      onSaved();
    } catch (error) {
      setStatus(error instanceof VersionConflict ? "conflict" : "error");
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
      <form ref={form} className="work-form" onSubmit={save}>
        {readPending && <p role="status">最新の契約を確認中</p>}
        {readFailed && <Alert type="error" action={<Button formAction="none" disabled={readPending} onClick={onRefresh}>再試行</Button>}>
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
        {status === "error" && <Alert type="error">契約を保存できません。再度保存してください。</Alert>}
        <div><Button variant="primary" formAction="submit" loading={status === "saving"} disabled={readPending || readFailed || conflict}>
          契約を保存
        </Button></div>
      </form>
    </DetailPanel>
  );
}
