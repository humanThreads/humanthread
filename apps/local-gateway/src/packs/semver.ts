/**
 * 包契约需要的最小 SemVer 实现（无第三方依赖）。
 *
 * 支持设计文档 §6.3/§8.1 使用的 range 形式：
 * `>=1.8.0 <2.0`、`^1.8.0`、`~1.8.0`、`1.8.x`、`*`、`>=1.8.0 - <2.0.0`（连字符）
 * 以及 `||` 备选集合。基础镜像兼容判定必须是纯函数，便于网关离线运行。
 */
export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const PARTIAL_PATTERN = /^(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

type ComparatorOperator = ">=" | ">" | "<=" | "<" | "=";

interface Comparator {
  readonly operator: ComparatorOperator;
  readonly version: SemVer;
}

interface PartialVersion {
  readonly major: number;
  readonly minor: number | null;
  readonly patch: number | null;
  readonly prerelease: readonly (string | number)[];
  readonly wildcardMajor: boolean;
}

export function parseSemVer(input: unknown): SemVer | null {
  if (typeof input !== "string") return null;
  const match = SEMVER_PATTERN.exec(input);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: parsePrerelease(match[4]),
  };
}

export function compareSemVer(left: SemVer, right: SemVer): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;
  const length = Math.max(leftPre.length, rightPre.length);
  for (let index = 0; index < length; index += 1) {
    const leftId = leftPre[index];
    const rightId = rightPre[index];
    if (leftId === undefined && rightId === undefined) return 0;
    if (leftId === undefined) return -1;
    if (rightId === undefined) return 1;
    const numericLeft = typeof leftId === "number";
    const numericRight = typeof rightId === "number";
    if (numericLeft && numericRight && leftId !== rightId) return leftId - rightId;
    if (numericLeft && !numericRight) return -1;
    if (!numericLeft && numericRight) return 1;
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
  }
  return 0;
}

export function isSemVerRange(range: unknown): boolean {
  return typeof range === "string" && parseRange(range) !== null;
}

/** 基础镜像版本是否落在包声明的兼容范围内；无法解析一律视为不兼容（fail closed）。 */
export function isBaseImageCompatible(baseImageDigestVersion: string, range: string): boolean {
  return satisfiesRange(baseImageDigestVersion, range);
}

export function satisfiesRange(version: string | SemVer, range: string): boolean {
  const target = typeof version === "string" ? parseSemVer(version) : version;
  if (target === null) return false;
  const alternatives = parseRange(range);
  if (alternatives === null) return false;
  for (const comparators of alternatives) {
    if (!comparators.every((comparator) => matchesComparator(target, comparator))) continue;
    if (target.prerelease.length > 0) {
      const prereleaseAllowed = comparators.some((comparator) => {
        const candidate = comparator.version;
        return candidate.prerelease.length > 0
          && candidate.major === target.major
          && candidate.minor === target.minor
          && candidate.patch === target.patch;
      });
      if (!prereleaseAllowed) continue;
    }
    return true;
  }
  return false;
}

function matchesComparator(target: SemVer, comparator: Comparator): boolean {
  const order = compareSemVer(target, comparator.version);
  switch (comparator.operator) {
    case ">=":
      return order >= 0;
    case ">":
      return order > 0;
    case "<=":
      return order <= 0;
    case "<":
      return order < 0;
    case "=":
      return order === 0;
  }
}

function parseRange(range: string): readonly (readonly Comparator[])[] | null {
  const trimmed = range.trim();
  if (trimmed.length === 0) return null;
  const alternatives: Comparator[][] = [];
  for (const alternative of trimmed.split("||")) {
    const text = alternative.trim();
    if (text.length === 0) return null;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/u.exec(text);
    if (hyphen) {
      const lower = hyphen[1] ?? "";
      const upper = hyphen[2] ?? "";
      const expanded = expandHyphenRange(lower, upper);
      if (expanded === null) return null;
      alternatives.push(expanded);
      continue;
    }
    const tokens = text.split(/[\s,]+/u).filter((token) => token.length > 0);
    if (tokens.length === 0) return null;
    const comparators: Comparator[] = [];
    for (const token of tokens) {
      const expanded = expandToken(token);
      if (expanded === null) return null;
      comparators.push(...expanded);
    }
    alternatives.push(comparators);
  }
  return alternatives;
}

function expandToken(token: string): Comparator[] | null {
  if (token === "*" || token === "x" || token === "X") return [];
  if (token.startsWith("^")) {
    return expandCaret(token.slice(1));
  }
  if (token.startsWith("~")) {
    return expandTilde(token.slice(1));
  }
  const operatorMatch = /^(>=|<=|>|<|=)?(.+)$/u.exec(token);
  if (!operatorMatch) return null;
  const operator = operatorMatch[1] as ComparatorOperator | undefined;
  const versionText = operatorMatch[2] ?? "";
  const partial = parsePartial(versionText);
  if (partial === null) return null;
  if (partial.wildcardMajor) return [];
  if (operator === undefined || operator === "=") {
    if (partial.patch === null) return expandXRange(partial);
    return [{ operator: "=", version: toSemVer(partial) }];
  }
  return expandOperatorRange(operator, partial);
}

function expandXRange(partial: PartialVersion): Comparator[] {
  const lower: SemVer = { major: partial.major, minor: partial.minor ?? 0, patch: 0, prerelease: partial.prerelease };
  if (partial.minor === null) {
    return [
      { operator: ">=", version: lower },
      { operator: "<", version: { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] } },
    ];
  }
  return [
    { operator: ">=", version: lower },
    { operator: "<", version: { major: partial.major, minor: partial.minor + 1, patch: 0, prerelease: [] } },
  ];
}

function expandOperatorRange(operator: ComparatorOperator, partial: PartialVersion): Comparator[] {
  const lower: SemVer = { major: partial.major, minor: partial.minor ?? 0, patch: partial.patch ?? 0, prerelease: partial.prerelease };
  if (partial.minor === null || partial.patch === null) {
    switch (operator) {
      case ">=":
        return [{ operator: ">=", version: lower }];
      case ">":
        return [{
          operator: ">=",
          version: partial.minor === null
            ? { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] }
            : { major: partial.major, minor: partial.minor + 1, patch: 0, prerelease: [] },
        }];
      case "<":
        return [{ operator: "<", version: lower }];
      case "<=":
        return [{
          operator: "<",
          version: partial.minor === null
            ? { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] }
            : { major: partial.major, minor: partial.minor + 1, patch: 0, prerelease: [] },
        }];
      case "=":
        return expandXRange(partial);
    }
  }
  return [{ operator, version: lower }];
}

function expandCaret(versionText: string): Comparator[] | null {
  const partial = parsePartial(versionText);
  if (partial === null || partial.wildcardMajor) return null;
  const lower = toSemVer(partial);
  const minor = partial.minor ?? 0;
  const patch = partial.patch;
  if (partial.major > 0 || partial.minor === null) {
    return [
      { operator: ">=", version: lower },
      { operator: "<", version: { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] } },
    ];
  }
  if (minor > 0 || patch === null) {
    if (minor === 0 && patch === null) {
      return [
        { operator: ">=", version: lower },
        { operator: "<", version: { major: 0, minor: 1, patch: 0, prerelease: [] } },
      ];
    }
    return [
      { operator: ">=", version: lower },
      { operator: "<", version: { major: 0, minor: minor + 1, patch: 0, prerelease: [] } },
    ];
  }
  return [
    { operator: ">=", version: lower },
    { operator: "<", version: { major: 0, minor: 0, patch: patch + 1, prerelease: [] } },
  ];
}

function expandTilde(versionText: string): Comparator[] | null {
  const partial = parsePartial(versionText);
  if (partial === null || partial.wildcardMajor) return null;
  const lower = toSemVer(partial);
  if (partial.minor === null) {
    return [
      { operator: ">=", version: lower },
      { operator: "<", version: { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] } },
    ];
  }
  return [
    { operator: ">=", version: lower },
    { operator: "<", version: { major: partial.major, minor: partial.minor + 1, patch: 0, prerelease: [] } },
  ];
}

function expandHyphenRange(lowerText: string, upperText: string): Comparator[] | null {
  const lower = parsePartial(lowerText);
  const upper = parsePartial(upperText);
  if (lower === null || upper === null || lower.wildcardMajor || upper.wildcardMajor) return null;
  const comparators: Comparator[] = [{ operator: ">=", version: toSemVer(lower) }];
  if (upper.patch !== null) {
    comparators.push({ operator: "<=", version: toSemVer(upper) });
  } else if (upper.minor !== null) {
    comparators.push({ operator: "<", version: { major: upper.major, minor: upper.minor + 1, patch: 0, prerelease: [] } });
  } else {
    comparators.push({ operator: "<", version: { major: upper.major + 1, minor: 0, patch: 0, prerelease: [] } });
  }
  return comparators;
}

function parsePartial(input: string): PartialVersion | null {
  const match = PARTIAL_PATTERN.exec(input.trim());
  if (!match) return null;
  const majorText = match[1] ?? "";
  if (majorText === "*" || majorText === "x" || majorText === "X") {
    return { major: 0, minor: null, patch: null, prerelease: [], wildcardMajor: true };
  }
  const minorText = match[2];
  const patchText = match[3];
  const minor = minorText === undefined || isWildcard(minorText) ? null : Number(minorText);
  const patch = patchText === undefined || isWildcard(patchText) ? null : Number(patchText);
  if (minor === null && patch !== null) return null;
  return {
    major: Number(majorText),
    minor,
    patch,
    prerelease: parsePrerelease(match[4]),
    wildcardMajor: false,
  };
}

function toSemVer(partial: PartialVersion): SemVer {
  return {
    major: partial.major,
    minor: partial.minor ?? 0,
    patch: partial.patch ?? 0,
    prerelease: partial.prerelease,
  };
}

function isWildcard(value: string): boolean {
  return value === "*" || value === "x" || value === "X";
}

function parsePrerelease(value: string | undefined): readonly (string | number)[] {
  if (value === undefined) return [];
  return value.split(".").map((identifier) => (/^\d+$/u.test(identifier) ? Number(identifier) : identifier));
}
