export const DEFAULT_PRESET_CAPACITY = 1;

export interface AgentPreset {
  id: string;
  name: string;
  instructions: string;
  capacity: number;
}

export interface PresetAssignment {
  presetId: string;
  instructions: string;
  capacity: number;
  reportsTo: string | null;
}

export interface TeamProject {
  id: string;
  serverId: string;
  name: string;
  repository: string;
  instructions: string;
  globalPresets: PresetAssignment[];
  presets: (AgentPreset & { reportsTo: string | null })[];
  kind: "project" | "team";
  parentId: string | null;
  folderId: string | null;
  channelIds: string[];
  members: { agentId: string; reportsTo: string | null }[];
}

export interface TeamSetup {
  globalPresets: AgentPreset[];
  projects: TeamProject[];
  groupSidebar: boolean;
  graphOrder: "manual" | "name" | "folder";
}

export function normalizeTeamSetup(setup: TeamSetup): TeamSetup {
  const unique = <T>(entries: readonly T[], key: (entry: T) => string): T[] => {
    const seen = new Set<string>();
    return entries.filter((entry) => {
      const id = key(entry);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };
  const globalPresets = unique(setup.globalPresets, (entry) => entry.id);
  const projects = unique(setup.projects, (entry) => entry.id);
  const limits = new Map(globalPresets.map(({ id, capacity }) => [id, capacity]));
  const byId = new Map(projects.map((project) => [project.id, project]));

  function validParent(project: TeamProject): string | null {
    const seen = new Set([project.id]);
    let cursor = project.parentId;
    while (cursor !== null) {
      const parent = byId.get(cursor);
      if (parent?.serverId !== project.serverId || seen.has(cursor)) return null;
      seen.add(cursor);
      cursor = parent.parentId;
    }
    return project.parentId;
  }
  return {
    ...setup,
    globalPresets,
    projects: projects.map((project) => {
      const orderedMembers = unique(project.members, (member) => member.agentId);
      const members = new Set(orderedMembers.map(({ agentId }) => agentId));
      const manager = (id: string | null) => (id !== null && members.has(id) ? id : null);
      return {
        ...project,
        parentId: validParent(project),
        channelIds: [...new Set(project.channelIds)],
        members: orderedMembers,
        presets: unique(project.presets, (preset) => preset.id).map((preset) => ({
          ...preset,
          reportsTo: manager(preset.reportsTo),
        })),
        globalPresets: unique(project.globalPresets, (entry) => entry.presetId).flatMap((entry) => {
          const limit = limits.get(entry.presetId);
          return limit === undefined
            ? []
            : [
                {
                  ...entry,
                  capacity: Math.min(entry.capacity, limit),
                  reportsTo: manager(entry.reportsTo),
                },
              ];
        }),
      };
    }),
  };
}
