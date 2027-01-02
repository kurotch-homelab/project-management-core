import { useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { ShellContext, useHeldRoom, useSite } from "../shell/context";

/**
 * Something the page still has to read. Its length is unknown, so the shell shows nothing below it until it is gone.
 * `asked` is for a part the owner opened on a page that is already drawn. The rest of the page stays on screen.
 */
export function Loading({ children, asked = false }: { children: ReactNode; asked?: boolean }) {
  useHeldRoom();
  return <div role="status" data-loading={asked ? "asked" : "page"}><StatusIndicator type="loading">{children}</StatusIndicator></div>;
}

/** A message about content that is already on screen. It goes to the lower edge with the other notices, so nothing below it moves.
 * Keep it mounted without children while there is nothing to say: only then is a new message read out. */
export function Notice({ children }: { children: ReactNode }) {
  const { notices } = useContext(ShellContext);
  const message = <div role="status">{children}</div>;
  return notices ? createPortal(message, notices) : message;
}

/** What is missing, followed by what the owner can do about it. */
export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <Box textAlign="center" padding={{ vertical: "l" }}><SpaceBetween size="s">
    <Box variant="strong">{title}</Box>
    {children && <Box color="text-body-secondary">{children}</Box>}
    {action}
  </SpaceBetween></Box>;
}

export function SignedOut({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <EmptyState title="ログインしていません" action={<Box display="inline-block"><SpaceBetween direction="horizontal" size="xs">
    <form method="post" action="/auth/login"><Button formAction="submit" variant="primary">ログイン</Button></form>
    {action}
  </SpaceBetween></Box>}>{children}</EmptyState>;
}

/** Links to the connections page unless it is hidden. */
export function ConnectionsLink({ children = "接続を開く" }: { children?: string }) {
  const href = useSite().href("connections");
  return href && <Button href={href}>{children}</Button>;
}
