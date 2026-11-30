import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const pipeline = readFileSync(new URL('../Jenkinsfile', import.meta.url), 'utf8');
const release = fileURLToPath(new URL('./jenkins-release.sh', import.meta.url));
const image = 'internal.example.com/library/humanthread-linux-worker:test';
const digest = `sha256:${'a'.repeat(64)}`;
const isolated = 'humanthread-smart-team-test';

function run(namespace, args) {
  const directory = mkdtempSync(join(tmpdir(), 'ht-worker-namespace-'));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const log = join(directory, 'calls.jsonl');
  writeFileSync(log, '');
  writeFileSync(join(bin, 'kubectl'), '#!/usr/bin/env node\nrequire("node:fs").appendFileSync(process.env.TEST_KUBECTL_LOG,JSON.stringify(process.argv.slice(2))+"\\n");\n', { mode: 0o755 });
  const result = spawnSync('bash', [release, 'workers', ...args], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, K8S_NAMESPACE: namespace, TEST_KUBECTL_LOG: log },
    timeout: 5000,
  });
  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { status: result.status, stderr: result.stderr, calls };
}

test('Worker pipeline explicitly propagates the selected internal namespace', () => {
  const stage = pipeline.slice(pipeline.indexOf("stage('Deploy')"), pipeline.indexOf("stage('Deploy Local Gateway')"));
  assert.match(stage, /withEnv\(\["K8S_NAMESPACE=\$\{params\.INTERNAL_K8S_NAMESPACE \?: 'etl'\}", "WORKER_RELEASE_ARGS=/u);
});

test('isolated standard Worker publication requires an explicit existing test Deployment', () => {
  const result = run(isolated, ['--standard', image, digest]);
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 0, 'a missing test target must stop before any kubectl request');
});

test('isolated publication changes only the exact requested Worker in the test namespace', () => {
  const result = run(isolated, ['--standard', image, digest, '--standard-deployment', 'smart-team-test-worker', image, digest]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.length, 3);
  for (const args of result.calls) {
    assert.deepEqual(args.slice(0, 2), ['-n', isolated]);
    assert.doesNotMatch(args.join(' '), /human-agent-0[12]|ht-agnet|humanthread-disaster-worker/u);
  }
  assert.ok(result.calls.some((args) => args.includes('deployment/smart-team-test-worker') && args.includes('set') && args.includes('image')));
});

test('isolated test publication rejects unrelated shared Worker types before any kubectl call', () => {
  for (const kind of ['--dev', '--disaster']) {
    const result = run(isolated, [kind, image, digest]);
    assert.equal(result.status, 1);
    assert.equal(result.calls.length, 0);
  }
});

test('ordinary etl standard Worker releases retain their explicit legacy target checks', () => {
  const result = run('etl', ['--standard', image, digest]);
  assert.equal(result.status, 0, result.stderr);
  for (const args of result.calls) assert.deepEqual(args.slice(0, 2), ['-n', 'etl']);
  assert.ok(result.calls.some((args) => args.includes('human-agent-01')));
  assert.ok(result.calls.some((args) => args.includes('human-agent-02')));
});
