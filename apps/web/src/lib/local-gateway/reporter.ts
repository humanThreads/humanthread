export interface GatewayReportBatchResult {
  accepted: number;
  duplicates: number;
  rejected: Array<{ index: number; code: string }>;
}

export async function reportGatewayBatch<T extends { id: string }>(input: {
  events: readonly T[];
  apply: (event: T) => Promise<
    | { applied: true; duplicate: false }
    | { applied: false; duplicate: true }
    | { applied: false; duplicate: false; code: string }
  >;
}): Promise<GatewayReportBatchResult> {
  let accepted = 0;
  let duplicates = 0;
  const rejected: GatewayReportBatchResult["rejected"] = [];
  for (const [index, event] of input.events.entries()) {
    const result = await input.apply(event);
    if (result.applied) accepted += 1;
    else if (result.duplicate) duplicates += 1;
    else rejected.push({ index, code: result.code });
  }
  return { accepted, duplicates, rejected };
}
