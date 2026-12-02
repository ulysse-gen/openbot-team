import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import { AGENT_PROVIDERS, AGENT_REASONING_EFFORTS } from "@openbot/contracts/ipc";
import { DEFAULT_PRESET_CAPACITY } from "@openbot/contracts/team-organization";
import { z } from "zod";

const id = z.string().trim().min(1).max(INPUT_LIMITS.identifier);
const instructions = z.string().trim().min(1).max(INPUT_LIMITS.messageText);
const capacity = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_PRESET_CAPACITY);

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

const projectUpdate = z
  .object({
    type: z.literal("project:update"),
    projectId: id,
    patch: z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        repository: z.string().max(INPUT_LIMITS.path).optional(),
        instructions: z.string().max(INPUT_LIMITS.messageText).optional(),
        parentId: id.nullable().optional(),
        folderId: id.nullable().optional(),
      })
      .strict()
      .refine((value) => Object.keys(value).length > 0, "Choose at least one field to update."),
  })
  .strict();

const presetSaveGlobal = z
  .object({
    type: z.literal("preset:save-global"),
    preset: z.object({ id: id.optional(), name: z.string().trim().min(1).max(120), instructions, capacity }).strict(),
  })
  .strict();

const presetAssignGlobal = z
  .object({
    type: z.literal("preset:assign-global"),
    projectId: id,
    presetId: id,
    instructions: z.string().max(INPUT_LIMITS.messageText).default(""),
    capacity,
    reportsTo: id.nullable().default(null),
  })
  .strict();

const presetSaveLocal = z
  .object({
    type: z.literal("preset:save-local"),
    projectId: id,
    preset: z
      .object({
        id: id.optional(),
        name: z.string().trim().min(1).max(120),
        instructions,
        capacity,
        reportsTo: id.nullable().default(null),
      })
      .strict(),
  })
  .strict();

export const manageTeamOrganizationToolSchema = z
  .discriminatedUnion("type", [
    projectCreate,
    projectUpdate,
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
      .object({ type: z.literal("agent:assign"), projectId: id, agentId: id, reportsTo: id.nullable().default(null) })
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
    "One change to this OpenBot host's team organization. Read it first with list_team_organization and use stable ids from that result or list_agents/list_channels. Project/team changes reject loops, cross-server parents, duplicate ids, and unsafe removals.",
  );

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
  .object({ instanceId: id.optional(), agentId: id.optional() })
  .strict()
  .refine(
    (value) => (value.instanceId === undefined) !== (value.agentId === undefined),
    "Pass one instanceId or agentId.",
  )
  .describe("Mark one temporary project agent as complete. It is removed after its current turn ends.");
