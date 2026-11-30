/** Communication language applies to platform-facing prose, never protocol data. */
export function workerCommunicationLanguage(inputSnapshot?: unknown): string {
  const raw = inputSnapshot && typeof inputSnapshot === "object" && !Array.isArray(inputSnapshot)
    ? Reflect.get(inputSnapshot, "communicationLanguage")
    : undefined;
  if (typeof raw !== "string" || raw.length > 64 || !/^[a-z0-9-]+$/iu.test(raw.trim())) return "zh-CN";
  try {
    return Intl.getCanonicalLocales(raw.trim())[0] ?? "zh-CN";
  } catch {
    return "zh-CN";
  }
}

export function withWorkerCommunicationLanguage(prompt: string, inputSnapshot?: unknown): string {
  const language = workerCommunicationLanguage(inputSnapshot);
  const label = language.startsWith("zh") ? `中文（${language}）`
    : language.startsWith("en") ? `English (${language})` : language;
  const contract = [
    "## Worker 与平台交流语言",
    `交流语言：${label}`,
    `Use ${label} for all natural-language communication with HumanThread and human participants, regardless of the language used in stage instructions or protocol examples.`,
    "进度消息、检查清单标题和原因、需求确认、人工介入、阻塞说明、结果摘要、验收证据与关闭说明都必须使用上述交流语言。",
    "此约束也适用于 MCP 调用的自然语言字段，包括 request_workflow_intervention、open_workflow_interaction 及页面交互的标题、正文和说明。",
    "代码、命令、文件路径、URL、标识符、协议字段名、枚举值、状态码和原始日志保留原文；需要解释时另用交流语言说明。",
    "交付物正文按任务约定的目标语言生成；交流语言不改变业务内容要求，也不翻译历史记录。",
  ].join("\n");
  return prompt.endsWith(contract) ? prompt : `${prompt}\n\n${contract}`;
}

/** Run configuration survives node outputs and checkpoint reconstruction. */
export function withWorkerCommunicationContext(inputSnapshot: unknown, runInputSnapshot: unknown): Record<string, unknown> {
  const input = inputSnapshot && typeof inputSnapshot === "object" && !Array.isArray(inputSnapshot)
    ? inputSnapshot as Record<string, unknown> : { nodeInput: inputSnapshot };
  return { ...input, communicationLanguage: workerCommunicationLanguage(runInputSnapshot) };
}
