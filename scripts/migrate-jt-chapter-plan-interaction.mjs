import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export const DEFINITION_ID='loop_definition_0b856c19e08b7d41617210b0cb94b9ca5fe6fdc33c4abcad5aaf89426f482c35';
export const PLAN_PROMPT=`只规划当前任务批次游标 currentChapter，读取项目 Stage 并校验章节规划、四把锁、事件路径和 PLAN 门禁。
规划完成后必须通过 HumanThread MCP open_workflow_interaction 创建真实需求确认会话，绑定本次分发的 loopNodeAttemptId。中文正文必须列出 taskId、chapterId、chapterRange、规划路径、规划 SHA-256、HTML 审阅路径及本批次确认口令。
会话创建会暂停当前执行；等待作者亲自确认，恢复后读取确认结果并核对当前规划哈希。未创建会话、会话未确认或哈希不匹配时不得返回 SUCCESS，不得绕过人工确认，不得自行调用 confirm_workflow_interaction。
仅在真实会话已确认且规划哈希及 PLAN 输出硬门禁均通过后返回 SUCCESS，进入 CONFIRM_CHAPTER；平台不可用时返回 NEEDS_CLARIFICATION 并提供真实错误。`;
export function migrateChapterPlanInteraction(graph) {
  const target=graph?.nodes?.find(n=>n.key==='agent-action-4');
  if(target?.type!=='agent_action'||target.label!=='PLAN_CHAPTER') throw new Error('Expected PLAN_CHAPTER Agent node');
  if(target.interactionPolicy && target.interactionPolicy.kind!=='requirement_conversation') throw new Error('Unexpected interaction policy');
  const interactionPolicy={kind:'requirement_conversation',replyRoles:['task_creator','task_assignee','task_collaborator','project_admin'],confirmRoles:['task_creator','task_assignee','project_admin'],structuredFields:[]};
  if(JSON.stringify(target.interactionPolicy)===JSON.stringify(interactionPolicy)&&target.promptTemplate===PLAN_PROMPT)return graph;
  return {...graph,nodes:graph.nodes.map(n=>n===target?{...n,interactionPolicy,promptTemplate:PLAN_PROMPT}:n)};
}

export async function main(){
 const {prisma,saveLoopDraft,publishLoopVersion,activateLoopVersion}=await import('/app/packages/db/dist/index.js');
 const {validateLoopGraph}=await import('/app/packages/orchestration-core/dist/index.js');
 try{
  const d=await prisma.loopDefinition.findUnique({where:{id:DEFINITION_ID},select:{id:true,name:true,description:true,ownerUserId:true,draftGraph:true,draftRevision:true,latestPublishedVersion:{select:{id:true,versionNumber:true}}}});
  if(!d)throw new Error('Definition missing');
  const graph=migrateChapterPlanInteraction(d.draftGraph);const validation=validateLoopGraph(graph);
  if(!validation.ok)throw new Error(JSON.stringify(validation));
  const nextVersion=d.latestPublishedVersion.versionNumber+1;
  const versionId='loop_version_'+createHash('sha256').update(d.id+'\0'+nextVersion).digest('hex');
  console.log(JSON.stringify({phase:'plan',draftRevision:d.draftRevision,nextVersion,versionId,required:graph!==d.draftGraph,validation}));
  if(process.env.HT_REPAIR_APPLY!=='1'||graph===d.draftGraph)return;
  const command=phase=>({commandId:`repair:jt-plan-interaction:${d.draftRevision}:${phase}`,correlationId:'repair:jt-plan-interaction',actor:{type:'user',id:d.ownerUserId},payload:{operation:'repair_plan_interaction'},issuedAt:new Date()});
  const saved=await saveLoopDraft({command:command('draft'),loopDefinitionId:d.id,name:d.name,description:d.description,graph,expectedDraftRevision:d.draftRevision});
  const published=await publishLoopVersion({command:command('publish'),loopDefinitionId:d.id,versionId,nextVersion,expectedDraftRevision:saved.draftRevision,graph});
  const activated=await activateLoopVersion({command:command('activate'),loopDefinitionId:d.id,activeVersionId:published.versionId,expectedDraftRevision:saved.draftRevision+1});
  console.log(JSON.stringify({phase:'applied',saved,published,activated}));
 }finally{await prisma.$disconnect();}
}
if(process.env.HT_REPAIR_RUN==='1'||(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href))await main();
