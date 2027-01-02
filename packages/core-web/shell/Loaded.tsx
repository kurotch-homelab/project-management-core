import { Component, Suspense, useCallback, useContext, useEffect, useId, useState, type ComponentType, type ReactNode } from "react";
import Alert from "@cloudscape-design/components/alert";
import Button from "@cloudscape-design/components/button";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { Loading } from "../src/states";
import type { PageProps } from "./contract";
import { ShellContext } from "./context";

type Load = () => Promise<{ default: ComponentType<PageProps> | ComponentType }>;

class Boundary extends Component<{ children: ReactNode; onFailure(error: unknown): void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) { this.props.onFailure(error); }
  render() { return this.state.failed ? null : this.props.children; }
}

/** One separately loaded part. A failure stays inside it and can be retried on the spot. */
export function Loaded({ title, load, kind }: { title: string; load: Load; kind: "page" | "panel" | "banner" }) {
  const { track } = useContext(ShellContext);
  const id = useId();
  const setUnsaved = useCallback((dirty: boolean) => track(id, dirty), [track, id]);
  useEffect(() => () => track(id, false), [track, id]);
  // The part stays the one it was opened with. The shell gives each visit a new key.
  const [open] = useState(() => load);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ Part: ComponentType<PageProps> } | "failed" | null>(null);
  // React.lazy would keep the content back for a moment after its fallback, on every visit.
  useEffect(() => {
    let current = true;
    setResult(null);
    // A banner takes no props and ignores the ones it is given.
    Promise.resolve().then(open).then(module => { if (current) setResult({ Part: module.default as ComponentType<PageProps> }); })
      .catch(error => { console.error(error); if (current) setResult("failed"); });
    return () => { current = false; };
  }, [open, attempt]);

  const framed = (content: ReactNode) => kind === "page"
    ? <ContentLayout header={<Header variant="h1">{title}</Header>}>{content}</ContentLayout> : content;
  // The action slot of an alert finds its place only after the first drawing. In the text the button has its final place at once.
  if (result === "failed") return framed(<Alert type="error" header={`${title}を表示できません`}><SpaceBetween size="s">
    <div>再試行しても表示できない場合は、ブラウザーでページを再読み込みしてください。</div>
    <Button onClick={() => setAttempt(attempt + 1)}>再試行</Button>
  </SpaceBetween></Alert>);
  const waiting = kind === "banner" ? null : framed(<Loading>{title}を読み込み中</Loading>);
  return result ? <Boundary key={attempt} onFailure={() => { setUnsaved(false); setResult("failed"); }}>
    <Suspense fallback={waiting}><result.Part setUnsaved={setUnsaved} /></Suspense>
  </Boundary> : waiting;
}
