import type { SmartTeamDefinition, SmartTeamRole, SmartTeamRoleKind, SmartTeamStep } from "./smart-team-definition";

export type SmartTeamTemplateId = "saas" | "ecommerce" | "content" | "analytics" | "support" | "manufacturing" | "legal" | "finance" | "recruiting" | "success" | "brand" | "education";
export type SmartTeamTemplateCategory = "研发" | "电商" | "内容" | "数据" | "客服" | "制造" | "法务" | "财务" | "人力" | "客户成功" | "品牌" | "教育";

export interface SmartTeamTemplateSummary {
  readonly id: SmartTeamTemplateId;
  readonly category: SmartTeamTemplateCategory;
  readonly name: string;
  readonly description: string;
  readonly flow: string;
  readonly roleNames: readonly string[];
  readonly roleCount: number;
  readonly stepCount: number;
  readonly gateCount: number;
}

type Template = Pick<SmartTeamTemplateSummary, "id" | "category" | "description" | "flow"> & { definition: SmartTeamDefinition };
type StepData = Pick<SmartTeamStep, "key" | "name" | "dependsOn" | "inputs" | "outputs">;

const role = (key: string, name: string, kind: SmartTeamRoleKind = "agent"): SmartTeamRole => ({ key, name, kind, memberIds: [] });
const agent = (roleKey: string, data: StepData): SmartTeamStep => ({ ...data, kind: "agent", roleKey });
const human = (roleKey: string, data: StepData): SmartTeamStep => ({ ...data, kind: "human", roleKey });
const gate = (roleKey: string, data: StepData): SmartTeamStep => ({ ...data, kind: "gate", roleKey });
const accept = (roleKey: string, data: StepData): SmartTeamStep => ({ ...gate(roleKey, data), finalAcceptance: true });
const platform = (data: StepData): SmartTeamStep => ({ ...data, kind: "platform" });
const handoff = (key: string, name: string, acceptanceKey: string): SmartTeamStep => ({
  key, name, kind: "handoff", dependsOn: [acceptanceKey], inputs: [], outputs: [],
});

const templates: readonly Template[] = [
  {
    id: "saas", category: "研发", description: "适用于 SaaS 代码交付，支持并行开发、隔离测试集成及独立评审。",
    flow: "需求 → 方案 → 并行开发 → 测试 → 评审 → 验收 → 发布交接",
    definition: {
      name: "SaaS 研发团队",
      roles: [role("product", "产品"), role("architect", "架构"), role("developer", "开发"),
        role("tester", "测试"), role("reviewer", "评审"), role("owner", "负责人", "human")],
      steps: [
        human("owner", { key: "clarify", name: "需求澄清", dependsOn: [], inputs: [], outputs: ["requirements"] }),
        agent("product", { key: "prd", name: "写 PRD", dependsOn: ["clarify"], inputs: ["requirements"], outputs: ["prd", "acceptance-checklist"] }),
        gate("owner", { key: "approve-prd", name: "确认 PRD", dependsOn: ["prd"], inputs: ["prd", "acceptance-checklist"], outputs: ["approved-prd"] }),
        agent("architect", { key: "design", name: "技术方案", dependsOn: ["approve-prd"], inputs: ["approved-prd"], outputs: ["technical-design", "rollback-plan"] }),
        gate("owner", { key: "approve-design", name: "方案评审", dependsOn: ["design"], inputs: ["technical-design", "rollback-plan"], outputs: ["approved-design"] }),
        agent("developer", { key: "dev-c1", name: "开发 C1", dependsOn: ["approve-design"], inputs: ["approved-design"], outputs: ["retry-change", "monitoring-evidence"] }),
        agent("developer", { key: "dev-c2", name: "开发 C2", dependsOn: ["approve-design"], inputs: ["approved-design"], outputs: ["fallback-change"] }),
        platform({ key: "test-integration", name: "测试集成", dependsOn: ["dev-c1", "dev-c2"], inputs: ["retry-change", "monitoring-evidence", "fallback-change"], outputs: ["test-build"] }),
        agent("tester", { key: "automated-test", name: "自动化测试", dependsOn: ["test-integration"], inputs: ["test-build", "acceptance-checklist", "rollback-plan"], outputs: ["test-report", "rollback-test"] }),
        agent("reviewer", { key: "independent-review", name: "独立评审", dependsOn: ["automated-test"], inputs: ["test-report", "rollback-test", "test-build"], outputs: ["independent-review-verdict"] }),
        accept("owner", { key: "acceptance", name: "验收", dependsOn: ["independent-review"], inputs: ["acceptance-checklist", "retry-change", "monitoring-evidence", "fallback-change", "test-report", "rollback-test", "independent-review-verdict"], outputs: [] }),
        handoff("release-handoff", "交接发布", "acceptance"),
      ],
    },
  },
  {
    id: "ecommerce", category: "电商", description: "适用于新品与大促运营，支持商品素材、投放方案、授权后的投放回执及运营复盘。",
    flow: "选品 → 卖点 → 详情页 → 活动 → 复盘",
    definition: {
      name: "电商运营团队",
      roles: [role("merchandising", "选品"), role("copywriter", "文案"), role("designer", "设计"), role("campaign", "投放"),
        role("analyst", "经营分析"), role("checker", "商品核验"), role("manager", "店长", "human")],
      steps: [
        human("manager", { key: "brief", name: "明确活动目标与约束", dependsOn: [], inputs: [], outputs: ["campaign-brief"] }),
        agent("merchandising", { key: "selection", name: "选品与货量核对", dependsOn: ["brief"], inputs: ["campaign-brief"], outputs: ["sku-list"] }),
        agent("merchandising", { key: "selling-points", name: "提炼卖点与适用范围", dependsOn: ["selection"], inputs: ["sku-list"], outputs: ["selling-points"] }),
        agent("copywriter", { key: "copy", name: "撰写详情页文案", dependsOn: ["selling-points"], inputs: ["selling-points"], outputs: ["product-copy"] }),
        agent("designer", { key: "assets", name: "制作详情图与活动素材", dependsOn: ["selling-points"], inputs: ["selling-points"], outputs: ["product-assets"] }),
        agent("checker", { key: "listing", name: "核对商品信息与素材", dependsOn: ["copy", "assets"], inputs: ["sku-list", "product-copy", "product-assets"], outputs: ["listing-package"] }),
        agent("campaign", { key: "schedule", name: "编制活动排期", dependsOn: ["listing"], inputs: ["campaign-brief", "listing-package"], outputs: ["campaign-schedule"] }),
        agent("campaign", { key: "channels", name: "整理渠道和预算上限", dependsOn: ["schedule"], inputs: ["campaign-schedule"], outputs: ["channel-plan"] }),
        gate("manager", { key: "approve-campaign", name: "审核商品与投放方案", dependsOn: ["channels"], inputs: ["listing-package", "channel-plan"], outputs: ["approved-campaign"] }),
        human("manager", { key: "record-launch", name: "记录渠道执行回执", dependsOn: ["approve-campaign"], inputs: ["approved-campaign"], outputs: ["channel-receipts"] }),
        agent("analyst", { key: "collect-results", name: "整理活动结果与统计窗口", dependsOn: ["record-launch"], inputs: ["channel-receipts"], outputs: ["campaign-results"] }),
        agent("analyst", { key: "retrospective", name: "撰写活动复盘", dependsOn: ["collect-results"], inputs: ["campaign-brief", "campaign-results"], outputs: ["campaign-retrospective"] }),
        platform({ key: "archive-assets", name: "整理素材复用包", dependsOn: ["retrospective"], inputs: ["listing-package", "campaign-retrospective"], outputs: ["reuse-package"] }),
        accept("manager", { key: "acceptance", name: "验收复盘与复用包", dependsOn: ["archive-assets"], inputs: ["campaign-retrospective", "reuse-package"], outputs: [] }),
      ],
    },
  },
  {
    id: "content", category: "内容", description: "适用于日更、周更与专题内容，覆盖选题、成稿、事实审核和分发排期。",
    flow: "选题 → 脚本 → 成稿 → 审核 → 分发交接",
    definition: {
      name: "内容营销团队",
      roles: [role("planner", "策划"), role("writer", "撰稿"), role("designer", "配图"), role("reviewer", "审核"),
        role("distributor", "分发"), role("editor", "主编", "human")],
      steps: [
        agent("planner", { key: "topic", name: "选题与角度评估", dependsOn: [], inputs: [], outputs: ["topic-proposal"] }),
        gate("editor", { key: "approve-topic", name: "审定选题与风格", dependsOn: ["topic"], inputs: ["topic-proposal"], outputs: ["approved-topic"] }),
        agent("writer", { key: "outline", name: "编写提纲或脚本", dependsOn: ["approve-topic"], inputs: ["approved-topic"], outputs: ["script"] }),
        agent("writer", { key: "draft", name: "完成正文与引用", dependsOn: ["outline"], inputs: ["script"], outputs: ["manuscript"] }),
        agent("designer", { key: "visual", name: "制作配图与署名说明", dependsOn: ["outline"], inputs: ["script"], outputs: ["visual-assets"] }),
        agent("reviewer", { key: "fact-check", name: "审核事实、风格与素材授权", dependsOn: ["draft", "visual"], inputs: ["manuscript", "visual-assets"], outputs: ["editorial-review"] }),
        agent("writer", { key: "revise", name: "完成定稿", dependsOn: ["fact-check"], inputs: ["manuscript", "editorial-review"], outputs: ["final-copy"] }),
        agent("distributor", { key: "schedule", name: "准备各渠道版本与排期", dependsOn: ["revise"], inputs: ["final-copy", "visual-assets"], outputs: ["distribution-plan"] }),
        accept("editor", { key: "acceptance", name: "验收稿件与分发包", dependsOn: ["schedule"], inputs: ["final-copy", "visual-assets", "editorial-review", "distribution-plan"], outputs: [] }),
        handoff("distribution-handoff", "交接分发", "acceptance"),
      ],
    },
  },
  {
    id: "analytics", category: "数据", description: "适用于周报、经营复盘和专题分析，保留指标口径、清洗记录和可复核结论。",
    flow: "口径 → 取数 → 清洗 → 分析 → 图表 → 验收",
    definition: {
      name: "数据分析团队",
      roles: [role("extractor", "取数"), role("cleaner", "清洗"), role("analyst", "分析"), role("visualizer", "可视化"), role("owner", "业务方", "human")],
      steps: [
        agent("analyst", { key: "metric-spec", name: "拟订问题与指标口径", dependsOn: [], inputs: [], outputs: ["metric-spec"] }),
        gate("owner", { key: "approve-metrics", name: "确认口径和数据范围", dependsOn: ["metric-spec"], inputs: ["metric-spec"], outputs: ["approved-metrics"] }),
        agent("extractor", { key: "extract", name: "从已授权来源取数", dependsOn: ["approve-metrics"], inputs: ["approved-metrics"], outputs: ["data-snapshot"] }),
        agent("cleaner", { key: "clean", name: "清洗与标注异常", dependsOn: ["extract"], inputs: ["data-snapshot"], outputs: ["clean-data", "quality-notes"] }),
        agent("analyst", { key: "analyze", name: "分维度分析与对比", dependsOn: ["clean"], inputs: ["clean-data", "approved-metrics"], outputs: ["analysis-findings"] }),
        agent("visualizer", { key: "chart", name: "制作图表与说明", dependsOn: ["analyze"], inputs: ["analysis-findings"], outputs: ["chart-pack"] }),
        agent("analyst", { key: "report", name: "汇总结论、建议与局限", dependsOn: ["chart"], inputs: ["chart-pack", "analysis-findings", "quality-notes"], outputs: ["analysis-report"] }),
        platform({ key: "manifest", name: "整理复现清单", dependsOn: ["report"], inputs: ["data-snapshot", "approved-metrics", "analysis-report"], outputs: ["reproduction-manifest"] }),
        accept("owner", { key: "acceptance", name: "验收分析报告", dependsOn: ["manifest"], inputs: ["analysis-report", "chart-pack", "reproduction-manifest"], outputs: [] }),
      ],
    },
  },
  {
    id: "support", category: "客服", description: "适用于客户工单分类、知识库引用、回复草稿和疑难升级，不自动向客户发送。",
    flow: "工单分类 → 知识检索 → 回复草稿 → 升级或结案建议 → 验收",
    definition: {
      name: "客户成功团队",
      roles: [role("triage", "分类"), role("searcher", "检索"), role("responder", "回复"), role("escalator", "升级"), role("supervisor", "客服主管", "human")],
      steps: [
        platform({ key: "intake", name: "整理工单上下文", dependsOn: [], inputs: [], outputs: ["ticket-context"] }),
        agent("triage", { key: "triage", name: "判定问题类别和优先级", dependsOn: ["intake"], inputs: ["ticket-context"], outputs: ["ticket-triage"] }),
        agent("searcher", { key: "retrieve", name: "检索知识并记录引用", dependsOn: ["triage"], inputs: ["ticket-triage"], outputs: ["knowledge-sources"] }),
        agent("responder", { key: "draft-reply", name: "撰写回复草稿", dependsOn: ["retrieve"], inputs: ["ticket-context", "knowledge-sources"], outputs: ["reply-draft"] }),
        agent("escalator", { key: "check-risk", name: "检查合规及升级条件", dependsOn: ["draft-reply"], inputs: ["ticket-triage", "reply-draft"], outputs: ["escalation-assessment"] }),
        agent("escalator", { key: "prepare-resolution", name: "准备结案或升级交接建议", dependsOn: ["check-risk"], inputs: ["reply-draft", "escalation-assessment"], outputs: ["case-resolution"] }),
        accept("supervisor", { key: "acceptance", name: "确认回复或升级交接", dependsOn: ["prepare-resolution"], inputs: ["case-resolution", "knowledge-sources"], outputs: [] }),
        handoff("support-handoff", "交接客服处理", "acceptance"),
      ],
    },
  },
  {
    id: "legal", category: "法务", description: "适用于合同初审、风险条款核对和用印前合规复核，保留审查依据与人工批准。",
    flow: "合同受理 → 条款审查 → 风险标注 → 修改建议 → 合规批准 → 交接",
    definition: {
      name: "法务合规团队",
      roles: [role("intake", "合同受理"), role("reviewer", "条款审查"), role("counsel", "法务顾问"), role("owner", "法务负责人", "human")],
      steps: [
        human("owner", { key: "intake", name: "收集合同与交易背景", dependsOn: [], inputs: [], outputs: ["contract-package", "deal-context"] }),
        agent("intake", { key: "classify", name: "识别合同类型与适用模板", dependsOn: ["intake"], inputs: ["contract-package"], outputs: ["contract-classification"] }),
        agent("reviewer", { key: "clause-review", name: "逐条核对关键条款", dependsOn: ["classify"], inputs: ["contract-package", "contract-classification"], outputs: ["clause-findings"] }),
        agent("counsel", { key: "risk", name: "标注风险等级与依据", dependsOn: ["clause-review"], inputs: ["clause-findings", "deal-context"], outputs: ["risk-memo"] }),
        agent("counsel", { key: "redline", name: "生成修改建议与替代条款", dependsOn: ["risk"], inputs: ["risk-memo"], outputs: ["redline-suggestions"] }),
        gate("owner", { key: "compliance", name: "合规批准", dependsOn: ["redline"], inputs: ["risk-memo", "redline-suggestions"], outputs: ["compliance-approval"] }),
        accept("owner", { key: "acceptance", name: "验收审查意见与批准记录", dependsOn: ["compliance"], inputs: ["risk-memo", "redline-suggestions", "compliance-approval"], outputs: [] }),
        handoff("legal-handoff", "交接用印/签署", "acceptance"),
      ],
    },
  },
  {
    id: "finance", category: "财务", description: "适用于月度经营分析、预算差异核对和管理层汇报，保留口径、对账与复核证据。",
    flow: "取数申请 → 对账 → 差异分析 → 报告 → 复核 → 验收",
    definition: {
      name: "财务分析团队",
      roles: [role("accountant", "核算"), role("analyst", "财务分析"), role("controller", "财务负责人", "human")],
      steps: [
        human("controller", { key: "scope", name: "确认分析范围与口径", dependsOn: [], inputs: [], outputs: ["analysis-scope"] }),
        agent("accountant", { key: "collect", name: "收集账务与预算数据", dependsOn: ["scope"], inputs: ["analysis-scope"], outputs: ["finance-data"] }),
        agent("accountant", { key: "reconcile", name: "核对总账与明细", dependsOn: ["collect"], inputs: ["finance-data"], outputs: ["reconciliation"] }),
        agent("analyst", { key: "variance", name: "分析预算与实际差异", dependsOn: ["reconcile"], inputs: ["reconciliation", "analysis-scope"], outputs: ["variance-analysis"] }),
        agent("analyst", { key: "report", name: "撰写经营分析报告", dependsOn: ["variance"], inputs: ["variance-analysis"], outputs: ["finance-report"] }),
        gate("controller", { key: "review", name: "复核报告与调整建议", dependsOn: ["report"], inputs: ["finance-report", "reconciliation"], outputs: ["finance-signoff"] }),
        accept("controller", { key: "acceptance", name: "验收报告与对账证据", dependsOn: ["review"], inputs: ["finance-report", "reconciliation", "finance-signoff"], outputs: [] }),
      ],
    },
  },
  {
    id: "recruiting", category: "人力", description: "适用于岗位需求澄清、候选人筛选、面试安排和 offer 复核，保留评价依据与人工批准。",
    flow: "岗位澄清 → 寻访 → 筛选 → 面试 → offer 复核 → 验收",
    definition: {
      name: "招聘协作团队",
      roles: [role("recruiter", "招聘"), role("sourcer", "寻访"), role("interviewer", "面试官"), role("hiring", "用人负责人", "human")],
      steps: [
        human("hiring", { key: "intake", name: "确认岗位画像与预算", dependsOn: [], inputs: [], outputs: ["role-brief"] }),
        agent("recruiter", { key: "jd", name: "撰写岗位说明与筛选标准", dependsOn: ["intake"], inputs: ["role-brief"], outputs: ["job-description", "screening-rubric"] }),
        agent("sourcer", { key: "source", name: "整理候选人来源与初筛名单", dependsOn: ["jd"], inputs: ["job-description", "screening-rubric"], outputs: ["candidate-shortlist"] }),
        agent("recruiter", { key: "screen", name: "完成电话初筛记录", dependsOn: ["source"], inputs: ["candidate-shortlist"], outputs: ["screen-notes"] }),
        agent("interviewer", { key: "interview", name: "汇总面试评价", dependsOn: ["screen"], inputs: ["screen-notes", "screening-rubric"], outputs: ["interview-feedback"] }),
        gate("hiring", { key: "offer", name: "复核 offer 与薪酬范围", dependsOn: ["interview"], inputs: ["interview-feedback", "role-brief"], outputs: ["offer-approval"] }),
        accept("hiring", { key: "acceptance", name: "验收招聘记录与批准", dependsOn: ["offer"], inputs: ["screen-notes", "interview-feedback", "offer-approval"], outputs: [] }),
      ],
    },
  },
  {
    id: "success", category: "客户成功", description: "适用于客户健康度检查、续约风险识别和季度业务复盘，不自动对外发送。",
    flow: "健康检查 → 风险清单 → 成功计划 → 季度复盘 → 验收",
    definition: {
      name: "客户成功运营团队",
      roles: [role("csm", "客户成功"), role("analyst", "健康分析"), role("support", "支持"), role("owner", "客户负责人", "human")],
      steps: [
        human("owner", { key: "scope", name: "确认客户范围与目标", dependsOn: [], inputs: [], outputs: ["account-scope"] }),
        agent("analyst", { key: "health", name: "评估使用与健康度", dependsOn: ["scope"], inputs: ["account-scope"], outputs: ["health-report"] }),
        agent("csm", { key: "risks", name: "识别续约与流失风险", dependsOn: ["health"], inputs: ["health-report"], outputs: ["risk-list"] }),
        agent("csm", { key: "plan", name: "制定客户成功计划", dependsOn: ["risks"], inputs: ["risk-list"], outputs: ["success-plan"] }),
        agent("support", { key: "issues", name: "汇总未结支持问题", dependsOn: ["health"], inputs: ["health-report"], outputs: ["open-issues"] }),
        agent("csm", { key: "qbr", name: "撰写季度业务复盘", dependsOn: ["plan", "issues"], inputs: ["success-plan", "open-issues"], outputs: ["qbr-deck"] }),
        gate("owner", { key: "review", name: "复核客户计划与复盘", dependsOn: ["qbr"], inputs: ["qbr-deck", "success-plan"], outputs: ["account-approval"] }),
        accept("owner", { key: "acceptance", name: "验收客户计划与复盘", dependsOn: ["review"], inputs: ["qbr-deck", "account-approval"], outputs: [] }),
      ],
    },
  },
  {
    id: "brand", category: "品牌", description: "适用于品牌传播主题、核心信息、渠道素材和发布前风险复核。",
    flow: "传播 brief → 核心信息 → 素材 → 渠道计划 → 风险复核 → 验收",
    definition: {
      name: "品牌公关团队",
      roles: [role("planner", "品牌策划"), role("copywriter", "文案"), role("designer", "视觉"), role("reviewer", "公关审核"), role("owner", "品牌负责人", "human")],
      steps: [
        human("owner", { key: "brief", name: "确认传播目标与受众", dependsOn: [], inputs: [], outputs: ["comms-brief"] }),
        agent("planner", { key: "message", name: "提炼核心信息与叙事", dependsOn: ["brief"], inputs: ["comms-brief"], outputs: ["messaging-house"] }),
        agent("copywriter", { key: "copy", name: "撰写新闻稿与社媒文案", dependsOn: ["message"], inputs: ["messaging-house"], outputs: ["press-copy"] }),
        agent("designer", { key: "visual", name: "制作传播主视觉", dependsOn: ["message"], inputs: ["messaging-house"], outputs: ["key-visual"] }),
        agent("planner", { key: "channels", name: "编制渠道与发布时间", dependsOn: ["copy", "visual"], inputs: ["press-copy", "key-visual"], outputs: ["channel-plan"] }),
        agent("reviewer", { key: "risk", name: "复核舆情与合规风险", dependsOn: ["channels"], inputs: ["press-copy", "key-visual", "channel-plan"], outputs: ["risk-review"] }),
        gate("owner", { key: "approve", name: "批准发布", dependsOn: ["risk"], inputs: ["risk-review", "channel-plan"], outputs: ["publish-approval"] }),
        accept("owner", { key: "acceptance", name: "验收传播包与批准", dependsOn: ["approve"], inputs: ["press-copy", "key-visual", "risk-review", "publish-approval"], outputs: [] }),
        handoff("brand-handoff", "交接渠道发布", "acceptance"),
      ],
    },
  },
  {
    id: "education", category: "教育", description: "适用于课程目标拆解、内容开发、练习设计和教研审核，保留版本与审核记录。",
    flow: "学习目标 → 大纲 → 内容 → 练习 → 教研审核 → 验收",
    definition: {
      name: "课程设计团队",
      roles: [role("designer", "课程设计"), role("writer", "内容开发"), role("reviewer", "教研"), role("owner", "学科负责人", "human")],
      steps: [
        human("owner", { key: "goals", name: "确认学习目标与受众", dependsOn: [], inputs: [], outputs: ["learning-goals"] }),
        agent("designer", { key: "outline", name: "设计课程大纲与课时", dependsOn: ["goals"], inputs: ["learning-goals"], outputs: ["course-outline"] }),
        agent("writer", { key: "content", name: "开发讲义与示例", dependsOn: ["outline"], inputs: ["course-outline"], outputs: ["lesson-content"] }),
        agent("designer", { key: "practice", name: "设计练习与评估题", dependsOn: ["content"], inputs: ["lesson-content", "learning-goals"], outputs: ["practice-set"] }),
        agent("reviewer", { key: "pedagogy", name: "审核难度、准确性与一致性", dependsOn: ["practice"], inputs: ["lesson-content", "practice-set"], outputs: ["review-notes"] }),
        gate("owner", { key: "approve", name: "教研终审", dependsOn: ["pedagogy"], inputs: ["review-notes", "course-outline"], outputs: ["course-approval"] }),
        accept("owner", { key: "acceptance", name: "验收课程包", dependsOn: ["approve"], inputs: ["lesson-content", "practice-set", "review-notes", "course-approval"], outputs: [] }),
      ],
    },
  },
  {
    id: "manufacturing", category: "制造", description: "适用于图纸和物料清单变化后的工艺评估、质检校验及变更会签。",
    flow: "图纸与 BOM → 工艺路线 → 可制造性校验 → 会签 → 发布交接",
    definition: {
      name: "制造工艺团队",
      roles: [role("planner", "工艺"), role("materials", "BOM"), role("checker", "校验"), role("writer", "文档"),
        role("engineer", "工艺工程师", "human"), role("quality", "质量负责人", "human")],
      steps: [
        human("engineer", { key: "intake", name: "登记图纸与变更范围", dependsOn: [], inputs: [], outputs: ["drawing-revision"] }),
        agent("materials", { key: "bom", name: "校验图纸与 BOM 版本", dependsOn: ["intake"], inputs: ["drawing-revision"], outputs: ["verified-bom"] }),
        gate("engineer", { key: "approve-baseline", name: "确认工艺输入基线", dependsOn: ["bom"], inputs: ["drawing-revision", "verified-bom"], outputs: ["process-baseline"] }),
        agent("planner", { key: "route", name: "编制工艺路线与工序要求", dependsOn: ["approve-baseline"], inputs: ["process-baseline"], outputs: ["process-route"] }),
        agent("checker", { key: "check", name: "检查可制造性与风险", dependsOn: ["route"], inputs: ["process-route", "verified-bom"], outputs: ["manufacturability-review"] }),
        agent("writer", { key: "instructions", name: "拟订作业指导与质检要求", dependsOn: ["check"], inputs: ["process-route", "manufacturability-review"], outputs: ["work-instructions"] }),
        gate("quality", { key: "approve-quality", name: "会签质量措施", dependsOn: ["instructions"], inputs: ["work-instructions", "manufacturability-review"], outputs: ["quality-signoff"] }),
        agent("writer", { key: "package", name: "汇编工艺变更包", dependsOn: ["approve-quality"], inputs: ["process-route", "work-instructions", "quality-signoff"], outputs: ["change-package"] }),
        platform({ key: "traceability", name: "登记变更版本索引", dependsOn: ["package"], inputs: ["drawing-revision", "change-package"], outputs: ["change-manifest"] }),
        accept("engineer", { key: "acceptance", name: "验收工艺变更与会签证据", dependsOn: ["traceability"], inputs: ["change-package", "change-manifest", "quality-signoff"], outputs: [] }),
        handoff("manufacturing-handoff", "交接工艺发布", "acceptance"),
      ],
    },
  },
];

const definitions: ReadonlyMap<string, SmartTeamDefinition> = new Map(
  templates.map(({ id, definition }) => [id, definition]),
);
const summaries: readonly SmartTeamTemplateSummary[] = Object.freeze(templates.map((template) => {
  const { definition, id, category, description, flow } = template;
  return Object.freeze({
    id, category, description, flow, name: definition.name,
    roleNames: Object.freeze(definition.roles.map(({ name }) => name)),
    roleCount: definition.roles.length,
    stepCount: definition.steps.length,
    gateCount: definition.steps.filter(({ kind }) => kind === "gate").length,
  });
}));

export function listSmartTeamTemplates(): readonly SmartTeamTemplateSummary[] {
  return summaries;
}

/** Returns a fresh unbound draft; it does not publish a version or start a run. */
export function createSmartTeamTemplateDraft(templateId: string): SmartTeamDefinition | undefined {
  const definition = definitions.get(templateId);
  if (!definition) return undefined;
  return {
    name: definition.name,
    roles: definition.roles.map((entry) => ({ ...entry, memberIds: [] })),
    steps: definition.steps.map((step) => ({
      ...step, dependsOn: [...step.dependsOn], inputs: [...step.inputs], outputs: [...step.outputs],
    })),
  };
}
