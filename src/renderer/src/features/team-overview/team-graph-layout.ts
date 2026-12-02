import type { TeamProjectTreeEntry } from "./team-project-hierarchy";
import { type ProjectReportingMember, projectChart } from "./team-project-members";
import type { TeamProject } from "./team-setup-storage";

export const TEAM_NODE_WIDTH = 192;
export const TEAM_NODE_HEIGHT = 88;
const ROW = 112;
const COLUMN = 270;
const INSET = 24;
const PROJECT_GAP = 32;

export interface TeamGraphNode {
  id: string;
  sourceId: string;
  label: string;
  kind: "project" | "team" | "agent" | "channel" | "preset";
  x: number;
  y: number;
}

export interface TeamGraphEdge {
  from: TeamGraphNode;
  to: TeamGraphNode;
  kind: "membership" | "reporting" | "nesting";
}

export function teamGraphLayout(
  entries: TeamProjectTreeEntry[],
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
  const roots = new Map<string, TeamGraphNode>();
  for (const { project, depth, parentId } of entries) {
    const indent = depth * (INSET + 12);
    const nodes: TeamGraphNode[] = [];
    const edges: TeamGraphEdge[] = [];
    const rows = new Map<number, number>();
    const root: TeamGraphNode = {
      id: project.id,
      sourceId: project.id,
      label: project.name,
      kind: project.kind,
      x: INSET + indent,
      y: top + INSET,
    };
    nodes.push(root);
    roots.set(project.id, root);
    width = Math.max(width, root.x + TEAM_NODE_WIDTH + INSET);
    const parent = parentId ? roots.get(parentId) : undefined;
    if (parent) edges.push({ from: parent, to: root, kind: "nesting" });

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
        x: INSET + indent + depth * COLUMN,
        y: top + INSET + row * ROW,
      };
      nodes.push(node);
      edges.push({
        from: parent,
        to: node,
        kind: parent.kind === "agent" || parent.kind === "preset" ? "reporting" : "membership",
      });
      width = Math.max(width, node.x + TEAM_NODE_WIDTH + INSET);
      return node;
    }

    const reportables: ProjectReportingMember[] = [
      ...project.members.map((member) => ({ ...member, kind: "agent" as const, label: labels.agent(member.agentId) })),
      ...project.presets.map((preset) => ({
        agentId: preset.id,
        reportsTo: preset.reportsTo,
        kind: "preset" as const,
        label: preset.name,
      })),
      ...project.globalPresets.map((assignment) => ({
        agentId: assignment.presetId,
        reportsTo: assignment.reportsTo,
        kind: "preset" as const,
        label: labels.preset(assignment.presetId),
      })),
    ];
    const pending = projectChart(reportables)
      .map((member) => ({ member, depth: 1, parent: root }))
      .reverse();
    while (pending.length) {
      const current = pending.pop();
      if (!current) break;
      const { member, depth, parent } = current;
      const node = add(
        member.kind ?? "agent",
        member.agentId,
        member.label ?? labels.agent(member.agentId),
        depth,
        parent,
      );
      for (let index = member.children.length - 1; index >= 0; index--) {
        const child = member.children[index];
        if (child) pending.push({ member: child, depth: depth + 1, parent: node });
      }
    }
    for (const id of project.channelIds) add("channel", id, labels.channel(id), 1, root);
    const height = INSET * 2 + TEAM_NODE_HEIGHT + ROW * (Math.max(1, ...rows.values()) - 1);
    lanes.push({ project, nodes, edges, top, height, folder: labels.folder?.(project.id) });
    top += height + PROJECT_GAP;
  }
  return { lanes, width, height: top };
}

export function teamEdgePath(edge: TeamGraphEdge): string {
  if (edge.kind === "nesting") {
    const x = edge.from.x - 12;
    const y1 = edge.from.y + TEAM_NODE_HEIGHT / 2;
    const y2 = edge.to.y + TEAM_NODE_HEIGHT / 2;
    return `M ${edge.from.x} ${y1} H ${x} V ${y2} H ${edge.to.x - 4}`;
  }
  const x1 = edge.from.x + TEAM_NODE_WIDTH;
  const x2 = edge.to.x - 4;
  const y1 = edge.from.y + TEAM_NODE_HEIGHT / 2;
  const y2 = edge.to.y + TEAM_NODE_HEIGHT / 2;
  const bend = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${bend} ${y1}, ${bend} ${y2}, ${x2} ${y2}`;
}
