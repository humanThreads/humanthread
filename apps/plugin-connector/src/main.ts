import { createConnectorServer, deploymentFromEnv } from "./server";

/**
 * 适配服务进程入口。
 *
 * 与平台侧的关系：插件 market 条目（remote_connector 形态）指向本服务，
 * 端点由公司策略下发到项目授权；本服务再用一次调用内的凭据访问 SaaS。
 */
const bind = process.env.HUMANTHREAD_CONNECTOR_BIND?.trim() || "127.0.0.1";
const port = Number(process.env.HUMANTHREAD_CONNECTOR_PORT ?? "8791");
const sharedSecret = process.env.HUMANTHREAD_CONNECTOR_SHARED_SECRET?.trim() ?? "";

if (!sharedSecret) {
  process.stderr.write("connector_refusing_to_start: HUMANTHREAD_CONNECTOR_SHARED_SECRET is required\n");
  process.exit(1);
}

const { registry } = deploymentFromEnv(process.env);
const server = createConnectorServer({ registry, sharedSecret });

server.listen(port, bind, () => {
  const nodes = registry.connectors.flatMap((connector) => connector.nodes.map((node) => node.nodeType));
  process.stdout.write(`connector_listening bind=${bind} port=${port} nodes=${nodes.length}\n`);
  // 只打印节点名，不打印任何连接串或密钥。
  for (const node of nodes) process.stdout.write(`connector_node ${node}\n`);
});

const shutdown = (signal: string) => {
  process.stdout.write(`connector_shutdown signal=${signal}\n`);
  server.close(() => process.exit(0));
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
