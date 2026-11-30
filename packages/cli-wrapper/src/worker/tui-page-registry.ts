import { createWorkerTuiPageBridge, type WorkerTuiPageBridge } from "./tui-page-bridge";
import type { WorkerPageProxyRequest, WorkerPageProxyResponse } from "./live-session-connector";

/**
 * Keeps every active page interaction in one place so a single Relay handler
 * can serve whichever interaction the browser asks for. Each interaction still
 * gets its own isolated bridge and loopback page service.
 */
export function createWorkerTuiPageRegistry(input: { rootDirectory: string }): {
  register(page: { interactionId: string; entryPath: string; assets: readonly string[] }): Promise<{ entryPath: string }>;
  registeredEntry(interactionId: string): string | null;
  acknowledgeCallback(interactionId: string, submissionId: string): void;
  handlePageProxyRequest(request: WorkerPageProxyRequest): Promise<WorkerPageProxyResponse>;
  waitForCallback(interactionId: string): Promise<{ submissionId: string; answers: Record<string, string[]>; body: string; occurredAt: Date }>;
  deliverCallback(interactionId: string, callback: {
    submissionId: string;
    answers: Record<string, string[]>;
    body: string;
    occurredAt: Date;
  }): { accepted: boolean; duplicate: boolean };
  close(): Promise<void>;
} {
  const bridges = new Map<string, WorkerTuiPageBridge>();
  const entries = new Map<string, string>();

  return {
    async register(page) {
      const existing = bridges.get(page.interactionId);
      if (existing) {
        // The platform re-delivers pending registrations on every heartbeat, so
        // an identical re-registration must be idempotent instead of an error.
        return { entryPath: page.entryPath };
      }
      const bridge = createWorkerTuiPageBridge({
        interactionId: page.interactionId,
        rootDirectory: input.rootDirectory,
      });
      try {
        const registered = await bridge.register({ entryPath: page.entryPath, assets: page.assets });
        bridges.set(page.interactionId, bridge);
        entries.set(page.interactionId, registered.entryPath);
        return registered;
      } catch (error) {
        await bridge.close().catch(() => undefined);
        throw error;
      }
    },
    acknowledgeCallback(interactionId, submissionId) { bridges.get(interactionId)?.acknowledgeCallback(submissionId); },
    registeredEntry(interactionId) {
      return bridges.has(interactionId) ? entries.get(interactionId) ?? null : null;
    },
    async handlePageProxyRequest(request) {
      const bridge = bridges.get(request.interactionId);
      if (!bridge) throw Object.assign(new Error("TUI page interaction was not found"), { code: "tui_page_not_found" });
      const response = await bridge.handleProxyRequest(request);
      return {
        status: response.status,
        contentType: response.contentType ?? "application/octet-stream",
        bodyBase64: response.bodyBase64,
        checksum: response.checksum,
      };
    },
    async waitForCallback(interactionId) {
      const bridge = bridges.get(interactionId);
      if (!bridge) throw Object.assign(new Error("TUI page interaction was not found"), { code: "tui_page_not_found" });
      return bridge.waitForCallback();
    },
    deliverCallback(interactionId, callback) {
      const bridge = bridges.get(interactionId);
      if (!bridge) throw Object.assign(new Error("TUI page interaction was not found"), { code: "tui_page_not_found" });
      return bridge.deliverCallback(callback);
    },
    async close() {
      const active = [...bridges.values()];
      bridges.clear();
      entries.clear();
      await Promise.all(active.map((bridge) => bridge.close().catch(() => undefined)));
    },
  };
}
