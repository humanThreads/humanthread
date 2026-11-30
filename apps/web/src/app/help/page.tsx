import type { Metadata } from "next";
import { HelpCenter } from "./help-center";
import { resolveSourceRepositoryUrl } from "../../lib/workbench/workbench-source-repository";

const UPSTREAM_REPOSITORY_URL = "https://github.com/humanThreads/humanthread";

export const metadata: Metadata = {
  title: "帮助中心 | HumanThread",
  description:
    "HumanThread 帮助文档：平台、MCP、ht 命令行、项目、客户端与 Linux Worker 六个划分的完整使用说明。",
};

export default function HelpPage() {
  const sourceRepositoryUrl = resolveSourceRepositoryUrl() ?? UPSTREAM_REPOSITORY_URL;
  return <HelpCenter sourceRepositoryUrl={sourceRepositoryUrl} />;
}
