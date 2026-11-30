import assert from 'node:assert/strict';
import test from 'node:test';
import {migrateChapterPageInteraction} from './migrate-jt-chapter-page-interaction.mjs';
import {validateLoopGraph} from '../packages/orchestration-core/dist/index.js';
const graph=()=>({schemaVersion:2,routingMetadata:{'agent-action-4':{responsibility:'规划当前章并等待页面确认'},'platform-action-5':{responsibility:'核验作者确认'}},inputSchema:{type:'object'},outputSchema:{type:'object'},limits:{maxStages:8,maxRepeatCount:2},nodes:[
 {key:'start',type:'start',label:'开始'},
 {key:'agent-action-4',type:'agent_action',label:'PLAN_CHAPTER',executionTarget:'either',promptTemplate:'旧需求会话',interactionPolicy:{kind:'requirement_conversation',replyRoles:['task_creator'],confirmRoles:['task_creator'],structuredFields:[]}},
 {key:'platform-action-5',type:'human_gate',label:'CONFIRM_CHAPTER',executionTarget:'platform'},
 {key:'end',type:'end',label:'结束'}],edges:[
 {id:'a',source:'start',target:'agent-action-4',kind:'normal',outcome:'success'},
 {id:'b',source:'agent-action-4',target:'platform-action-5',kind:'normal',outcome:'success'},
 {id:'c',source:'platform-action-5',target:'end',kind:'normal',outcome:'success'}]});
test('章节规划使用反代页面并保留原会话等待与后续人工门禁',()=>{
 const before=graph();const after=migrateChapterPageInteraction(before);const node=after.nodes[1];
 assert.equal(node.interactionPolicy,undefined);
 for(const term of ['open_tui_page_interaction','await_tui_page_interaction','get_tui_page_answer','SHA-256','同一 Attempt','pending','receipt'])assert.ok(node.promptTemplate.includes(term),term);
 assert.ok(!node.promptTemplate.includes('open_workflow_interaction'));
 assert.deepEqual(after.edges,before.edges);assert.deepEqual(after.nodes[2],before.nodes[2]);
 assert.equal(validateLoopGraph(after).ok,true);assert.equal(migrateChapterPageInteraction(after),after);
 assert.equal(before.nodes[1].interactionPolicy.kind,'requirement_conversation');
});
test('拒绝修改其他节点或扩展不相关会话权限',()=>{
 const other=graph();other.nodes[1].label='WRITE_CHAPTER';assert.throws(()=>migrateChapterPageInteraction(other),/PLAN_CHAPTER/);
 const policy=graph();policy.nodes[1].interactionPolicy.kind='business_approval';assert.throws(()=>migrateChapterPageInteraction(policy),/policy/);
});

test('保存草稿后中断仍继续发布，发布事务完成后重试不重复发布',async()=>{
 const {pageMigrationSteps}=await import('./migrate-jt-chapter-page-interaction.mjs');
 const desired=migrateChapterPageInteraction(graph());
 assert.deepEqual(pageMigrationSteps({draftGraph:desired,publishedGraph:graph(),activeVersionId:'old',publishedVersionId:'old'}),{save:false,publish:true});
 assert.deepEqual(pageMigrationSteps({draftGraph:desired,publishedGraph:desired,activeVersionId:'old',publishedVersionId:'new'}),{save:false,publish:false});
 assert.deepEqual(pageMigrationSteps({draftGraph:desired,publishedGraph:desired,activeVersionId:'new',publishedVersionId:'new'}),{save:false,publish:false});
});
