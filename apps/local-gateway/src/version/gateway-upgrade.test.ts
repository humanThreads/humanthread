import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { createGatewayUpgradeService } from "./gateway-upgrade";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function bench() {
  const root = await mkdtemp(join(tmpdir(), "gateway-upgrade-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
  let image = `hub.example.com/gateway@sha256:${"a".repeat(64)}`;
  const service = createGatewayUpgradeService({
    database,
    namespace: "ns",
    deployment: "gateway",
    container: "gateway",
    run: async (args) => {
      if (args[0] === "get") return { stdout: image };
      if (args[0] === "set") {
        image = String(args[3]).split("=").slice(1).join("=");
        return { stdout: "" };
      }
      return { stdout: "" };
    },
  });
  return { database, service, image: () => image };
}

describe("gateway self upgrade", () => {
  it("upgrades to an immutable image and records audit", async () => {
    const { database, service, image } = await bench();
    const target = `hub.example.com/gateway@sha256:${"b".repeat(64)}`;
    const record = await service.upgrade({ targetImage: target, actorUserId: "user-1" });
    expect(record.status).toBe("applied");
    expect(image()).toBe(target);
    expect(service.history()).toHaveLength(1);
    database.close();
  });

  it("rejects mutable tags and rolls back to the previous image", async () => {
    const { database, service, image } = await bench();
    await expect(service.upgrade({ targetImage: "hub.example.com/gateway:latest", actorUserId: "u" })).rejects.toMatchObject({
      code: "gateway_image_not_immutable",
    });
    const before = image();
    await service.upgrade({ targetImage: `hub.example.com/gateway@sha256:${"c".repeat(64)}`, actorUserId: "u" });
    await service.rollback({ actorUserId: "u" });
    expect(image()).toBe(before);
    expect(service.history().map((row) => row.action)).toEqual(["rollback", "upgrade"]);
    database.close();
  });
});
