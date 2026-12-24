import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import Button from "@cloudscape-design/components/button";

export function DetailPanel({ title, children, onBack }: { title: string; children: ReactNode; onBack: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog className="home-detail" ref={dialog} aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}>
      <div className="home-detail-head">
        <h2 id={titleId}>{title}</h2>
        <Button iconName="angle-left" onClick={onBack}>戻る</Button>
      </div>
      {children}
    </dialog>
  );
}
