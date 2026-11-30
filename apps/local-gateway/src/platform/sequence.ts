import type { GatewayDatabase } from "../persistence/sqlite";

const LAST_SEQUENCE_META = "platform.lastSequence";
let reservationQueue = Promise.resolve();

export function reserveGatewaySequence(database: GatewayDatabase): Promise<number> {
  const operation = reservationQueue.then(() => reserveNow(database));
  reservationQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

function reserveNow(database: GatewayDatabase): number {
  return database.transaction(() => {
    const current = Number(database.getMeta(LAST_SEQUENCE_META) ?? "0");
    if (!Number.isSafeInteger(current) || current < 0) {
      throw new Error("gateway_platform_sequence_invalid");
    }
    const sequence = current + 1;
    database.setMeta(LAST_SEQUENCE_META, String(sequence));
    return sequence;
  });
}
