import { randomUUID } from "node:crypto";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import { AGENT_PROVIDERS, AGENT_REASONING_EFFORTS, LOCAL_SERVER_ID } from "@openbot/contracts/ipc";
import {
  type AgentPreset,
  DEFAULT_PRESET_CAPACITY,
  type PresetAssignment,
  type TeamOrganizationAction,
  type TeamProject,
  type TeamSetup,
} from "@openbot/contracts/team-organization";
import { z } from "zod";

const id = z.string().trim().min(1).max(INPUT_LIMITS.identifier);
const instructions = z.string().trim().min(1).max(INPUT_LIMITS.messageText);
const capacity = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

const projectCreate = z
  .object({
    type: z.literal("project:create"),
    id: id.optional(),
    name: z.string().trim().min(1).max(120),
    kind: z.enum(["project", "team"]).default("project"),
    parentId: id.nullable().optional(),
    folderId: id.nullable().optional(),
    repository: z.string().max(INPUT_LIMITS.path).default(""),
    instructions: z.string().max(INPUT_LIMITS.messageText).default(""),
  })
  .strict();

const projectPatch = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    repository: z.string().max(INPUT_LIMITS.path).optional(),
    instructions: z.string().max(INPUT_LIMITS.messageText).optional(),
    parentId: id.nullable().optional(),
    folderId: id.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "Choose at least one field to update.");

const projectUpdate = z.object({ type: z.literal("project:update"), projectId: id, patch: projectPatch }).strict();
const projectsUpdate = z
  .object({
    type: z.literal("projects:update"),
    updates: z
      .array(z.object({ projectId: id, patch: projectPatch }).strict())
      .min(1)
      .max(2048),
  })
  .strict();

const presetSaveGlobal = z
  .object({
    type: z.literal("preset:save-global"),
    preset: z
      .object({
        id: id.optional(),
        name: z.string().trim().min(1).max(120).optional(),
        instructions: instructions.optional(),
        capacity: capacity.optional(),
      })
      .strict()
      .refine(
        (preset) =>
          preset.id === undefined
            ? preset.name !== undefined && preset.instructions !== undefined
            : preset.name !== undefined || preset.instructions !== undefined || preset.capacity !== undefined,
        "Create a preset with a name and instructions, or provide an id and at least one field to update.",
      ),
  })
  .strict();

const presetAssignGlobal = z
  .object({
    type: z.literal("preset:assign-global"),
    projectId: id,
    presetId: id,
    instructions: z.string().max(INPUT_LIMITS.messageText).optional(),
    capacity: capacity.optional(),
    reportsTo: id.nullable().optional(),
  })
  .strict();

const presetSaveLocal = z
  .object({
    type: z.literal("preset:save-local"),
    projectId: id,
    preset: z
      .object({
        id: id.optional(),
        name: z.string().trim().min(1).max(120).optional(),
        instructions: instructions.optional(),
        capacity: capacity.optional(),
        reportsTo: id.nullable().optional(),
      })
      .strict()
      .refine(
        (preset) =>
          preset.id === undefined
            ? preset.name !== undefined && preset.instructions !== undefined
            : preset.name !== undefined || preset.instructions !== undefined || preset.capacity !== undefined,
        "Create a preset with a name and instructions, or provide an id and at least one field to update.",
      ),
  })
  .strict();

export const manageTeamOrganizationToolSchema = z
  .discriminatedUnion("type", [
    projectCreate,
    projectUpdate,
    projectsUpdate,
    z
      .object({ type: z.literal("project:move"), projectId: id, direction: z.union([z.literal(-1), z.literal(1)]) })
      .strict(),
    z.object({ type: z.literal("project:delete"), projectId: id }).strict(),
    presetSaveGlobal,
    z.object({ type: z.literal("preset:delete-global"), presetId: id }).strict(),
    presetAssignGlobal,
    z.object({ type: z.literal("preset:unassign-global"), projectId: id, presetId: id }).strict(),
    presetSaveLocal,
    z.object({ type: z.literal("preset:delete-local"), projectId: id, presetId: id }).strict(),
    z
      .object({ type: z.literal("agent:assign"), projectId: id, agentId: id, reportsTo: id.nullable().optional() })
      .strict(),
    z
      .object({
        type: z.literal("agent:move"),
        projectId: id,
        agentId: id,
        direction: z.union([z.literal(-1), z.literal(1)]),
      })
      .strict(),
    z.object({ type: z.literal("agent:unassign"), projectId: id, agentId: id }).strict(),
    z.object({ type: z.literal("channel:assign"), projectId: id, channelId: id, assigned: z.boolean() }).strict(),
    z
      .object({
        type: z.literal("channel:move"),
        projectId: id,
        channelId: id,
        direction: z.union([z.literal(-1), z.literal(1)]),
      })
      .strict(),
    z
      .object({
        type: z.literal("preferences:update"),
        groupSidebar: z.boolean().optional(),
        graphOrder: z.enum(["manual", "name", "folder"]).optional(),
      })
      .strict()
      .refine((value) => value.groupSidebar !== undefined || value.graphOrder !== undefined),
  ])
  .describe(
    "One change to this OpenBot host's team organization. Read it first with list_team_organization and use stable ids from that result or list_agents/list_channels. Partial preset and agent updates preserve fields you omit. Project/team changes reject loops, cross-server parents, duplicate ids, and unsafe removals.",
  );

export type ManageTeamOrganizationInput = z.infer<typeof manageTeamOrganizationToolSchema>;

export function toTeamOrganizationAction(input: ManageTeamOrganizationInput, setup: TeamSetup): TeamOrganizationAction {
  switch (input.type) {
    case "project:create": {
      const project: TeamProject = {
        id: input.id ?? randomUUID(),
        serverId: LOCAL_SERVER_ID,
        name: input.name,
        repository: input.repository,
        instructions: input.instructions,
        globalPresets: [],
        presets: [],
        kind: input.kind,
        parentId: input.parentId ?? null,
        folderId: input.folderId ?? null,
        channelIds: [],
        members: [],
        instances: [],
      };
      return { type: "project:create", project };
    }
    case "project:update":
      return { type: input.type, projectId: input.projectId, patch: input.patch };
    case "projects:update":
      return { type: input.type, updates: input.updates };
    case "project:move":
    case "project:delete":
    case "preset:delete-global":
    case "preset:unassign-global":
    case "preset:delete-local":
    case "agent:unassign":
    case "channel:assign":
    case "agent:move":
    case "channel:move":
    case "preferences:update":
      return input;
    case "preset:save-global": {
      const existing = input.preset.id ? setup.globalPresets.find(({ id }) => id === input.preset.id) : undefined;
      if (!existing && (input.preset.name === undefined || input.preset.instructions === undefined)) {
        throw new Error("Creating a global preset requires a name and base instructions.");
      }
      return {
        type: input.type,
        preset: {
          id: input.preset.id ?? randomUUID(),
          name: input.preset.name ?? existing?.name ?? "",
          instructions: input.preset.instructions ?? existing?.instructions ?? "",
          capacity: input.preset.capacity ?? existing?.capacity ?? DEFAULT_PRESET_CAPACITY,
        } satisfies AgentPreset,
      };
    }
    case "preset:assign-global": {
      const current = setup.projects
        .find(({ id }) => id === input.projectId)
        ?.globalPresets.find(({ presetId }) => presetId === input.presetId);
      const assignment: PresetAssignment = {
        presetId: input.presetId,
        instructions: input.instructions ?? current?.instructions ?? "",
        capacity: input.capacity ?? current?.capacity ?? DEFAULT_PRESET_CAPACITY,
        reportsTo: input.reportsTo === undefined ? (current?.reportsTo ?? null) : input.reportsTo,
      };
      return { type: input.type, projectId: input.projectId, assignment };
    }
    case "preset:save-local": {
      const existing = input.preset.id
        ? setup.projects.find(({ id }) => id === input.projectId)?.presets.find(({ id }) => id === input.preset.id)
        : undefined;
      if (!existing && (input.preset.name === undefined || input.preset.instructions === undefined)) {
        throw new Error("Creating a project preset requires a name and base instructions.");
      }
      return {
        type: input.type,
        projectId: input.projectId,
        preset: {
          id: input.preset.id ?? randomUUID(),
          name: input.preset.name ?? existing?.name ?? "",
          instructions: input.preset.instructions ?? existing?.instructions ?? "",
          capacity: input.preset.capacity ?? existing?.capacity ?? DEFAULT_PRESET_CAPACITY,
          reportsTo: input.preset.reportsTo === undefined ? (existing?.reportsTo ?? null) : input.preset.reportsTo,
        },
      };
    }
    case "agent:assign": {
      const current = setup.projects
        .find(({ id }) => id === input.projectId)
        ?.members.find(({ agentId }) => agentId === input.agentId);
      return {
        type: input.type,
        projectId: input.projectId,
        agentId: input.agentId,
        reportsTo: input.reportsTo === undefined ? (current?.reportsTo ?? null) : input.reportsTo,
      };
    }
  }
}

export const requestProjectAgentToolSchema = z
  .object({
    projectId: id,
    presetId: id,
    initialTask: instructions.describe("The specific piece of work this temporary agent should do."),
    name: z.string().trim().min(1).max(INPUT_LIMITS.agentName).optional(),
    provider: z.enum(AGENT_PROVIDERS).optional(),
    model: z.string().trim().min(1).max(INPUT_LIMITS.modelName).optional(),
    reasoningEffort: z.enum(AGENT_REASONING_EFFORTS).optional(),
  })
  .strict();

export const completeProjectAgentToolSchema = z
  .object({ instanceId: id.optional(), agentId: id.optional(), removeNow: z.boolean().default(false) })
  .strict()
  .refine(
    (value) => (value.instanceId === undefined) !== (value.agentId === undefined),
    "Pass one instanceId or agentId.",
  )
  .describe(
    "Mark one temporary project agent as complete. Keep it for 24 hours so its chat can be reviewed; automatic cleanup waits for queued work to finish. The requester or a permanent project member may pass removeNow=true after its current turn ends, which cancels queued messages. Temporary project agents cannot complete or remove sibling workers.",
  );
