import { describe, expect, it } from "vitest";
import { GET, POST } from "./route";

describe("/api/worker-model-sites", () => {
  it("retires platform model-site reads", async () => {
    const response = await GET(new Request("http://localhost/api/worker-model-sites"));

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({ ok: false, code: "legacy_worker_path_retired" });
  });

  it("retires platform model-site creation and keeps credential values out of the platform", async () => {
    const response = await POST(new Request("http://localhost/api/worker-model-sites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "proxy",
        endpoint: "https://codex.example.com/v1",
        apiKey: "configured-key",
        models: [{ name: "gpt-5.6-terra", label: "GPT-5.6 Terra" }],
      }),
    }));

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({ ok: false, code: "legacy_worker_path_retired" });
  });
});
