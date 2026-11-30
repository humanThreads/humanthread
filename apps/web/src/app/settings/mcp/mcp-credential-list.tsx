"use client";

import type { WorkbenchMcpCredentialSettings } from "../../../lib/workbench/workbench-settings";
import { KeyRound } from "lucide-react";
import {
  revokeWorkbenchMcpCredentialAction,
  type WorkbenchSettingsActionState,
} from "../../workbench/actions";
import { DangerConfirmDialog } from "../../components/settings-dialog";
import { formatWorkbenchDateTime } from "../../components/workbench-sections";

export function McpCredentialList({
  credentials,
  revokeAction = revokeWorkbenchMcpCredentialAction,
}: {
  credentials: WorkbenchMcpCredentialSettings[];
  revokeAction?: (credentialId: string) => Promise<WorkbenchSettingsActionState>;
}) {
  if (credentials.length === 0) {
    return (
      <div className="dashboard-task-empty">
        暂无 MCP 凭据。
      </div>
    );
  }

  return (
    <div className="dashboard-settings-list">
      {credentials.map((credential) => {
        const active = credential.status === "active" && !credential.revokedAt;

        return (
          <div key={credential.id} className="dashboard-settings-row">
            <span className="dashboard-settings-row__icon"><KeyRound size={16} aria-hidden="true" /></span>
            <span className="dashboard-settings-row__body">
              <strong>{credential.name}</strong>
              <small>
                创建于 {formatWorkbenchDateTime(credential.createdAt)} · 最近使用 {formatWorkbenchDateTime(credential.lastUsedAt)}
              </small>
            </span>
            <span className="dashboard-settings-row__actions">
            <span className={`dashboard-status ${active ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>{active ? "有效" : "已撤销"}</span>
            {active ? (
              <DangerConfirmDialog
                triggerLabel={`撤销 ${credential.name}`}
                title={`撤销 ${credential.name}`}
                description={`撤销后 ${credential.name} 将无法继续访问 HumanThread，已发出的 token 会立即失效。`}
                actionLabel="确认撤销"
                triggerAppearance="dashboard-secondary-button dashboard-secondary-button--danger"
                onConfirm={async () => {
                  const result = await revokeAction(credential.id);
                  if (!result.ok) {
                    throw new Error(result.formError ?? "MCP 凭据撤销失败");
                  }
                }}
              />
            ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}
