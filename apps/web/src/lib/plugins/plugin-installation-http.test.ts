import { describe, expect, it } from "vitest";

import { pluginCommandFailure } from "./plugin-installation-http";

describe("插件命令错误响应", () => {
  it("500 时应保留可诊断的错误码，而不是泛化成 internal_error", () => {
    const error = Object.assign(new Error("storage backend unavailable"), { code: "storage_backend_unavailable" });
    const response = pluginCommandFailure(error);
    expect(response.status).toBe(500);
    return response.json().then((body: { errorCode?: string }) => {
      // 真实错误码必须外露，否则线上 500 完全无法定位。
      expect(body.errorCode).toBe("storage_backend_unavailable");
    });
  });

  it("500 时消息不泄漏内部路径或凭据", async () => {
    const error = Object.assign(new Error("ENOENT: /app/apps/web/storage/task-attachments/x, key=secret"), {
      code: "storage_backend_unavailable",
    });
    const response = pluginCommandFailure(error);
    const body = await response.json() as { message?: string };
    expect(body.message).not.toContain("/app/apps/web/storage");
    expect(body.message).not.toContain("secret");
    // 但仍要给出人能读懂的提示
    expect(body.message).toBeTruthy();
  });

  it("4xx 保持原有行为与消息", async () => {
    const error = Object.assign(new Error("签名校验失败"), { code: "plugin_signature_invalid" });
    const response = pluginCommandFailure(error);
    expect(response.status).toBe(422);
    const body = await response.json() as { message?: string; errorCode?: string };
    expect(body.errorCode).toBe("plugin_signature_invalid");
    expect(body.message).toBe("签名校验失败");
  });
});
