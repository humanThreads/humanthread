"use client";

import { useId, useState } from "react";
import { WorkbenchButton } from "../../components/workbench-ui";

export function AccountAvatarUploadDialog({
  action = "/api/workbench/avatar",
  accept,
  maxBytes,
}: {
  action?: string;
  accept: string;
  maxBytes: number;
}) {
  const [open, setOpen] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const inputId = useId();

  function closeDialog() {
    setOpen(false);
    setFileName(null);
  }

  return (
    <>
      <div className="dashboard-decision-actions">
        <button type="button" className="dashboard-primary-button" onClick={() => setOpen(true)}>
          上传头像
        </button>
      </div>

      <p className="dashboard-footnote">
        上传完成后会立即更新工作台头像，支持 PNG / JPG / WEBP / GIF，文件大小不超过{" "}
        {Math.round(maxBytes / 1024 / 1024)} MB。
      </p>

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        hidden={!open}
        className="fixed inset-0 z-50"
      >
        <button
          type="button"
          aria-label="关闭上传弹窗"
          onClick={closeDialog}
          className="absolute inset-0 cursor-default bg-[#17233a]/60"
        />
        <div className="relative mx-auto mt-24 w-[min(92vw,560px)] rounded-2xl border border-[#ccd5e1] bg-white shadow-[0_24px_60px_rgba(31,35,40,0.24)]">
          <div className="flex items-start justify-between gap-4 border-b border-[#dde4ee] px-5 py-4">
            <div>
              <h3 id={titleId} className="text-base font-semibold text-[#17233a]">
                上传头像
              </h3>
              <p id={descriptionId} className="mt-1 text-sm leading-6 text-[#5d6b83]">
                选择图片后提交，系统会保存到本地静态目录并立即刷新头像。
              </p>
            </div>
            <button
              type="button"
              onClick={closeDialog}
              className="grid h-8 w-8 place-items-center rounded-full text-[#5d6b83] transition hover:bg-[#f2f5fa] hover:text-[#17233a]"
              aria-label="关闭"
            >
              ×
            </button>
          </div>

          <form
            action={action}
            method="post"
            encType="multipart/form-data"
            className="grid gap-4 px-5 py-5"
          >
            <input
              id={inputId}
              type="file"
              name="avatar"
              accept={accept}
              className="sr-only"
              onChange={(event) => {
                setFileName(event.currentTarget.files?.[0]?.name ?? null);
              }}
            />
            <label
              htmlFor={inputId}
              className="grid cursor-pointer gap-3 rounded-2xl border border-dashed border-[#ccd5e1] bg-[#f2f5fa] px-5 py-6 transition hover:border-[#0969da] hover:bg-[#f0f7ff]"
            >
              <span className="text-sm font-semibold text-[#17233a]">
                {fileName ? "已选择文件" : "选择头像文件"}
              </span>
              <span className="text-xs leading-5 text-[#5d6b83]">
                {fileName
                  ? fileName
                  : "点击选择本地图片文件，上传后会同步到侧边栏和工作台页面。"}
              </span>
            </label>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <WorkbenchButton type="button" variant="ghost" onClick={closeDialog}>
                取消
              </WorkbenchButton>
              <WorkbenchButton type="submit" variant="primary">
                开始上传
              </WorkbenchButton>
            </div>
          </form>
        </div>
      </div>
    </>
  );
}
