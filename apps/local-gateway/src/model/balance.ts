import { z } from "zod";

const trustedBalanceSchema = z.object({
  remainingMicroUsd: z.number().int().nonnegative(),
  measuredAt: z.iso.datetime({ offset: true }),
}).strict();

export interface ChannelBalanceReader {
  channelId: string;
  read(): Promise<unknown>;
}

export type ChannelBalance =
  | { state: "known"; channelId: string; remainingMicroUsd: number; measuredAt: string }
  | { state: "unknown"; channelId: string };

export async function readChannelBalance(input: ChannelBalanceReader): Promise<ChannelBalance> {
  try {
    const result = trustedBalanceSchema.safeParse(await input.read());
    if (!result.success) return { state: "unknown", channelId: input.channelId };
    return { state: "known", channelId: input.channelId, ...result.data };
  } catch {
    return { state: "unknown", channelId: input.channelId };
  }
}
