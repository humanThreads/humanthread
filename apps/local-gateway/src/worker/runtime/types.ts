export interface GatewayWorkerSession {
  endpoint: string;
  token: string;
}

export interface WorkerRuntimeStartInput {
  slotId: string;
  taskPath: string;
  projectSlug?: string;
  imageReference?: string;
  imageDigest?: string;
  imageVersionId?: string;
  gatewaySession?: GatewayWorkerSession;
}

export interface WorkerRuntimeBackend {
  start(input: WorkerRuntimeStartInput): Promise<{ runtimeId: string }>;
  restart(input: WorkerRuntimeStartInput): Promise<{ runtimeId: string }>;
  destroy(input: { slotId: string; runtimeId: string | null }): Promise<void>;
}
