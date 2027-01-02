import { useEffect, useRef, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import CopyToClipboard from "@cloudscape-design/components/copy-to-clipboard";
import Link from "@cloudscape-design/components/link";
import Modal from "@cloudscape-design/components/modal";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { noteSession } from "../shell/context";
import { Loading } from "../src/states";
import { remaining, send, type Device } from "./devices";

type Code = { code: string; until: number };
const lifetime = 10 * 60_000;

function copy(label: string, text: string) {
  return <CopyToClipboard variant="icon" textToCopy={text} copyButtonAriaLabel={`${label}をコピー`}
    copySuccessText="コピーしました" copyErrorText="コピーできません。表示を見て入力してください" />;
}

/** Shows one code until a device used it. `check` reads the list again and tells which device that was. */
export function DevicePairing({ device, name, downloadUrl, check, registered, close }: {
  /** The device to connect again, and how the page calls it. */
  device?: Device; name?: string; downloadUrl?: string; check(): Promise<Device | undefined>; registered(device: Device): void; close(): void;
}) {
  const [code, setCode] = useState<Code | null>(null);
  const [failure, setFailure] = useState("");
  const [now, setNow] = useState(Date.now);
  const [attempt, setAttempt] = useState(0);
  const done = useRef({ check, registered });
  done.current = { check, registered };
  const requested = useRef(-1);
  const deviceId = device?.deviceId;

  useEffect(() => {
    // Every request replaces the previous code, so one attempt must ask only once.
    if (requested.current === attempt) return;
    requested.current = attempt;
    setCode(null);
    setFailure("");
    const asked = Date.now();
    void send("/v1/devices/pairings", "POST", deviceId === undefined ? {} : { deviceId }).then(async response => {
      noteSession(response.status);
      if (response.status === 409) { setFailure("この端末は再接続できません。一覧を確認してください。"); return; }
      if (!response.ok) throw new Error();
      const { code }: { code: string } = await response.json();
      setNow(Date.now());
      // The ten minutes began after the request. Counting from there also works when this computer's clock is wrong.
      setCode({ code, until: asked + lifetime });
    }).catch(() => setFailure("コードを発行できません。接続を確認して、もう一度試してください。"));
  }, [attempt, deviceId]);

  const expired = code !== null && now >= code.until;
  const waiting = code !== null && !expired;
  useEffect(() => {
    if (!waiting) return;
    let current = true;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    let reading = false;
    const poll = setInterval(() => {
      if (reading || document.visibilityState !== "visible") return;
      reading = true;
      void done.current.check().then(found => { if (current && found) done.current.registered(found); })
        .catch(() => {}).finally(() => { reading = false; });
    }, 5000);
    return () => { current = false; clearInterval(clock); clearInterval(poll); };
  }, [waiting]);

  const title = device ? `${name}を再接続` : "端末を追加";
  return <Modal visible onDismiss={close} closeAriaLabel="閉じる" header={title}
    footer={<div className="device-actions"><Button onClick={close}>閉じる</Button></div>}>
    <SpaceBetween size="m">
      {!code && !failure && <Loading>登録コードを発行中</Loading>}
      {failure && <Alert type="error" action={<Button onClick={() => setAttempt(attempt + 1)}>もう一度発行</Button>}>{failure}</Alert>}
      {expired && <Alert type="warning" header="コードの期限が切れました"
        action={<Button onClick={() => setAttempt(attempt + 1)}>新しいコードを発行</Button>}>10分以内に登録できませんでした。</Alert>}
      {waiting && <SpaceBetween size="s">
        <ol className="device-steps">
          {device ? <li>再接続する端末でアプリの設定を開きます。</li>
            : <li>追加する端末にアプリを入れて開きます。{downloadUrl
              ? <Link href={downloadUrl} external externalIconAriaLabel="新しいタブで開く">配布ページを開く</Link> : "アプリは配布元から入れてください。"}</li>}
          <li>接続先に次のアドレスを入力します。
            <span className="device-value"><span>{location.origin}</span>{copy("接続先", location.origin)}</span></li>
          <li>次の登録コードを入力します。
            <span className="device-value"><strong className="device-code">{code.code}</strong>{copy("登録コード", code.code)}</span>
            <span className="device-note">残り <span role="timer">{remaining(code.until - now)}</span>。使えるのは1回だけです。</span></li>
        </ol>
        <Loading>端末の登録を待っています</Loading>
        <p className="device-note">{device ? "再接続しても、未送信の記録と受信済みの記録は残ります。" : "登録できると、この画面に自動で表示されます。"}
          新しいコードを発行すると、このコードは使えなくなります。</p>
      </SpaceBetween>}
    </SpaceBetween>
  </Modal>;
}
