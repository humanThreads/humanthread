import assert from 'node:assert/strict';
import test from 'node:test';
import {migrateChapterProductionContract} from './migrate-jt-chapter-production-contract.mjs';
import {validateLoopGraph,selectNextEdge} from '../packages/orchestration-core/dist/index.js';
const graph=()=>({schemaVersion:2,inputSchema:{},outputSchema:{},limits:{maxStages:20,maxRepeatCount:3},routingMetadata:Object.fromEntries(Array.from({length:6},(_,i)=>['agent-action-'+(i+6),{responsibility:'章节生产职责'}])),nodes:[{key:'start',label:'开始',type:'start'},...['WRITE_CHAPTER','AUDIT_CHAPTER','POLISH_CHAPTER','STYLE_GUARD','FREEZE_CHAPTER','DELIVER_CHAPTER'].map((label,i)=>({key:'agent-action-'+(i+6),label,type:'agent_action',executionTarget:'either',promptTemplate:'执行当前阶段'})),{key:'end',label:'结束',type:'end'}],edges:['start',...Array.from({length:6},(_,i)=>'agent-action-'+(i+6))].map((source,i)=>({id:'normal-'+i,source,target:i===6?'end':'agent-action-'+(i+6),kind:'normal',outcome:'success'}))});
test('章节审计和文风失败真实路由回原写作节点，成功仍进入下游',()=>{
 const before=graph();const after=migrateChapterProductionContract(before);
 assert.equal(selectNextEdge({graph:after,nodeKey:'agent-action-7',outcome:'failure',data:{}}).target,'agent-action-6');
 assert.equal(selectNextEdge({graph:after,nodeKey:'agent-action-9',outcome:'failure',data:{}}).target,'agent-action-8');
 assert.equal(selectNextEdge({graph:after,nodeKey:'agent-action-7',outcome:'success',data:{}}).target,'agent-action-8');
 assert.deepEqual(validateLoopGraph(after),{ok:true,maxTransitions:32});assert.equal(before.edges.length,7);
 assert.equal(migrateChapterProductionContract(after),after);
});
test('交付仅推声明主远端，进度提交先于推送并以 final 终检',()=>{
 const after=migrateChapterProductionContract(graph());const prompt=after.nodes.find(n=>n.label==='DELIVER_CHAPTER').promptTemplate;
 assert.ok(prompt.indexOf('--advance=')<prompt.indexOf('git push <primaryRemote> main'));
 assert.ok(prompt.includes('chapter-loop-delivery.mjs prepare'));assert.ok(prompt.includes('chapter-loop-delivery.mjs final'));
 assert.ok(!prompt.includes('git push origin main'));
});
test('已有不匹配失败路由时拒绝覆盖',()=>{
 const before=graph();before.edges.push({id:'conflict',source:'agent-action-7',target:'end',kind:'normal',outcome:'failure'});
 assert.throws(()=>migrateChapterProductionContract(before),/conflict/);
});
