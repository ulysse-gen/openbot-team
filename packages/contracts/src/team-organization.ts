import { type DynamicRecord, isDynamicRecord } from "./runtime-values";

export const DEFAULT_PRESET_CAPACITY = 1;
export const TEAM_WORKER_REVIEW_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const TEAM_ORGANIZATION_CAPABILITY = "team-organization-v1";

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

export interface TeamAssignmentInstance {
  id: string;
  presetId: string;
  agentId: string | null;
  requestedByAgentId: string;
  createdAt: string;
  status: "starting" | "active" | "completed";
  completedAt?: string;
  deleteAfter?: string;
  managerAgentId?: string | null;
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
  instances: TeamAssignmentInstance[];
}

export interface TeamSetup {
  globalPresets: AgentPreset[];
  projects: TeamProject[];
  groupSidebar: boolean;
  graphOrder: "manual" | "name" | "folder";
}

export interface TeamOrganizationSnapshot {
  revision: number;
  setup: TeamSetup;
}

export type TeamProjectPatch = Partial<
  Pick<TeamProject, "name" | "repository" | "instructions" | "parentId" | "folderId">
>;

export type TeamOrganizationAction =
  | { type: "batch"; actions: TeamOrganizationAction[] }
  | { type: "replace"; setup: TeamSetup }
  | { type: "project:create"; project: TeamProject }
  | { type: "project:update"; projectId: string; patch: TeamProjectPatch }
  | { type: "projects:update"; updates: Array<{ projectId: string; patch: TeamProjectPatch }> }
  | { type: "project:move"; projectId: string; direction: -1 | 1 }
  | { type: "project:delete"; projectId: string }
  | { type: "preset:save-global"; preset: AgentPreset }
  | { type: "preset:delete-global"; presetId: string }
  | { type: "preset:assign-global"; projectId: string; assignment: PresetAssignment }
  | { type: "preset:unassign-global"; projectId: string; presetId: string }
  | { type: "preset:save-local"; projectId: string; preset: AgentPreset & { reportsTo: string | null } }
  | { type: "preset:delete-local"; projectId: string; presetId: string }
  | { type: "agent:assign"; projectId: string; agentId: string; reportsTo?: string | null }
  | { type: "agent:move"; projectId: string; agentId: string; direction: -1 | 1 }
  | { type: "agent:unassign"; projectId: string; agentId: string }
  | { type: "agent:deleted"; agentId: string }
  | { type: "channel:assign"; projectId: string; channelId: string; assigned: boolean }
  | { type: "channel:move"; projectId: string; channelId: string; direction: -1 | 1 }
  | {
      type: "instance:reserve";
      projectId: string;
      instance: Omit<TeamAssignmentInstance, "agentId" | "status">;
    }
  | { type: "instance:attach"; projectId: string; instanceId: string; agentId: string }
  | {
      type: "instance:activate";
      projectId: string;
      instanceId: string;
      agentId: string;
      reportsTo: string | null;
      managerAgentId: string | null;
    }
  | { type: "instance:complete"; instanceId: string; completedAt?: string; deleteAfter?: string }
  | { type: "instance:remove"; instanceId: string }
  | { type: "preferences:update"; groupSidebar?: boolean; graphOrder?: TeamSetup["graphOrder"] };

export interface TeamOrganizationMutation {
  expectedRevision: number;
  action: TeamOrganizationAction;
}

export const EMPTY_TEAM_SETUP: TeamSetup = {
  globalPresets: [],
  projects: [],
  groupSidebar: false,
  graphOrder: "manual",
};

export function isTeamOrganizationSnapshot(value: unknown): value is TeamOrganizationSnapshot {
  if (!isRecord(value) || !isSafeRevision(value.revision) || !isRecord(value.setup)) return false;
  const setup = value.setup;
  return (
    Array.isArray(setup.globalPresets) &&
    setup.globalPresets.every(isAgentPreset) &&
    Array.isArray(setup.projects) &&
    setup.projects.every(isTeamProject) &&
    typeof setup.groupSidebar === "boolean" &&
    (setup.graphOrder === "manual" || setup.graphOrder === "name" || setup.graphOrder === "folder")
  );
}

function copyPreset(preset: AgentPreset): AgentPreset {
  return { id: preset.id, name: preset.name, instructions: preset.instructions, capacity: preset.capacity };
}

function copyProject(project: TeamProject): TeamProject {
  return {
    id: project.id,
    serverId: project.serverId,
    name: project.name,
    repository: project.repository,
    instructions: project.instructions,
    globalPresets: project.globalPresets.map((assignment) => ({
      presetId: assignment.presetId,
      instructions: assignment.instructions,
      capacity: assignment.capacity,
      reportsTo: assignment.reportsTo,
    })),
    presets: project.presets.map((preset) => ({ ...copyPreset(preset), reportsTo: preset.reportsTo })),
    kind: project.kind,
    parentId: project.parentId,
    folderId: project.folderId,
    channelIds: [...project.channelIds],
    members: project.members.map(({ agentId, reportsTo }) => ({ agentId, reportsTo })),
    instances: project.instances.map((instance) => ({
      id: instance.id,
      presetId: instance.presetId,
      agentId: instance.agentId,
      requestedByAgentId: instance.requestedByAgentId,
      createdAt: instance.createdAt,
      status: instance.status,
      ...(instance.completedAt === undefined ? {} : { completedAt: instance.completedAt }),
      ...(instance.deleteAfter === undefined ? {} : { deleteAfter: instance.deleteAfter }),
      ...(instance.managerAgentId === undefined ? {} : { managerAgentId: instance.managerAgentId }),
    })),
  };
}

function copySetup(setup: TeamSetup): TeamSetup {
  return {
    globalPresets: setup.globalPresets.map(copyPreset),
    projects: setup.projects.map(copyProject),
    groupSidebar: setup.groupSidebar,
    graphOrder: setup.graphOrder,
  };
}

function copyAction(action: TeamOrganizationAction): TeamOrganizationAction {
  switch (action.type) {
    case "batch":
      return { type: "batch", actions: action.actions.map(copyAction) };
    case "replace":
      return { type: action.type, setup: copySetup(action.setup) };
    case "project:create":
      return { type: action.type, project: copyProject(action.project) };
    case "project:update":
      return { type: action.type, projectId: action.projectId, patch: { ...action.patch } };
    case "projects:update":
      return {
        type: action.type,
        updates: action.updates.map((update) => ({ ...update, patch: { ...update.patch } })),
      };
    case "project:move":
      return { type: action.type, projectId: action.projectId, direction: action.direction };
    case "project:delete":
      return { type: action.type, projectId: action.projectId };
    case "preset:delete-global":
      return { type: action.type, presetId: action.presetId };
    case "preset:save-global":
      return { type: action.type, preset: copyPreset(action.preset) };
    case "preset:assign-global":
      return {
        type: action.type,
        projectId: action.projectId,
        assignment: {
          presetId: action.assignment.presetId,
          instructions: action.assignment.instructions,
          capacity: action.assignment.capacity,
          reportsTo: action.assignment.reportsTo,
        },
      };
    case "preset:unassign-global":
    case "preset:delete-local":
      return { type: action.type, projectId: action.projectId, presetId: action.presetId };
    case "preset:save-local":
      return {
        type: action.type,
        projectId: action.projectId,
        preset: { ...copyPreset(action.preset), reportsTo: action.preset.reportsTo },
      };
    case "agent:assign":
      return {
        type: action.type,
        projectId: action.projectId,
        agentId: action.agentId,
        ...(action.reportsTo === undefined ? {} : { reportsTo: action.reportsTo }),
      };
    case "agent:move":
      return { type: action.type, projectId: action.projectId, agentId: action.agentId, direction: action.direction };
    case "agent:unassign":
      return { type: action.type, projectId: action.projectId, agentId: action.agentId };
    case "agent:deleted":
      return { type: action.type, agentId: action.agentId };
    case "channel:assign":
      return { type: action.type, projectId: action.projectId, channelId: action.channelId, assigned: action.assigned };
    case "channel:move":
      return {
        type: action.type,
        projectId: action.projectId,
        channelId: action.channelId,
        direction: action.direction,
      };
    case "instance:reserve":
      return {
        type: action.type,
        projectId: action.projectId,
        instance: {
          id: action.instance.id,
          presetId: action.instance.presetId,
          requestedByAgentId: action.instance.requestedByAgentId,
          createdAt: action.instance.createdAt,
          ...(action.instance.managerAgentId === undefined ? {} : { managerAgentId: action.instance.managerAgentId }),
        },
      };
    case "instance:attach":
      return { type: action.type, projectId: action.projectId, instanceId: action.instanceId, agentId: action.agentId };
    case "instance:activate":
      return {
        type: action.type,
        projectId: action.projectId,
        instanceId: action.instanceId,
        agentId: action.agentId,
        reportsTo: action.reportsTo,
        managerAgentId: action.managerAgentId,
      };
    case "instance:complete":
      return {
        type: action.type,
        instanceId: action.instanceId,
        ...(action.completedAt === undefined ? {} : { completedAt: action.completedAt }),
        ...(action.deleteAfter === undefined ? {} : { deleteAfter: action.deleteAfter }),
      };
    case "instance:remove":
      return { type: action.type, instanceId: action.instanceId };
    case "preferences:update":
      return {
        type: action.type,
        ...(action.groupSidebar === undefined ? {} : { groupSidebar: action.groupSidebar }),
        ...(action.graphOrder === undefined ? {} : { graphOrder: action.graphOrder }),
      };
  }
}

export function decodeTeamOrganizationSnapshot(value: unknown): TeamOrganizationSnapshot {
  if (!isTeamOrganizationSnapshot(value)) throw new Error("Invalid team organization snapshot.");
  return { revision: value.revision, setup: copySetup(normalizeTeamSetup(value.setup)) };
}

export function decodeTeamOrganizationMutation(value: unknown): TeamOrganizationMutation {
  if (!isRecord(value) || !isSafeRevision(value.expectedRevision) || !isTeamOrganizationAction(value.action)) {
    throw new Error("Invalid team organization change.");
  }
  return { expectedRevision: value.expectedRevision, action: copyAction(value.action) };
}

export function decodeTeamOrganizationApiMutation(value: unknown): TeamOrganizationMutation {
  const mutation = decodeTeamOrganizationMutation(value);
  if (!isTeamOrganizationApiAction(mutation.action)) throw new Error("Invalid team organization API action.");
  return mutation;
}

export function isTeamOrganizationApiAction(action: TeamOrganizationAction): boolean {
  if (action.type === "batch") return action.actions.every(isTeamOrganizationApiAction);
  return !(
    action.type === "agent:deleted" ||
    action.type === "instance:reserve" ||
    action.type === "instance:attach" ||
    action.type === "instance:activate" ||
    action.type === "instance:complete" ||
    action.type === "instance:remove"
  );
}

export function isTeamOrganizationAction(value: unknown): value is TeamOrganizationAction {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "batch":
      return (
        Array.isArray(value.actions) &&
        value.actions.length > 0 &&
        value.actions.length <= 2048 &&
        value.actions.every((action) => isTeamOrganizationAction(action) && action.type !== "batch")
      );
    case "replace":
      return isTeamOrganizationSnapshot({ revision: 0, setup: value.setup });
    case "project:create":
      return isTeamProject(value.project);
    case "project:update":
      return typeof value.projectId === "string" && isProjectPatch(value.patch);
    case "projects:update":
      return (
        Array.isArray(value.updates) &&
        value.updates.length > 0 &&
        value.updates.length <= 2048 &&
        value.updates.every(
          (update) => isRecord(update) && typeof update.projectId === "string" && isProjectPatch(update.patch),
        )
      );
    case "project:move":
      return typeof value.projectId === "string" && (value.direction === -1 || value.direction === 1);
    case "project:delete":
      return typeof value.projectId === "string";
    case "preset:delete-global":
      return typeof value.presetId === "string";
    case "preset:save-global":
      return isAgentPreset(value.preset);
    case "preset:assign-global":
      return (
        typeof value.projectId === "string" &&
        isRecord(value.assignment) &&
        typeof value.assignment.presetId === "string" &&
        typeof value.assignment.instructions === "string" &&
        isSafeRevision(value.assignment.capacity) &&
        value.assignment.capacity > 0 &&
        (value.assignment.reportsTo === null || typeof value.assignment.reportsTo === "string")
      );
    case "preset:unassign-global":
    case "preset:delete-local":
      return typeof value.projectId === "string" && typeof value.presetId === "string";
    case "preset:save-local":
      return typeof value.projectId === "string" && isProjectPreset(value.preset);
    case "agent:assign":
      return (
        typeof value.projectId === "string" &&
        typeof value.agentId === "string" &&
        (value.reportsTo === undefined || value.reportsTo === null || typeof value.reportsTo === "string")
      );
    case "agent:move":
      return (
        typeof value.projectId === "string" &&
        typeof value.agentId === "string" &&
        (value.direction === -1 || value.direction === 1)
      );
    case "agent:unassign":
      return typeof value.projectId === "string" && typeof value.agentId === "string";
    case "agent:deleted":
      return typeof value.agentId === "string";
    case "channel:assign":
      return (
        typeof value.projectId === "string" &&
        typeof value.channelId === "string" &&
        typeof value.assigned === "boolean"
      );
    case "channel:move":
      return (
        typeof value.projectId === "string" &&
        typeof value.channelId === "string" &&
        (value.direction === -1 || value.direction === 1)
      );
    case "instance:reserve":
      return (
        typeof value.projectId === "string" &&
        isRecord(value.instance) &&
        typeof value.instance.id === "string" &&
        typeof value.instance.presetId === "string" &&
        typeof value.instance.requestedByAgentId === "string" &&
        typeof value.instance.createdAt === "string" &&
        (value.instance.managerAgentId === undefined ||
          value.instance.managerAgentId === null ||
          typeof value.instance.managerAgentId === "string")
      );
    case "instance:activate":
      return (
        typeof value.projectId === "string" &&
        typeof value.instanceId === "string" &&
        typeof value.agentId === "string" &&
        (value.reportsTo === null || typeof value.reportsTo === "string") &&
        (value.managerAgentId === null || typeof value.managerAgentId === "string")
      );
    case "instance:attach":
      return (
        typeof value.projectId === "string" && typeof value.instanceId === "string" && typeof value.agentId === "string"
      );
    case "instance:complete":
      return (
        typeof value.instanceId === "string" &&
        (value.completedAt === undefined || isValidTimestamp(value.completedAt)) &&
        (value.deleteAfter === undefined || isValidTimestamp(value.deleteAfter))
      );
    case "instance:remove":
      return typeof value.instanceId === "string";
    case "preferences:update":
      return (
        (value.groupSidebar === undefined || typeof value.groupSidebar === "boolean") &&
        (value.graphOrder === undefined ||
          value.graphOrder === "manual" ||
          value.graphOrder === "name" ||
          value.graphOrder === "folder")
      );
    default:
      return false;
  }
}

function isRecord(value: unknown): value is DynamicRecord {
  return isDynamicRecord(value);
}

function isSafeRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isAgentPreset(value: unknown): value is AgentPreset {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.id.length <= 128 &&
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    value.name.length <= 120 &&
    typeof value.instructions === "string" &&
    value.instructions.trim().length > 0 &&
    isSafeRevision(value.capacity) &&
    value.capacity > 0
  );
}

function isTeamProject(value: unknown): value is TeamProject {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.serverId !== "string" ||
    typeof value.name !== "string" ||
    typeof value.repository !== "string" ||
    typeof value.instructions !== "string" ||
    (value.kind !== "project" && value.kind !== "team") ||
    !(value.parentId === null || typeof value.parentId === "string") ||
    !(value.folderId === null || typeof value.folderId === "string") ||
    !Array.isArray(value.channelIds) ||
    !value.channelIds.every((channelId) => typeof channelId === "string") ||
    !Array.isArray(value.members) ||
    !value.members.every(
      (member) =>
        isRecord(member) &&
        typeof member.agentId === "string" &&
        (member.reportsTo === null || typeof member.reportsTo === "string"),
    ) ||
    !Array.isArray(value.presets) ||
    !value.presets.every(isProjectPreset) ||
    !Array.isArray(value.globalPresets) ||
    !value.globalPresets.every(
      (assignment) =>
        isRecord(assignment) &&
        typeof assignment.presetId === "string" &&
        typeof assignment.instructions === "string" &&
        isSafeRevision(assignment.capacity) &&
        assignment.capacity > 0 &&
        (assignment.reportsTo === null || typeof assignment.reportsTo === "string"),
    ) ||
    (value.instances !== undefined &&
      (!Array.isArray(value.instances) ||
        !value.instances.every(
          (instance) =>
            isRecord(instance) &&
            typeof instance.id === "string" &&
            typeof instance.presetId === "string" &&
            (instance.agentId === null || typeof instance.agentId === "string") &&
            typeof instance.requestedByAgentId === "string" &&
            typeof instance.createdAt === "string" &&
            (instance.completedAt === undefined || isValidTimestamp(instance.completedAt)) &&
            (instance.deleteAfter === undefined || isValidTimestamp(instance.deleteAfter)) &&
            (instance.managerAgentId === undefined ||
              instance.managerAgentId === null ||
              typeof instance.managerAgentId === "string") &&
            (instance.status === "starting" || instance.status === "active" || instance.status === "completed"),
        )))
  ) {
    return false;
  }
  return true;
}

function isProjectPreset(value: unknown): value is AgentPreset & { reportsTo: string | null } {
  return isAgentPreset(value) && isRecord(value) && (value.reportsTo === null || typeof value.reportsTo === "string");
}

function isProjectPatch(value: unknown): value is TeamProjectPatch {
  if (!isRecord(value) || Object.keys(value).length === 0) return false;
  if (Object.keys(value).some((key) => !["name", "repository", "instructions", "parentId", "folderId"].includes(key)))
    return false;
  if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim() || value.name.length > 120))
    return false;
  if (value.repository !== undefined && typeof value.repository !== "string") return false;
  if (value.instructions !== undefined && typeof value.instructions !== "string") return false;
  if (value.parentId !== undefined && value.parentId !== null && typeof value.parentId !== "string") return false;
  return value.folderId === undefined || value.folderId === null || typeof value.folderId === "string";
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
      const instances = unique(project.instances ?? [], (instance) => instance.id);
      const globalAssignments = unique(project.globalPresets, (entry) => entry.presetId).map((entry) => ({ ...entry }));
      const localPresets = unique(project.presets, (preset) => preset.id);
      const reportableIds = new Set([
        ...orderedMembers.map(({ agentId }) => agentId),
        ...localPresets.map(({ id }) => id),
        ...globalAssignments.map(({ presetId }) => presetId),
      ]);
      const manager = (id: string | null, sourceId: string) =>
        id !== null && id !== sourceId && reportableIds.has(id) ? id : null;
      const managers = new Map<string, string | null>([
        ...orderedMembers.map(({ agentId, reportsTo }) => [agentId, manager(reportsTo, agentId)] as const),
        ...localPresets.map(({ id, reportsTo }) => [id, manager(reportsTo, id)] as const),
        ...globalAssignments.map(({ presetId, reportsTo }) => [presetId, manager(reportsTo, presetId)] as const),
      ]);
      for (const [sourceId, targetId] of managers) {
        const path = new Set([sourceId]);
        let current = targetId;
        while (current !== null && !path.has(current)) {
          path.add(current);
          current = managers.get(current) ?? null;
        }
        if (current !== null) managers.set(sourceId, null);
      }
      return {
        ...project,
        parentId: validParent(project),
        channelIds: [...new Set(project.channelIds)],
        members: orderedMembers.map((member) => ({ ...member, reportsTo: managers.get(member.agentId) ?? null })),
        presets: localPresets.map((preset) => ({
          ...preset,
          reportsTo: managers.get(preset.id) ?? null,
        })),
        globalPresets: globalAssignments.map((entry) => ({
          ...entry,
          reportsTo: managers.get(entry.presetId) ?? null,
        })),
        instances,
      };
    }),
  };
}

export function applyTeamOrganizationAction(setup: TeamSetup, action: TeamOrganizationAction): TeamSetup {
  const projectIndex = (projectId: string) => {
    const index = setup.projects.findIndex((project) => project.id === projectId);
    if (index < 0) throw new Error("Project or team not found.");
    return index;
  };
  let next = setup;

  switch (action.type) {
    case "batch": {
      next = action.actions.reduce((current, change) => applyTeamOrganizationAction(current, change), setup);
      break;
    }
    case "replace": {
      assertReplaceSetup(action.setup);
      assertUniqueProjectNames(action.setup.projects);
      next = normalizeTeamSetup(action.setup);
      assertRetainedInstances(setup, next);
      for (const project of next.projects) {
        const presetIds = new Set([
          ...project.presets.map(({ id }) => id),
          ...project.globalPresets.map(({ presetId }) => presetId),
        ]);
        for (const presetId of presetIds) {
          const capacity = assignmentCapacity(next, project, presetId);
          const active = project.instances.filter(
            (instance) => instance.presetId === presetId && instance.status !== "completed",
          ).length;
          if (capacity === null || active > capacity) {
            throw new Error("Project preset limits cannot be lower than the active agent count.");
          }
        }
      }
      break;
    }
    case "project:create": {
      const { project } = action;
      if (setup.projects.some((candidate) => candidate.id === project.id))
        throw new Error("Project id already exists.");
      assertProjectName(project.name);
      assertParent(setup.projects, project.id, project.serverId, project.parentId);
      if (
        project.globalPresets.length > 0 ||
        project.presets.length > 0 ||
        project.members.length > 0 ||
        project.channelIds.length > 0 ||
        project.instances.length > 0
      ) {
        throw new Error("Create the project or team first, then assign its presets, agents, and channels.");
      }
      const projects = [...setup.projects, project];
      assertUniqueSetupIds({ ...setup, projects });
      assertUniqueProjectNames(projects);
      next = { ...setup, projects };
      break;
    }
    case "project:update": {
      const index = projectIndex(action.projectId);
      const current = setup.projects[index];
      if (!current) throw new Error("Project or team not found.");
      if (action.patch.name !== undefined) assertProjectName(action.patch.name);
      assertParent(
        setup.projects,
        current.id,
        current.serverId,
        action.patch.parentId === undefined ? current.parentId : action.patch.parentId,
      );
      const projects = [...setup.projects];
      projects[index] = { ...current, ...action.patch };
      assertUniqueProjectNames(projects);
      next = { ...setup, projects };
      break;
    }
    case "projects:update": {
      const seen = new Set<string>();
      const projects = [...setup.projects];
      for (const update of action.updates) {
        if (seen.has(update.projectId)) throw new Error("Update each project or team only once per change.");
        seen.add(update.projectId);
        const index = projectIndex(update.projectId);
        const current = projects[index];
        if (!current) throw new Error("Project or team not found.");
        if (update.patch.name !== undefined) assertProjectName(update.patch.name);
        projects[index] = { ...current, ...update.patch };
      }
      for (const project of projects) assertParent(projects, project.id, project.serverId, project.parentId);
      assertUniqueProjectNames(projects);
      next = { ...setup, projects };
      break;
    }
    case "project:move": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const siblings = setup.projects.flatMap((entry, siblingIndex) =>
        entry.serverId === project.serverId &&
        entry.parentId === project.parentId &&
        entry.folderId === project.folderId
          ? [siblingIndex]
          : [],
      );
      const siblingIndex = siblings.indexOf(index);
      const target = siblings[siblingIndex + action.direction];
      if (target === undefined) break;
      const projects = [...setup.projects];
      const adjacent = projects[target];
      if (!adjacent) break;
      projects[target] = project;
      projects[index] = adjacent;
      next = { ...setup, projects };
      break;
    }
    case "project:delete": {
      const index = projectIndex(action.projectId);
      if (setup.projects.some((project) => project.parentId === action.projectId)) {
        throw new Error("Move or remove child projects and teams before removing this one.");
      }
      if (setup.projects[index]?.instances.length) {
        throw new Error("Complete its assigned agents before removing this project or team.");
      }
      next = { ...setup, projects: setup.projects.filter((_, candidateIndex) => candidateIndex !== index) };
      break;
    }
    case "preset:save-global": {
      assertPreset(action.preset);
      for (const project of setup.projects) {
        const assignment = project.globalPresets.find(({ presetId }) => presetId === action.preset.id);
        if (assignment && assignment.capacity > action.preset.capacity) {
          throw new Error("Lower the project preset limits before reducing the global preset limit.");
        }
        const activeCount = project.instances.filter(
          (instance) => instance.presetId === action.preset.id && instance.status !== "completed",
        ).length;
        if (assignment && activeCount > action.preset.capacity) {
          throw new Error("The global preset limit is below its active agent count.");
        }
      }
      const index = setup.globalPresets.findIndex(({ id }) => id === action.preset.id);
      const globalPresets = [...setup.globalPresets];
      if (index < 0) globalPresets.push(action.preset);
      else globalPresets[index] = action.preset;
      next = { ...setup, globalPresets };
      break;
    }
    case "preset:delete-global": {
      if (
        setup.projects.some((project) =>
          project.globalPresets.some((assignment) => assignment.presetId === action.presetId),
        )
      ) {
        throw new Error("Remove this preset from its projects and teams before deleting it.");
      }
      for (const project of setup.projects) assertNoReportees(project, action.presetId);
      if (
        setup.projects.some((project) => project.instances.some((instance) => instance.presetId === action.presetId))
      ) {
        throw new Error("Complete agents started from this preset before deleting it.");
      }
      next = { ...setup, globalPresets: setup.globalPresets.filter(({ id }) => id !== action.presetId) };
      break;
    }
    case "preset:assign-global": {
      const index = projectIndex(action.projectId);
      const preset = setup.globalPresets.find(({ id }) => id === action.assignment.presetId);
      if (!preset) throw new Error("Global preset not found.");
      if (
        !Number.isSafeInteger(action.assignment.capacity) ||
        action.assignment.capacity < 1 ||
        action.assignment.capacity > preset.capacity
      ) {
        throw new Error("The project limit must be between 1 and the global preset limit.");
      }
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      if (project.presets.some(({ id }) => id === action.assignment.presetId))
        throw new Error("A project preset already uses this global preset id.");
      const activeCount = project.instances.filter(
        (instance) => instance.presetId === action.assignment.presetId && instance.status !== "completed",
      ).length;
      if (activeCount > action.assignment.capacity)
        throw new Error("The project limit is below its active agent count.");
      assertReporting(project, action.assignment.presetId, action.assignment.reportsTo);
      const current = project.globalPresets.findIndex(({ presetId }) => presetId === action.assignment.presetId);
      const globalPresets = [...project.globalPresets];
      if (current < 0) globalPresets.push(action.assignment);
      else globalPresets[current] = action.assignment;
      const projects = [...setup.projects];
      projects[index] = { ...project, globalPresets };
      next = { ...setup, projects };
      break;
    }
    case "preset:unassign-global": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      assertNoReportees(project, action.presetId);
      if (project.instances.some((instance) => instance.presetId === action.presetId)) {
        throw new Error("Remove agents started from this preset before unassigning it.");
      }
      const projects = [...setup.projects];
      projects[index] = {
        ...project,
        globalPresets: project.globalPresets.filter(({ presetId }) => presetId !== action.presetId),
      };
      next = { ...setup, projects };
      break;
    }
    case "preset:save-local": {
      const index = projectIndex(action.projectId);
      assertPreset(action.preset);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      if (setup.globalPresets.some(({ id }) => id === action.preset.id))
        throw new Error("A project preset cannot reuse a global preset id.");
      if (project.globalPresets.some(({ presetId }) => presetId === action.preset.id))
        throw new Error("A global preset already uses this project preset id.");
      if (
        project.instances.filter(
          (instance) => instance.presetId === action.preset.id && instance.status !== "completed",
        ).length > action.preset.capacity
      ) {
        throw new Error("The preset limit is below its active agent count.");
      }
      assertReporting(project, action.preset.id, action.preset.reportsTo);
      const current = project.presets.findIndex(({ id }) => id === action.preset.id);
      const presets = [...project.presets];
      if (current < 0) presets.push(action.preset);
      else presets[current] = action.preset;
      const projects = [...setup.projects];
      projects[index] = { ...project, presets };
      next = { ...setup, projects };
      break;
    }
    case "preset:delete-local": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      if (project.instances.some((instance) => instance.presetId === action.presetId)) {
        throw new Error("Complete agents started from this preset before deleting it.");
      }
      assertNoReportees(project, action.presetId);
      const projects = [...setup.projects];
      projects[index] = { ...project, presets: project.presets.filter(({ id }) => id !== action.presetId) };
      next = { ...setup, projects };
      break;
    }
    case "agent:assign": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const instanceProject = setup.projects.find((candidate) =>
        candidate.instances.some((instance) => instance.agentId === action.agentId),
      );
      if (
        instanceProject &&
        (instanceProject.id !== project.id || !project.members.some(({ agentId }) => agentId === action.agentId))
      ) {
        throw new Error("Temporary project agents can only be assigned through their lifecycle tools.");
      }
      assertReporting(project, action.agentId, action.reportsTo ?? null);
      const members = [
        ...(project.members.some(({ agentId }) => agentId === action.agentId)
          ? project.members.map((member) =>
              member.agentId === action.agentId ? { ...member, reportsTo: action.reportsTo ?? null } : member,
            )
          : [...project.members, { agentId: action.agentId, reportsTo: action.reportsTo ?? null }]),
      ];
      const projects = [...setup.projects];
      projects[index] = { ...project, members };
      next = { ...setup, projects };
      break;
    }
    case "agent:move": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const current = project.members.findIndex(({ agentId }) => agentId === action.agentId);
      const target = current + action.direction;
      if (current < 0 || target < 0 || target >= project.members.length) break;
      const members = [...project.members];
      const adjacent = members[target];
      const selected = members[current];
      if (!adjacent || !selected) break;
      members[target] = selected;
      members[current] = adjacent;
      const projects = [...setup.projects];
      projects[index] = { ...project, members };
      next = { ...setup, projects };
      break;
    }
    case "agent:unassign": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      if (project.instances.some((instance) => instance.agentId === action.agentId)) {
        throw new Error("Remove this agent's assignment record before unassigning it.");
      }
      assertNoReportees(project, action.agentId);
      const projects = [...setup.projects];
      projects[index] = { ...project, members: project.members.filter(({ agentId }) => agentId !== action.agentId) };
      next = { ...setup, projects };
      break;
    }
    case "agent:deleted": {
      next = {
        ...setup,
        projects: setup.projects.map((project) => {
          const inheritedManager = project.members.find(({ agentId }) => agentId === action.agentId)?.reportsTo ?? null;
          return {
            ...project,
            members: project.members
              .filter(({ agentId }) => agentId !== action.agentId)
              .map((member) =>
                member.reportsTo === action.agentId ? { ...member, reportsTo: inheritedManager } : member,
              ),
            presets: project.presets.map((preset) =>
              preset.reportsTo === action.agentId ? { ...preset, reportsTo: inheritedManager } : preset,
            ),
            globalPresets: project.globalPresets.map((assignment) =>
              assignment.reportsTo === action.agentId ? { ...assignment, reportsTo: inheritedManager } : assignment,
            ),
            instances: project.instances
              .filter(({ agentId }) => agentId !== action.agentId)
              .map((instance) =>
                instance.managerAgentId === action.agentId
                  ? { ...instance, managerAgentId: inheritedManager }
                  : instance,
              ),
          };
        }),
      };
      break;
    }
    case "channel:assign": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const channelIds = action.assigned
        ? [...new Set([...project.channelIds, action.channelId])]
        : project.channelIds.filter((channelId) => channelId !== action.channelId);
      const projects = [...setup.projects];
      projects[index] = { ...project, channelIds };
      next = { ...setup, projects };
      break;
    }
    case "channel:move": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const current = project.channelIds.indexOf(action.channelId);
      const target = current + action.direction;
      if (current < 0 || target < 0 || target >= project.channelIds.length) break;
      const channelIds = [...project.channelIds];
      const adjacent = channelIds[target];
      const selected = channelIds[current];
      if (adjacent === undefined || selected === undefined) break;
      channelIds[target] = selected;
      channelIds[current] = adjacent;
      const projects = [...setup.projects];
      projects[index] = { ...project, channelIds };
      next = { ...setup, projects };
      break;
    }
    case "instance:reserve": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      if (project.instances.some(({ id }) => id === action.instance.id))
        throw new Error("Agent request already exists.");
      const capacity = assignmentCapacity(setup, project, action.instance.presetId);
      if (capacity === null) throw new Error("This preset is not assigned to the project or team.");
      const assignment = project.globalPresets.find(({ presetId }) => presetId === action.instance.presetId);
      const localPreset = project.presets.find(({ id }) => id === action.instance.presetId);
      const reportsTo = assignment?.reportsTo ?? localPreset?.reportsTo ?? null;
      assertResolvedReportingTarget(project, reportsTo, action.instance.managerAgentId ?? null);
      const activeCount = project.instances.filter(
        (instance) => instance.presetId === action.instance.presetId && instance.status !== "completed",
      ).length;
      if (activeCount >= capacity) throw new Error("This project preset has reached its active agent limit.");
      const projects = [...setup.projects];
      projects[index] = {
        ...project,
        instances: [...project.instances, { ...action.instance, agentId: null, status: "starting" }],
      };
      next = { ...setup, projects };
      break;
    }
    case "instance:activate": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const instance = project.instances.find(({ id }) => id === action.instanceId);
      if (instance?.status !== "starting") throw new Error("Agent request is no longer starting.");
      if (instance.agentId !== action.agentId) throw new Error("The temporary agent changed while it was starting.");
      const assignment = project.globalPresets.find(({ presetId }) => presetId === instance.presetId);
      const localPreset = project.presets.find(({ id }) => id === instance.presetId);
      const reportsTo = assignment?.reportsTo ?? localPreset?.reportsTo ?? null;
      if (reportsTo !== action.reportsTo)
        throw new Error("The preset reporting line changed while its agent was starting.");
      if (instance.managerAgentId !== undefined && instance.managerAgentId !== action.managerAgentId)
        throw new Error("The manager agent changed while this temporary agent was starting.");
      assertResolvedReportingTarget(project, reportsTo, action.managerAgentId);
      assertReporting(project, action.agentId, action.managerAgentId);
      const projects = [...setup.projects];
      projects[index] = {
        ...project,
        members: project.members.some(({ agentId }) => agentId === action.agentId)
          ? project.members.map((member) =>
              member.agentId === action.agentId ? { ...member, reportsTo: action.managerAgentId } : member,
            )
          : [...project.members, { agentId: action.agentId, reportsTo: action.managerAgentId }],
        instances: project.instances.map((item) =>
          item.id === action.instanceId
            ? { ...item, agentId: action.agentId, status: "active", managerAgentId: action.managerAgentId }
            : item,
        ),
      };
      next = { ...setup, projects };
      break;
    }
    case "instance:attach": {
      const index = projectIndex(action.projectId);
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const instance = project.instances.find(({ id }) => id === action.instanceId);
      if (instance?.status !== "starting" || instance.agentId !== null)
        throw new Error("Agent request is no longer waiting for its agent.");
      if (project.instances.some(({ agentId }) => agentId === action.agentId))
        throw new Error("This agent is already assigned to a temporary request.");
      const projects = [...setup.projects];
      projects[index] = {
        ...project,
        instances: project.instances.map((item) =>
          item.id === action.instanceId ? { ...item, agentId: action.agentId } : item,
        ),
      };
      next = { ...setup, projects };
      break;
    }
    case "instance:complete": {
      const index = setup.projects.findIndex((project) => project.instances.some(({ id }) => id === action.instanceId));
      if (index < 0) throw new Error("Agent request not found.");
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const projects = [...setup.projects];
      projects[index] = {
        ...project,
        instances: project.instances.map((item) =>
          item.id === action.instanceId
            ? {
                ...item,
                status: "completed",
                completedAt: item.completedAt ?? action.completedAt ?? new Date().toISOString(),
                ...(action.deleteAfter === undefined
                  ? {}
                  : { deleteAfter: earlierTimestamp(item.deleteAfter, action.deleteAfter) }),
              }
            : item,
        ),
      };
      next = { ...setup, projects };
      break;
    }
    case "instance:remove": {
      const index = setup.projects.findIndex((project) => project.instances.some(({ id }) => id === action.instanceId));
      if (index < 0) return setup;
      const project = setup.projects[index];
      if (!project) throw new Error("Project or team not found.");
      const projects = [...setup.projects];
      const instance = project.instances.find(({ id }) => id === action.instanceId);
      projects[index] = {
        ...project,
        members: instance?.agentId
          ? project.members.filter(({ agentId }) => agentId !== instance.agentId)
          : project.members,
        instances: project.instances.filter(({ id }) => id !== action.instanceId),
      };
      next = { ...setup, projects };
      break;
    }
    case "preferences:update":
      next = {
        ...setup,
        ...(action.groupSidebar === undefined ? {} : { groupSidebar: action.groupSidebar }),
        ...(action.graphOrder === undefined ? {} : { graphOrder: action.graphOrder }),
      };
      break;
  }

  const normalized = normalizeTeamSetup(next);
  assertUniqueSetupIds(normalized);
  assertUniqueProjectNames(normalized.projects);
  return normalized;
}

function assignmentCapacity(setup: TeamSetup, project: TeamProject, presetId: string): number | null {
  const global = setup.globalPresets.find(({ id }) => id === presetId);
  const assignment = project.globalPresets.find(({ presetId: assignedId }) => assignedId === presetId);
  const local = project.presets.find(({ id }) => id === presetId);
  if (global && assignment) return Math.min(global.capacity, assignment.capacity);
  return local?.capacity ?? null;
}

function assertProjectName(name: string): void {
  if (name.trim().length === 0 || name.length > 120)
    throw new Error("Project and team names must be 1 to 120 characters.");
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function earlierTimestamp(current: string | undefined, requested: string): string {
  if (!current) return requested;
  return Date.parse(current) <= Date.parse(requested) ? current : requested;
}

function assertUniqueProjectNames(projects: readonly TeamProject[]): void {
  const names = new Set<string>();
  for (const project of projects) {
    const key = JSON.stringify([
      project.serverId,
      project.parentId,
      project.folderId,
      project.name.trim().toLowerCase(),
    ]);
    if (names.has(key)) throw new Error("A project or team with this name already exists in this location.");
    names.add(key);
  }
}

function assertNoReportees(project: TeamProject, managerId: string): void {
  if (
    project.members.some(({ reportsTo }) => reportsTo === managerId) ||
    project.presets.some(({ reportsTo }) => reportsTo === managerId) ||
    project.globalPresets.some(({ reportsTo }) => reportsTo === managerId)
  ) {
    throw new Error("Reassign this manager's agents and presets before removing it.");
  }
}

function assertPreset(preset: AgentPreset): void {
  if (
    preset.id.length === 0 ||
    preset.id.length > 128 ||
    preset.name.trim().length === 0 ||
    preset.name.length > 120 ||
    !preset.instructions.trim()
  ) {
    throw new Error("A preset needs an id, a name, and base instructions.");
  }
  if (!Number.isSafeInteger(preset.capacity) || preset.capacity < 1)
    throw new Error("Preset limit must be a positive whole number.");
}

function assertUniqueSetupIds(setup: TeamSetup): void {
  const projectIds = new Set<string>();
  const instanceIds = new Set<string>();
  const globalIds = new Set<string>();
  for (const preset of setup.globalPresets) {
    if (globalIds.has(preset.id)) throw new Error("Global preset ids must be unique.");
    globalIds.add(preset.id);
  }
  for (const project of setup.projects) {
    if (projectIds.has(project.id)) throw new Error("Project ids must be unique.");
    projectIds.add(project.id);
    const presetIds = new Set<string>();
    for (const preset of project.presets) {
      if (globalIds.has(preset.id)) throw new Error("Project preset ids must differ from global preset ids.");
      if (presetIds.has(preset.id)) throw new Error("Preset ids must be unique in a project or team.");
      presetIds.add(preset.id);
    }
    for (const assignment of project.globalPresets) {
      if (presetIds.has(assignment.presetId)) throw new Error("Preset ids must be unique in a project or team.");
      presetIds.add(assignment.presetId);
    }
    const memberIds = new Set<string>();
    for (const member of project.members) {
      if (globalIds.has(member.agentId) || presetIds.has(member.agentId))
        throw new Error("Agent and preset ids must differ in a project or team.");
      if (memberIds.has(member.agentId)) throw new Error("Agent assignments must be unique in a project or team.");
      memberIds.add(member.agentId);
    }
    if (new Set(project.channelIds).size !== project.channelIds.length)
      throw new Error("Channel assignments must be unique in a project or team.");
    for (const instance of project.instances) {
      if (instanceIds.has(instance.id)) throw new Error("Temporary assignment ids must be unique.");
      instanceIds.add(instance.id);
    }
  }
}

function assertRetainedInstances(current: TeamSetup, next: TeamSetup): void {
  const currentInstances = new Map(
    current.projects.flatMap((project) =>
      project.instances.map((instance) => [JSON.stringify([project.id, instance.id]), instance] as const),
    ),
  );
  for (const project of current.projects) {
    for (const instance of project.instances) {
      const retained = next.projects
        .find(({ id }) => id === project.id)
        ?.instances.some((candidate) => sameInstance(candidate, instance));
      if (!retained) throw new Error("Temporary agent assignments can only be changed by their lifecycle tools.");
    }
  }
  for (const project of next.projects) {
    for (const instance of project.instances) {
      const currentInstance = currentInstances.get(JSON.stringify([project.id, instance.id]));
      if (!currentInstance || !sameInstance(currentInstance, instance))
        throw new Error("Temporary agent assignments can only be changed by their lifecycle tools.");
    }
  }
}

function sameInstance(left: TeamAssignmentInstance, right: TeamAssignmentInstance): boolean {
  return (
    left.id === right.id &&
    left.presetId === right.presetId &&
    left.agentId === right.agentId &&
    left.requestedByAgentId === right.requestedByAgentId &&
    left.createdAt === right.createdAt &&
    left.status === right.status &&
    (left.completedAt ?? null) === (right.completedAt ?? null) &&
    (left.deleteAfter ?? null) === (right.deleteAfter ?? null) &&
    (left.managerAgentId ?? null) === (right.managerAgentId ?? null)
  );
}

function assertParent(
  projects: readonly TeamProject[],
  projectId: string,
  serverId: string,
  parentId: string | null,
): void {
  const seen = new Set([projectId]);
  let cursor = parentId;
  while (cursor !== null) {
    if (seen.has(cursor)) throw new Error("Projects and teams cannot contain themselves or form a loop.");
    seen.add(cursor);
    const parent = projects.find((project) => project.id === cursor);
    if (!parent || parent.serverId !== serverId) throw new Error("Choose a parent from the same server.");
    cursor = parent.parentId;
  }
}

function assertReporting(project: TeamProject, sourceId: string, managerId: string | null): void {
  if (managerId === null) return;
  const managers = new Map<string, string | null>([
    ...project.members.map(({ agentId, reportsTo }) => [agentId, reportsTo] as const),
    ...project.presets.map(({ id, reportsTo }) => [id, reportsTo] as const),
    ...project.globalPresets.map(({ presetId, reportsTo }) => [presetId, reportsTo] as const),
  ]);
  if (sourceId === managerId || !managers.has(managerId))
    throw new Error("Choose another assigned agent or preset as manager.");
  const visited = new Set<string>([sourceId]);
  for (let cursor: string | null = managerId; cursor !== null; cursor = managers.get(cursor) ?? null) {
    if (visited.has(cursor)) throw new Error("Reporting lines cannot contain a loop.");
    visited.add(cursor);
  }
}

function assertResolvedReportingTarget(
  project: TeamProject,
  configuredTarget: string | null,
  managerAgentId: string | null,
): void {
  if (configuredTarget === null) {
    if (managerAgentId !== null) throw new Error("This preset has no configured reporting target.");
    return;
  }
  if (project.members.some(({ agentId }) => agentId === configuredTarget)) {
    if (managerAgentId !== configuredTarget) throw new Error("The agent must report to its assigned manager.");
    return;
  }
  const activeManager = project.instances.some(
    (instance) =>
      instance.presetId === configuredTarget && instance.agentId === managerAgentId && instance.status === "active",
  );
  if (!activeManager) throw new Error("Choose an active agent from the configured manager preset.");
}

function assertReplaceSetup(setup: TeamSetup): void {
  assertUniqueSetupIds(setup);
  assertUniqueProjectNames(setup.projects);
  const globalPresets = new Map(setup.globalPresets.map((preset) => [preset.id, preset]));
  for (const preset of setup.globalPresets) assertPreset(preset);
  for (const project of setup.projects) {
    assertProjectName(project.name);
    assertParent(setup.projects, project.id, project.serverId, project.parentId);
    for (const preset of project.presets) assertPreset(preset);
    for (const assignment of project.globalPresets) {
      const preset = globalPresets.get(assignment.presetId);
      if (!preset) throw new Error("Assign a global preset only after it has been created.");
      if (
        !Number.isSafeInteger(assignment.capacity) ||
        assignment.capacity < 1 ||
        assignment.capacity > preset.capacity
      )
        throw new Error("The project limit must be between 1 and the global preset limit.");
    }
    const availablePresets = new Set([
      ...project.presets.map(({ id }) => id),
      ...project.globalPresets.map(({ presetId }) => presetId),
    ]);
    for (const instance of project.instances) {
      if (!availablePresets.has(instance.presetId))
        throw new Error("A temporary assignment must reference an enabled project preset.");
    }
    const reporting = [
      ...project.members.map(({ agentId, reportsTo }) => [agentId, reportsTo] as const),
      ...project.presets.map(({ id, reportsTo }) => [id, reportsTo] as const),
      ...project.globalPresets.map(({ presetId, reportsTo }) => [presetId, reportsTo] as const),
    ];
    for (const [sourceId, reportsTo] of reporting) assertReporting(project, sourceId, reportsTo);
  }
  for (const project of setup.projects) {
    for (const preset of project.presets) {
      const count = project.instances.filter(
        (instance) => instance.presetId === preset.id && instance.status !== "completed",
      ).length;
      if (count > preset.capacity) throw new Error("The project preset limit is below its active agent count.");
    }
    for (const assignment of project.globalPresets) {
      const capacity = Math.min(assignment.capacity, globalPresets.get(assignment.presetId)?.capacity ?? 0);
      const count = project.instances.filter(
        (instance) => instance.presetId === assignment.presetId && instance.status !== "completed",
      ).length;
      if (count > capacity) throw new Error("The project preset limit is below its active agent count.");
    }
  }
}
