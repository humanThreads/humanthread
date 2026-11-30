export function planLocalGatewayOutboxGroupBackfill(outbox, events) {
  const eventGroups = new Map(events.map((event) => [String(event.id), String(event.haGroupId)]));
  return outbox.flatMap((entry) => {
    const eventInboxId = entry.eventInboxId ? String(entry.eventInboxId) : null;
    const inferredHaGroupId = eventInboxId ? eventGroups.get(eventInboxId) ?? null : null;
    const currentHaGroupId = typeof entry.haGroupId === "string" ? entry.haGroupId : null;
    if (!inferredHaGroupId || currentHaGroupId === inferredHaGroupId) return [];
    if (currentHaGroupId !== null) {
      throw new Error(`gateway_outbox_group_conflict:${String(entry.id)}`);
    }
    return [{
      id: String(entry.id),
      haGroupId: inferredHaGroupId,
      previousHaGroupId: currentHaGroupId,
    }];
  });
}
