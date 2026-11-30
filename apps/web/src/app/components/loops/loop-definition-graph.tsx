type DefinitionGraph = {
  nodes: Array<{ key: string; label: string; type: string }>;
  edges: Array<{ id: string; source: string; target: string; kind?: string; outcome?: string }>;
};

const COLUMN_WIDTH = 190;
const ROW_HEIGHT = 74;
const NODE_WIDTH = 156;
const NODE_HEIGHT = 54;
const PADDING = 18;

const NODE_KIND_LABELS: Record<string, string> = {
  start: "入口",
  agent_action: "Agent 节点",
  platform_action: "平台节点",
  condition: "条件分支",
  policy_gate: "自动门禁",
  human_gate: "人工门禁",
  wait_callback: "等待事件",
  subloop_call: "SubLoop 调用",
  end: "终点",
};

function nodeTone(type: string): "positive" | "amber" | "blue" | "neutral" {
  if (type === "human_gate") return "amber";
  if (type === "subloop_call") return "blue";
  if (type === "agent_action") return "positive";
  return "neutral";
}

function markerId(graph: DefinitionGraph): string {
  let hash = 0;
  for (const node of graph.nodes) {
    for (const character of node.key) hash = ((hash << 5) - hash + character.charCodeAt(0)) | 0;
  }
  return `loop-definition-${Math.abs(hash).toString(36)}`;
}

function graphRanks(graph: DefinitionGraph): Map<string, number> {
  const nodeKeys = new Set(graph.nodes.map((node) => node.key));
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const node of graph.nodes) {
    outgoing.set(node.key, []);
    incoming.set(node.key, []);
  }
  for (const edge of graph.edges) {
    if (edge.kind === "feedback" || !nodeKeys.has(edge.source) || !nodeKeys.has(edge.target)) continue;
    outgoing.get(edge.source)?.push(edge.target);
    incoming.get(edge.target)?.push(edge.source);
  }

  const ranks = new Map<string, number>();
  const queue = graph.nodes.filter((node) => (incoming.get(node.key)?.length ?? 0) === 0).map((node) => node.key).sort();
  for (const key of queue) ranks.set(key, 0);
  for (let index = 0; index < queue.length; index += 1) {
    const source = queue[index]!;
    for (const target of outgoing.get(source) ?? []) {
      ranks.set(target, Math.max(ranks.get(target) ?? 0, (ranks.get(source) ?? 0) + 1));
      const remaining = (incoming.get(target) ?? []).filter((candidate) => !ranks.has(candidate)).length;
      if (remaining === 0 && !queue.includes(target)) queue.push(target);
    }
  }

  const fallbackRank = Math.max(0, ...ranks.values()) + 1;
  for (const node of graph.nodes) {
    if (!ranks.has(node.key)) ranks.set(node.key, fallbackRank);
  }
  return ranks;
}

function TruncatedNodeName({ name }: { name: string }) {
  return <>{name.length > 11 ? `${name.slice(0, 10)}…` : name}</>;
}

/**
 * Read-only definition graph. The layout is derived from executable edges so
 * the detail view shows the same DAG shape as the editor instead of flattening
 * nodes into an ordered list.
 */
export function LoopDefinitionGraph({ graph: source, name }: { graph: unknown; name: string }) {
  const graph = source as DefinitionGraph;
  if (graph.nodes.length === 0) return null;

  const ranks = graphRanks(graph);
  const layers = new Map<number, typeof graph.nodes>();
  for (const node of graph.nodes) {
    const rank = ranks.get(node.key) ?? 0;
    layers.set(rank, [...(layers.get(rank) ?? []), node]);
  }
  const sortedLayers = [...layers.entries()].sort(([left], [right]) => left - right);
  const rowCount = Math.max(...sortedLayers.map(([, nodes]) => nodes.length));
  const loopbackCount = graph.edges.filter((edge) => edge.kind === "feedback").length;
  const width = PADDING * 2 + sortedLayers.length * COLUMN_WIDTH;
  const height = PADDING * 2 + rowCount * ROW_HEIGHT + (loopbackCount > 0 ? 46 : 0);
  const marker = markerId(graph);

  function box(node: DefinitionGraph["nodes"][number]) {
    const rank = ranks.get(node.key) ?? 0;
    const siblings = layers.get(rank) ?? [];
    const index = siblings.indexOf(node);
    const x = PADDING + rank * COLUMN_WIDTH + (COLUMN_WIDTH - NODE_WIDTH) / 2;
    const y = PADDING + index * ROW_HEIGHT + (ROW_HEIGHT - NODE_HEIGHT) / 2;
    return { x, y, cx: x + NODE_WIDTH / 2, cy: y + NODE_HEIGHT / 2 };
  }

  return <div className="dashboard-loop-graph__frame" data-loop-graph="">
    <svg className="dashboard-loop-graph" viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={`${name} 运行图，${graph.nodes.length} 个节点`}>
      <defs>
        <marker id={`${marker}-base`} markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L0,6 L7,3 z" fill="var(--muted)" /></marker>
        <marker id={`${marker}-warn`} markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L0,6 L7,3 z" fill="#bf8700" /></marker>
      </defs>
      {graph.edges.map((edge) => {
        const from = graph.nodes.find((node) => node.key === edge.source);
        const to = graph.nodes.find((node) => node.key === edge.target);
        if (!from || !to) return null;
        const source = box(from);
        const target = box(to);
        const sourceRank = ranks.get(from.key) ?? 0;
        const targetRank = ranks.get(to.key) ?? 0;
        const loopback = edge.kind === "feedback" || targetRank <= sourceRank;
        const path = loopback
          ? `M${source.cx} ${source.y + NODE_HEIGHT} C${source.cx} ${source.y + NODE_HEIGHT + 34}, ${target.x - 26} ${target.cy} ${target.x} ${target.cy}`
          : `M${source.x + NODE_WIDTH} ${source.cy} C${source.x + NODE_WIDTH + 22} ${source.cy}, ${target.x - 22} ${target.cy} ${target.x} ${target.cy}`;
        const label = loopback ? "返工" : edge.outcome === "failure" ? "失败" : "";
        const labelX = loopback ? (source.cx + target.x) / 2 : (source.x + NODE_WIDTH + target.x) / 2;
        const labelY = loopback ? source.y + NODE_HEIGHT + 26 : source.cy - 8;
        return <g key={edge.id} className="dashboard-loop-graph__edge" data-loop-edge={`${edge.source}-${edge.target}`}>
          <path d={path} fill="none" stroke={loopback ? "var(--amber)" : "var(--line)"} strokeWidth={loopback ? 1.6 : 1.4} {...(loopback ? { strokeDasharray: "4 4" } : {})} markerEnd={`url(#${marker}-${loopback ? "warn" : "base"})`} />
          {label ? <text x={labelX} y={labelY} textAnchor="middle" fontSize="10" fill={loopback ? "#8a5a00" : "var(--muted)"}>{label}</text> : null}
        </g>;
      })}
      {graph.nodes.map((node, index) => {
        const position = box(node);
        return <g key={node.key} className="dashboard-loop-graph__node" data-loop-graph-node={node.key} data-tone={nodeTone(node.type)} tabIndex={0} role="button" aria-label={`${node.label}，${NODE_KIND_LABELS[node.type] ?? node.type}`}>
          <rect x={position.x} y={position.y} width={NODE_WIDTH} height={NODE_HEIGHT} rx="9" />
          <text className="dashboard-loop-graph__index" x={position.x + 12} y={position.y + 19}>{index + 1}</text>
          <text className="dashboard-loop-graph__name" x={position.x + 12} y={position.y + 35}><TruncatedNodeName name={node.label} /></text>
          <text className="dashboard-loop-graph__kind" x={position.x + 12} y={position.y + 48}>{NODE_KIND_LABELS[node.type] ?? node.type}</text>
        </g>;
      })}
    </svg>
  </div>;
}
