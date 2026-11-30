"use client";

import type { ReactNode } from "react";

export function SettingsSection({
  title,
  description,
  children,
  action,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className="dashboard-settings-section">
      <header>
        <div>
          <h3>{title}</h3>
          {description ? <small>{description}</small> : null}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

export function SettingsFormActions({
  dirty,
  pending,
  onCancel,
  successMessage,
  errorMessage,
  saveLabel = "保存",
  alwaysVisible = false,
}: {
  dirty: boolean;
  pending: boolean;
  onCancel: () => void;
  successMessage?: string;
  errorMessage?: string;
  saveLabel?: string;
  /**
   * The reviewed platform forms always render their save row so the section
   * height does not change after the first edit. Account forms keep the
   * save-on-change behaviour.
   */
  alwaysVisible?: boolean;
}) {
  if (!dirty && !pending && !successMessage && !errorMessage && !alwaysVisible) {
    return null;
  }

  return (
    <div className="dashboard-decision-actions" aria-live="polite">
      {successMessage ? (
        <span className="dashboard-footnote" role="status">{successMessage}</span>
      ) : null}
      {errorMessage ? (
        <span role="alert" className="dashboard-footnote">{errorMessage}</span>
      ) : null}
      {dirty || pending || alwaysVisible ? (
        <>
          {dirty || pending ? <button type="button" className="dashboard-secondary-button" disabled={pending} onClick={onCancel}>取消</button> : null}
          <button type="submit" className="dashboard-primary-button" disabled={pending || !dirty}>{pending ? "保存中" : saveLabel}</button>
        </>
      ) : null}
    </div>
  );
}
