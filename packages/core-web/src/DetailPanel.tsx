import { useId, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import Button, { type ButtonProps } from "@cloudscape-design/components/button";

export function DetailPanel({ title, children, onBack, backButtonRef }: {
  title: string; children: ReactNode; onBack: () => void; backButtonRef?: Ref<ButtonProps.Ref>;
}) {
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
        <Button ref={backButtonRef} iconName="angle-left" onClick={onBack}>戻る</Button>
      </div>
      {children}
    </dialog>
  );
}
