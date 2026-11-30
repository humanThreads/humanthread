import type { WorkerLogRecord } from "./types";

/** 敏感值统一占位符；保留键名与分隔符，便于定位“哪条配置被引用”。 */
export const REDACTED_PLACEHOLDER = "[REDACTED]";
const PRIVATE_KEY_PLACEHOLDER = "[REDACTED PRIVATE KEY]";
const CIRCULAR_PLACEHOLDER = "[CIRCULAR]";
const TRUNCATED_PLACEHOLDER = "[TRUNCATED]";

const MAX_REDACT_DEPTH = 12;
const MAX_REDACT_ITEMS = 200;

/**
 * 敏感键名判定。先按 camelCase/下划线分词，再回退到拼接后的模式匹配；
 * 只覆盖凭证语义，避免把 message、status 等普通字段误伤。
 */
const SENSITIVE_KEY_TOKENS = new Set([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "privatekey",
  "authorization",
  "cookie",
  "sessionid",
  "credential",
  "credentials",
  "dsn",
  "connectionstring",
  "databaseurl",
  "bearer",
  "clientsecret",
  "accesstoken",
  "refreshtoken",
]);

const SENSITIVE_KEY_PATTERN =
  /password|passwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|credential|dsn|connection[_-]?string|database[_-]?url|client[_-]?secret|bearer/u;

function isSensitiveKey(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .toLowerCase();
  if (SENSITIVE_KEY_PATTERN.test(normalized)) return true;
  return normalized
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
    .some((token) => SENSITIVE_KEY_TOKENS.has(token));
}

/* -------------------------------------------------------------------------- */
/* 值模式：API Key / GitHub Token / Bearer / 私钥块 / DSN / 键值赋值              */
/* -------------------------------------------------------------------------- */

const VALUE_PATTERNS: readonly { pattern: RegExp; replace: (match: string, ...groups: string[]) => string }[] = [
  {
    // PEM 私钥块（含 OPENSSH / RSA / EC / PKCS8）
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    replace: () => PRIVATE_KEY_PLACEHOLDER,
  },
  {
    // 常见供应商 Token：sk- / ghp_ / github_pat_ / xox?- / AKIA
    pattern: /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/gu,
    replace: (match) => `${match.slice(0, match.indexOf("_") >= 0 ? match.indexOf("_") + 1 : 3)}${REDACTED_PLACEHOLDER}`,
  },
  {
    // JWT（三段 base64url）
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
    replace: () => REDACTED_PLACEHOLDER,
  },
  {
    // Bearer / Basic 认证头
    pattern: /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gu,
    replace: (_match, scheme) => `${scheme} ${REDACTED_PLACEHOLDER}`,
  },
  {
    // DSN / URL 中的 userinfo 密码：scheme://user:password@host
    pattern: /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^@\s/]+)@/giu,
    replace: (_match, scheme, user) => `${scheme}${user}:${REDACTED_PLACEHOLDER}@`,
  },
  {
    // KEY=value / KEY: value / KEY: 'value' 形式的凭证赋值，保留键名与分隔符
    pattern:
      /([A-Za-z0-9_.-]*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/giu,
    replace: (_match, prefix) => `${prefix}${REDACTED_PLACEHOLDER}`,
  },
];

export interface RedactTextResult {
  text: string;
  redacted: boolean;
}

/** 脱敏单段文本；逐个模式替换并在任一命中时置 redacted。 */
export function redactLogText(text: string): RedactTextResult {
  if (typeof text !== "string" || text.length === 0) return { text: typeof text === "string" ? text : "", redacted: false };
  let next = text;
  let redacted = false;
  for (const rule of VALUE_PATTERNS) {
    next = next.replace(rule.pattern, (...args) => {
      redacted = true;
      const groups = args.slice(1, -2).map((group) => String(group ?? ""));
      return rule.replace(args[0], ...groups);
    });
  }
  return { text: next, redacted };
}

export interface RedactFieldsResult {
  value: unknown;
  redacted: boolean;
}

/** 结构化脱敏：保留对象/数组形状与键名，只替换敏感值。 */
export function redactLogFields(value: unknown): RedactFieldsResult {
  const seen = new WeakSet<object>();
  const walk = (candidate: unknown, depth: number): { value: unknown; redacted: boolean } => {
    if (candidate === null || candidate === undefined) return { value: candidate, redacted: false };
    if (typeof candidate === "string") {
      const result = redactLogText(candidate);
      return { value: result.text, redacted: result.redacted };
    }
    if (typeof candidate !== "object") return { value: candidate, redacted: false };
    if (depth > MAX_REDACT_DEPTH) return { value: TRUNCATED_PLACEHOLDER, redacted: true };
    if (seen.has(candidate)) return { value: CIRCULAR_PLACEHOLDER, redacted: true };
    seen.add(candidate);
    if (Array.isArray(candidate)) {
      const items = candidate.slice(0, MAX_REDACT_ITEMS).map((item) => walk(item, depth + 1));
      let redacted = candidate.length > MAX_REDACT_ITEMS;
      const value = items.map((item) => {
        redacted = redacted || item.redacted;
        return item.value;
      });
      if (redacted && candidate.length > MAX_REDACT_ITEMS) value.push(TRUNCATED_PLACEHOLDER);
      return { value, redacted };
    }
    const record = candidate as Record<string, unknown>;
    const keys = Object.keys(record);
    const output: Record<string, unknown> = {};
    let redacted = keys.length > MAX_REDACT_ITEMS;
    for (const key of keys.slice(0, MAX_REDACT_ITEMS)) {
      if (isSensitiveKey(key)) {
        output[key] = REDACTED_PLACEHOLDER;
        redacted = true;
        continue;
      }
      const child = walk(record[key], depth + 1);
      output[key] = child.value;
      redacted = redacted || child.redacted;
    }
    if (keys.length > MAX_REDACT_ITEMS) output[TRUNCATED_PLACEHOLDER] = true;
    return { value: output, redacted };
  };
  const result = walk(value, 0);
  return { value: result.value, redacted: result.redacted };
}

/**
 * 对整条日志记录做脱敏：message 与 fields 都过滤，命中任一则 redacted=true。
 * 这是写入共享存储与索引前的唯一入口。
 */
export function redactLogRecord(record: WorkerLogRecord): WorkerLogRecord {
  const message = redactLogText(record.message);
  let redacted = message.redacted || record.redacted === true;
  const next: WorkerLogRecord = { ...record, message: message.text };
  if (record.fields !== undefined) {
    const fields = redactLogFields(record.fields);
    redacted = redacted || fields.redacted;
    next.fields = fields.value as Record<string, unknown>;
  }
  if (redacted) next.redacted = true;
  else delete next.redacted;
  return next;
}
