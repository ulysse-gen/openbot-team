import { type ProjectChartNode, projectChart } from "./team-project-members";
import type { TeamProject } from "./team-setup-storage";

export const TEAM_NODE_WIDTH = 192;
export const TEAM_NODE_HEIGHT = 52;
const ROW = 80;
const COLUMN = 270;
const INSET = 24;
const PROJECT_GAP = 32;

export interface TeamGraphNode {
  id: string;
  sourceId: string;
  label: string;
  kind: "project" | "agent" | "channel" | "preset";
  x: number;
  y: number;
}

export interface TeamGraphEdge {
  from: TeamGraphNode;
  to: TeamGraphNode;
  kind: "membership" | "reporting";
}

export function teamGraphLayout(
  projects: TeamProject[],
  labels: {
    agent: (id: string) => string;
    channel: (id: string) => string;
    preset: (id: string) => string;
    folder?: (id: string) => string | undefined;
  },
) {
  const lanes: {
    project: TeamProject;
    nodes: TeamGraphNode[];
    edges: TeamGraphEdge[];
    top: number;
    height: number;
    folder?: string | undefined;
  }[] = [];
  let top = INSET;
  let width = TEAM_NODE_WIDTH + INSET * 2;
  for (const project of projects) {
    const nodes: TeamGraphNode[] = [];
    const edges: TeamGraphEdge[] = [];
    const rows = new Map<number, number>();
    const root: TeamGraphNode = {
      id: project.id,
      sourceId: project.id,
      label: project.name,
      kind: "project",
      x: INSET,
      y: top + INSET,
    };
    nodes.push(root);

    function add(
      kind: TeamGraphNode["kind"],
      id: string,
      label: string,
      depth: number,
      parent: TeamGraphNode,
    ): TeamGraphNode {
      const row = rows.get(depth) ?? 0;
      rows.set(depth, row + 1);
      const node = {
        id: `${kind}:${id}`,
        sourceId: id,
        label,
        kind,
        x: INSET + depth * COLUMN,
        y: top + INSET + row * ROW,
      };
      nodes.push(node);
      edges.push({ from: parent, to: node, kind: parent.kind === "agent" ? "reporting" : "membership" });
      width = Math.max(width, node.x + TEAM_NODE_WIDTH + INSET);
      return node;
    }

    function addMember(member: ProjectChartNode, depth: number, parent: TeamGraphNode): void {
      const node = add("agent", member.agentId, labels.agent(member.agentId), depth, parent);
      for (const child of member.children) addMember(child, depth + 1, node);
    }

    for (const member of projectChart(project.members)) addMember(member, 1, root);
    for (const id of project.channelIds) add("channel", id, labels.channel(id), 1, root);
    for (const preset of project.presets) add("preset", preset.id, preset.name, 1, root);
    for (const { presetId } of project.globalPresets) add("preset", presetId, labels.preset(presetId), 1, root);
    const height = INSET * 2 + TEAM_NODE_HEIGHT + ROW * (Math.max(1, ...rows.values()) - 1);
    lanes.push({ project, nodes, edges, top, height, folder: labels.folder?.(project.id) });
    top += height + PROJECT_GAP;
  }
  return { lanes, width, height: top };
}

export function teamEdgePath(edge: TeamGraphEdge): string {
  const x1 = edge.from.x + TEAM_NODE_WIDTH;
  const x2 = edge.to.x - 4;
  const y1 = edge.from.y + TEAM_NODE_HEIGHT / 2;
  const y2 = edge.to.y + TEAM_NODE_HEIGHT / 2;
  const bend = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${bend} ${y1}, ${bend} ${y2}, ${x2} ${y2}`;
}
