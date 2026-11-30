"use client";

import type { SmartTeamDefinition, SmartTeamTemplateId, SmartTeamTemplateSummary } from "@humanthread/orchestration-core";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./smart-team-templates.module.css";

export type SmartTeamTemplateEntry = { summary: SmartTeamTemplateSummary; definition: SmartTeamDefinition };
const categories = ["研发", "电商", "内容", "数据", "客服", "制造", "法务", "财务", "人力", "客户成功", "品牌", "教育"] as const;
const letters: Record<SmartTeamTemplateId, string> = { saas: "S", ecommerce: "E", content: "M", analytics: "D", support: "C", manufacturing: "F", legal: "L", finance: "F", recruiting: "R", success: "S", brand: "B", education: "E" };
const examples: Record<SmartTeamTemplateId, string> = { saas: "2.5 天", ecommerce: "1.5 天", content: "1 天", analytics: "0.5 天", support: "2 小时", manufacturing: "3 天", legal: "2 天", finance: "1 天", recruiting: "5 天", success: "2 天", brand: "3 天", education: "4 天" };
const uses: Record<SmartTeamTemplateId, string> = { saas: "代码交付", ecommerce: "电商运营", content: "内容分发", analytics: "数据分析", support: "客户支持", manufacturing: "工艺交付", legal: "合同审查", finance: "经营分析", recruiting: "招聘协作", success: "客户续约", brand: "品牌传播", education: "课程开发" };
const highlights: Record<SmartTeamTemplateId, string[]> = {
  saas: ["需求澄清与验收标准", "技术方案与人评审", "两个开发分支并行", "自动化测试与独立评审"],
  ecommerce: ["选品与卖点提炼", "详情页文案与配图", "活动节奏与投放", "复盘报告与素材归档"],
  content: ["选题与角度评估", "脚本与初稿生成", "风格与事实审核", "多平台分发排期"],
  analytics: ["口径确认与取数", "清洗与异常标注", "多维分析与图表", "结论与建议复核"],
  support: ["工单分类与优先级", "知识库检索引用", "回复草稿与合规检查", "疑难带上下文升级"],
  manufacturing: ["图纸与 BOM 校验", "工艺路线生成", "可制造性检查", "变更会签与交接"],
  legal: ["合同类型与条款审查", "风险等级与依据", "修改建议与替代条款", "合规批准与用印交接"],
  finance: ["口径与范围确认", "总账明细对账", "预算差异分析", "报告复核与验收"],
  recruiting: ["岗位画像与筛选标准", "候选人寻访与初筛", "面试评价汇总", "offer 复核与验收"],
  success: ["客户健康度评估", "续约与流失风险", "客户成功计划", "季度复盘与验收"],
  brand: ["传播目标与核心信息", "新闻稿与主视觉", "渠道与发布时间", "舆情合规复核"],
  education: ["学习目标与课程大纲", "讲义与练习设计", "教研审核", "课程包验收"],
};

function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }, []);
  return <dialog ref={ref} className={styles.dialog} aria-labelledby="team-template-dialog-title" onCancel={(event) => { event.preventDefault(); close(); }}>
    <div className={styles.dialogHead}><h2 id="team-template-dialog-title">{title}</h2><button className={styles.button} type="button" onClick={close}>关闭</button></div>
    {children}
  </dialog>;
}

export function SmartTeamTemplates({ projectId, projectName, spaceId, spaceName, teamCount, mayManage, templates, manualTrialId, flush = false }: {
  projectId?: string; projectName?: string; spaceId?: string; spaceName?: string; teamCount: number; mayManage: boolean; templates: readonly SmartTeamTemplateEntry[]; manualTrialId?: string; flush?: boolean;
}) {
  const router = useRouter();
  const [category, setCategory] = useState<(typeof categories)[number] | "全部">("全部");
  const [query, setQuery] = useState("");
  const [byName, setByName] = useState(false);
  const [preview, setPreview] = useState<SmartTeamTemplateEntry | null>(null);
  const [blank, setBlank] = useState(false);
  const [name, setName] = useState("");
  const [operation, setOperation] = useState<string | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const scopeId = projectId ?? spaceId ?? "";
  const project = encodeURIComponent(scopeId);
  const endpoint = spaceId ? `/api/spaces/${encodeURIComponent(spaceId)}/smart-teams` : `/api/projects/${project}/smart-teams`;
  const hub = spaceId ? "/teams" : `/projects/${project}/smart-teams`;
  const selection = templates.filter(({ summary }) => (category === "全部" || summary.category === category) &&
    summary.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  if (byName) selection.sort((a, b) => a.summary.name.localeCompare(b.summary.name, "zh-CN"));

  async function create(templateId?: string) {
    const normalizedName = name.trim();
    if (!mayManage || busy.current || (!templateId && !normalizedName)) return;
    busy.current = true;
    setOperation(templateId ?? "blank");
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "create", ...(templateId ? { templateId } : { name: normalizedName }) }),
      });
      const result = await response.json() as { ok?: boolean; error?: string; result?: { id?: string } };
      const id = result.result?.id;
      if (!response.ok || !result.ok || !id || !/^[0-9a-f]{32}$/.test(id)) {
        setError(result.error || "创建团队草稿失败，请重试");
        return;
      }
      router.push(spaceId ? `/teams/${encodeURIComponent(id)}?spaceId=${encodeURIComponent(spaceId)}` : `${hub}?view=designer&team=${encodeURIComponent(id)}`);
    } catch {
      setError("无法连接团队服务，请稍后重试");
    } finally {
      busy.current = false;
      setOperation(null);
    }
  }

  function openBlank() { setName(""); setError(""); setBlank(true); }
  const canCreate = mayManage && operation === null;
  return <section className={`${styles.screen}${flush ? ` ${styles.screenFlush}` : ""}`} aria-label="行业团队模板" data-smart-team-page="03">
    <header className={styles.top}>
      <div><div className={styles.crumb}>HumanThread · 团队模板</div><h1>选一个行业团队，今天就能开工<small>模板自带角色、工序、门禁与交付物；应用时会创建对应智能体并绑定角色，校验通过才可派发</small></h1></div>
      <div className={styles.actions}><Link className={styles.chip} href={hub}>我的团队 {teamCount}</Link>
        {manualTrialId && <button className={styles.button} type="button" disabled={!canCreate} onClick={() => void create(manualTrialId)}>人工证据验收（试点）</button>}
        <button className={styles.button} type="button" disabled>导入 · 未接入</button>
        <button className={`${styles.button} ${styles.primary}`} type="button" onClick={openBlank} disabled={!canCreate}>＋ 新建团队</button>
      </div>
    </header>
    <div className={styles.filters}>
      <div className={styles.actions} aria-label="行业筛选">
        {(["全部", ...categories] as const).map((item) => <button key={item} type="button" className={`${styles.chip} ${item === category ? styles.dark : ""}`} onClick={() => setCategory(item)} aria-pressed={item === category}>{item} {item === "全部" ? templates.length : templates.filter(({ summary }) => summary.category === item).length}</button>)}
      </div>
      <div className={styles.search}><input type="search" aria-label="搜索团队" placeholder="搜索团队" className={styles.chip} value={query} onChange={(event) => setQuery(event.target.value)} />
        <button type="button" className={styles.chip} aria-pressed={byName} onClick={() => setByName(!byName)}>{byName ? "按默认排序" : "按名称排序"}</button>
      </div>
    </div>
    {!mayManage && <p className={styles.notice} role="status">当前为只读，可预览模板，不能创建团队。</p>}
    {error && !blank && <div className={styles.error} role="alert">{error}</div>}
    <div className={styles.cards}>
      {selection.map(({ summary, definition }) => {
        const headingId = `smart-team-template-${summary.id}`;
        const recommended = summary.id === "saas";
        return <article className={`${styles.card} ${styles.template}`} aria-labelledby={headingId} key={summary.id}>
          {recommended && <span className={styles.recommend}>推荐</span>}
          <div className={styles.cardTop}><span className={`${styles.symbol} ${styles[summary.id]}`} aria-hidden="true">{letters[summary.id]}</span>
            <div><h2 id={headingId}>{summary.name}</h2><p>{summary.flow}</p></div>
          </div>
          <div className={styles.roles}>{definition.roles.map((role) => <span key={role.key} className={`${styles.chip} ${role.kind === "human" ? styles.human : styles.agent}`}>{recommended && role.key === "developer" ? "开发×2" : role.name}</span>)}</div>
          <p className={styles.description}>{summary.description}</p>
          <ul className={styles.highlights}>{highlights[summary.id].map((item) => <li key={item}>· {item}</li>)}</ul>
          <div className={styles.stats}>
            {[[summary.roleCount, "角色"], [summary.stepCount, "工序"], [summary.gateCount, "人工门禁"], [examples[summary.id], summary.id === "support" ? "示例响应" : "示例用时"]].map(([value, label]) => <div key={label}><b>{value}</b><span>{label}</span></div>)}
          </div>
          <footer className={styles.cardFooter}><span>适用于：{uses[summary.id]}</span>
            <button className={`${styles.button} ${recommended ? styles.primary : ""}`} type="button" disabled={!canCreate} onClick={() => void create(summary.id)}>{operation === summary.id ? "正在创建…" : "使用模板"}</button>
            <button className={styles.button} type="button" onClick={() => { setError(""); setPreview({ summary, definition }); }}>预览</button>
          </footer>
        </article>;
      })}
      {!selection.length && <div className={`${styles.card} ${styles.empty}`} role="status">没有符合条件的团队模板</div>}
    </div>
    <footer className={`${styles.card} ${styles.blank}`}>
      <span className={styles.plus} aria-hidden="true">＋</span><div><b>没有合适的？从空白搭一个</b><p>创建团队草稿，配置角色、工序和门禁，再发布可派发版本</p></div>
      <div className={styles.actions}><button className={styles.chip} type="button" disabled>从现有团队复制 · 未接入</button>
        <button className={styles.chip} type="button" onClick={openBlank} disabled={!canCreate}>从空白创建</button><span className={styles.chip}>当前项目 · {projectName}</span></div>
    </footer>
    {preview && <Dialog title={`预览 ${preview.summary.name}`} close={() => setPreview(null)}>
      <p>{preview.summary.description} 此预览不创建团队，不启动任务。</p>
      <ol className={styles.previewList}>{preview.definition.steps.map((step) => <li key={step.key}><b>{step.name}</b>
        <span>{step.kind === "gate" ? "人工门禁" : step.kind === "handoff" ? "交接（不部署）" : step.roleKey ? preview.definition.roles.find((role) => role.key === step.roleKey)?.name : "平台"}</span>
        {step.dependsOn.length > 0 && <small>前置：{step.dependsOn.map((key) => preview.definition.steps.find((item) => item.key === key)?.name ?? key).join("、")}</small>}</li>)}</ol>
    </Dialog>}
    {blank && <Dialog title="新建团队草稿" close={() => { if (!operation) { setBlank(false); setError(""); } }}>
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void create(); }}>
        <label>团队名称<input value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required /></label>
        {error && <div className={styles.error} role="alert">{error}</div>}
        <button className={`${styles.button} ${styles.primary}`} type="submit" disabled={!canCreate || !name.trim()}>{operation === "blank" ? "正在创建…" : "创建草稿"}</button>
      </form>
    </Dialog>}
  </section>;
}
