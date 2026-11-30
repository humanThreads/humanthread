import assert from 'node:assert/strict';
import test from 'node:test';
import {migrateChapterPlanInteraction} from './migrate-jt-chapter-plan-interaction.mjs';
import {validateLoopGraph} from '../packages/orchestration-core/dist/index.js';

const graph = () => ({schemaVersion:2, inputSchema:{type:'object'},outputSchema:{type:'object'},limits:{maxStages:8,maxRepeatCount:2},routingMetadata:{'agent-action-4':{responsibility:'规划章节'},'platform-action-5':{responsibility:'作者确认'}},nodes:[
 {key:'start',type:'start',label:'开始'},
 {key:'agent-action-4',type:'agent_action',label:'PLAN_CHAPTER',executionTarget:'either',promptTemplate:'返回 SUCCESS 并进入 CONFIRM_CHAPTER'},
 {key:'platform-action-5',type:'human_gate',label:'CONFIRM_CHAPTER',executionTarget:'platform'},
 {key:'end',type:'end',label:'结束'}], edges:[
 {id:'a',source:'start',target:'agent-action-4',kind:'normal',outcome:'success'},
 {id:'b',source:'agent-action-4',target:'platform-action-5',kind:'normal',outcome:'success'},
 {id:'c',source:'platform-action-5',target:'end',kind:'normal',outcome:'success'}]});

test('仅为章节规划开启真实需求会话，保留人工门禁和路由',()=>{
 const source=graph();const result=migrateChapterPlanInteraction(source);
 const node=result.nodes[1];
 assert.equal(node.interactionPolicy.kind,'requirement_conversation');
 assert.ok(node.interactionPolicy.confirmRoles.includes('task_creator'));
 assert.match(node.promptTemplate,/open_workflow_interaction/u);
 assert.match(node.promptTemplate,/loopNodeAttemptId/u);
 assert.match(node.promptTemplate,/SHA-256/u);
 assert.match(node.promptTemplate,/不得.*SUCCESS/u);
 assert.deepEqual(result.edges,source.edges);
 assert.deepEqual(result.nodes[2],source.nodes[2]);
 assert.equal(source.nodes[1].interactionPolicy,undefined);
 assert.equal(validateLoopGraph(result).ok,true);
 assert.equal(migrateChapterPlanInteraction(result),result);
});

test('节点身份或已有会话类型不符时拒绝扩大权限',()=>{
 const missing=graph();missing.nodes[1].label='WRITE_CHAPTER';
 assert.throws(()=>migrateChapterPlanInteraction(missing),/PLAN_CHAPTER/u);
 const other=graph();other.nodes[1].interactionPolicy={kind:'business_approval'};
 assert.throws(()=>migrateChapterPlanInteraction(other),/policy/u);
});
