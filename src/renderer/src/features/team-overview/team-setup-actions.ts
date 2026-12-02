import type {
  AgentPreset,
  PresetAssignment,
  TeamOrganizationAction,
  TeamProject,
  TeamProjectPatch,
  TeamSetup,
} from "@openbot/contracts/team-organization";
import { applyTeamOrganizationAction } from "@openbot/contracts/team-organization";

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function presetDetails(preset: AgentPreset & { reportsTo?: string | null }) {
  return {
    id: preset.id,
    name: preset.name,
    instructions: preset.instructions,
    capacity: preset.capacity,
  };
}

function assignmentDetails(assignment: PresetAssignment) {
  return { instructions: assignment.instructions, capacity: assignment.capacity };
}

function projectDepth(project: TeamProject, projects: Map<string, TeamProject>) {
  const seen = new Set([project.id]);
  let depth = 0;
  let parentId = project.parentId;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = projects.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    depth += 1;
    parentId = parent.parentId;
  }
  return depth;
}

export function teamSetupActions(previous: TeamSetup, next: TeamSetup): TeamOrganizationAction[] {
  const actions: TeamOrganizationAction[] = [];
  const previousProjects = new Map(previous.projects.map((project) => [project.id, project]));
  const nextProjects = new Map(next.projects.map((project) => [project.id, project]));
  const stagedReports = new Set<string>();
  const previousPresets = new Map(previous.globalPresets.map((preset) => [preset.id, preset]));
  const nextPresetIds = new Set(next.globalPresets.map(({ id }) => id));
  for (const preset of previous.globalPresets) {
    if (
      !nextPresetIds.has(preset.id) &&
      previous.projects.some((project) => project.globalPresets.some(({ presetId }) => presetId === preset.id))
    ) {
      throw new Error("Remove this preset from its projects and teams before deleting it.");
    }
  }

  for (const project of next.projects) {
    const current = previousProjects.get(project.id);
    if (current && (current.kind !== project.kind || current.serverId !== project.serverId))
      throw new Error("Project kind and server cannot be changed.");
  }

  const pendingProjects = new Map(
    next.projects.filter(({ id }) => !previousProjects.has(id)).map((project) => [project.id, project]),
  );
  while (pendingProjects.size > 0) {
    let progressed = false;
    for (const [id, project] of pendingProjects) {
      if (project.parentId !== null && pendingProjects.has(project.parentId)) continue;
      actions.push({
        type: "project:create",
        project: {
          ...project,
          globalPresets: [],
          presets: [],
          members: [],
          channelIds: [],
          instances: [],
        },
      });
      pendingProjects.delete(id);
      progressed = true;
    }
    if (!progressed) throw new Error("Projects and teams cannot contain themselves or form a loop.");
  }

  const preReducedAssignments = new Set<string>();
  for (const project of next.projects) {
    const currentProject = previousProjects.get(project.id);
    if (!currentProject) continue;
    const oldAssignments = new Map(currentProject.globalPresets.map((assignment) => [assignment.presetId, assignment]));
    for (const assignment of project.globalPresets) {
      const old = oldAssignments.get(assignment.presetId);
      const oldGlobal = previousPresets.get(assignment.presetId);
      const nextGlobal = next.globalPresets.find((preset) => preset.id === assignment.presetId);
      if (
        old &&
        oldGlobal &&
        nextGlobal &&
        nextGlobal.capacity < oldGlobal.capacity &&
        old.capacity > assignment.capacity
      ) {
        actions.push({
          type: "preset:assign-global",
          projectId: project.id,
          assignment: { ...old, capacity: assignment.capacity },
        });
        preReducedAssignments.add(`${project.id}:${assignment.presetId}`);
      }
    }
  }

  for (const preset of next.globalPresets) {
    const current = previousPresets.get(preset.id);
    if (!current || !equal(current, preset)) actions.push({ type: "preset:save-global", preset });
  }

  const projectUpdates: Array<{ projectId: string; patch: TeamProjectPatch }> = [];
  for (const project of next.projects) {
    const current = previousProjects.get(project.id);
    if (!current) continue;
    const patch = {
      ...(current.name === project.name ? {} : { name: project.name }),
      ...(current.repository === project.repository ? {} : { repository: project.repository }),
      ...(current.instructions === project.instructions ? {} : { instructions: project.instructions }),
      ...(current.parentId === project.parentId ? {} : { parentId: project.parentId }),
      ...(current.folderId === project.folderId ? {} : { folderId: project.folderId }),
    };
    if (Object.keys(patch).length > 0) projectUpdates.push({ projectId: project.id, patch });
  }
  if (projectUpdates.length > 0) actions.push({ type: "projects:update", updates: projectUpdates });

  for (const project of next.projects) {
    const current = previousProjects.get(project.id);
    const currentMembers = new Map(current?.members.map((member) => [member.agentId, member]) ?? []);
    const currentLocalPresets = new Map(current?.presets.map((preset) => [preset.id, preset]) ?? []);
    const currentAssignments = new Map(
      current?.globalPresets.map((assignment) => [assignment.presetId, assignment]) ?? [],
    );

    for (const preset of project.presets) {
      const old = currentLocalPresets.get(preset.id);
      if (!old || !equal(presetDetails(old), presetDetails(preset))) {
        actions.push({
          type: "preset:save-local",
          projectId: project.id,
          preset: { ...preset, reportsTo: null },
        });
        stagedReports.add(`local:${project.id}:${preset.id}`);
      }
    }

    for (const assignment of project.globalPresets) {
      const old = currentAssignments.get(assignment.presetId);
      const oldAfterCapacityReduction =
        old && preReducedAssignments.has(`${project.id}:${assignment.presetId}`)
          ? { ...old, capacity: assignment.capacity }
          : old;
      if (!old || !equal(assignmentDetails(oldAfterCapacityReduction ?? old), assignmentDetails(assignment))) {
        actions.push({
          type: "preset:assign-global",
          projectId: project.id,
          assignment: { ...assignment, reportsTo: null },
        });
        stagedReports.add(`global:${project.id}:${assignment.presetId}`);
      }
    }

    for (const member of project.members) {
      if (!currentMembers.has(member.agentId)) {
        actions.push({ type: "agent:assign", projectId: project.id, agentId: member.agentId, reportsTo: null });
        stagedReports.add(`agent:${project.id}:${member.agentId}`);
      }
    }

    const currentChannels = new Set(current?.channelIds ?? []);
    for (const channelId of project.channelIds) {
      if (!currentChannels.has(channelId))
        actions.push({ type: "channel:assign", projectId: project.id, channelId, assigned: true });
    }
  }

  for (const project of next.projects) {
    const current = previousProjects.get(project.id);
    const currentMembers = new Map(current?.members.map((member) => [member.agentId, member]) ?? []);
    const currentLocalPresets = new Map(current?.presets.map((preset) => [preset.id, preset]) ?? []);
    const currentAssignments = new Map(
      current?.globalPresets.map((assignment) => [assignment.presetId, assignment]) ?? [],
    );

    for (const member of project.members) {
      const old = currentMembers.get(member.agentId);
      if (stagedReports.has(`agent:${project.id}:${member.agentId}`) || old?.reportsTo !== member.reportsTo) {
        if (member.reportsTo !== null || old?.reportsTo !== member.reportsTo) {
          actions.push({
            type: "agent:assign",
            projectId: project.id,
            agentId: member.agentId,
            reportsTo: member.reportsTo,
          });
        }
      }
    }

    for (const preset of project.presets) {
      const old = currentLocalPresets.get(preset.id);
      if (stagedReports.has(`local:${project.id}:${preset.id}`) || old?.reportsTo !== preset.reportsTo) {
        if (preset.reportsTo !== null || old?.reportsTo !== preset.reportsTo) {
          actions.push({
            type: "preset:save-local",
            projectId: project.id,
            preset: { ...preset },
          });
        }
      }
    }

    for (const assignment of project.globalPresets) {
      const old = currentAssignments.get(assignment.presetId);
      if (stagedReports.has(`global:${project.id}:${assignment.presetId}`) || old?.reportsTo !== assignment.reportsTo) {
        if (assignment.reportsTo !== null || old?.reportsTo !== assignment.reportsTo) {
          actions.push({
            type: "preset:assign-global",
            projectId: project.id,
            assignment: { ...assignment },
          });
        }
      }
    }
  }

  for (const project of previous.projects) {
    const target = nextProjects.get(project.id);
    if (!target) continue;
    const targetMembers = new Set(target.members.map(({ agentId }) => agentId));
    for (const { agentId } of project.members) {
      if (!targetMembers.has(agentId)) actions.push({ type: "agent:unassign", projectId: project.id, agentId });
    }
    const targetChannels = new Set(target.channelIds);
    for (const channelId of project.channelIds) {
      if (!targetChannels.has(channelId))
        actions.push({ type: "channel:assign", projectId: project.id, channelId, assigned: false });
    }
    const targetLocalPresets = new Set(target.presets.map(({ id }) => id));
    for (const { id } of project.presets) {
      if (!targetLocalPresets.has(id))
        actions.push({ type: "preset:delete-local", projectId: project.id, presetId: id });
    }
    const targetAssignments = new Set(target.globalPresets.map(({ presetId }) => presetId));
    for (const { presetId } of project.globalPresets) {
      if (!targetAssignments.has(presetId))
        actions.push({ type: "preset:unassign-global", projectId: project.id, presetId });
    }
  }

  const removedProjects = previous.projects
    .filter(({ id }) => !nextProjects.has(id))
    .sort((left, right) => projectDepth(right, previousProjects) - projectDepth(left, previousProjects));
  for (const project of removedProjects) actions.push({ type: "project:delete", projectId: project.id });

  for (const preset of previous.globalPresets) {
    if (!nextPresetIds.has(preset.id)) actions.push({ type: "preset:delete-global", presetId: preset.id });
  }

  if (previous.groupSidebar !== next.groupSidebar || previous.graphOrder !== next.graphOrder) {
    actions.push({
      type: "preferences:update",
      groupSidebar: next.groupSidebar,
      graphOrder: next.graphOrder,
    });
  }

  let intermediate = previous;
  for (const action of actions) intermediate = applyTeamOrganizationAction(intermediate, action);

  const projectGroups = new Map<
    string,
    { serverId: string; parentId: string | null; folderId: string | null; ids: string[] }
  >();
  for (const project of next.projects) {
    const key = JSON.stringify([project.serverId, project.parentId, project.folderId]);
    const group = projectGroups.get(key) ?? {
      serverId: project.serverId,
      parentId: project.parentId,
      folderId: project.folderId,
      ids: [],
    };
    group.ids.push(project.id);
    projectGroups.set(key, group);
  }
  for (const group of projectGroups.values()) {
    const order = intermediate.projects
      .filter(
        (project) =>
          project.serverId === group.serverId &&
          project.parentId === group.parentId &&
          project.folderId === group.folderId,
      )
      .map(({ id }) => id);
    appendMoves(order, group.ids, (id) => ({ type: "project:move", projectId: id, direction: -1 }), actions);
  }

  for (const target of next.projects) {
    const current = intermediate.projects.find(({ id }) => id === target.id);
    if (!current) continue;
    const memberOrder = current.members.map(({ agentId }) => agentId);
    const targetMemberOrder = target.members.map(({ agentId }) => agentId);
    appendMoves(
      memberOrder,
      targetMemberOrder,
      (id) => ({ type: "agent:move", projectId: target.id, agentId: id, direction: -1 }),
      actions,
    );
    const channelOrder = [...current.channelIds];
    appendMoves(
      channelOrder,
      target.channelIds,
      (id) => ({ type: "channel:move", projectId: target.id, channelId: id, direction: -1 }),
      actions,
    );
  }

  return actions;
}

function appendMoves(
  current: string[],
  target: readonly string[],
  create: (id: string) => TeamOrganizationAction,
  actions: TeamOrganizationAction[],
): void {
  for (let targetIndex = 0; targetIndex < target.length; targetIndex += 1) {
    const id = target[targetIndex];
    if (id === undefined) continue;
    let currentIndex = current.indexOf(id);
    if (currentIndex < targetIndex) throw new Error("An ordering change cannot add an item.");
    while (currentIndex > targetIndex) {
      const previousIndex = currentIndex - 1;
      const previousId = current[previousIndex];
      if (previousId === undefined) break;
      const step = create(id);
      actions.push(step);
      current[currentIndex] = previousId;
      current[previousIndex] = id;
      currentIndex -= 1;
    }
  }
}
