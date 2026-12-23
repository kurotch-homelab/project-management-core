import { useEffect, useState } from "react";
import Button from "@cloudscape-design/components/button";
import Header from "@cloudscape-design/components/header";
import StatusIndicator from "@cloudscape-design/components/status-indicator";
import Table from "@cloudscape-design/components/table";

const healthCheckTimeoutMs = 5_000;

const statusLabels = {
  loading: "確認中",
  success: "稼働中",
  error: "取得できません",
} as const;

export function ServiceStatus() {
  const [status, setStatus] = useState<keyof typeof statusLabels>("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      controller.abort();
      setStatus("error");
    }, healthCheckTimeoutMs);

    async function checkHealth() {
      try {
        const response = await fetch("/api/health", {
          cache: "no-store",
          signal: controller.signal,
        });
        const healthy = response.ok && (await response.text()) === "ok";
        if (!controller.signal.aborted) {
          setStatus(healthy ? "success" : "error");
        }
      } catch {
        if (!controller.signal.aborted) setStatus("error");
      } finally {
        window.clearTimeout(timeout);
      }
    }

    void checkHealth();
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [attempt]);

  function retry() {
    setStatus("loading");
    setAttempt((previous) => previous + 1);
  }

  return (
    <Table
      header={
        <Header
          variant="h2"
          actions={<Button onClick={retry} loading={status === "loading"}>再確認</Button>}
        >
          サービスの状態
        </Header>
      }
      ariaLabels={{ tableLabel: "サービスの状態" }}
      items={[{ name: "本体 API", status }]}
      columnDefinitions={[
        { id: "service", header: "サービス", cell: (item) => item.name, isRowHeader: true },
        {
          id: "status",
          header: "状態",
          cell: (item) => (
            <span aria-live="polite">
              <StatusIndicator type={item.status}>{statusLabels[item.status]}</StatusIndicator>
            </span>
          ),
        },
      ]}
    />
  );
}
