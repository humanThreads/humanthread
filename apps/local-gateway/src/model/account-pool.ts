export type UpstreamAccountStatus = "active" | "cooldown" | "disabled";

export interface UpstreamAccount {
  id: string;
  provider: string;
  models: readonly string[];
  priority: number;
  weight: number;
  maxConcurrency: number;
  inFlight: number;
  status: UpstreamAccountStatus;
  cooldownUntil?: string;
  poolMode?: "balanced" | "conservative" | "lenient" | "observe";
}

export interface AccountSelectionInput {
  model: string;
  now: Date;
  /** 会话粘性账号；同优先级置顶，冷却时保留为最后候选。 */
  stickyAccountId?: string;
  /** 测试注入；默认 Math.random。 */
  random?: () => number;
}

export interface AccountSelectionResult {
  candidates: UpstreamAccount[];
  excluded: Array<{ account: UpstreamAccount; reason: "disabled" | "model_unsupported" | "cooldown" | "concurrency_full" | "zero_weight" }>;
}

const enabled = (account: UpstreamAccount, model: string, now: Date): boolean => {
  if (account.status === "disabled") return false;
  if (!account.models.includes(model)) return false;
  if (account.weight <= 0) return false;
  if (account.inFlight >= account.maxConcurrency) return false;
  if (account.cooldownUntil && Date.parse(account.cooldownUntil) > now.getTime()) return false;
  return true;
};

function weightedShuffle(accounts: UpstreamAccount[], random: () => number): UpstreamAccount[] {
  const remaining = [...accounts];
  const result: UpstreamAccount[] = [];
  while (remaining.length) {
    const total = remaining.reduce((sum, account) => sum + Math.max(0, account.weight), 0);
    let cursor = random() * total;
    let index = remaining.length - 1;
    for (let i = 0; i < remaining.length; i++) {
      cursor -= Math.max(0, remaining[i]!.weight);
      if (cursor < 0) { index = i; break; }
    }
    result.push(remaining.splice(index, 1)[0]!);
  }
  return result;
}

/**
 * 账号池候选顺序：先按优先级降序，再按权重无放回抽样；会话粘性账号在同优先级
 * 内置顶，冷却/并发满时保留为最后候选，避免一个坏账号让请求完全失去粘性。
 * 不依赖任务 ID，调用方只需要模型与可选粘性账号。
 */
export function orderAccountCandidates(accounts: readonly UpstreamAccount[], input: AccountSelectionInput): AccountSelectionResult {
  const now = input.now;
  const random = input.random ?? Math.random;
  const excluded: AccountSelectionResult["excluded"] = [];
  const eligible: UpstreamAccount[] = [];
  for (const account of accounts) {
    if (account.status === "disabled") { excluded.push({ account, reason: "disabled" }); continue; }
    if (!account.models.includes(input.model)) { excluded.push({ account, reason: "model_unsupported" }); continue; }
    if (account.weight <= 0) { excluded.push({ account, reason: "zero_weight" }); continue; }
    if (account.inFlight >= account.maxConcurrency) { excluded.push({ account, reason: "concurrency_full" }); continue; }
    if (account.cooldownUntil && Date.parse(account.cooldownUntil) > now.getTime()) {
      excluded.push({ account, reason: "cooldown" });
      continue;
    }
    eligible.push(account);
  }
  const byPriority = new Map<number, UpstreamAccount[]>();
  for (const account of eligible) {
    const list = byPriority.get(account.priority) ?? [];
    list.push(account);
    byPriority.set(account.priority, list);
  }
  const ordered: UpstreamAccount[] = [];
  for (const priority of [...byPriority.keys()].sort((a, b) => b - a)) {
    const tier = byPriority.get(priority)!;
    const sticky = input.stickyAccountId ? tier.find((account) => account.id === input.stickyAccountId) : undefined;
    const rest = tier.filter((account) => account.id !== sticky?.id);
    ordered.push(...(sticky ? [sticky] : []), ...(tier.length ? weightedShuffle(rest, random) : []));
  }
  const stickyExcluded = input.stickyAccountId
    ? excluded.find((item) => item.account.id === input.stickyAccountId)
    : undefined;
  if (stickyExcluded && stickyExcluded.account.status !== "disabled") {
    // 冷却/并发满的粘性账号不进入正常候选，但保留为最后的故障转移兜底。
    ordered.push(stickyExcluded.account);
  }
  return { candidates: ordered, excluded };
}

export function selectAccount(accounts: readonly UpstreamAccount[], input: AccountSelectionInput): UpstreamAccount | null {
  return orderAccountCandidates(accounts, input).candidates[0] ?? null;
}
