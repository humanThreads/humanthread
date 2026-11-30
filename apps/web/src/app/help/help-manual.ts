import {
  HELP_MANUAL,
  type HelpManualBlock,
  type HelpManualDivision,
  type HelpManualLeafBlock,
  type HelpManualSection,
} from "./help-manual-data";

const MCP_WEB_ONLY_SECTION: HelpManualSection = {
  id: "mcp-web-only",
  title: "必须回到 Web 工作台",
  blocks: [
    {
      kind: "lead",
      text: "MCP 当前覆盖单对象任务、文档、项目路线图、知识检索和活跃人工交互，不覆盖完整项目控制面。以下任务必须回到 Web 工作台完成。",
    },
    {
      kind: "table",
      variant: "grid",
      head: ["能力范围", "当前入口"],
      rows: [
        ["Loop 定义、版本、发布与绑定", "Web 的 Loop 与项目设置页面"],
        ["任务启动 Loop", "MCP 的 `start_task_loop`；必须显式指定已就绪执行目标。新命令会取消同任务的活动 Loop，同一 `commandId` 重放返回原 Run"],
        ["Loop 运行日志、输入快照、失败恢复和导出", "Web 的 Loop 运行记录"],
        ["任务关系、子任务、任务文档与附件关联", "Web 任务详情的关联页签"],
        ["项目基础信息、成员、仓库、Worker 池和 Loop 绑定", "Web 项目设置"],
        ["项目定时任务的创建、编辑、启停和历史运行", "Web 项目定时任务"],
        ["通知、审批、报表和模板", "Web 对应菜单；活跃 Loop 的特定人工交互除外"],
        ["文档修订、目录管理、权限、回收站和删除恢复", "Web 文档中心"],
        ["账号、安全、设备、MCP 凭据、公司管理和平台设置", "Web 设置；高风险能力不通过 MCP 自动执行"],
      ],
    },
    {
      kind: "note",
      text: "当 AI 客户端找不到对应工具时，应引导用户明确回到上述 Web 入口，不要尝试用名字相近的工具替代。",
    },
  ],
};

function applyMcpReviewCorrections(division: HelpManualDivision): HelpManualDivision {
  const sections = division.sections.map((section): HelpManualSection => {
    if (section.id === "mcp") {
      return {
        ...section,
        blocks: [
          {
            kind: "lead",
            text: "通过 MCP（Model Context Protocol），外部 AI 客户端可以查看空间和项目，并在同一权限边界内处理任务、文档和知识。所有调用复用平台的权限与审计规则。",
          },
          {
            kind: "steps",
            items: [
              "进入「设置 → MCP 凭据」，填写名称后点「生成凭据」。",
              "完整 Token 只显示一次，立即复制到受信任的客户端并保存在客户端的密钥存储或环境变量中。",
              "按下方 Codex 命令或其他客户端的 Streamable HTTP 字段完成配置；Token 不要写入配置文件。",
              "重启客户端会话，让客户端重新发现 `humanthread` Server 和工具列表。",
              "先调用 `list_spaces` 和 `list_projects` 确认权限范围正确，再执行写操作。",
              "不再需要时回到凭据列表点「撤销」，已发出的 Token 立即失效。",
            ],
          },
        ],
      };
    }

    if (section.id === "mcp-config") {
      return {
        ...section,
        blocks: [
          {
            kind: "code",
            text: "# Codex：先在客户端环境中设置 HUMANTHREAD_MCP_TOKEN，再执行\nexport HUMANTHREAD_MCP_TOKEN='<从设置页复制的 Token>'\ncodex mcp add humanthread \\\n  --url https://www.humanthread.cn/api/mcp \\\n  --bearer-token-env-var HUMANTHREAD_MCP_TOKEN\n\n# 其他支持 Streamable HTTP 的客户端使用以下字段\nserver name: humanthread\nMCP URL: https://www.humanthread.cn/api/mcp\nHTTP header: Authorization: Bearer <Token>\nprotocol request: POST JSON-RPC (stateless)\nprivate deployment: replace the URL with the address shown in Settings -> MCP Credentials",
          },
        ],
      };
    }

    if (section.id === "mcp-tools") {
      return {
        ...section,
        blocks: [
          ...section.blocks,
          {
            kind: "paragraph",
            text: "任务 Loop 启动：`start_task_loop` 需要 `commandId`、`taskId` 和明确的 Local Agent 或 Linux Worker Pool。新命令会先取消同任务的活动 Loop 并使旧 Agent 租约失效；同一 `commandId` 重放返回原 Run，不重复启动。",
          },
          {
            kind: "paragraph",
            text: "补充边界：`assign_task_branch` 仅在开发模式部署中可用；`get_project_environment_secrets` 只按白名单返回加密信封，不是普通用户的明文环境变量查看入口。",
          },
        ],
      };
    }

    if (section.id === "mcp-permission") {
      return {
        ...section,
        blocks: section.blocks.map((block): HelpManualBlock =>
          block.kind === "list"
            ? {
                ...block,
                items: [
                  "凭据属于个人账号，只能触及你有权访问的空间与项目，不会因为客户端不同而放大权限。",
                  "创建项目、创建任务和创建文档通常不需要 `expectedVersion`；部分创建命令要求调用方提供 `commandId`。",
                  "更新项目路线图、项目状态或项目简称时，使用项目最新 `version` 作为 `expectedVersion`。",
                  "更新任务字段、排期、负责人、参与人、阻塞、状态、验收证据或派发 Agent 时，使用任务最新 `version` 作为 `expectedVersion`。",
                  "更新或追加文档时使用文档最新 `version`；移动或重命名文档不使用 `expectedVersion`，也不会创建新修订。",
                  "准备和提交知识批次使用 `jobId`、`templateDigest`、`submissionId` 等业务键，不依赖任务或文档版本号。",
                  "撤销凭据后所有调用立即失败；凭据列表保留创建时间与最近使用时间。",
                ],
              }
            : block,
        ),
      };
    }

    return section;
  });
  const permissionIndex = sections.findIndex((section) => section.id === "mcp-permission");

  return {
    ...division,
    tagline: "让受信任客户端在权限内完成工作",
    sections: permissionIndex >= 0
      ? [...sections.slice(0, permissionIndex), MCP_WEB_ONLY_SECTION, ...sections.slice(permissionIndex)]
      : sections,
  };
}

// The reviewed sample documents 11菜单。线上工作台还有两个独立入口
// （在线会话、运行记录），样例把它们折叠在 Agent / Loop 菜单里。
// 这里补成独立菜单，保证手册与 WORKBENCH_NAV_ITEMS 一一对应。
const ADDED_MENUS: readonly HelpManualBlock[] = [
  {
    kind: "menu",
    id: "menu-live-sessions",
    title: "会话",
    blocks: [
      {
        kind: "paragraph",
        text: "**作用**：在浏览器里查看并接管正在执行的 Agent / Worker 会话，确认谁在控制、执行端是否在线。",
      },
      {
        kind: "list",
        items: [
          "**执行上下文**：空间、项目、任务、执行目标与策略，进入会话前先确认作用范围。",
          "**执行目标**：Agent 或 Worker、设备与 Worker Pool、模型站点、模型与推理强度。",
          "**进行中会话**：按在线 / 接入中 / 历史区分状态，切换会话查看对应终端。",
          "**终端与事件**：输入直接进入 PTY，同时可查看会话事件、Relay 与 journal 状态。",
          "**连接控制**：释放控制、重新连接、关闭会话；控制权可以随时收回。",
          "**隐私边界**：平台只代理活动会话的终端字节、控制权和在线状态，不保存会话正文。",
        ],
      },
      {
        kind: "paragraph",
        text: "**不该用它的场景**：会话是执行通道，不替代任务状态；关闭会话不等于任务完成，交付结论仍以任务验收为准。",
      },
    ],
  },
  {
    kind: "menu",
    id: "menu-loop-runs",
    title: "运行",
    blocks: [
      {
        kind: "paragraph",
        text: "**作用**：集中查看 Loop 的运行结果与节点进度，用来判断哪条线路稳定、哪里正在等待确认。",
      },
      {
        kind: "list",
        items: [
          "**指标**：运行记录数、成功率、等待确认、平均耗时。",
          "**状态筛选**：全部 / 运行中 / 成功 / 失败 / 等待确认。",
          "**记录内容**：Run ID、Loop 版本、所属任务、触发方式、执行目标与设备、状态与耗时、开始时间。",
          "**运行详情**：运行日志与输入快照可查看，用于复盘当时的输入与输出。",
          "**导出**：按筛选导出记录、导出 CSV、导出运行快照，用于归档或离线分析。",
        ],
      },
      {
        kind: "paragraph",
        text: "**不该用它的场景**：运行成功不等于任务完成；需要人工取舍时在审批处理，验收证据不足时不要直接关闭任务。",
      },
    ],
  },
];

// 样例里的「设置」菜单只写了一行作用，没有功能清单和边界说明。
// 这里按线上八个设置分页补齐，保证每个菜单都满足同一份说明契约。
const SETTINGS_MENU_SUPPLEMENT: readonly HelpManualLeafBlock[] = [
  {
    kind: "list",
    items: [
      "**个人资料**：头像、姓名、账号状态与最近活跃时间。",
      "**安全**：修改密码；查看登录设备并让其他设备立即退出。",
      "**Agent 设备**：授权 / 撤销设备、生成登录式绑定码（10 分钟有效）、轮换 Agent Token（明文只显示一次）。",
      "**MCP 凭据**：创建与撤销个人凭据，完整 Token 只显示一次。",
      "**公司管理**：公司目录、成员与角色；owner/admin 在“执行网关”中管理 Worker 和运行镜像。",
      "**平台设置**（仅站点管理员）：站点域名、文件存储与执行网关使用的 Worker 镜像目录。",
    ],
  },
  {
    kind: "paragraph",
    text: "**不该用它的场景**：设置只维护配置和凭据，不承载交付状态；改完权限或凭据后要回到任务、项目或运行记录里验证实际效果。",
  },
];

// The manual closes with contact channels. The sample documents end at the
// capability table; this appendix is product-owned and therefore appended here
// instead of being written back into the generated sample data.
const CONTACT_DIVISION: HelpManualDivision = {
  id: "contact",
  title: "联系我们",
  tagline: "微信群与邮件支持",
  sections: [
    {
      id: "contact-channels",
      title: "",
      blocks: [
        {
          kind: "lead",
          text: "文档没覆盖到的场景、需要协助排查的问题，或者想参与共建，可以通过下面两种方式联系。",
        },
        {
          kind: "contact",
          wechatImageSrc: "/media/contact/wechat-group.jpg",
          wechatImageAlt: "HumanThread 微信交流群二维码",
          email: "concats@humanthread.cn",
        },
        {
          kind: "note",
          text: "反馈问题时请附上页面路径、操作时间和脱敏后的错误摘要；不要在群里发送密码、Token、Cookie 或数据库连接串。",
        },
      ],
    },
  ],
};

export const HELP_MANUAL_COMPLETE: readonly HelpManualDivision[] = [
  ...HELP_MANUAL.map((division) =>
    division.id === "mcp"
      ? applyMcpReviewCorrections(division)
      : division.id === "platform"
      ? {
          ...division,
          sections: division.sections.map((section) =>
            section.id === "platform-menus"
              ? {
                  ...section,
                  blocks: [
                    ...section.blocks.map((block): HelpManualBlock =>
                      block.kind === "menu" && block.id === "menu-settings"
                        ? { ...block, blocks: [...block.blocks, ...SETTINGS_MENU_SUPPLEMENT] }
                        : block,
                    ),
                    ...ADDED_MENUS,
                  ],
                }
              : section,
          ),
        }
      : division,
  ),
  CONTACT_DIVISION,
];

export type { HelpManualBlock, HelpManualDivision };
export { HELP_MANUAL };
