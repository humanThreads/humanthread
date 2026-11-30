/**
 * 最小 RESP2 Redis 客户端（设计文档 §U8）。
 *
 * 网关不引入第三方 Redis 依赖，只实现租约所需的命令面：SET NX PX、GET、INCR、
 * DEL、EVAL、PING。每条命令使用短连接（AUTH/SELECT 预置后流水线发送），
 * 连接失败统一映射为 `gateway_redis_unavailable`，Redis 错误回复映射为
 * `gateway_redis_error`，供租约层失败关闭。
 *
 * 真实企业 Redis（TLS、密码、网络策略）连通性在交付证据中按“待验证”标注。
 */
import { connect, type Socket } from "node:net";

import { gatewayHaError } from "./shared-state";
import type { GatewayRedisClient } from "./lease";

export interface RedisClientInput {
  /** `redis://host:port` 或 `rediss://host:port`（TLS 由内网网关终止时使用 redis://）。 */
  url: string;
  password?: string;
  db?: number;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

interface RedisEndpoint {
  host: string;
  port: number;
  tls: boolean;
}

export function createRedisClient(input: RedisClientInput): GatewayRedisClient {
  const endpoint = parseRedisUrl(input.url);
  const password = typeof input.password === "string" && input.password !== "" ? input.password : null;
  const db = input.db ?? null;
  if (db !== null && (!Number.isSafeInteger(db) || db < 0 || db > 15)) {
    throw gatewayHaError("gateway_state_invalid", "Redis DB 编号必须是 0-15 的整数");
  }
  const connectTimeoutMs = positive(input.connectTimeoutMs ?? 3_000, "Redis 连接超时");
  const commandTimeoutMs = positive(input.commandTimeoutMs ?? 3_000, "Redis 命令超时");

  const send = async (command: readonly string[]): Promise<unknown> => {
    const socket = await openSocket(endpoint, connectTimeoutMs);
    try {
      const reader = new ReplyReader(socket, commandTimeoutMs);
      const payloads: string[] = [];
      if (password !== null) payloads.push(encodeCommand(["AUTH", password]));
      if (db !== null) payloads.push(encodeCommand(["SELECT", String(db)]));
      payloads.push(encodeCommand(command));
      socket.write(payloads.join(""), "utf8");
      let reply: unknown = null;
      for (let index = 0; index < payloads.length; index += 1) {
        reply = await reader.next();
      }
      return reply;
    } finally {
      socket.destroy();
    }
  };

  return {
    async set(key, value, options) {
      const reply = await send(["SET", key, value, "NX", "PX", String(options.px)]);
      return reply === "OK" ? "OK" : null;
    },
    async get(key) {
      const reply = await send(["GET", key]);
      return typeof reply === "string" ? reply : null;
    },
    async incr(key) {
      const reply = await send(["INCR", key]);
      if (typeof reply !== "number") throw gatewayHaError("gateway_redis_error", "Redis INCR 返回非整数");
      return reply;
    },
    async del(key) {
      const reply = await send(["DEL", key]);
      return typeof reply === "number" ? reply : 0;
    },
    async eval(script, keys, args) {
      return send(["EVAL", script, String(keys.length), ...keys, ...args]);
    },
    async ping() {
      await send(["PING"]);
    },
    async close() {
      // 每条命令使用短连接，无需持久连接关闭。
    },
  };
}

function parseRedisUrl(value: string): RedisEndpoint {
  if (typeof value !== "string" || value.trim() === "") {
    throw gatewayHaError("gateway_state_invalid", "Redis URL 不能为空");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw gatewayHaError("gateway_state_invalid", "Redis URL 格式非法");
  }
  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    throw gatewayHaError("gateway_state_invalid", "Redis URL 必须使用 redis:// 或 rediss://");
  }
  const port = parsed.port === "" ? 6379 : Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw gatewayHaError("gateway_state_invalid", "Redis 端口非法");
  }
  return { host: parsed.hostname, port, tls: parsed.protocol === "rediss:" };
}

function positive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) {
    throw gatewayHaError("gateway_state_invalid", `${label}必须是 1-120000 毫秒的整数`);
  }
  return value;
}

function encodeCommand(command: readonly string[]): string {
  return `*${command.length}\r\n${command.map((argument) => {
    const value = String(argument);
    return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  }).join("")}`;
}

function openSocket(endpoint: RedisEndpoint, timeoutMs: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: endpoint.host, port: endpoint.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(gatewayHaError("gateway_redis_unavailable", "Redis 连接超时"));
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      if (endpoint.tls) {
        socket.destroy();
        reject(gatewayHaError("gateway_state_invalid", "当前构建未启用 rediss:// TLS 连接"));
        return;
      }
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(gatewayHaError("gateway_redis_unavailable", `Redis 连接失败：${error.message}`));
    });
  });
}

class ReplyReader {
  private buffer = "";
  private waiters: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  private closed = false;

  constructor(private readonly socket: Socket, private readonly timeoutMs: number) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.flush();
    });
    socket.once("error", () => this.fail(gatewayHaError("gateway_redis_unavailable", "Redis 连接中断")));
    socket.once("close", () => this.fail(gatewayHaError("gateway_redis_unavailable", "Redis 连接已关闭")));
  }

  next(): Promise<unknown> {
    const parsed = parseReply(this.buffer);
    if (parsed) {
      this.buffer = this.buffer.slice(parsed.consumed);
      return parsed.error
        ? Promise.reject(gatewayHaError("gateway_redis_error", parsed.error))
        : Promise.resolve(parsed.value);
    }
    if (this.closed) {
      return Promise.reject(gatewayHaError("gateway_redis_unavailable", "Redis 连接已关闭"));
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(gatewayHaError("gateway_redis_unavailable", "Redis 命令超时"));
      }, this.timeoutMs);
      timer.unref?.();
      this.waiters.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  private flush(): void {
    while (this.waiters.length > 0) {
      const parsed = parseReply(this.buffer);
      if (!parsed) return;
      this.buffer = this.buffer.slice(parsed.consumed);
      const waiter = this.waiters.shift()!;
      if (parsed.error) waiter.reject(gatewayHaError("gateway_redis_error", parsed.error));
      else waiter.resolve(parsed.value);
    }
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(error);
    }
  }
}

function parseReply(buffer: string): { value?: unknown; error?: string; consumed: number } | null {
  if (buffer.length === 0) return null;
  const type = buffer[0];
  const lineEnd = buffer.indexOf("\r\n");
  if (lineEnd === -1) return null;
  const line = buffer.slice(1, lineEnd);
  const consumedLine = lineEnd + 2;
  switch (type) {
    case "+":
      return { value: line, consumed: consumedLine };
    case "-":
      return { error: line, consumed: consumedLine };
    case ":":
      return { value: Number(line), consumed: consumedLine };
    case "$": {
      const length = Number(line);
      if (!Number.isSafeInteger(length)) return { error: "非法 bulk 长度", consumed: consumedLine };
      if (length === -1) return { value: null, consumed: consumedLine };
      const end = consumedLine + length;
      if (buffer.length < end + 2) return null;
      return { value: buffer.slice(consumedLine, end), consumed: end + 2 };
    }
    case "*": {
      const count = Number(line);
      if (!Number.isSafeInteger(count)) return { error: "非法数组长度", consumed: consumedLine };
      if (count === -1) return { value: null, consumed: consumedLine };
      const values: unknown[] = [];
      let offset = consumedLine;
      for (let index = 0; index < count; index += 1) {
        const nested = parseReply(buffer.slice(offset));
        if (!nested) return null;
        if (nested.error) return nested;
        values.push(nested.value);
        offset += nested.consumed;
      }
      return { value: values, consumed: offset };
    }
    default:
      return { error: "未知 RESP 回复类型", consumed: consumedLine };
  }
}
