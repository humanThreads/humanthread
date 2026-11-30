import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";

import { planLocalGatewayOutboxGroupBackfill } from "./local-gateway-outbox-group-backfill-plan.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const adapter = new PrismaMariaDb(databaseUrl);
const prisma = new PrismaClient({ adapter });

try {
  const [outbox, events] = await Promise.all([
    prisma.gatewayPlatformOutbox.findMany({
      where: { eventInboxId: { not: null } },
      select: { id: true, eventInboxId: true, haGroupId: true },
    }),
    prisma.gatewayEventInbox.findMany({
      select: { id: true, haGroupId: true },
    }),
  ]);
  const changes = planLocalGatewayOutboxGroupBackfill(outbox, events);
  for (const change of changes) {
    await prisma.gatewayPlatformOutbox.update({
      where: { id: change.id },
      data: { haGroupId: change.haGroupId },
    });
  }
  console.log(`local_gateway_outbox_group_backfill_complete updated=${changes.length}`);
} finally {
  await prisma.$disconnect();
}
