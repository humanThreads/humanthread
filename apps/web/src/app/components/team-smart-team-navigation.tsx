import Link from "next/link";
import { ArrowRight, Bot, PanelsTopLeft, Plus, UserPlus, UsersRound } from "lucide-react";
import styles from "./team-smart-team-navigation.module.css";
import type { SmartTeamEntryActions } from "../../lib/orchestration/smart-team-entry-actions";
import { TeamSmartTeamDelete } from "./team-smart-team-delete";

export interface TeamSmartTeamProject {
  id: string;
  name: string;
  smartTeamCount?: number;
}

/** A project-scoped team shown on the first-level Team entry. */
export interface TeamSmartTeamEntry {
  id: string;
  name: string;
  projectId?: string;
  projectName: string;
  publishedVersion: number;
  revision: number;
  spaceId?: string;
  href?: string;
  roles?: Array<{ kind: "human" | "agent" }>;
}

const fallbackActions: SmartTeamEntryActions = {
  showCreate: true,
  createHref: "/templates#industry-team-templates",
  emptyHint: "还没有团队。到「模板 → 行业团队模板」选一个模板或「新建团队」。",
  aiStaffHint: "AI 员工在「团队 → 成员与角色 → 添加智能体」里绑定。",
  blockedHint: "创建团队需要项目负责人或维护者权限。",
};

/**
 * Only team configuration lives here. "团队工作台" and "派发任务" belong with the
 * home workbench, so they are reached from the first-level Team menu instead of
 * being repeated as a nested tab. "负责项目" replaces the separate 返回项目 /
 * 切换项目 pair, which read as navigation noise.
 */
const subPages = [
  { view: "designer", label: "团队设计", icon: PanelsTopLeft },
  { view: "members", label: "成员与角色", icon: UsersRound },
] as const;

/**
 * Two levels on purpose:
 * - The first-level Team menu lists teams the user can already open, so the
 *   common case does not require drilling through a project first.
 * - The project entry stays as a secondary path for projects that have no team
 *   yet. Templates are a first-level menu (/templates), so this component never
 *   re-nests a template entry inside a project.
 */
export function TeamSmartTeamNavigation({ projects, teams = [], actions = fallbackActions, selectedProjectId, currentView = "designer", teamId, mayManage = true }: {
  projects: TeamSmartTeamProject[];
  teams?: TeamSmartTeamEntry[];
  actions?: SmartTeamEntryActions;
  selectedProjectId?: string | null;
  currentView?: string;
  teamId?: string | null;
  mayManage?: boolean;
}) {
  const selected = projects.find(({ id }) => id === selectedProjectId);
  if (!selected) {
    const roleCount = (team: TeamSmartTeamEntry, kind: "human" | "agent") => team.roles?.filter((role) => role.kind === kind).length ?? 0;
    return <section className={styles.panel} aria-label="智能团队">
      <div className={styles.toolbar}>
        <span className={styles.count}>{teams.length ? `${teams.length} 个团队` : "从模板开始搭建团队"}</span>
        {actions.showCreate
          ? <Link href={actions.createHref} className={styles.create}><Plus aria-hidden="true" className="size-4" />新建团队</Link>
          : <span className="dashboard-footnote">{actions.blockedHint}</span>}
      </div>
      {teams.length ? <nav aria-label="智能团队列表" className={styles.grid}>
        {teams.map((team) => {
          const humans = roleCount(team, "human");
          const agents = roleCount(team, "agent");
          return <article key={`${team.spaceId ?? team.projectId}/${team.id}`} className={styles.card} data-smart-team-card={team.id}>
            <div className={styles.cardTop}>
              <span className={styles.icon}><Bot aria-hidden="true" className="size-4" /></span>
              <div className={styles.heading}>
                <h3 className={styles.name} title={team.name}>{team.name}</h3>
                <p className={styles.project}>{team.projectId ? "所属项目" : "所属空间"} · {team.projectName}</p>
              </div>
              <span className={`${styles.status} ${team.publishedVersion ? styles.published : styles.draft}`}>
                {team.publishedVersion ? `已发布 v${team.publishedVersion}` : "未发布"}
              </span>
            </div>
            <div className={styles.meta}>
              {team.roles?.length ? <>
                <span>{humans} 个人类角色</span>
                <span>{agents} 个智能体角色</span>
              </> : <span>角色与成员待配置</span>}
            </div>
            <div className={styles.actions}>
              <Link href={team.href ?? `/projects/${encodeURIComponent(team.projectId ?? "")}/smart-teams?view=workbench&team=${team.id}`} aria-label={`打开${team.name}`} className={styles.open}>打开<ArrowRight aria-hidden="true" className="size-4" /></Link>
              <Link href={team.href ? `${team.href}&view=members` : `/projects/${encodeURIComponent(team.projectId ?? "")}/smart-teams?view=members&team=${team.id}`} aria-label={`${team.name}成员与角色`} className={styles.secondary}><UserPlus aria-hidden="true" className="size-4" />成员与角色</Link>
              {mayManage ? <TeamSmartTeamDelete {...(team.projectId ? { projectId: team.projectId } : {})} {...(team.spaceId ? { spaceId: team.spaceId } : {})} teamId={team.id} teamName={team.name} revision={team.revision} /> : null}
            </div>
          </article>;
        })}
      </nav> : <div className={styles.empty}><b>还没有智能团队</b><span>{actions.emptyHint}</span></div>}
      {projects.length ? <nav aria-label="智能团队项目入口" className={styles.projects}>
        <span className={styles.projectsLabel} title="这里只展示你可访问的项目入口，点击会打开该项目的智能团队页，不会改变团队绑定">项目入口</span>
        {projects.map((project) => <Link key={project.id} href={`/projects/${encodeURIComponent(project.id)}/smart-teams`} className={styles.projectLink}>
          <Bot aria-hidden="true" className="size-3.5" /><span>{project.name}</span><em>{project.smartTeamCount ? `${project.smartTeamCount} 个团队` : "打开"}</em><ArrowRight aria-hidden="true" className="size-3.5" />
        </Link>)}
      </nav> : <div className={styles.empty}><span>当前空间没有可访问项目。</span></div>}
    </section>;
  }
  const base = `/projects/${encodeURIComponent(selected.id)}/smart-teams`;
  const pages = subPages.filter(({ view }) => Boolean(teamId) && (view === "designer" || (view === "members" && mayManage)));
  return <nav className="dashboard-tabs shrink-0 flex-wrap" aria-label="智能团队页面">
    {pages.map(({ view, label, icon: Icon }) => {
      const params = new URLSearchParams({ view });
      if (teamId && (view === "designer" || view === "members" || view === "dispatch")) params.set("team", teamId);
      return <Link key={view} href={`${base}?${params.toString()}`} className={`dashboard-tab-link${currentView === view ? " is-active" : ""}`}
        aria-current={currentView === view ? "page" : undefined}>
        <Icon aria-hidden="true" className="size-4" />{label}
      </Link>;
    })}
    <Link className="dashboard-tab-link" href={`/projects/${encodeURIComponent(selected.id)}`}>返回项目</Link>
  </nav>;
}
