"use client";

import { useState } from "react";
import { requestAgentBindingCode } from "../../lib/agent/agent-binding-code-client";

interface LocalAgentBindingCodePanelProps {
  userId: string;
}

export function LocalAgentBindingCodePanel({
  userId,
}: LocalAgentBindingCodePanelProps) {
  const [code, setCode] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);
  const [confirming, setConfirming] = useState(false);

  async function handleGenerateCode() {
    setIsPending(true);
    setCopied(false);
    setError(null);

    try {
      const result = await requestAgentBindingCode(userId);
      setCode(result.code);
      setExpiresAt(result.expiresAt);
    } catch (requestError) {
      const message =
        requestError instanceof Error
          ? requestError.message
          : "Agent binding code failed";

      setCode(null);
      setExpiresAt(null);
      setError(message);
    } finally {
      setIsPending(false);
      setConfirming(false);
    }
  }

  async function handleCopyCode() {
    if (!code || !navigator?.clipboard) {
      setError("当前环境不支持剪贴板复制，请手动复制绑定码。");
      return;
    }

    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setError(null);
    } catch {
      setError("复制失败，请手动复制绑定码。");
    }
  }

  return (
    <div className="dashboard-settings-form">
      <div className="dashboard-decision-actions">
        {confirming ? (
          <>
            <button
              type="button"
              onClick={handleGenerateCode}
              disabled={isPending}
              className="dashboard-primary-button"
            >
              {isPending ? "生成中..." : "确认生成绑定码"}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="dashboard-secondary-button"
            >
              取消
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="dashboard-primary-button"
          >
            生成绑定码
          </button>
        )}
        {code ? (
          <button
            type="button"
            onClick={handleCopyCode}
            className="dashboard-secondary-button"
          >
            {copied ? "已复制" : "复制绑定码"}
          </button>
        ) : null}
      </div>
      {code ? (
        <div className="dashboard-settings-secret">
          <code>{code}</code>
          <small>过期时间：{expiresAt ?? "未记录"}</small>
        </div>
      ) : null}
      {error ? <p role="alert" className="dashboard-footnote">{error}</p> : null}
    </div>
  );
}
