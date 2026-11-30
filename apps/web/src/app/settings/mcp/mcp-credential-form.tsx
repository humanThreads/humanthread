"use client";

import { useActionState } from "react";
import {
  issueWorkbenchMcpCredentialAction,
  type IssueWorkbenchMcpCredentialState,
} from "../../workbench/actions";

const INITIAL_STATE: IssueWorkbenchMcpCredentialState = {
  ok: false,
};

export function McpCredentialForm() {
  const [state, action, isPending] = useActionState(
    issueWorkbenchMcpCredentialAction,
    INITIAL_STATE,
  );

  return (
    <form action={action} className="dashboard-settings-form dashboard-settings-form--narrow">
      <label className="dashboard-field dashboard-field--wide">
        <span>凭据名称</span>
        <input
          name="name"
          placeholder="Codex"
        />
      </label>
      <div className="dashboard-decision-actions">
        <button type="submit" className="dashboard-primary-button" disabled={isPending}>
          {isPending ? "生成中" : "生成凭据"}
        </button>
      </div>
      {state.ok && state.token ? (
        <div className="dashboard-settings-secret">
          <code>{state.token}</code>
          <small>Token 只显示一次</small>
        </div>
      ) : null}
      {!state.ok && state.error ? (
        <p role="alert" className="dashboard-footnote">{state.error}</p>
      ) : null}
    </form>
  );
}
