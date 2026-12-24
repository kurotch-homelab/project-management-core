import { useRef, useState, type FormEvent } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import FormField from "@cloudscape-design/components/form-field";
import Input from "@cloudscape-design/components/input";
import { DetailPanel } from "../src/DetailPanel";
import { VersionConflict, type ClientWork, type WorkSource } from "./contracts";
import { limitInput, parseLimit } from "./limit";

interface Props {
  client: ClientWork;
  source: WorkSource;
  onBack(): void;
  onSaved(): void;
  onReload(): void;
}

export function ContractEditor({ client, source, onBack, onSaved, onReload }: Props) {
  const { contract } = client;
  const [minimum, setMinimum] = useState(limitInput(contract.minimumSeconds));
  const [maximum, setMaximum] = useState(limitInput(contract.maximumSeconds));
  const [attempted, setAttempted] = useState(false);
  const [status, setStatus] = useState<"idle" | "saving" | "conflict" | "error">("idle");
  const pending = useRef(false);
  const low = parseLimit(minimum);
  const high = parseLimit(maximum);
  const formatError = "0以上の時間を1秒単位で入力してください。";
  const maximumError = high === undefined ? formatError
    : low != null && high !== null && low > high ? "上限は下限以上にしてください。" : undefined;

  async function save(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (low === undefined || high === undefined || maximumError || pending.current || status === "conflict") return;
    pending.current = true;
    setStatus("saving");
    try {
      await source.saveContract({ ...contract, minimumSeconds: low, maximumSeconds: high });
      onSaved();
    } catch (error) {
      setStatus(error instanceof VersionConflict ? "conflict" : "error");
    } finally {
      pending.current = false;
    }
  }

  return (
    <DetailPanel title={`${client.clientName} · ${contract.month} の契約編集`}
      onBack={() => { if (!pending.current) onBack(); }}>
      <form className="work-form" onSubmit={save}>
        <p>単位は時間です。小数または「時:分:秒」で入力できます。空欄は制限なし、0は0時間です。</p>
        <FormField label="下限（時間）" errorText={attempted && low === undefined ? formatError : undefined}>
          <Input value={minimum} disabled={status === "saving"} onChange={({ detail }) => setMinimum(detail.value)} />
        </FormField>
        <FormField label="上限（時間）" errorText={attempted ? maximumError : undefined}>
          <Input value={maximum} disabled={status === "saving"} onChange={({ detail }) => setMaximum(detail.value)} />
        </FormField>
        {status === "conflict" && <Alert type="warning" header="契約の版が競合しました">
          別の編集が先に保存されました。入力を破棄して最新の契約を確認してください。
          <div><Button onClick={onReload}>最新版を読み直す</Button></div>
        </Alert>}
        {status === "error" && <Alert type="error">契約を保存できません。再度保存してください。</Alert>}
        <div><Button variant="primary" formAction="submit" loading={status === "saving"} disabled={status === "conflict"}>
          契約を保存
        </Button></div>
      </form>
    </DetailPanel>
  );
}
