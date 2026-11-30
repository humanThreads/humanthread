"use client";

import { useState, useTransition, type FormEvent } from "react";
import {
  updateWorkbenchSiteSettingsAction,
  type WorkbenchSettingsActionState,
} from "../../workbench/actions";
import { SettingsFormActions } from "../../components/settings-form";

const INITIAL_STATE: WorkbenchSettingsActionState = { ok: false };

export function SiteSettingsForm({
  initialSiteBaseUrl,
  mcpUrl,
  action = updateWorkbenchSiteSettingsAction,
}: {
  initialSiteBaseUrl: string;
  mcpUrl: string;
  action?: (
    previousState: WorkbenchSettingsActionState,
    formData: FormData,
  ) => Promise<WorkbenchSettingsActionState>;
}) {
  const [savedUrl, setSavedUrl] = useState(initialSiteBaseUrl);
  const [siteBaseUrl, setSiteBaseUrl] = useState(initialSiteBaseUrl);
  const [state, setState] = useState(INITIAL_STATE);
  const [pending, startTransition] = useTransition();
  const dirty = siteBaseUrl.trim() !== savedUrl.trim();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(async () => {
      const nextState = await action(state, formData);
      setState(nextState);
      if (nextState.ok) setSavedUrl(siteBaseUrl.trim());
    });
  }

  return (
    <form onSubmit={submit} className="dashboard-settings-form dashboard-settings-form--narrow">
      <label className="dashboard-field dashboard-field--wide">
        <span>站点域名</span>
        <input
          type="url"
          name="siteBaseUrl"
          required
          value={siteBaseUrl}
          onChange={(event) => setSiteBaseUrl(event.target.value)}
        />
      </label>
      <div className="dashboard-settings-callout">
        <div>MCP 地址：<code>{mcpUrl}</code></div>
        <div>Agent 默认 API Base URL：<code>{savedUrl}</code></div>
      </div>
      <SettingsFormActions
        dirty={dirty}
        pending={pending}
        onCancel={() => {
          setSiteBaseUrl(savedUrl);
          setState(INITIAL_STATE);
        }}
        saveLabel="保存站点配置"
        alwaysVisible
        {...(state.ok ? { successMessage: "站点配置已保存" } : {})}
        {...(state.formError ? { errorMessage: state.formError } : {})}
      />
    </form>
  );
}
