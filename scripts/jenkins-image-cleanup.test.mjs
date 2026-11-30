import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
const script=await readFile(new URL('./jenkins-release.sh',import.meta.url),'utf8');
const cleanup=script.slice(script.indexOf('cleanup_old_local_images() {'),script.indexOf('\nbackup="$env_file.bak.',script.indexOf('cleanup_old_local_images() {')));
function run({listFailure=false,containerFailure=false,manyImages=false,manyProtected=false}={}) {
 const fixture=`docker() {
 case "$1 $2" in
 'image ls')
   ${listFailure?'return 1':''}
   case "$*" in
   *'{{.ID}}'*) printf 'sha256:new\nsha256:current\nsha256:previous\nsha256:stopped\nsha256:old\nsha256:old\n'; ${manyImages?"awk 'BEGIN { for(i=0;i<5000;i++) printf \"sha256:old-%064d\\n\", i }'":"true"};;
   *) printf 'repo <none>\nrepo <none>\nrepo <none>\n';;
   esac;;
 'ps -aq') ${containerFailure?'return 1':"printf 'container1\\ncontainer2\\n'"};;
 'ps -a') ${containerFailure?'return 1':"printf 'repo@sha256:current\\nsha256:stopped\\n'"};;
 'inspect --format') printf 'sha256:current\nsha256:stopped\n'; ${manyProtected?"awk 'BEGIN { for(i=0;i<5000;i++) printf \"sha256:protected-%064d\\n\", i }'":"true"};;
 'image inspect') case "\$*" in *new*) printf 'sha256:new\\n';; *current*) printf 'sha256:current\n';; *previous*) printf 'sha256:previous\n';; esac;;
 'image rm') printf '%s\\n' "$3" >> "$HT_REMOVED";;
 *) return 1;;
 esac
 }
 export -f docker
 `;
 const result=spawnSync('bash',['-c',`set -Eeuo pipefail\nHT_REMOVED=$(mktemp)\nexport HT_REMOVED\ntrap 'rm -f "$HT_REMOVED"' EXIT\n${fixture}\n${cleanup}\ncleanup_old_local_images repo repo@sha256:new repo@sha256:previous\ncat "$HT_REMOVED"`],{encoding:'utf8',maxBuffer:4*1024*1024});
 assert.equal(result.status,0,result.stderr);
 return result.stdout.split('\n').filter(l=>l.startsWith('sha256:'));
}
test('digest-only historical images are removed once while current, previous, recent and container images survive',()=>{
 assert.deepEqual(run(),['sha256:old']);
});
for(const option of ['listFailure','containerFailure'])test(`cleanup refuses removal when ${option} prevents safe inventory`,()=>{
 assert.deepEqual(run({[option]:true}),[]);
});
test('large history is fully inventoried under production pipefail',()=>{
 const removed=run({manyImages:true});
 assert.equal(removed.length,5001);
 assert(!removed.includes('sha256:previous'));
});
test('large protection inventory preserves all matched images under production pipefail',()=>{
 assert.deepEqual(run({manyProtected:true}),['sha256:old']);
});
for (const image of ['registry.example:5000/team/web:release@sha256:012345', 'registry.example:5000/team/web@sha256:012345', 'registry.example/team/web@sha256:012345']) test(`production cleanup receives the repository for ${image}`,()=>{
 const call=script.split('\n').find(line=>line.startsWith('cleanup_old_local_images '));
 const repositoryAssignment=script.slice(script.indexOf('\nimage_repository=')+1,script.indexOf('\ncleanup_old_local_images '));
 const result=spawnSync('bash',['-c',`set -eu\nimage=${image}\nold_image=old\ncleanup_old_local_images() { printf '%s' "$1"; }\n${repositoryAssignment}\n${call}`],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 assert.equal(result.stdout,image.includes(':5000')?'registry.example:5000/team/web':'registry.example/team/web');
});
