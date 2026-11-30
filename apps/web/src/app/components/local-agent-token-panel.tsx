"use client";

import { useState } from "react";
import { requestAgentToken } from "../../lib/agent/agent-token-client";

interface LocalAgentTokenPanelProps {
  userId: string;
}

export function LocalAgentTokenPanel({ userId }: LocalAgentTokenPanelProps) {
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);
  const [confirming, setConfirming] = useState(false);

  async function handleGenerateToken() {
    setIsPending(true);
    setError(null);
    setCopied(false);

    try {
      const result = await requestAgentToken(userId);
      setToken(result.token);
    } catch (requestError) {
      const message =
        requestError instanceof Error ? requestError.message : "Agent token rotation failed";

      setToken(null);
      setError(message);
    } finally {
      setIsPending(false);
      setConfirming(false);
    }
  }

  async function handleCopyToken() {
    if (!token || !navigator?.clipboard) {
      setError("当前环境不支持剪贴板复制，请手动复制 token。");
      return;
    }

    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      setError(null);
    } catch {
      setError("复制失败，请手动复制 token。");
    }
  }

  function handleCloseToken() {
    setToken(null);
    setCopied(false);
    setError(null);
  }

  return (
    <div className="dashboard-settings-form">
      <div className="dashboard-decision-actions">
        {confirming ? (
          <>
            <button
              type="button"
              onClick={handleGenerateToken}
              disabled={isPending}
              className="dashboard-primary-button"
            >
              {isPending ? "生成中..." : "确认生成新 Token"}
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
            生成新 Token
          </button>
        )}
        {token ? (
          <>
            <button
              type="button"
              onClick={handleCopyToken}
              className="dashboard-secondary-button"
            >
              {copied ? "已复制" : "复制 Token"}
            </button>
            <button
              type="button"
              onClick={handleCloseToken}
              className="dashboard-secondary-button"
            >
              关闭明文
            </button>
          </>
        ) : null}
      </div>

      {token ? (
        <div className="dashboard-settings-secret">
          <small>一次性明文 Token</small>
          <code>{token}</code>
          <small>请立即复制到桌面端的 API Token 字段。关闭此面板后，不再保留本次明文。</small>
        </div>
      ) : null}

      {error ? <p role="alert" className="dashboard-footnote">{error}</p> : null}
    </div>
  );
}
