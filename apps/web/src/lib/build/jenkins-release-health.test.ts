import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const repoRoot = new URL("../../../../../", import.meta.url);

describe("Jenkins production health gate", () => {
  it("runs the live session relay in production with its ticket secret", () => {
    const compose = readFileSync(new URL("deploy/docker-compose.prod.yml", repoRoot), "utf8");

    // Web cannot host the WSS upgrade, so production needs the standalone relay
    // and the same HMAC secret the control plane signs tickets with.
    expect(compose).toContain("live-relay:");
    expect(compose).toContain("apps/live-relay/dist/index.js");
    expect(compose).toMatch(/live-relay:[\s\S]*HUMANTHREAD_DESKTOP_SESSION_SECRET/u);
    expect(compose).toMatch(/live-relay:[\s\S]*HUMANTHREAD_LIVE_RELAY_PORT/u);
  });

  it("points the Web container at the Relay it now proxies Worker pages through", () => {
    const compose = readFileSync(new URL("deploy/docker-compose.prod.yml", repoRoot), "utf8");
    const manifest = readFileSync(new URL("k8s/humanthread/web.yaml", repoRoot), "utf8");

    // 页面改为纯代理后，Web 进程自己要连 Relay；生产是 Compose 服务名，
    // 内网是 K8s Service 名，两边都必须显式给出，不能靠猜。
    expect(compose).toMatch(/web:[\s\S]*HUMANTHREAD_LIVE_RELAY_WS_URL:[\s\S]*ws:\/\/live-relay:3101\/live-session\/control/u);
    expect(manifest).toMatch(/HUMANTHREAD_LIVE_RELAY_WS_URL[\s\S]*ws:\/\/humanthread-live-relay:3101\/live-session\/control/u);
  });

  it("retries transient startup failures before failing the deployment", () => {
    const script = readFileSync(new URL("scripts/jenkins-release.sh", repoRoot), "utf8");

    expect(script).toContain("--retry 20");
    expect(script).toContain("--retry-delay 3");
    expect(script).toContain("--retry-all-errors");
    expect(script).toContain("--connect-timeout 5");
    expect(script).toContain("--max-time 10");
  });

  it("requires production schema to be changed through DBX before starting production services", () => {
    const script = readFileSync(new URL("scripts/jenkins-release.sh", repoRoot), "utf8");
    const compose = readFileSync(new URL("deploy/docker-compose.prod.yml", repoRoot), "utf8");
    const startServices = "docker compose --env-file \"$env_file\" -f \"$compose_file\" up -d";

    expect(script).toContain("生产数据库结构必须在发布前通过受控 DBX 变更完成");
    expect(script).not.toContain("node_modules/.bin/prisma db push");
    expect(script.indexOf("生产数据库结构必须在发布前通过受控 DBX 变更完成")).toBeLessThan(script.indexOf(startServices));
    expect(script).toContain("up -d --no-deps --force-recreate web orchestration-worker live-relay");
    expect(compose).toContain("HUMANTHREAD_WORKER_POOL_TOKEN_ENCRYPTION_KEY: ${HUMANTHREAD_WORKER_POOL_TOKEN_ENCRYPTION_KEY:?HUMANTHREAD_WORKER_POOL_TOKEN_ENCRYPTION_KEY is required}");
  });

  it("blocks production deployment when the database schema is not synchronized", () => {
    const script = readFileSync(new URL("scripts/jenkins-release.sh", repoRoot), "utf8");
    const startServices = "docker compose --env-file \"$env_file\" -f \"$compose_file\" up -d";

    expect(script).toContain("prisma migrate diff");
    expect(script).toContain("--from-config-datasource");
    expect(script).toContain("--to-schema prisma/schema.prisma");
    expect(script).toContain("--exit-code");
    expect(script).toContain("production_schema_not_synchronized");
    expect(script).toContain("production_schema_check_failed");
    expect(script).toContain("cp -p \"$backup\" \"$env_file\"");
    expect(script.indexOf("production_schema_not_synchronized")).toBeLessThan(script.indexOf(startServices));
    expect(script.indexOf("production_schema_check_failed")).toBeLessThan(script.indexOf(startServices));
  });

  it("does not try to pull locally built services during a production release", () => {
    const script = readFileSync(new URL("scripts/jenkins-release.sh", repoRoot), "utf8");
    const compose = readFileSync(new URL("deploy/docker-compose.prod.yml", repoRoot), "utf8");

    expect(compose).toContain("knowledge-indexer:");
    expect(compose).toContain("build:");
    expect(script).toContain("docker compose --env-file \"$env_file\" -f \"$compose_file\" pull --ignore-buildable");
  });

  it("provisions a dedicated project environment secret encryption key", () => {
    const script = readFileSync(new URL("scripts/apply-production-secrets.sh", repoRoot), "utf8");
    const compose = readFileSync(new URL("deploy/docker-compose.prod.yml", repoRoot), "utf8");

    expect(script).toContain("required HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY");
    expect(script).toContain("--from-literal=HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY=");
    expect(compose).toContain("HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY: ${HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY:?HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY is required}");
  });

  it("injects one plugin wait encryption key into Web and the orchestration Worker", () => {
    const script = readFileSync(new URL("scripts/apply-production-secrets.sh", repoRoot), "utf8");
    const compose = readFileSync(new URL("deploy/docker-compose.prod.yml", repoRoot), "utf8");
    const web = readFileSync(new URL("k8s/humanthread/web.yaml", repoRoot), "utf8");
    const orchestrationWorker = readFileSync(new URL("k8s/humanthread/orchestration-worker.yaml", repoRoot), "utf8");
    const placeholder = "HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY";

    expect(script).toContain(`required ${placeholder}`);
    expect(script).toContain(`--from-literal=${placeholder}=`);
    expect(compose).toMatch(new RegExp(`web:[\\s\\S]*${placeholder}:[\\s\\S]*orchestration-worker:[\\s\\S]*${placeholder}:`, "u"));
    expect(web).toMatch(new RegExp(`name: ${placeholder}[\\s\\S]*key: ${placeholder}`, "u"));
    expect(orchestrationWorker).toMatch(new RegExp(`name: ${placeholder}[\\s\\S]*key: ${placeholder}`, "u"));
  });

  it("documents the plugin wait key without committing a real value", () => {
    const key = "HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY";
    const environmentExample = readFileSync(new URL(".env.example", repoRoot), "utf8");
    const guide = readFileSync(new URL("docs/guides/environment-configuration.md", repoRoot), "utf8");
    const architecture = readFileSync(new URL("docs/architecture/production-release-environment.md", repoRoot), "utf8");

    expect(environmentExample).toContain(`${key}="change-me"`);
    expect(guide).toContain(key);
    expect(architecture).toContain(key);
    expect([environmentExample, guide, architecture].join("\n")).not.toMatch(new RegExp(`${key}="[A-Za-z0-9+/]{32,}`, "u"));
  });

  it("bootstraps the dedicated key on an existing production host without printing it", () => {
    const script = readFileSync(new URL("scripts/jenkins-release.sh", repoRoot), "utf8");

    expect(script).toContain("HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY");
    expect(script).toContain("HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY");
    expect(script).toContain("printf '\\n%s=\"%s\"\\n' \"$required_secret\" \"$generated_secret\" >> \"$env_file\"");
    expect(script).not.toMatch(/printf[^\n]*generated_secret[^\n]*>&2/u);
    expect(script).toContain("openssl rand -base64 32");
    expect(script).toContain("chmod --reference=\"$env_file\"");
  });

  it("passes Loop rollout flags into the production Web service", () => {
    const compose = readFileSync(new URL("deploy/docker-compose.prod.yml", repoRoot), "utf8");

    expect(compose).toContain("HUMANTHREAD_ORCHESTRATION_LOOP: ${HUMANTHREAD_ORCHESTRATION_LOOP:-false}");
    expect(compose).toContain("HUMANTHREAD_ORCHESTRATION_DISPATCH: ${HUMANTHREAD_ORCHESTRATION_DISPATCH:-false}");
  });
});
