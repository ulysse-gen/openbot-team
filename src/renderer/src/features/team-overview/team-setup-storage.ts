import { LOCAL_SERVER_ID } from "@openbot/contracts/ipc";
import {
  applyTeamOrganizationAction,
  DEFAULT_PRESET_CAPACITY,
  EMPTY_TEAM_SETUP,
  normalizeTeamSetup,
  type TeamOrganizationSnapshot,
  type TeamSetup,
} from "@openbot/contracts/team-organization";
import { sourceText } from "@openbot/i18n/source";
import { z } from "zod";
import { teamSetupActions } from "./team-setup-actions";

export type { AgentPreset, PresetAssignment, TeamProject, TeamSetup } from "@openbot/contracts/team-organization";
export { DEFAULT_PRESET_CAPACITY };

const TEAM_SETUP_CHANGED = "openbot:team-setup-changed";
const TEAM_SETUP_ERROR = "openbot:team-setup-error";
let hostListener: (() => void) | null = null;
const hostSnapshots = new Map<string, TeamOrganizationSnapshot>();
const hostQueues = new Map<string, Promise<void>>();
const pendingKeys = new Map<string, number>();
const setupKeys = new Set<string>();
const serverByKey = new Map<string, string>();
const initializationByKey = new Map<string, Promise<void>>();
const pollingByKey = new Map<string, { count: number; timer: number }>();
const reportedErrors = new Set<string>();

interface TeamSetupErrorDetail {
  key: string;
  message?: string;
}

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
  instances: z
    .array(
      z.object({
        id: z.string(),
        presetId: z.string(),
        agentId: z.string().nullable(),
        requestedByAgentId: z.string(),
        createdAt: z.string(),
        status: z.enum(["starting", "active", "completed"]),
        completedAt: z.string().optional(),
        deleteAfter: z.string().datetime({ offset: true }).optional(),
        managerAgentId: z.string().nullable().optional(),
      }),
    )
    .default([]),
});

const setupSchema = z.object({
  globalPresets: z.array(presetSchema),
  projects: z.array(projectSchema),
  groupSidebar: z.boolean().default(false),
  graphOrder: z.enum(["manual", "name", "folder"]).default("manual"),
});

export function teamSetupKey(accountId: string, serverId = LOCAL_SERVER_ID): string {
  return `openbot:team-setup:v1:${accountId}:${serverId}`;
}

export function readTeamSetup(key: string): TeamSetup {
  setupKeys.add(key);
  const saved = window.localStorage.getItem(key);
  return saved ? normalizeTeamSetup(setupSchema.parse(JSON.parse(saved))) : structuredClone(EMPTY_TEAM_SETUP);
}

export function writeTeamSetup(key: string, setup: TeamSetup, serverId = LOCAL_SERVER_ID): void {
  setupKeys.add(key);
  serverByKey.set(key, serverId);
  const previous = readTeamSetup(key);
  const alreadyPending = (pendingKeys.get(key) ?? 0) > 0;
  const normalized = normalizeTeamSetup(structuredClone(setup));
  const baseSnapshot = hostSnapshots.get(serverId);
  if (!baseSnapshot) {
    void initializeTeamSetup(key, serverId);
    throw new Error(sourceText("error.team.teamOrganizationUnavailable"));
  }
  const value = JSON.stringify(normalized);
  if (window.localStorage.getItem(key) === value) return;
  const actions = teamSetupActions(previous, normalized);
  if (actions.length > 0) {
    if (!alreadyPending && !sameTeamSetup(previous, baseSnapshot.setup)) {
      cacheTeamSetup(key, baseSnapshot.setup);
      throw new Error(sourceText("error.team.teamOrganizationChanged"));
    }
    const validationBase = alreadyPending ? previous : baseSnapshot.setup;
    actions.reduce(applyTeamOrganizationAction, validationBase);
  }
  cacheTeamSetup(key, normalized);
  if (
    actions.length === 0 ||
    !window.openbot?.agent?.getTeamOrganization ||
    !window.openbot.agent.mutateTeamOrganization
  )
    return;
  pendingKeys.set(key, (pendingKeys.get(key) ?? 0) + 1);
  const queue = hostQueues.get(serverId) ?? Promise.resolve();
  const nextQueue = queue
    .then(async () => {
      await initializeTeamSetup(key, serverId);
      const base = hostSnapshots.get(serverId);
      if (!base) {
        reportTeamSetupError(key, new Error(sourceText("error.team.teamOrganizationServerUnavailable")));
        return;
      }
      if (!sameTeamSetup(previous, base.setup)) {
        acceptHostSnapshot(serverId, base);
        reportTeamSetupError(key, new Error(sourceText("error.team.teamOrganizationChanged")));
        return;
      }
      try {
        const snapshot = await window.openbot.agent.mutateTeamOrganization(
          {
            expectedRevision: base.revision,
            action: { type: "batch", actions },
          },
          serverId,
        );
        acceptHostSnapshot(serverId, snapshot);
      } catch (error) {
        const latest = await window.openbot.agent.getTeamOrganization(serverId).catch(() => null);
        if (latest && latest.revision !== base.revision) {
          acceptHostSnapshot(serverId, latest);
          if (sameTeamSetup(base.setup, latest.setup)) {
            try {
              const rebased = await window.openbot.agent.mutateTeamOrganization(
                {
                  expectedRevision: latest.revision,
                  action: { type: "batch", actions },
                },
                serverId,
              );
              acceptHostSnapshot(serverId, rebased);
              return;
            } catch (rebaseError) {
              const current = hostSnapshots.get(serverId);
              if (current && current.revision > latest.revision) acceptHostSnapshot(serverId, current);
              else acceptHostSnapshot(serverId, latest);
              reportTeamSetupError(key, rebaseError);
              return;
            }
          }
          reportTeamSetupError(key, new Error(sourceText("error.team.teamOrganizationChanged")));
          return;
        } else if (latest) acceptHostSnapshot(serverId, latest);
        reportTeamSetupError(key, error);
      }
    })
    .catch((error: unknown) => {
      reportTeamSetupError(key, error);
    })
    .finally(() => {
      const pending = (pendingKeys.get(key) ?? 1) - 1;
      if (pending <= 0) pendingKeys.delete(key);
      else pendingKeys.set(key, pending);
      const current = hostSnapshots.get(serverId);
      if (pending <= 0 && current) cacheTeamSetup(key, current.setup);
    });
  hostQueues.set(serverId, nextQueue);
}

export async function initializeTeamSetup(key: string, serverId = LOCAL_SERVER_ID): Promise<void> {
  setupKeys.add(key);
  serverByKey.set(key, serverId);
  let initializing = initializationByKey.get(key);
  if (!initializing) {
    initializing = initializeTeamSetupFromHost(key, serverId);
    initializationByKey.set(key, initializing);
  }
  await initializing;
  if (!hostSnapshots.has(serverId) && initializationByKey.get(key) === initializing) {
    initializationByKey.delete(key);
  }
}

async function initializeTeamSetupFromHost(key: string, serverId: string): Promise<void> {
  const api = window.openbot?.agent;
  if (!api?.getTeamOrganization || !api.mutateTeamOrganization) return;
  try {
    const legacy = readTeamSetup(key);
    const snapshot = await api.getTeamOrganization(serverId);
    if (snapshot.revision === 0) {
      if (JSON.stringify(legacy) !== JSON.stringify(EMPTY_TEAM_SETUP)) {
        const seeded = await api.mutateTeamOrganization(
          {
            expectedRevision: snapshot.revision,
            action: { type: "replace", setup: legacy },
          },
          serverId,
        );
        acceptHostSnapshot(serverId, seeded, true);
      } else acceptHostSnapshot(serverId, snapshot, true);
    } else acceptHostSnapshot(serverId, snapshot, true);
    if (!hostListener && api.onTeamOrganizationChanged) {
      hostListener = api.onTeamOrganizationChanged((changed) => acceptHostSnapshot(LOCAL_SERVER_ID, changed));
    }
  } catch {
    reportTeamSetupError(key, new Error(sourceText("error.team.teamOrganizationLoadFailed")));
  }
}

async function refreshTeamSetup(key: string, serverId: string): Promise<void> {
  const api = window.openbot?.agent;
  if (!api?.getTeamOrganization) return;
  try {
    if (!hostSnapshots.has(serverId)) {
      await initializeTeamSetup(key, serverId);
      if (!hostSnapshots.has(serverId)) return;
    }
    const snapshot = await api.getTeamOrganization(serverId);
    reportedErrors.delete(key);
    acceptHostSnapshot(serverId, snapshot, !hasPendingWrites(serverId));
  } catch (error) {
    reportTeamSetupError(key, error);
  }
}

function reportTeamSetupError(key: string, error: unknown): void {
  if (reportedErrors.has(key)) return;
  reportedErrors.add(key);
  const message = error instanceof Error && error.message.trim() ? error.message : undefined;
  const detail: TeamSetupErrorDetail = message ? { key, message } : { key };
  window.dispatchEvent(new CustomEvent<TeamSetupErrorDetail>(TEAM_SETUP_ERROR, { detail }));
}

function isTeamSetupErrorDetail(value: unknown): value is TeamSetupErrorDetail {
  if (typeof value !== "object" || value === null || !("key" in value)) return false;
  return typeof value.key === "string" && (!("message" in value) || typeof value.message === "string");
}

function acceptHostSnapshot(serverId: string, snapshot: TeamOrganizationSnapshot, force = false): void {
  const current = hostSnapshots.get(serverId);
  if (!force && current && snapshot.revision < current.revision) return;
  hostSnapshots.set(serverId, snapshot);
  for (const key of setupKeys) {
    if (serverByKey.get(key) !== serverId) continue;
    if ((pendingKeys.get(key) ?? 0) > 0 && !force) continue;
    cacheTeamSetup(key, snapshot.setup);
  }
}

function hasPendingWrites(serverId: string): boolean {
  return [...setupKeys].some((key) => serverByKey.get(key) === serverId && (pendingKeys.get(key) ?? 0) > 0);
}

function sameTeamSetup(left: TeamSetup, right: TeamSetup): boolean {
  return JSON.stringify(normalizeTeamSetup(left)) === JSON.stringify(normalizeTeamSetup(right));
}

function cacheTeamSetup(key: string, setup: TeamSetup): void {
  const value = JSON.stringify(normalizeTeamSetup(setup));
  if (window.localStorage.getItem(key) === value) return;
  window.localStorage.setItem(key, value);
  queueMicrotask(() => window.dispatchEvent(new CustomEvent<string>(TEAM_SETUP_CHANGED, { detail: key })));
}

export function watchTeamSetup(key: string, refresh: () => void, failed?: (message?: string) => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) refresh();
  };
  const onLocalChange = (event: Event) => {
    if (event instanceof CustomEvent && event.detail === key) refresh();
  };
  const onError = (event: Event) => {
    if (event instanceof CustomEvent && isTeamSetupErrorDetail(event.detail) && event.detail.key === key) {
      failed?.(event.detail.message);
    }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(TEAM_SETUP_CHANGED, onLocalChange);
  window.addEventListener(TEAM_SETUP_ERROR, onError);
  const serverId = serverByKey.get(key) ?? LOCAL_SERVER_ID;
  const polling = pollingByKey.get(key);
  if (polling) polling.count += 1;
  else
    pollingByKey.set(key, { count: 1, timer: window.setInterval(() => void refreshTeamSetup(key, serverId), 5_000) });
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(TEAM_SETUP_CHANGED, onLocalChange);
    window.removeEventListener(TEAM_SETUP_ERROR, onError);
    const current = pollingByKey.get(key);
    if (current && current.count <= 1) {
      window.clearInterval(current.timer);
      pollingByKey.delete(key);
    } else if (current) current.count -= 1;
  };
}
