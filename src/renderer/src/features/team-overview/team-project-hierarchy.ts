import type { TeamProject } from "./team-setup-storage";

export function canNestProject(projects: readonly TeamProject[], id: string, parentId: string): boolean {
  const parentOf = new Map(projects.map((project) => [project.id, project.parentId]));
  if (!parentOf.has(parentId)) return false;
  const visited = new Set([id]);
  let cursor: string | null = parentId;
  while (cursor !== null) {
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    cursor = parentOf.get(cursor) ?? null;
  }
  return true;
}

export interface TeamProjectTreeEntry {
  project: TeamProject;
  depth: number;
  parentId: string | null;
}

export function projectTree(sorted: readonly TeamProject[], focusId?: string): TeamProjectTreeEntry[] {
  const byId = new Map(sorted.map((project) => [project.id, project]));
  const children = new Map<string, TeamProject[]>();
  const roots: TeamProject[] = [];
  for (const project of sorted) {
    if (project.parentId && byId.has(project.parentId)) {
      const siblings = children.get(project.parentId);
      if (siblings) siblings.push(project);
      else children.set(project.parentId, [project]);
    } else {
      roots.push(project);
    }
  }
  const focus = focusId ? byId.get(focusId) : undefined;
  const stack: TeamProjectTreeEntry[] = (focus ? [focus] : roots)
    .map((project) => ({ project, depth: 0, parentId: null }))
    .reverse();
  const visited = new Set<string>();
  const ordered: TeamProjectTreeEntry[] = [];

  function visit(): void {
    while (stack.length) {
      const entry = stack.pop();
      if (!entry || visited.has(entry.project.id)) continue;
      visited.add(entry.project.id);
      ordered.push(entry);
      const descendants = children.get(entry.project.id) ?? [];
      for (let index = descendants.length - 1; index >= 0; index--) {
        const child = descendants[index];
        if (child) stack.push({ project: child, depth: entry.depth + 1, parentId: entry.project.id });
      }
    }
  }

  visit();
  if (!focus) {
    // Keep imported data visible if it contains a missing root or a loop.
    for (const project of sorted) {
      if (visited.has(project.id)) continue;
      stack.push({ project, depth: 0, parentId: null });
      visit();
    }
  }
  return ordered;
}
