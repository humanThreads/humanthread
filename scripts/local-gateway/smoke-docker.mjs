import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const composePath = fileURLToPath(new URL("../../deploy/local-gateway/docker-compose.yml", import.meta.url));
const compose = await readFile(composePath, "utf8");

assert.doesNotMatch(compose, /:latest(?:\s|$)/u);
assert.match(compose, /image:\s*\$\{HUMANTHREAD_GATEWAY_IMAGE\}/u);
assert.match(compose, /pull_policy:\s*always/u);
assert.match(compose, /humanthread-gateway-data:/u);
assert.match(compose, /read_only:\s*true/u);
assert.match(compose, /healthcheck:/u);
assert.match(compose, /HUMANTHREAD_GATEWAY_IMAGE_DIGEST/u);
assert.doesNotMatch(compose, /HUMANTHREAD_GATEWAY_MODEL_CONFIG_FILE/u);
assert.match(compose, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE_HOST/u);
assert.doesNotMatch(compose, /:\/var\/lib\/humanthread-gateway\/binding-token:ro/u);

const dockerfile = await readFile(new URL("../../apps/local-gateway/Dockerfile", import.meta.url), "utf8");
assert.match(
  dockerfile,
  /FROM \$\{DOCKER_CLI_IMAGE\} AS docker-cli/u,
  "the gateway runtime must include the Docker CLI used by its configured Worker backend",
);
assert.match(
  dockerfile,
  /COPY --from=docker-cli \/usr\/local\/bin\/docker \/usr\/local\/bin\/docker/u,
  "the gateway image must copy the static Docker CLI into its runtime",
);
assert.doesNotMatch(dockerfile, /apt-get install[^\n]*docker\.io/u);
console.log("local_gateway_docker_smoke_ok");
