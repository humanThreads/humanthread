import Link from "next/link";

export const dynamic = "force-dynamic";

const SECTIONS = [
  { title: "快速开始", body: "从本地检出启动核心工作流；插件市场与商业托管不是前置条件。" },
  { title: "离线安装", body: "支持离线包与本地插件导入；市场不可达时仍可运行。" },
  { title: "版本兼容", body: "固定版本、变更摘要与撤销状态；可拒绝更新继续使用本地版本。" },
  { title: "许可证与安全", body: "只展示公开许可证与安全政策；未验证来源不标记为可信。" },
];

export default function OpenSourcePage() {
  return <main className="mx-auto max-w-4xl space-y-6 p-6">
    <header>
      <p className="text-sm text-[#5d6b83]">HumanThread 开源</p>
      <h1 className="text-2xl font-semibold">本地优先的工作流与 Agent 平台</h1>
      <p className="mt-2 text-[#5d6b83]">开源入口、离线安装与插件发现；托管、计费和在线市场都是可选增强。</p>
    </header>
    <div className="grid gap-4 md:grid-cols-2">
      {SECTIONS.map((section) => <section key={section.title} className="dashboard-card p-4"><h2 className="text-base font-semibold">{section.title}</h2><p className="mt-1 text-sm text-[#5d6b83]">{section.body}</p></section>)}
    </div>
    <footer className="flex flex-wrap gap-2">
      <Link className="dashboard-primary-button" href="/settings">进入工作台</Link>
      <Link className="dashboard-secondary-button" href="/settings/companies">公司插件与市场</Link>
    </footer>
  </main>;
}
