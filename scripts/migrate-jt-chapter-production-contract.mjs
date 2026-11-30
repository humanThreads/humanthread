import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {migrateChapterPageInteraction} from './migrate-jt-chapter-page-interaction.mjs';

export const DELIVERY_PROMPT=`只交付当前任务批次 currentChapter，不重写正文。所有说明使用中文。
1. 从任务读取 primaryRemote、TASK_PROGRESS_PATH、shortId、chapterId 和真实 Loop Run ID。运行 node tools/chapter-loop-delivery.mjs checkpoint --file=<freeze-output>；缺 SUCCESS checkpoint、真实冻结提交或完整产物时停止。
2. 同步 main 与任务声明的主远端 main，确认无分叉；仅允许 git merge --ff-only <frozenCommit>。禁止 merge commit、rebase、reset、强推或推送其他分支。
3. 按项目模板生成交付记录，执行 node tools/chapter-loop-delivery.mjs prepare --file=working/current/chapter-delivery.json，确认本地 main 包含冻结提交。此时尚未远端交付，不得宣布完成。
4. 执行 node tools/chapter-batch-progress.mjs --file=<TASK_PROGRESS_PATH> --advance=<CHAPTER_ID> --generated-at=<交付时间> --commit=<冻结提交>。将进度变化提交到同一 task/<shortId>，串行快进 main；交付记录 mainCommit/remoteCommit 指向该管理提交。
5. 完成进度提交后执行 git push <primaryRemote> main；本 Task 交付授权只覆盖该主远端 main。再次 fetch 后执行 node tools/chapter-loop-delivery.mjs final --file=working/current/chapter-delivery.json，验证本地 main、声明主远端 main 和交付记录 SHA 完全一致。失败时报告真实阻塞，不得 SUCCESS。
6. 运行 DELIVER chapter-loop-gate 与 chapter-run-gate，核实 main 内进度文件已 frozen 且游标推进；全部通过才返回符合 Stage schema 的 SUCCESS。批次未完保持 Task 进行中。`;
const RESPONSIBILITY='将 currentChapter 冻结提交串行快进到 main；推进批次游标后提交并推送任务声明的主远端 main，验证本地与远端 SHA 一致';
export function migrateChapterProductionContract(graph) {
  const byLabel=label=>graph.nodes.find(n=>n.label===label);
  let changed=false;
  let edges=[...graph.edges];
  for(const [from,to] of [['AUDIT_CHAPTER','WRITE_CHAPTER'],['STYLE_GUARD','POLISH_CHAPTER']]) {
    const source=byLabel(from),target=byLabel(to);
    if(source?.type!=='agent_action'||target?.type!=='agent_action')throw new Error('Missing chapter production nodes');
    const existing=edges.filter(e=>e.source===source.key&&e.outcome==='failure');
    if(existing.length>1||existing.some(e=>e.target!==target.key||e.kind!=='feedback'||e.maxTraversals!==3))throw new Error('Chapter failure route conflict');
    if(!existing.length){changed=true;edges.push({id:`${source.key}-${target.key}-failure`,source:source.key,target:target.key,kind:'feedback',outcome:'failure',maxTraversals:3});}
  }
  const deliver=byLabel('DELIVER_CHAPTER');
  if(deliver?.type!=='agent_action')throw new Error('Missing DELIVER_CHAPTER');
  const metadataKey=deliver.nodeId??deliver.key;
  if(deliver.promptTemplate!==DELIVERY_PROMPT||graph.routingMetadata?.[metadataKey]?.responsibility!==RESPONSIBILITY)changed=true;
  if(!changed)return graph;
  return {...graph,edges,nodes:graph.nodes.map(n=>n===deliver?{...n,promptTemplate:DELIVERY_PROMPT}:n),routingMetadata:{...graph.routingMetadata,[metadataKey]:{...graph.routingMetadata?.[metadataKey],responsibility:RESPONSIBILITY}}};
}

export async function main(){
 const {prisma,saveLoopDraft,publishLoopVersion}=await import('/app/packages/db/dist/index.js');
 const {validateLoopGraph}=await import('/app/packages/orchestration-core/dist/index.js');
 try{
  const id='loop_definition_0b856c19e08b7d41617210b0cb94b9ca5fe6fdc33c4abcad5aaf89426f482c35';
  const d=await prisma.loopDefinition.findUnique({where:{id},select:{id:true,name:true,description:true,ownerUserId:true,draftGraph:true,draftRevision:true,latestPublishedVersion:{select:{id:true,versionNumber:true,graph:true}}}});
  if(!d)throw new Error('Definition missing');
  const migrate=g=>migrateChapterProductionContract(migrateChapterPageInteraction(g));
  const graph=migrate(d.draftGraph),validation=validateLoopGraph(graph);if(!validation.ok)throw new Error(JSON.stringify(validation));
  const save=graph!==d.draftGraph,publish=!d.latestPublishedVersion||migrate(d.latestPublishedVersion.graph)!==d.latestPublishedVersion.graph;
  const nextVersion=(d.latestPublishedVersion?.versionNumber??0)+1;
  const versionId='loop_version_'+createHash('sha256').update(d.id+'\0'+nextVersion).digest('hex');
  console.log(JSON.stringify({phase:'plan',draftRevision:d.draftRevision,nextVersion,versionId,save,publish,validation}));
  if(process.env.HT_REPAIR_APPLY!=='1')return;
  const command=phase=>({commandId:`repair:jt-production-contract:${d.draftRevision}:${phase}`,correlationId:'repair:jt-production-contract',actor:{type:'user',id:d.ownerUserId},payload:{operation:'repair_chapter_contract'},issuedAt:new Date()});
  let revision=d.draftRevision;
  if(save){const saved=await saveLoopDraft({command:command('draft'),loopDefinitionId:d.id,name:d.name,description:d.description,graph,expectedDraftRevision:revision});revision=saved.draftRevision;}
  const published=publish?await publishLoopVersion({command:command('publish'),loopDefinitionId:d.id,versionId,nextVersion,expectedDraftRevision:revision,graph}):null;
  console.log(JSON.stringify({phase:'applied',published,projectBindings:'unchanged',pinnedRuns:'unchanged'}));
 }finally{await prisma.$disconnect();}
}
if(process.env.HT_REPAIR_RUN==='1'||(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href))await main();
