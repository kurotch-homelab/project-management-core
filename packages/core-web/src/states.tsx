import type { ReactNode } from "react";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import SpaceBetween from "@cloudscape-design/components/space-between";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import { useSite } from "../shell/context";

export function Loading({ children }: { children: ReactNode }) {
  return <div role="status"><StatusIndicator type="loading">{children}</StatusIndicator></div>;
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
