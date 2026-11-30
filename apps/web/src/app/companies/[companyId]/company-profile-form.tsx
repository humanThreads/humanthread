"use client";

import { useState, useTransition, type FormEvent } from "react";
import {
  updateWorkbenchCompanyProfileAction,
  type WorkbenchSettingsActionState,
} from "../../workbench/actions";
import { SettingsFormActions } from "../../components/settings-form";

const INITIAL_STATE: WorkbenchSettingsActionState = { ok: false };

export function CompanyProfileForm({
  companyId,
  initialDescription,
  initialCertificationLevel,
  action = updateWorkbenchCompanyProfileAction,
}: {
  companyId: string;
  initialDescription: string;
  initialCertificationLevel: string;
  action?: (
    previousState: WorkbenchSettingsActionState,
    formData: FormData,
  ) => Promise<WorkbenchSettingsActionState>;
}) {
  const [savedDescription, setSavedDescription] = useState(initialDescription);
  const [savedCertification, setSavedCertification] = useState(initialCertificationLevel);
  const [description, setDescription] = useState(initialDescription);
  const [certificationLevel, setCertificationLevel] = useState(initialCertificationLevel);
  const [state, setState] = useState(INITIAL_STATE);
  const [pending, startTransition] = useTransition();
  const dirty = description !== savedDescription || certificationLevel !== savedCertification;

  function cancel() {
    setDescription(savedDescription);
    setCertificationLevel(savedCertification);
    setState(INITIAL_STATE);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);

    startTransition(async () => {
      const nextState = await action(state, formData);
      setState(nextState);
      if (nextState.ok) {
        setSavedDescription(description);
        setSavedCertification(certificationLevel);
      }
    });
  }

  return (
    <form onSubmit={submit} className="dashboard-settings-form">
      <input type="hidden" name="companyId" value={companyId} />
      <label className="dashboard-field dashboard-field--wide dashboard-field--block">
        <span>公司简介</span>
        <textarea
          name="description"
          rows={5}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="介绍公司定位、团队协作方式或空间用途"
        />
      </label>
      <label className="dashboard-field">
        <span>认证等级</span>
        <select name="certificationLevel" value={certificationLevel} onChange={(event) => setCertificationLevel(event.target.value)}>
          <option value="none">未认证</option>
          <option value="normal">普通认证</option>
          <option value="vip">会员认证</option>
          <option value="community">社区认证</option>
        </select>
      </label>
      <SettingsFormActions
        dirty={dirty}
        pending={pending}
        onCancel={cancel}
        saveLabel="保存公司资料"
        {...(state.ok ? { successMessage: "公司资料已保存" } : {})}
        {...(state.formError ? { errorMessage: state.formError } : {})}
      />
    </form>
  );
}
