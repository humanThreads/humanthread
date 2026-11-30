import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {DEFINITION_ID} from './migrate-jt-chapter-plan-interaction.mjs';

export const PAGE_PLAN_PROMPT = `只规划当前任务批次游标 currentChapter，执行项目 Git 入口、PLAN 门禁及输出硬门禁；所有任务说明、审阅和回执使用中文。
先调用 get_tui_page_answer，只有真实回执与 taskId、chapterId、chapterRange、sourcePlanSha256 全部一致才可继承。
生成 generated/reviews/{shortId}-chapter-plan.html，使用 humanthread:page-submit 合约，提供“确认本章规划”和“提交修改意见”，answers 绑定上述身份与规划 SHA-256，decision 为 confirm 或 revise。
调用 open_tui_page_interaction({commandId:本轮唯一规划哈希及修订号,title:中文标题,entryPath:页面相对路径})，立即向作者展示返回的绝对 url。HTML 由 Worker 承载并通过官方站点反代，禁止上传静态 HTML 替代交互。
保持同一 Attempt、同一租约、同一 provider thread，持续调用 await_tui_page_interaction；pending 时立即再次等待，不结束 turn，不请求重新分发。工具返回 running 后消费 body、answers 和平台认证 receipt，核对身份、规划哈希、真实提交人和时间，写入确认记录及 submissionId。
修改意见在原会话处理；重新生成规划和页面，使用新 commandId 打开下一轮，禁止旧确认批准新哈希。仅明确 confirm、真实 receipt 与当前规划一致且门禁通过后返回 SUCCESS，进入原有 CONFIRM_CHAPTER 门禁，不代替作者批准后续门禁。未确认不得 SUCCESS；工具不可用时报告真实阻塞，不自行确认或代签。`;

export function migrateChapterPageInteraction(graph) {
 const target=graph?.nodes?.find(node=>node.key==='agent-action-4');
 if(target?.type!=='agent_action'||target.label!=='PLAN_CHAPTER')throw new Error('Expected PLAN_CHAPTER Agent node');
 if(target.interactionPolicy && target.interactionPolicy.kind!=='requirement_conversation')throw new Error('Unexpected interaction policy');
 if(target.interactionPolicy===undefined && target.promptTemplate===PAGE_PLAN_PROMPT)return graph;
 const {interactionPolicy: removed, ...node}=target;void removed;
 return {...graph,nodes:graph.nodes.map(current=>current===target?{...node,promptTemplate:PAGE_PLAN_PROMPT}:current)};
}

export function pageMigrationSteps({draftGraph,publishedGraph}) {
 const save=migrateChapterPageInteraction(draftGraph)!==draftGraph;
 const publish=!publishedGraph || migrateChapterPageInteraction(publishedGraph)!==publishedGraph;
 return {save,publish};
}

export async function main(){
 const {prisma,saveLoopDraft,publishLoopVersion}=await import('/app/packages/db/dist/index.js');
 const {validateLoopGraph}=await import('/app/packages/orchestration-core/dist/index.js');
 try{
  const d=await prisma.loopDefinition.findUnique({where:{id:DEFINITION_ID},select:{id:true,name:true,description:true,ownerUserId:true,draftGraph:true,draftRevision:true,latestPublishedVersion:{select:{id:true,versionNumber:true,graph:true}}}});
  if(!d)throw new Error('Definition missing');
  const graph=migrateChapterPageInteraction(d.draftGraph);const validation=validateLoopGraph(graph);
  if(!validation.ok)throw new Error(JSON.stringify(validation));
  const steps=pageMigrationSteps({draftGraph:d.draftGraph,publishedGraph:d.latestPublishedVersion?.graph});
  const nextVersion=(d.latestPublishedVersion?.versionNumber??0)+1;
  const versionId='loop_version_'+createHash('sha256').update(d.id+'\0'+nextVersion).digest('hex');
  console.log(JSON.stringify({phase:'plan',draftRevision:d.draftRevision,nextVersion,versionId,steps,validation}));
  if(process.env.HT_REPAIR_APPLY!=='1')return;
  const command=phase=>({commandId:`repair:jt-page-interaction:${d.draftRevision}:${phase}`,correlationId:'repair:jt-page-interaction',actor:{type:'user',id:d.ownerUserId},payload:{operation:'repair_page_interaction'},issuedAt:new Date()});
  let revision=d.draftRevision;
  if(steps.save){const saved=await saveLoopDraft({command:command('draft'),loopDefinitionId:d.id,name:d.name,description:d.description,graph,expectedDraftRevision:revision});revision=saved.draftRevision;}
  // publishLoopVersion atomically publishes and advances latestPublishedVersion.
  // A retry after saving the draft therefore still publishes; a retry after
  // publishing does nothing. Existing Project bindings and pinned Runs stay put.
  const published=steps.publish?await publishLoopVersion({command:command('publish'),loopDefinitionId:d.id,versionId,nextVersion,expectedDraftRevision:revision,graph}):null;
  console.log(JSON.stringify({phase:'applied',published,projectBindings:'unchanged',pinnedRuns:'unchanged'}));
 }finally{await prisma.$disconnect();}
}
if(process.env.HT_REPAIR_RUN==='1'||(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href))await main();
