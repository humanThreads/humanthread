/**
 * U10：任务版本冻结。
 *
 * 任务启动时把 Agent、插件、工作流、Worker 镜像与网关引用固定下来；
 * 任务运行期间升级/滚动只影响新任务，冻结集合不可被替换（重复请求幂等）。
 */
import { createHash } from "node:crypto";

import {
  assertVersionCompatible,
  parseVersionRef,
  versionError,
  VERSION_KINDS,
  type VersionKind,
  type VersionRef,
} from "./types";

export type FrozenVersionSet = {
  readonly taskId: string;
  readonly frozenAt: string;
  /** 冻结集合内容摘要，用于审计与对比，不参与标识列。 */
  readonly digest: string;
  readonly agent?: VersionRef;
  readonly plugin?: VersionRef;
  readonly workflow?: VersionRef;
  readonly "worker-image"?: VersionRef;
  readonly gateway?: VersionRef;
};

export interface VersionResolutionRequest {
  readonly kind: VersionKind;
  readonly selector: string;
}

/** 版本目录端口：由平台版本通道/本地制品目录实现。 */
export interface VersionCatalogPort {
  resolve(request: VersionResolutionRequest): VersionRef | null;
}

export interface TaskVersionStorePort {
  get(taskId: string): FrozenVersionSet | null;
  put(set: FrozenVersionSet): void;
}

export interface FreezeTaskVersionsInput {
  readonly taskId: string;
  readonly requested: Partial<Record<VersionKind, string>>;
}

export interface FreezeVersionDependencies {
  readonly catalog: VersionCatalogPort;
  readonly store?: TaskVersionStorePort | undefined;
  /** 当前网关版本；提供时校验版本兼容范围。 */
  readonly humanThreadVersion?: string | undefined;
  readonly now?: Date | (() => Date) | undefined;
}

const defaultTaskVersionStore = createInMemoryTaskVersionStore();

export function createInMemoryTaskVersionStore(): TaskVersionStorePort {
  const sets = new Map<string, FrozenVersionSet>();
  return {
    get(taskId: string): FrozenVersionSet | null {
      return sets.get(taskId) ?? null;
    },
    put(set: FrozenVersionSet): void {
      sets.set(set.taskId, set);
    },
  };
}

/**
 * 冻结任务版本。同一任务重复冻结同一组版本幂等；请求不同版本时失败关闭，
 * 禁止运行中任务被静默替换版本。
 */
export async function freezeTaskVersions(
  input: FreezeTaskVersionsInput,
  dependencies: FreezeVersionDependencies,
): Promise<FrozenVersionSet> {
  if (typeof input.taskId !== "string" || input.taskId.trim().length === 0) {
    throw versionError("version_task_required", "冻结版本必须提供任务 ID");
  }
  const requestedKinds = Object.keys(input.requested ?? {});
  if (requestedKinds.length === 0) {
    throw versionError("version_request_empty", "冻结版本请求不能为空");
  }
  for (const kind of requestedKinds) {
    if (!(VERSION_KINDS as readonly string[]).includes(kind)) {
      throw versionError("version_kind_invalid", `冻结核请求包含非法版本种类：${kind}`);
    }
  }

  const store = dependencies.store ?? defaultTaskVersionStore;
  const existing = store.get(input.taskId);
  if (existing) return assertIdempotentFreeze(input, existing, dependencies);

  const frozen = {} as Record<string, unknown>;
  for (const kind of requestedKinds) {
    const selector = (input.requested as Record<string, string | undefined>)[kind];
    if (typeof selector !== "string" || selector.trim().length === 0) {
      throw versionError("version_not_available", `${kind} 版本选择器为空`);
    }
    const resolved = dependencies.catalog.resolve({ kind: kind as VersionKind, selector });
    if (!resolved) {
      throw versionError("version_not_available", `${kind} 版本不可用：${selector}`);
    }
    const ref = parseVersionRef(resolved);
    if (dependencies.humanThreadVersion !== undefined) {
      assertVersionCompatible(ref, dependencies.humanThreadVersion, kind);
    }
    frozen[kind] = ref;
  }

  const set: FrozenVersionSet = {
    taskId: input.taskId,
    frozenAt: resolveNow(dependencies.now).toISOString(),
    digest: frozenVersionSetDigest(frozen),
    ...(frozen as Omit<FrozenVersionSet, "taskId" | "frozenAt" | "digest">),
  };
  store.put(set);
  return set;
}

export async function readTaskVersions(
  taskId: string,
  dependencies: Pick<FreezeVersionDependencies, "store">,
): Promise<FrozenVersionSet> {
  const set = (dependencies.store ?? defaultTaskVersionStore).get(taskId);
  if (!set) {
    throw versionError("version_frozen_missing", `任务 ${taskId} 尚未冻结版本`);
  }
  return set;
}

function assertIdempotentFreeze(
  input: FreezeTaskVersionsInput,
  existing: FrozenVersionSet,
  dependencies: FreezeVersionDependencies,
): FrozenVersionSet {
  for (const kind of Object.keys(input.requested)) {
    const selector = (input.requested as Record<string, string | undefined>)[kind];
    if (typeof selector !== "string" || selector.trim().length === 0) {
      throw versionError("version_not_available", `${kind} 版本选择器为空`);
    }
    const resolved = dependencies.catalog.resolve({ kind: kind as VersionKind, selector });
    if (!resolved) {
      throw versionError("version_not_available", `${kind} 版本不可用：${selector}`);
    }
    const ref = parseVersionRef(resolved);
    const frozenRef = (existing as Record<string, unknown>)[kind] as VersionRef | undefined;
    if (frozenRef === undefined || JSON.stringify(frozenRef) !== JSON.stringify(ref)) {
      throw versionError(
        "version_frozen_conflict",
        `任务 ${input.taskId} 已冻结 ${kind} 版本，运行中不允许替换`,
      );
    }
  }
  return existing;
}

function frozenVersionSetDigest(frozen: Record<string, unknown>): string {
  const payload = Object.keys(frozen)
    .sort()
    .map((kind) => [kind, frozen[kind]] as const);
  return `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`;
}

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === "function") return now();
  return now ?? new Date();
}
