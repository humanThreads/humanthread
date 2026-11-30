import { createServer, type Server, type Socket } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { RENEW_LEASE_LUA } from "./lease";
import { createRedisClient } from "./redis-client";

const FIXTURE_PASSWORD = "fixture-password-not-a-secret";

interface FakeRedisServer {
  url: string;
  password: string | null;
  commands: string[][];
  close(): Promise<void>;
}

function encodeBulk(value: string): string {
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

async function startFakeRedis(options: { password?: string } = {}): Promise<FakeRedisServer> {
  const values = new Map<string, string>();
  const counters = new Map<string, number>();
  const commands: string[][] = [];
  let password: string | null = null;
  let seenPassword: string | null = null;
  const server: Server = createServer((socket: Socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const parsed = parseCommand(buffer);
        if (!parsed) return;
        buffer = buffer.slice(parsed.consumed);
        handleCommand(socket, parsed.args);
      }
    });
  });

  function replyBulk(socket: Socket, value: string | null): void {
    socket.write(value === null ? "$-1\r\n" : encodeBulk(value));
  }

  function handleCommand(socket: Socket, args: string[]): void {
    commands.push(args);
    const [command, ...rest] = args;
    switch (command?.toUpperCase()) {
      case "AUTH": {
        if (options.password && rest[0] === options.password) {
          password = rest[0] ?? null;
          seenPassword = rest[0] ?? null;
          socket.write("+OK\r\n");
        } else {
          socket.write("-ERR invalid password\r\n");
        }
        return;
      }
      case "SELECT":
        socket.write("+OK\r\n");
        return;
      case "PING":
        socket.write("+PONG\r\n");
        return;
      case "SET": {
        const key = rest[0] ?? "";
        const value = rest[1] ?? "";
        const nx = rest.some((token) => token.toUpperCase() === "NX");
        if (nx && values.has(key)) {
          socket.write("$-1\r\n");
          return;
        }
        values.set(key, value);
        socket.write("+OK\r\n");
        return;
      }
      case "GET":
        replyBulk(socket, values.get(rest[0] ?? "") ?? null);
        return;
      case "INCR": {
        const key = rest[0] ?? "";
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        socket.write(`:${next}\r\n`);
        return;
      }
      case "DEL": {
        const removed = values.delete(rest[0] ?? "") ? 1 : 0;
        socket.write(`:${removed}\r\n`);
        return;
      }
      case "EVAL": {
        const script = rest[0] ?? "";
        const key = rest[2] ?? "";
        const expected = rest[3] ?? "";
        if (script === RENEW_LEASE_LUA) {
          socket.write(values.get(key) === expected ? ":1\r\n" : ":0\r\n");
          return;
        }
        socket.write("-ERR unknown script\r\n");
        return;
      }
      default:
        socket.write(`-ERR unknown command '${command}'\r\n`);
    }
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake redis did not bind");
  return {
    url: `redis://127.0.0.1:${address.port}/0`,
    get password() {
      return seenPassword;
    },
    commands,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parseCommand(buffer: string): { args: string[]; consumed: number } | null {
  if (buffer.length === 0) return null;
  if (!buffer.startsWith("*")) return null;
  const headerEnd = buffer.indexOf("\r\n");
  if (headerEnd === -1) return null;
  const count = Number(buffer.slice(1, headerEnd));
  let offset = headerEnd + 2;
  const args: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const lengthEnd = buffer.indexOf("\r\n", offset);
    if (lengthEnd === -1) return null;
    if (!buffer.startsWith("$", offset)) return null;
    const length = Number(buffer.slice(offset + 1, lengthEnd));
    const start = lengthEnd + 2;
    const end = start + length;
    if (buffer.length < end + 2) return null;
    args.push(buffer.slice(start, end));
    offset = end + 2;
  }
  return { args, consumed: offset };
}

const clients: Array<{ close(): Promise<void> }> = [];
const servers: FakeRedisServer[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("Redis lease client", () => {
  it("speaks RESP for SET NX PX, GET, INCR, EVAL and DEL", async () => {
    const server = await startFakeRedis();
    servers.push(server);
    const client = createRedisClient({ url: server.url });
    clients.push(client);

    await expect(client.ping()).resolves.toBeUndefined();
    await expect(client.set("lease:group-a", "node-a1:token", { nx: true, px: 15_000 })).resolves.toBe("OK");
    await expect(client.set("lease:group-a", "node-a2:token", { nx: true, px: 15_000 })).resolves.toBeNull();
    await expect(client.get("lease:group-a")).resolves.toBe("node-a1:token");
    await expect(client.incr("epoch:group-a")).resolves.toBe(1);
    await expect(client.incr("epoch:group-a")).resolves.toBe(2);
    await expect(client.eval(RENEW_LEASE_LUA, ["lease:group-a"], ["node-a1:token", "15000"])).resolves.toBe(1);
    await expect(client.eval(RENEW_LEASE_LUA, ["lease:group-a"], ["node-a2:token", "15000"])).resolves.toBe(0);
    await expect(client.del("lease:group-a")).resolves.toBe(1);

    expect(server.commands.map(([command]) => command)).toEqual([
      "PING", "SET", "SET", "GET", "INCR", "INCR", "EVAL", "EVAL", "DEL",
    ]);
  });

  it("authenticates when a password is configured", async () => {
    const server = await startFakeRedis({ password: FIXTURE_PASSWORD });
    servers.push(server);
    const client = createRedisClient({ url: server.url, password: FIXTURE_PASSWORD });
    clients.push(client);
    await expect(client.ping()).resolves.toBeUndefined();
    expect(server.password).toBe(FIXTURE_PASSWORD);
  });

  it("maps an unreachable server to gateway_redis_unavailable", async () => {
    const server = await startFakeRedis();
    const url = server.url;
    await server.close();
    const client = createRedisClient({ url, connectTimeoutMs: 500 });
    clients.push(client);
    await expect(client.ping()).rejects.toMatchObject({ code: "gateway_redis_unavailable" });
    await expect(client.set("key", "value", { nx: true, px: 1_000 }))
      .rejects.toMatchObject({ code: "gateway_redis_unavailable" });
  });

  it("maps RESP error replies to gateway_redis_error", async () => {
    const server = await startFakeRedis();
    servers.push(server);
    const client = createRedisClient({ url: server.url });
    clients.push(client);
    await expect(client.eval("return 1", ["key"], [])).rejects.toMatchObject({ code: "gateway_redis_error" });
  });

  it("validates the Redis URL", () => {
    expect(() => createRedisClient({ url: "http://127.0.0.1:6379" }))
      .toThrowError(expect.objectContaining({ code: "gateway_state_invalid" }));
  });
});
