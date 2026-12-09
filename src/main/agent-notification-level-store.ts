import {
  AGENT_NOTIFICATION_LEVEL_LIMIT,
  type AgentNotificationLevelsSnapshot,
  isServerNotificationLevel,
  type ServerNotificationLevel,
  type SetAgentNotificationLevelInput,
} from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect, Result, Semaphore } from "effect";
import { isMissingFileError } from "../backend/file-errors";
import { PreferenceFileFailure, readPreferenceFile, writePreferenceFile } from "./preference-file";

export const OWNER_NOTIFICATION_KEY = "owner";

export interface StoredNotificationRecord {
  readonly [key: string]: StoredNotificationValue;
}

export interface MemberLevels extends StoredNotificationRecord {
  server: ServerNotificationLevel | null;
  agents: Readonly<Record<string, ServerNotificationLevel>>;
}

export type StoredNotificationValue =
  | null
  | boolean
  | number
  | string
  | StoredNotificationValue[]
  | StoredNotificationRecord;

function storedRecord(value: StoredNotificationValue | undefined): StoredNotificationRecord | null {
  return value !== undefined && typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

export interface AgentNotificationLevelFile {
  version: 2;
  members: Record<string, StoredNotificationValue>;
}

export type LegacyNotificationLevelChange =
  | { scope: "member" }
  | { scope: "replace"; snapshot: AgentNotificationLevelsSnapshot }
  | { scope: "projection"; removeAgentIds: readonly string[] }
  | { scope: "server"; level: ServerNotificationLevel | null }
  | { scope: "agent"; agentId: string; level: ServerNotificationLevel | null };

export type LegacyNotificationLevelObserver = (
  key: string,
  change: LegacyNotificationLevelChange,
) => Effect.Effect<void, PreferenceFileFailure>;

export class AgentNotificationLevelStore {
  readonly #path: string;
  #members: Readonly<Record<string, MemberLevels>> = {};
  #invalidMembers: Readonly<Record<string, StoredNotificationValue>> = {};
  #rawMembers: Readonly<Record<string, StoredNotificationValue>> = {};
  #writes = Semaphore.makeUnsafe(1);
  readonly #listeners = new Set<(key: string) => void>();
  #legacyObserver: LegacyNotificationLevelObserver | null = null;

  constructor(path: string) {
    this.#path = path;
  }

  load(): Effect.Effect<void, PreferenceFileFailure> {
    return Effect.gen({ self: this }, function* () {
      const loaded = yield* Effect.result(readPreferenceFile(this.#path, decodeFile));
      if (Result.isSuccess(loaded)) {
        if (loaded.success) this.adoptFile(loaded.success);
        else return yield* new PreferenceFileFailure({ cause: new Error("Invalid notification level file") });
      } else if (!isMissingFileError(loaded.failure.cause) && !(loaded.failure.cause instanceof SyntaxError))
        return yield* loaded.failure;
    });
  }

  observeLegacyWrites(observer: LegacyNotificationLevelObserver): void {
    this.#legacyObserver = observer;
  }

  subscribe(listener: (key: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  levels(key: string): ReadonlyMap<string, ServerNotificationLevel> {
    return new Map(Object.entries(this.#members[key]?.agents ?? {}));
  }

  serverLevel(key: string): ServerNotificationLevel | null {
    return this.#members[key]?.server ?? null;
  }

  hasMember(key: string): boolean {
    return Object.hasOwn(this.#members, key);
  }

  toFile(): AgentNotificationLevelFile {
    const members: Record<string, StoredNotificationValue> = { ...this.#invalidMembers };
    for (const [key, levels] of Object.entries(this.#members)) members[key] = this.#memberValue(key, levels, null);
    return { version: 2, members };
  }

  fileWithSnapshot(
    key: string,
    snapshot: AgentNotificationLevelsSnapshot | null,
    change: LegacyNotificationLevelChange | null = null,
  ): AgentNotificationLevelFile {
    const members = { ...this.toFile().members };
    if (snapshot === null) delete members[key];
    else if (this.#invalidMembers[key] !== undefined) members[key] = this.#invalidMembers[key];
    else if (snapshot.server === null && snapshot.agents.length === 0 && !this.#hasMalformedRawMember(key))
      delete members[key];
    else
      members[key] = this.#memberValue(
        key,
        {
          server: snapshot.server,
          agents: Object.fromEntries(
            snapshot.agents.slice(-AGENT_NOTIFICATION_LEVEL_LIMIT).map((entry) => [entry.agentId, entry.level]),
          ),
        },
        change,
      );
    return { version: 2, members };
  }

  adoptSnapshot(key: string, snapshot: AgentNotificationLevelsSnapshot | null): void {
    if (snapshot === null || (snapshot.server === null && snapshot.agents.length === 0)) {
      const { [key]: _removed, ...rest } = this.#members;
      this.#members = rest;
      return;
    }
    this.#members = {
      ...this.#members,
      [key]: {
        server: snapshot.server,
        agents: Object.fromEntries(snapshot.agents.map((entry) => [entry.agentId, entry.level])),
      },
    };
  }

  adoptFile(file: AgentNotificationLevelFile): void {
    const members: Record<string, MemberLevels> = {};
    const invalidMembers: Record<string, StoredNotificationValue> = {};
    const rawMembers: Record<string, StoredNotificationValue> = {};
    for (const [key, value] of Object.entries(file.members)) {
      const decoded = decodeMember(value);
      if (decoded) {
        members[key] = decoded;
        rawMembers[key] = value;
      } else invalidMembers[key] = value;
    }
    this.#members = members;
    this.#invalidMembers = invalidMembers;
    this.#rawMembers = rawMembers;
  }

  hasUnparsedMember(key: string): boolean {
    return Object.hasOwn(this.#invalidMembers, key);
  }

  storagePath(): string {
    return this.#path;
  }

  snapshot(key: string, hidden: ReadonlySet<string> = new Set()): AgentNotificationLevelsSnapshot {
    return {
      server: this.serverLevel(key),
      agents: [...this.levels(key)]
        .filter(([agentId]) => !hidden.has(agentId))
        .map(([agentId, level]) => ({ agentId, level })),
    };
  }

  readonly set = Effect.fn("AgentNotificationLevels.set")(function* (
    this: AgentNotificationLevelStore,
    key: string,
    { agentId, level }: SetAgentNotificationLevelInput,
  ) {
    yield* this.#applyChange(key, { scope: "agent", agentId, level }, (snapshot) => {
      const agents = new Map(snapshot.agents.map((entry) => [entry.agentId, entry.level]));
      if (level === null) agents.delete(agentId);
      else agents.set(agentId, level);
      return {
        server: snapshot.server,
        agents: [...agents].map(([id, nextLevel]) => ({ agentId: id, level: nextLevel })),
      };
    });
    return this.snapshot(key);
  });

  readonly setServer = Effect.fn("AgentNotificationLevels.setServer")(function* (
    this: AgentNotificationLevelStore,
    key: string,
    level: ServerNotificationLevel | null,
  ) {
    yield* this.#applyChange(key, { scope: "server", level }, (snapshot) => ({ ...snapshot, server: level }));
    return this.snapshot(key);
  });

  readonly replace = Effect.fn("AgentNotificationLevels.replace")(function* (
    this: AgentNotificationLevelStore,
    key: string,
    snapshot: AgentNotificationLevelsSnapshot,
  ) {
    yield* this.#applyChange(key, { scope: "replace", snapshot }, snapshot);
    return this.snapshot(key);
  });

  readonly removeMember = Effect.fn("AgentNotificationLevels.removeMember")(function* (
    this: AgentNotificationLevelStore,
    key: string,
  ) {
    yield* this.#applyChange(key, { scope: "member" }, null);
  });

  #applyChange(
    key: string,
    change: LegacyNotificationLevelChange,
    snapshot:
      | AgentNotificationLevelsSnapshot
      | null
      | ((current: AgentNotificationLevelsSnapshot) => AgentNotificationLevelsSnapshot),
  ): Effect.Effect<void, PreferenceFileFailure> {
    return this.#writes.withPermit(
      Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          if (this.#legacyObserver) yield* this.#legacyObserver(key, change);
          else {
            const next = typeof snapshot === "function" ? snapshot(this.snapshot(key)) : snapshot;
            yield* this.#writeSnapshotUnlocked(key, next, change);
          }
          this.#changed(key);
        }),
      ),
    );
  }

  #writeSnapshotUnlocked(
    key: string,
    snapshot: AgentNotificationLevelsSnapshot | null,
    change: LegacyNotificationLevelChange,
  ): Effect.Effect<void, PreferenceFileFailure> {
    const file = this.fileWithSnapshot(key, snapshot, change);
    const kept = Object.fromEntries(
      Object.entries(file.members).filter(([, value]) => {
        const levels = decodeMember(value);
        return hasMalformedMember(value) || !levels || levels.server !== null || Object.keys(levels.agents).length > 0;
      }),
    );
    const output: AgentNotificationLevelFile = { version: 2, members: kept };
    return writePreferenceFile(this.#path, output).pipe(Effect.tap(() => Effect.sync(() => this.adoptFile(output))));
  }

  #changed(key: string): void {
    for (const listener of this.#listeners) listener(key);
  }

  #memberValue(
    key: string,
    levels: MemberLevels,
    change: LegacyNotificationLevelChange | null,
  ): StoredNotificationValue {
    const rawMember = storedRecord(this.#rawMembers[key]) ?? {};
    const rawAgents = storedRecord(rawMember.agents) ?? {};
    const agents: Record<string, StoredNotificationValue> = { ...rawAgents, ...levels.agents };
    if (change?.scope === "agent" && !Object.hasOwn(levels.agents, change.agentId)) delete agents[change.agentId];
    if (change?.scope === "replace") {
      const retained = new Set(Object.keys(levels.agents));
      for (const agentId of Object.keys(agents)) if (!retained.has(agentId)) delete agents[agentId];
    }
    if (change?.scope === "projection") {
      for (const agentId of change.removeAgentIds)
        if (isServerNotificationLevel(agents[agentId])) delete agents[agentId];
    }
    const shouldReplaceServer = change?.scope === "server" || change?.scope === "replace";
    const rawServer = rawMember.server;
    const server =
      !shouldReplaceServer &&
      Object.hasOwn(rawMember, "server") &&
      rawServer !== undefined &&
      rawServer !== null &&
      !isServerNotificationLevel(rawServer)
        ? rawServer
        : levels.server;
    return { ...rawMember, server, agents };
  }

  #hasMalformedRawMember(key: string): boolean {
    const raw = this.#rawMembers[key];
    return raw !== undefined && hasMalformedMember(raw);
  }
}

function decodeLevels(value: unknown): Record<string, ServerNotificationLevel> | null {
  if (!isDynamicRecord(value)) return null;
  const agents: Record<string, ServerNotificationLevel> = {};
  for (const [agentId, level] of Object.entries(value)) {
    if (isServerNotificationLevel(level)) agents[agentId] = level;
  }
  return agents;
}

function decodeMember(value: unknown): MemberLevels | null {
  if (!isDynamicRecord(value) || !isDynamicRecord(value.agents)) return null;
  const server = isServerNotificationLevel(value.server) ? value.server : null;
  const agents: Record<string, ServerNotificationLevel> = {};
  for (const [agentId, level] of Object.entries(value.agents)) {
    if (isServerNotificationLevel(level)) agents[agentId] = level;
  }
  return {
    server,
    agents,
  };
}

function hasMalformedMember(value: unknown): boolean {
  if (!isDynamicRecord(value) || !isDynamicRecord(value.agents)) return true;
  if (value.server !== null && !isServerNotificationLevel(value.server)) return true;
  if (Object.keys(value).some((key) => key !== "server" && key !== "agents")) return true;
  return Object.values(value.agents).some((level) => !isServerNotificationLevel(level));
}

function decodeStoredNotificationValue(value: unknown): StoredNotificationValue | undefined {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string")
    return value;
  if (Array.isArray(value)) {
    const entries: StoredNotificationValue[] = [];
    for (const entry of value) {
      const decoded = decodeStoredNotificationValue(entry);
      if (decoded === undefined) return undefined;
      entries.push(decoded);
    }
    return entries;
  }
  if (!isDynamicRecord(value)) return undefined;
  const entries: Record<string, StoredNotificationValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    const decoded = decodeStoredNotificationValue(entry);
    if (decoded === undefined) return undefined;
    entries[key] = decoded;
  }
  return entries;
}

export function decodeAgentNotificationLevelFile(parsed: unknown): AgentNotificationLevelFile | null {
  if (!isDynamicRecord(parsed) || !isDynamicRecord(parsed.members)) return null;
  const version = parsed.version;
  if (version !== 1 && version !== 2) return null;
  const members: Record<string, StoredNotificationValue> = {};
  for (const [key, value] of Object.entries(parsed.members)) {
    const safeValue = decodeStoredNotificationValue(value);
    if (safeValue === undefined) return null;
    if (version === 1) {
      const agents = decodeLevels(value);
      members[key] = agents ? { server: null, agents } : safeValue;
      continue;
    }
    members[key] = safeValue;
  }
  return { version: 2, members };
}

const decodeFile = decodeAgentNotificationLevelFile;
