import { createHash } from "node:crypto";

const gatewayIdPattern = /^[a-f0-9]{32}$/u;

export function deriveGatewayPersistenceId(kind: string, opaqueId: string): string {
  const normalizedKind = kind.trim();
  const normalizedOpaqueId = opaqueId.trim();
  if (!normalizedKind || !normalizedOpaqueId) throw new Error("Gateway identifier input is required");
  return createHash("md5")
    .update(`humanthread-gateway-id-v1\0${normalizedKind}\0${normalizedOpaqueId}`, "utf8")
    .digest("hex");
}

export function isGatewayPersistenceId(value: string): boolean {
  return gatewayIdPattern.test(value);
}
