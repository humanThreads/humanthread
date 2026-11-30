import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { reserveGatewaySequence } from "./sequence";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("gateway platform request sequence", () => {
  it("reserves a distinct monotonic sequence for concurrent platform callers", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-sequence-"));
    paths.push(root);
    const database = await openGatewayDatabase({
      path: join(root, "gateway.db"),
      mode: "single",
      dataDir: root,
    });
    database.setMeta("platform.lastSequence", "7");

    const sequences = await Promise.all(
      Array.from({ length: 32 }, async () => reserveGatewaySequence(database)),
    );

    expect([...new Set(sequences)]).toHaveLength(32);
    expect([...sequences].sort((left, right) => left - right)).toEqual(
      Array.from({ length: 32 }, (_, index) => index + 8),
    );
    expect(database.getMeta("platform.lastSequence")).toBe("39");
    database.close();
  });
});
