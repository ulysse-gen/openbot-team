import type { TeamProject } from "./team-setup-storage";

export interface ProjectMember {
  agentId: string;
  reportsTo: string | null;
}

export interface ProjectReportingMember extends ProjectMember {
  kind?: "agent" | "preset";
  label?: string;
}

export function projectReportingLinks(project: TeamProject): ProjectMember[] {
  return [
    ...project.members.map(({ agentId, reportsTo }) => ({ agentId, reportsTo })),
    ...project.presets.map(({ id, reportsTo }) => ({ agentId: id, reportsTo })),
    ...project.globalPresets.map(({ presetId, reportsTo }) => ({ agentId: presetId, reportsTo })),
  ];
}

export function canReportTo(members: ProjectMember[], agentId: string, managerId: string): boolean {
  const managers = new Map(members.map((member) => [member.agentId, member.reportsTo]));
  if (!managers.has(managerId)) return false;
  const visited = new Set([agentId]);
  let current: string | null = managerId;
  while (current !== null) {
    if (visited.has(current)) return false;
    visited.add(current);
    current = managers.get(current) ?? null;
  }
  return true;
}

export function removeProjectMember(members: ProjectMember[], agentId: string): ProjectMember[] {
  const removed = members.find((member) => member.agentId === agentId);
  return members
    .filter((member) => member.agentId !== agentId)
    .map((member) => (member.reportsTo === agentId ? { ...member, reportsTo: removed?.reportsTo ?? null } : member));
}

export function moveProjectMember(members: ProjectMember[], agentId: string, direction: -1 | 1): ProjectMember[] {
  const index = members.findIndex((member) => member.agentId === agentId);
  const target = index + direction;
  const member = members[index];
  if (!member || target < 0 || target >= members.length) return members;
  const next = members.slice();
  next.splice(index, 1);
  next.splice(target, 0, member);
  return next;
}

export interface ProjectChartNode extends ProjectReportingMember {
  children: ProjectChartNode[];
}

export function projectChart(members: ProjectReportingMember[]): ProjectChartNode[] {
  const nodes = new Map<string, ProjectChartNode>(
    members.map((member) => [member.agentId, { ...member, children: [] }]),
  );
  const roots: ProjectChartNode[] = [];
  for (const node of nodes.values()) {
    const parent =
      node.reportsTo !== null && canReportTo(members, node.agentId, node.reportsTo)
        ? nodes.get(node.reportsTo)
        : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}
