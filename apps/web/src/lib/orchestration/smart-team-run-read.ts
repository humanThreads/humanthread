import { markdownLanguage } from "@codemirror/lang-markdown";
import { assertCanReadTask, prisma, smartTeamIdentityDigest, TaskAccessError } from "@humanthread/db";
import type { SmartTeamRun, SmartTeamRunInspection, SmartTeamRunLivePolicy } from "@humanthread/orchestration-core";
import { readSmartTeamDispatchReceipt } from "./smart-team-dispatch";

/** Display-only projection of the authenticated dispatch's Markdown. This is never gate authorization. */
export function readSmartTeamAcceptanceCriteria(markdown: string | null | undefined): string[] {
  if (typeof markdown !== "string" || !markdown.trim() || markdown.length > 64 * 1024) return [];
  const source = markdown.replace(/\r\n?/g, "\n");
  const required = ["## 目标", "## 范围", "## 验收标准"];
  const tree = markdownLanguage.parser.parse(source).topNode;
  const headings: Array<{ title: string; node: typeof tree.firstChild }> = [];
  for (let node = tree.firstChild; node; node = node.nextSibling) {
    if (node.name === "ATXHeading2") {
      const lineStart = source.lastIndexOf("\n", node.from - 1) + 1;
      if (source.slice(lineStart, node.from) !== "") continue;
      headings.push({ title: source.slice(node.from, node.to).trimEnd(), node });
    }
  }
  if (headings.length !== required.length || headings.some(({ title }, index) => title !== required[index])) return [];
  const heading = headings[2]!.node;
  if (!heading) return [];
  const blocks: typeof tree.firstChild[] = [];
  for (let node = heading.nextSibling; node; node = node.nextSibling) blocks.push(node);
  if (blocks.length !== 1 || blocks[0]!.name !== "BulletList") return [];
  const list = blocks[0]!;
  const result: string[] = [];
  for (let item = list.firstChild; item; item = item.nextSibling) {
    if (item.name !== "ListItem" || (item.from > 0 && source[item.from - 1] !== "\n")) return [];
    const first = item.firstChild;
    const second = first?.nextSibling;
    if (first?.name !== "ListMark" || !second || second.name !== "Paragraph" || second.nextSibling ||
      source.slice(item.from, item.from + 2) !== "- ") return [];
    const criterion = source.slice(item.from + 2, item.to).replace(/\n$/, "");
    if (!criterion.trim() || criterion.length > 500) return [];
    result.push(criterion);
    if (result.length > 20) return [];
  }
  return result;
}

/** The caller checks project access; we independently require linked Task read access. */
export async function readSmartTeamRun(input: { projectId: string; userId: string; runId: string; includeAcceptanceCriteria?: boolean }) {
  if (!/^[0-9a-f]{32}$/.test(input.runId)) return null;
  const receipt = await readSmartTeamDispatchReceipt(input.projectId, input.runId);
  if (!receipt) return null;
  try { await assertCanReadTask({ userId: input.userId, taskId: receipt.taskId }); }
  catch (error) { if (error instanceof TaskAccessError) return null; throw error; }
  const [task, row] = await Promise.all([
    prisma.task.findFirst({ where: { id: receipt.taskId, projectId: input.projectId },
      select: { id: true, projectId: true, shortId: true, title: true, statusCategory: true, version: true, ...(input.includeAcceptanceCriteria === true ? { description: true } : {}), createdAt: true, dueAt: true,
        priority: true, budgetPolicy: true, assigneeUserId: true, assignee: { select: { name: true } } } }),
    prisma.smartTeamRunRecord.findFirst({ where: { id: input.runId, taskDigest: smartTeamIdentityDigest("task", receipt.taskId),
      definition: { projectDigest: smartTeamIdentityDigest("project", input.projectId) } },
      select: { state: true, stateRevision: true, publishedVersion: true, definitionId: true } }),
  ]);
  if (!task || !row) return null;
  return { id: input.runId, definitionId: row.definitionId, state: decodeSmartTeamRun(row), task,
    ...(input.includeAcceptanceCriteria === true ? { acceptanceCriteria: readSmartTeamAcceptanceCriteria(task.description) } : {}) };
}

export function decodeSmartTeamRun(row: { state: unknown; publishedVersion: number; stateRevision: number }): SmartTeamRun {
  const state = row.state as Partial<SmartTeamRun> | null;
  if (state?.schemaVersion !== 1 || state.version !== row.publishedVersion || state.revision !== row.stateRevision ||
    !Array.isArray(state.steps) || !Array.isArray(state.events) || !Array.isArray(state.receipts) || !Array.isArray(state.reworkTargets) ||
    !Array.isArray(state.definition?.steps) || !Array.isArray(state.definition.roles) ||
    !state.definition.steps.every(({ key }, index) => state.steps?.[index]?.key === key) || state.steps.length !== state.definition.steps.length) {
    throw new Error("Invalid smart-team run state");
  }
  return state as SmartTeamRun;
}

export function smartTeamActorGateKeys(state: SmartTeamRun, inspection: SmartTeamRunInspection, policy: SmartTeamRunLivePolicy, actorKey: string): string[] {
  if (!policy.eligibleHumanIds.has(actorKey)) return [];
  return inspection.pendingGateKeys.filter((key) => {
    const roleKey = state.definition.steps.find((step) => step.key === key)?.roleKey;
    return state.definition.roles.some((role) => role.key === roleKey && role.kind === "human" && role.memberIds.includes(actorKey));
  });
}
