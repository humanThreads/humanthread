import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const pipeline=readFileSync(new URL('../Jenkinsfile',import.meta.url),'utf8');
const stage=pipeline.slice(pipeline.indexOf("stage('Publish Worker Images')"),pipeline.indexOf("stage('Publish Project Worker Image')"));
const script=/sh '''([\s\S]*?)'''/u.exec(stage)[1];
function run(t,{reuse,inspectFails=false,verifyFails=false}){
 const root=mkdtempSync(join(tmpdir(),'ht-worker-reuse-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const bin=join(root,'bin');mkdirSync(bin);
 writeFileSync(join(bin,'docker'),'#!/bin/sh\nprintf "%s\\n" "$*" >> "$PROBE_LOG"\nif [ "$1 $2 $3" = "buildx imagetools inspect" ]; then\n if [ "$INSPECT_FAILS" = true ]; then exit 42; fi\n echo sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nfi\n',{mode:0o755});
 writeFileSync(join(bin,'node'),'#!/bin/sh\nprintf "verify %s\\n" "$*" >> "$PROBE_LOG"\nif [ "$VERIFY_FAILS" = true ]; then exit 43; fi\n',{mode:0o755});
 const env={...process.env,PATH:bin+':'+process.env.PATH,PROBE_LOG:join(root,'calls'),INSPECT_FAILS:String(inspectFails),REUSE_RELEASE_TAG:String(reuse),TARGET_ENV:'production',HARBOR_REGISTRY:'harbor.invalid',HARBOR_USERNAME:'placeholder',HARBOR_PASSWORD:'placeholder',ALIYUN_REGISTRY:'aliyun.invalid',ALIYUN_USERNAME:'placeholder',ALIYUN_PASSWORD:'placeholder',PUBLISH_STANDARD_WORKER_IMAGE:'true',PUBLISH_HUMANTHREAD_DEV_WORKER_IMAGE:'false',PUBLISH_DISASTER_WORKER_IMAGE:'false',WORKER_STANDARD_IMAGE:'harbor.invalid/worker:existing',WORKER_STANDARD_ALIYUN_IMAGE:'aliyun.invalid/worker:existing',WORKER_STANDARD_REPLICATION_POLICY_ID:'1'};
 env.VERIFY_FAILS=String(verifyFails);
 let error;try{execFileSync('bash',['-e','-c',script],{cwd:root,env,stdio:'pipe'});}catch(e){error=e;}
 return {calls:readFileSync(join(root,'calls'),'utf8'),error};
}
test('香港复用已发布Worker时不重建或覆盖tag，仍校验复制及digest',t=>{const x=run(t,{reuse:true});assert.equal(x.error,undefined);assert.doesNotMatch(x.calls,/buildx build/u);assert.match(x.calls,/buildx imagetools inspect/u);assert.match(x.calls,/verify scripts\/worker\/verify-replication.mjs/u);});
test('新Worker发布仍由Jenkins构建推送后校验复制',t=>{const x=run(t,{reuse:false});assert.equal(x.error,undefined);assert.equal(x.calls.split('\n').filter(l=>l.startsWith('buildx build')).length,1);assert.match(x.calls,/--push/u);assert.match(x.calls,/verify scripts\/worker\/verify-replication.mjs/u);});
test('复用Worker不存在时失败而不悄悄重建',t=>{const x=run(t,{reuse:true,inspectFails:true});assert.equal(x.error?.status,42);assert.doesNotMatch(x.calls,/buildx build/u);assert.doesNotMatch(x.calls,/verify /u);});
test('复用校验保留源目标和复制策略参数，校验失败终止发布',t=>{const x=run(t,{reuse:true,verifyFails:true});assert.equal(x.error?.status,43);assert.match(x.calls,/--source harbor\.invalid\/worker:existing --target aliyun\.invalid\/worker:existing --harbor-url harbor\.invalid --policy-id 1 --started-after \S+ --result-file replication-worker-standard\.json/u);assert.doesNotMatch(x.calls,/buildx build/u);});
