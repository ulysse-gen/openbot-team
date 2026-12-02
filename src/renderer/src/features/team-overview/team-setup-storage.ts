import { z } from "zod";

export const DEFAULT_PRESET_CAPACITY = 1;

const TEAM_SETUP_CHANGED = "openbot:team-setup-changed";

const presetSchema = z.object({
  id: z.string(),
  name: z.string(),
  instructions: z.string(),
  capacity: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

const assignmentSchema = z.object({
  presetId: z.string(),
  instructions: z.string(),
  capacity: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(DEFAULT_PRESET_CAPACITY),
  reportsTo: z.string().nullable().default(null),
});

const projectSchema = z.object({
  id: z.string(),
  serverId: z.string(),
  name: z.string(),
  repository: z.string().default(""),
  instructions: z.string().default(""),
  globalPresets: z.array(assignmentSchema),
  presets: z.array(presetSchema.extend({ reportsTo: z.string().nullable().default(null) })),
  kind: z.enum(["project", "team"]).default("project"),
  parentId: z.string().nullable().default(null),
  folderId: z.string().nullable().default(null),
  channelIds: z.array(z.string()).default([]),
  members: z.array(z.object({ agentId: z.string(), reportsTo: z.string().nullable() })).default([]),
});

const setupSchema = z.object({
  globalPresets: z.array(presetSchema),
  projects: z.array(projectSchema),
  groupSidebar: z.boolean().default(false),
  graphOrder: z.enum(["manual", "name", "folder"]).default("manual"),
});

export type PresetAssignment = z.infer<typeof assignmentSchema>;
export type AgentPreset = z.infer<typeof presetSchema>;
export type TeamProject = z.infer<typeof projectSchema>;
export type TeamSetup = z.infer<typeof setupSchema>;

export function teamSetupKey(accountId: string): string {
  return `openbot:team-setup:v1:${accountId}`;
}

export function readTeamSetup(key: string): TeamSetup {
  const saved = window.localStorage.getItem(key);
  return saved
    ? normalizeAssignments(setupSchema.parse(JSON.parse(saved)))
    : { globalPresets: [], projects: [], groupSidebar: false, graphOrder: "manual" };
}

export function writeTeamSetup(key: string, setup: TeamSetup): void {
  const value = JSON.stringify(normalizeAssignments(setup));
  if (window.localStorage.getItem(key) === value) return;
  window.localStorage.setItem(key, value);
  queueMicrotask(() => window.dispatchEvent(new CustomEvent<string>(TEAM_SETUP_CHANGED, { detail: key })));
}

function normalizeAssignments(setup: TeamSetup): TeamSetup {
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

export function watchTeamSetup(key: string, refresh: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) refresh();
  };
  const onLocalChange = (event: Event) => {
    if (event instanceof CustomEvent && event.detail === key) refresh();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(TEAM_SETUP_CHANGED, onLocalChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(TEAM_SETUP_CHANGED, onLocalChange);
  };
}
