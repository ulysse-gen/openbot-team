import { z } from "zod";

export const DEFAULT_PRESET_CAPACITY = 1;

const TEAM_SETUP_CHANGED = "openbot:team-setup-changed";

const presetSchema = z.object({
  id: z.string(),
  name: z.string(),
  instructions: z.string(),
  capacity: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

const projectSchema = z.object({
  id: z.string(),
  serverId: z.string(),
  name: z.string(),
  repository: z.string().default(""),
  instructions: z.string().default(""),
  globalPresets: z.array(z.object({ presetId: z.string(), instructions: z.string() })),
  presets: z.array(presetSchema),
  kind: z.enum(["project", "team"]).default("project"),
  parentId: z.string().nullable().default(null),
  folderId: z.string().nullable().default(null),
  channelIds: z.array(z.string()).default([]),
  members: z.array(z.object({ agentId: z.string(), reportsTo: z.string().nullable() })).default([]),
});

const setupSchema = z.object({
  globalPresets: z.array(presetSchema),
  projects: z.array(projectSchema),
  graphOrder: z.enum(["manual", "name", "folder"]).default("manual"),
});

export type AgentPreset = z.infer<typeof presetSchema>;
export type TeamProject = z.infer<typeof projectSchema>;
export type TeamSetup = z.infer<typeof setupSchema>;

export function teamSetupKey(accountId: string): string {
  return `openbot:team-setup:v1:${accountId}`;
}

export function readTeamSetup(key: string): TeamSetup {
  const saved = window.localStorage.getItem(key);
  return saved ? setupSchema.parse(JSON.parse(saved)) : { globalPresets: [], projects: [], graphOrder: "manual" };
}

export function writeTeamSetup(key: string, setup: TeamSetup): void {
  window.localStorage.setItem(key, JSON.stringify(setup));
  window.dispatchEvent(new Event(TEAM_SETUP_CHANGED));
}

export function watchTeamSetup(key: string, refresh: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key) refresh();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(TEAM_SETUP_CHANGED, refresh);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(TEAM_SETUP_CHANGED, refresh);
  };
}
