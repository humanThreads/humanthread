import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {codexRuntimeDirectory,readCodexProfiles,resolveCodexProfile} from './entrypoint.mjs';

const initArguments=JSON.parse(/^ENTRYPOINT (.+)$/mu.exec(readFileSync(new URL('./Dockerfile',import.meta.url),'utf8'))[1]).slice(1,-1);
test('init只向入口转发信号，由入口管理Worker排空',()=>assert.ok(initArguments.includes('--single-child')));
test('入口直接启动镜像内私有Worker模块，不依赖全局ht',()=>{
  const source=readFileSync(new URL('./entrypoint.mjs',import.meta.url),'utf8');
  assert.match(source,/packages\/cli-wrapper\/dist\/worker\/private-entry\.js/u);
  assert.doesNotMatch(source,/spawn\(["']ht["']/u);
});
for(const init of [null,...(existsSync('/usr/bin/dumb-init')?['/usr/bin/dumb-init']:[])])for(const signal of ['SIGTERM','SIGINT'])test(`${init?'真实init':'直接'}入口转发${signal}并等待Worker完成正在执行的任务`,async t=>{
  const root=mkdtempSync(join(tmpdir(),'ht-worker-signal-'));
  const version=resolveCodexProfile({},readCodexProfiles()).codexVersion;
  const runtime=join(codexRuntimeDirectory(root,version),'node_modules','.bin');
  mkdirSync(runtime,{recursive:true});
  writeFileSync(join(runtime,'codex'),`#!/bin/sh\necho codex-cli ${version}\n`,{mode:0o755});
  const events=join(root,'events');const pidPath=join(root,'pid');
  const privateEntry=join(root,'private-entry.mjs');
  writeFileSync(privateEntry,`import fs from 'node:fs';fs.writeFileSync(process.env.PROBE_PID,String(process.pid));let stopping=false;for(const s of ['SIGTERM','SIGINT'])process.once(s,()=>{if(stopping)return;stopping=true;fs.appendFileSync(process.env.PROBE_EVENTS,s+'\\n');setTimeout(()=>{fs.appendFileSync(process.env.PROBE_EVENTS,'drained\\n');process.exit(7);},200);});setInterval(()=>{},1000);console.log('worker_ready');\n`);
  const entrypoint=fileURLToPath(new URL('./entrypoint.mjs',import.meta.url));
  const child=spawn(init??process.execPath,init?[...initArguments,process.execPath,entrypoint]:[entrypoint],{env:{...process.env,HT_WORKER_STATE_DIR:root,HT_WORKER_POOL_NAME:'signal-test',HT_WORKER_POOL_TOKEN:'test-placeholder',HT_PLATFORM_URL:'https://example.invalid',HT_WORKER_PRIVATE_ENTRY:privateEntry,PROBE_EVENTS:events,PROBE_PID:pidPath},stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');
  t.after(()=>{child.kill('SIGKILL');if(existsSync(pidPath)){try{process.kill(Number(readFileSync(pidPath,'utf8')),'SIGKILL');}catch{}}rmSync(root,{recursive:true,force:true});});
  await Promise.race([new Promise((resolve,reject)=>{child.stdout.on('data',b=>{if(b.toString().includes('worker_ready'))resolve();});child.once('error',reject);}),exited.then(()=>{throw Error('entrypoint exited before Worker ready');}),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Worker ready timeout')),5000);timer.unref();})]);
  child.kill(signal);
  const result=await Promise.race([exited,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('entrypoint did not finish draining')),5000);timer.unref();})]);
  assert.equal(existsSync(events),true,'Worker must receive the termination signal');
  assert.equal(readFileSync(events,'utf8'),signal+'\ndrained\n','entrypoint must remain alive until Worker drain finishes');
  assert.deepEqual(result,[7,null],'entrypoint must preserve the Worker exit code');
});
