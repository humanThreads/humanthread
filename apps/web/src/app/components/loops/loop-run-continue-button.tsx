"use client";

import { Play } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";

import { WorkbenchButton } from "../workbench-ui";

export function LoopRunContinueButton({
  loopRunId,
  className,
}: {
  loopRunId: string;
  className?: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const continueFailedRun = useCallback(async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/loop-runs/${encodeURIComponent(loopRunId)}/commands`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ command: "continue", commandId: createUiCommandId() }),
      });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? "从失败节点继续失败");
      router.refresh();
    } catch (continueError) {
      setError(continueError instanceof Error ? continueError.message : "从失败节点继续失败");
    } finally {
      setPending(false);
    }
  }, [loopRunId, pending, router]);

  return (
    <span className={className}>
      <WorkbenchButton
        disabled={pending}
        onClick={() => void continueFailedRun()}
        size="small"
        type="button"
        variant="primary"
      >
        <Play aria-hidden="true" className="h-3.5 w-3.5" />
        {pending ? "正在继续" : "从失败节点继续"}
      </WorkbenchButton>
      {error ? <small className="ml-2 text-xs text-[#cf222e]" role="alert">{error}</small> : null}
    </span>
  );
}

function createUiCommandId() {
  const suffix = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `ui-${suffix}`;
}
