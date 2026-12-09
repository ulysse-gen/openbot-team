import { dirname, join } from "node:path";
import {
  AGENT_NOTIFICATION_LEVEL_LIMIT,
  type AgentNotificationLevelsSnapshot,
  decodeNotificationDefaults,
  decodeNotificationException,
  isServerNotificationLevel,
  NOTIFICATION_EXCEPTION_LIMIT,
  NOTIFICATION_SERVER_SCOPE_ID,
  type NotificationDefaults,
  type NotificationException,
  type NotificationRules,
  type RemoveNotificationExceptionInput,
  type ServerNotificationLevel,
} from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import {
  applyLegacyNotificationLevel,
  legacyLevelsFromNotificationRules,
  notificationRulesFromLegacy,
  putNotificationException,
  removeNotificationException,
} from "@openbot/team-client/notification-rules";
import { Effect, Result, Semaphore } from "effect";
import { isMissingFileError } from "../backend/file-errors";
import type {
  AgentNotificationLevelFile,
  AgentNotificationLevelStore,
  LegacyNotificationLevelChange,
  MemberLevels,
  StoredNotificationRecord,
  StoredNotificationValue,
} from "./agent-notification-level-store";
import { decodeAgentNotificationLevelFile } from "./agent-notification-level-store";
import {
  commitPreferenceTransaction,
  mergePreferenceField,
  PreferenceFileFailure,
  type PreferenceTransactionRecoveryDecision,
  type PreferenceTransactionSnapshot,
  readPreferenceFile,
  recoverPreferenceTransaction,
} from "./preference-file";

interface SavedRules {
  defaults: NotificationDefaults;
  exceptions: NotificationException[];
}

interface RulesFile {
  version: 1;
  members: Record<string, SavedRules>;
}

interface SynchronizedLegacy {
  present: boolean;
  server: ServerNotificationLevel | null;
  agents: Record<string, ServerNotificationLevel>;
}

interface BaselineFile {
  version: 1;
  members: Record<string, SynchronizedLegacy>;
}

function decodeSaved(value: unknown): SavedRules | null {
  if (!isDynamicRecord(value) || !Array.isArray(value.exceptions)) return null;
  const defaults = decodeNotificationDefaults(value.defaults);
  if (!defaults) return null;
  const exceptions = new Map<string, NotificationException>();
  for (const entry of value.exceptions) {
    const exception = decodeNotificationException(entry);
    if (!exception) return null;
    exceptions.set(`${exception.scope}:${exception.id}`, exception);
  }
  return { defaults, exceptions: limitExceptions([...exceptions.values()]) };
}

function decodeRulesFile(parsed: unknown): RulesFile | null {
  if (!isDynamicRecord(parsed) || parsed.version !== 1 || !isDynamicRecord(parsed.members)) return null;
  const members: Record<string, SavedRules> = {};
  for (const [key, value] of Object.entries(parsed.members)) {
    const saved = decodeSaved(value);
    if (!saved) return null;
    members[key] = saved;
  }
  return { version: 1, members };
}

function decodeLegacyFile(parsed: unknown): AgentNotificationLevelFile | null {
  return isDynamicRecord(parsed) && parsed.version === 2 ? decodeAgentNotificationLevelFile(parsed) : null;
}

function decodeSynchronizedLegacy(value: unknown): SynchronizedLegacy | null {
  if (!isDynamicRecord(value) || typeof value.present !== "boolean" || !isDynamicRecord(value.agents)) return null;
  const server = decodeServerLevel(value.server);
  if (server === undefined) return null;
  const agents: Record<string, ServerNotificationLevel> = {};
  for (const [agentId, level] of Object.entries(value.agents)) {
    if (!isServerNotificationLevel(level)) return null;
    agents[agentId] = level;
  }
  return {
    present: value.present,
    server,
    agents,
  };
}

function decodeServerLevel(value: unknown): ServerNotificationLevel | null | undefined {
  if (value === null) return null;
  return isServerNotificationLevel(value) ? value : undefined;
}

function decodeBaselineFile(parsed: unknown): BaselineFile | null {
  if (!isDynamicRecord(parsed) || parsed.version !== 1 || !isDynamicRecord(parsed.members)) return null;
  const members: Record<string, SynchronizedLegacy> = {};
  for (const [key, value] of Object.entries(parsed.members)) {
    const entry = decodeSynchronizedLegacy(value);
    if (!entry) return null;
    members[key] = entry;
  }
  return { version: 1, members };
}

function limitExceptions(exceptions: readonly NotificationException[]): NotificationException[] {
  const kept = [...exceptions];
  while (kept.length > NOTIFICATION_EXCEPTION_LIMIT) {
    const oldest = kept.findIndex((exception) => exception.scope !== "server");
    kept.splice(oldest < 0 ? 0 : oldest, 1);
  }
  return kept;
}

function savedRules(rules: NotificationRules): SavedRules {
  return { defaults: rules.defaults, exceptions: limitExceptions(rules.exceptions) };
}

function synchronizedFromFile(file: AgentNotificationLevelFile, key: string): SynchronizedLegacy {
  const member = decodeLegacyMember(file.members[key]);
  return {
    present: member !== undefined,
    server: member?.server ?? null,
    agents: { ...(member?.agents ?? {}) },
  };
}

function applyLegacyChange(
  current: AgentNotificationLevelsSnapshot,
  change: LegacyNotificationLevelChange,
): AgentNotificationLevelsSnapshot | null {
  if (change.scope === "member") return null;
  if (change.scope === "projection") return current;
  if (change.scope === "replace")
    return {
      server: change.snapshot.server,
      agents: change.snapshot.agents.slice(-AGENT_NOTIFICATION_LEVEL_LIMIT),
    };
  if (change.scope === "server") return { ...current, server: change.level };
  const agents = new Map(current.agents.map((entry) => [entry.agentId, entry.level]));
  if (change.level === null) agents.delete(change.agentId);
  else agents.set(change.agentId, change.level);
  return {
    server: current.server,
    agents: [...agents].map(([agentId, level]) => ({ agentId, level })),
  };
}

function decodeLegacyMember(value: unknown): MemberLevels | undefined {
  if (!isDynamicRecord(value) || !isDynamicRecord(value.agents)) return undefined;
  const agents: Record<string, ServerNotificationLevel> = {};
  for (const [agentId, level] of Object.entries(value.agents))
    if (isServerNotificationLevel(level)) agents[agentId] = level;
  return { server: isServerNotificationLevel(value.server) ? value.server : null, agents };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isDynamicRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}

function storedRecord(value: StoredNotificationValue | undefined): StoredNotificationRecord | null {
  return value !== undefined && typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function sameProperty(left: StoredNotificationRecord, right: StoredNotificationRecord, key: string): boolean {
  return (
    Object.hasOwn(left, key) === Object.hasOwn(right, key) &&
    (!Object.hasOwn(left, key) || canonicalJson(left[key]) === canonicalJson(right[key]))
  );
}

function mergeChangedLegacyMember(
  before: StoredNotificationValue,
  intended: StoredNotificationValue,
  current: StoredNotificationValue,
  onConflict: (field: string) => void,
): StoredNotificationValue {
  const beforeRecord = storedRecord(before);
  const intendedRecord = storedRecord(intended);
  const currentRecord = storedRecord(current);
  if (!beforeRecord || !intendedRecord || !currentRecord) {
    const merged = mergePreferenceField(before, intended, current);
    if (merged.conflict) onConflict("member");
    return merged.value;
  }
  const beforeAgents = storedRecord(beforeRecord.agents);
  const intendedAgents = storedRecord(intendedRecord.agents);
  const currentAgents = storedRecord(currentRecord.agents);
  if (!beforeAgents || !intendedAgents || !currentAgents) {
    const merged = mergePreferenceField(before, intended, current);
    if (merged.conflict) onConflict("member");
    return merged.value;
  }
  const merged: Record<string, StoredNotificationValue> = { ...intendedRecord };
  const mergeProperty = (
    field: string,
    beforeValue: StoredNotificationValue | undefined,
    intendedValue: StoredNotificationValue | undefined,
    currentValue: StoredNotificationValue | undefined,
    beforePresent: boolean,
    intendedPresent: boolean,
    currentPresent: boolean,
  ) => {
    const result = mergePreferenceField(
      { present: beforePresent, value: beforeValue },
      { present: intendedPresent, value: intendedValue },
      { present: currentPresent, value: currentValue },
    );
    if (result.conflict) onConflict(field);
    if (result.value.present && result.value.value !== undefined) merged[field] = result.value.value;
    else delete merged[field];
  };
  mergeProperty(
    "server",
    beforeRecord.server,
    intendedRecord.server,
    currentRecord.server,
    Object.hasOwn(beforeRecord, "server"),
    Object.hasOwn(intendedRecord, "server"),
    Object.hasOwn(currentRecord, "server"),
  );
  const knownFields = new Set(["server", "agents"]);
  const extraFields = new Set([
    ...Object.keys(beforeRecord),
    ...Object.keys(intendedRecord),
    ...Object.keys(currentRecord),
  ]);
  for (const field of extraFields)
    if (!knownFields.has(field))
      mergeProperty(
        field,
        beforeRecord[field],
        intendedRecord[field],
        currentRecord[field],
        Object.hasOwn(beforeRecord, field),
        Object.hasOwn(intendedRecord, field),
        Object.hasOwn(currentRecord, field),
      );
  const agents: Record<string, StoredNotificationValue> = { ...intendedAgents };
  const agentIds = new Set([
    ...Object.keys(beforeAgents),
    ...Object.keys(intendedAgents),
    ...Object.keys(currentAgents),
  ]);
  for (const agentId of agentIds) {
    const result = mergePreferenceField(
      { present: Object.hasOwn(beforeAgents, agentId), value: beforeAgents[agentId] },
      { present: Object.hasOwn(intendedAgents, agentId), value: intendedAgents[agentId] },
      { present: Object.hasOwn(currentAgents, agentId), value: currentAgents[agentId] },
    );
    if (result.conflict) onConflict(`agents.${agentId}`);
    if (result.value.present && result.value.value !== undefined) agents[agentId] = result.value.value;
    else delete agents[agentId];
  }
  merged.agents = agents;
  return merged;
}

function reconcileLegacyNotificationLevels(
  before: PreferenceTransactionSnapshot,
  intendedValue: unknown,
  current: PreferenceTransactionSnapshot,
): PreferenceTransactionRecoveryDecision {
  const target = decodeLegacyFile(intendedValue);
  if (!current.present) {
    if (!before.present && target) return { kind: "write", value: target };
    return { kind: "preserve", conflict: { reason: "notification-level-file-missing" } };
  }
  if (typeof current.raw === "string")
    return { kind: "preserve", conflict: { reason: "notification-level-file-malformed" } };
  const actual = decodeLegacyFile(current.value);
  const baseline = before.present && typeof before.raw !== "string" ? decodeLegacyFile(before.value) : null;
  if (!actual || !target || (before.present && !baseline))
    return { kind: "preserve", conflict: { reason: "notification-level-snapshot-ambiguous" } };
  const previous = baseline ?? { version: 2 as const, members: {} };
  const members: Record<string, StoredNotificationValue> = { ...target.members };
  const conflictReasons: string[] = [];
  const memberIds = new Set([
    ...Object.keys(previous.members),
    ...Object.keys(target.members),
    ...Object.keys(actual.members),
  ]);
  for (const memberId of memberIds) {
    const hadBefore = Object.hasOwn(previous.members, memberId);
    const hasCurrent = Object.hasOwn(actual.members, memberId);
    const hasTarget = Object.hasOwn(target.members, memberId);
    if (!hasCurrent) {
      if (hadBefore) {
        if (hasTarget && !sameProperty(previous.members, target.members, memberId))
          conflictReasons.push(`members.${memberId}.delete-vs-edit`);
        delete members[memberId];
      }
      continue;
    }
    if (!hadBefore) {
      if (hasTarget && !sameProperty(target.members, actual.members, memberId))
        conflictReasons.push(`members.${memberId}.same-key-addition`);
      const currentMember = actual.members[memberId];
      if (currentMember !== undefined) members[memberId] = currentMember;
      continue;
    }
    if (!hasTarget) {
      if (!sameProperty(previous.members, actual.members, memberId))
        conflictReasons.push(`members.${memberId}.edit-vs-delete`);
      const currentMember = actual.members[memberId];
      if (currentMember !== undefined) members[memberId] = currentMember;
      continue;
    }
    if (!sameProperty(previous.members, actual.members, memberId)) {
      members[memberId] = mergeChangedLegacyMember(
        previous.members[memberId] ?? null,
        target.members[memberId] ?? null,
        actual.members[memberId] ?? null,
        (field) => conflictReasons.push(`members.${memberId}.${field}-same-field-conflict`),
      );
    }
  }
  const merged: AgentNotificationLevelFile = { version: 2, members };
  const conflict = conflictReasons.length > 0 ? { reason: [...new Set(conflictReasons)].join(",") } : undefined;
  if (canonicalJson(merged) === canonicalJson(actual)) return { kind: "preserve", ...(conflict ? { conflict } : {}) };
  return { kind: "write", value: merged, ...(conflict ? { conflict } : {}) };
}

function sameSnapshot(left: SynchronizedLegacy, right: SynchronizedLegacy): boolean {
  if (left.present !== right.present || left.server !== right.server) return false;
  const leftKeys = Object.keys(left.agents).sort();
  const rightKeys = Object.keys(right.agents).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && left.agents[key] === right.agents[key])
  );
}

export class NotificationRulesStore {
  readonly #path: string;
  readonly #baselinePath: string;
  readonly #journalPath: string;
  readonly #levels: AgentNotificationLevelStore;
  #members: Readonly<Record<string, SavedRules>> = {};
  #baseline: Readonly<Record<string, SynchronizedLegacy>> = {};
  #writes = Semaphore.makeUnsafe(1);
  readonly #listeners = new Set<(key: string) => void>();

  constructor(path: string, levels: AgentNotificationLevelStore) {
    this.#path = path;
    this.#baselinePath = join(dirname(path), "openbot-notification-rules-legacy-baseline-v1.json");
    this.#journalPath = join(dirname(path), "openbot-notification-rules-transaction-v1.json");
    this.#levels = levels;
    levels.observeLegacyWrites((key, change) => this.#applyLegacy(key, change));
  }

  load(): Effect.Effect<void, PreferenceFileFailure> {
    return this.#writes.withPermit(Effect.uninterruptible(this.#loadUnlocked()));
  }

  subscribe(listener: (key: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  savedRules(key: string): NotificationRules | null {
    const saved = this.#members[key];
    return saved ? { saved: true, defaults: saved.defaults, exceptions: saved.exceptions } : null;
  }

  rules(key: string): NotificationRules {
    return this.savedRules(key) ?? notificationRulesFromLegacy(this.#levels.snapshot(key));
  }

  readonly setDefaults = Effect.fn("NotificationRules.setDefaults")(function* (
    this: NotificationRulesStore,
    key: string,
    defaults: NotificationDefaults,
  ) {
    return yield* this.#change(key, (current) =>
      current.saved && defaults.updatedAt < current.defaults.updatedAt
        ? null
        : { ...current, saved: true, defaults: { ...defaults, kinds: [...defaults.kinds] } },
    );
  });

  readonly setException = Effect.fn("NotificationRules.setException")(function* (
    this: NotificationRulesStore,
    key: string,
    exception: NotificationException,
  ) {
    return yield* this.#change(key, (current) => putNotificationException(current, exception));
  });

  readonly removeException = Effect.fn("NotificationRules.removeException")(function* (
    this: NotificationRulesStore,
    key: string,
    { scope, id }: RemoveNotificationExceptionInput,
  ) {
    return yield* this.#change(key, (current) => removeNotificationException(current, scope, id));
  });

  readonly removeMember = Effect.fn("NotificationRules.removeMember")(function* (
    this: NotificationRulesStore,
    key: string,
  ) {
    yield* this.#writes.withPermit(
      Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          const { [key]: _removed, ...members } = this.#members;
          const { [key]: _oldBaseline, ...baseline } = this.#baseline;
          const levels = this.#levels.fileWithSnapshot(key, null);
          yield* this.#commit(members, levels, baseline);
        }),
      ),
    );
  });

  readonly reconcileLegacy = Effect.fn("NotificationRules.reconcileLegacy")(function* (this: NotificationRulesStore) {
    yield* this.#writes.withPermit(Effect.uninterruptible(this.#reconcileLegacyUnlocked()));
  });

  #transactionSpecs() {
    return {
      rules: { path: this.#path, decode: decodeRulesFile },
      levels: {
        path: this.#levels.storagePath(),
        decode: decodeLegacyFile,
        reconcile: reconcileLegacyNotificationLevels,
      },
      baseline: { path: this.#baselinePath, decode: decodeBaselineFile },
    };
  }

  #loadUnlocked(): Effect.Effect<void, PreferenceFileFailure> {
    return Effect.gen({ self: this }, function* () {
      yield* recoverPreferenceTransaction(this.#journalPath, this.#transactionSpecs());
      yield* this.#levels.load();
      const readRules = yield* Effect.result(readPreferenceFile(this.#path, decodeRulesFile));
      if (Result.isFailure(readRules)) {
        if (!isMissingFileError(readRules.failure.cause)) return yield* readRules.failure;
        this.#members = {};
      } else {
        if (!readRules.success)
          return yield* new PreferenceFileFailure({ cause: new Error("Invalid notification rules file") });
        this.#members = readRules.success.members;
      }
      const readBaseline = yield* Effect.result(readPreferenceFile(this.#baselinePath, decodeBaselineFile));
      if (Result.isFailure(readBaseline)) {
        if (!isMissingFileError(readBaseline.failure.cause)) return yield* readBaseline.failure;
        this.#baseline = {};
      } else {
        if (!readBaseline.success)
          return yield* new PreferenceFileFailure({ cause: new Error("Invalid notification legacy baseline") });
        this.#baseline = readBaseline.success.members;
      }
      yield* this.#reconcileLegacyUnlocked();
    });
  }

  #reconcileLegacyUnlocked(): Effect.Effect<void, PreferenceFileFailure> {
    return Effect.gen({ self: this }, function* () {
      const levelsFile = this.#levels.toFile();
      const members: Record<string, SavedRules> = { ...this.#members };
      const baseline: Record<string, SynchronizedLegacy> = { ...this.#baseline };
      let changed = false;
      const keys = new Set([...Object.keys(levelsFile.members), ...Object.keys(members), ...Object.keys(baseline)]);
      for (const key of keys) {
        const actual = synchronizedFromFile(levelsFile, key);
        const previous = baseline[key];
        if (!previous) {
          if (this.#levels.hasUnparsedMember(key)) continue;
          const saved = members[key];
          if (!saved) {
            if (actual.present) {
              baseline[key] = actual;
              changed = true;
            }
            continue;
          }
          const projected = legacyLevelsFromNotificationRules({ saved: true, ...saved });
          const expected = synchronizedFromFile(this.#levels.fileWithSnapshot(key, projected), key);
          if (!sameSnapshot(expected, actual)) {
            let rules: NotificationRules = this.#rulesFromSaved(saved);
            if (expected.server !== actual.server)
              rules = applyLegacyNotificationLevel(rules, "server", NOTIFICATION_SERVER_SCOPE_ID, actual.server);
            const agentIds = new Set([...Object.keys(expected.agents), ...Object.keys(actual.agents)]);
            for (const agentId of agentIds) {
              const before = expected.agents[agentId] ?? null;
              const after = actual.agents[agentId] ?? null;
              if (before !== after) rules = applyLegacyNotificationLevel(rules, "agent", agentId, after);
            }
            members[key] = savedRules(rules);
          }
          baseline[key] = actual;
          changed = true;
          continue;
        }
        if (this.#levels.hasUnparsedMember(key)) continue;
        if (previous.present && !actual.present) {
          // A v0.83 file cannot distinguish member deletion from clearing its last legacy
          // level. Apply the unambiguous per-scope nulls, retain the fine settings, and
          // synchronize to the absent snapshot so startup never projects them back.
          const previousSaved = members[key];
          if (previousSaved) {
            let rules: NotificationRules = this.#rulesFromSaved(previousSaved);
            if (previous.server !== null)
              rules = applyLegacyNotificationLevel(rules, "server", NOTIFICATION_SERVER_SCOPE_ID, null);
            for (const agentId of Object.keys(previous.agents))
              rules = applyLegacyNotificationLevel(rules, "agent", agentId, null);
            members[key] = savedRules(rules);
          }
          baseline[key] = actual;
          changed = true;
          continue;
        }
        if (members[key]) {
          let rules: NotificationRules = { saved: true, ...members[key] };
          let scopeChanged = false;
          if (previous.server !== actual.server) {
            rules = applyLegacyNotificationLevel(rules, "server", NOTIFICATION_SERVER_SCOPE_ID, actual.server);
            scopeChanged = true;
          }
          const agentIds = new Set([...Object.keys(previous.agents), ...Object.keys(actual.agents)]);
          for (const agentId of agentIds) {
            const before = previous.agents[agentId] ?? null;
            const after = actual.agents[agentId] ?? null;
            if (before !== after) {
              rules = applyLegacyNotificationLevel(rules, "agent", agentId, after);
              scopeChanged = true;
            }
          }
          if (scopeChanged) {
            members[key] = savedRules(rules);
            changed = true;
          }
        }
        if (!sameSnapshot(previous, actual)) {
          baseline[key] = actual;
          changed = true;
        }
      }
      if (changed) yield* this.#commit(members, levelsFile, baseline);
    });
  }

  #rulesFromSaved(saved: SavedRules): NotificationRules {
    return { saved: true, defaults: saved.defaults, exceptions: saved.exceptions };
  }

  #applyLegacy(key: string, change: LegacyNotificationLevelChange): Effect.Effect<void, PreferenceFileFailure> {
    return this.#writes.withPermit(
      Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          if (change.scope === "member") {
            const { [key]: _removed, ...members } = this.#members;
            const { [key]: _baseline, ...baseline } = this.#baseline;
            const levels = this.#levels.fileWithSnapshot(key, null);
            yield* this.#commit(members, levels, baseline);
            this.#notify(key);
            return;
          }
          const previousSnapshot = this.#levels.snapshot(key);
          const projected = applyLegacyChange(previousSnapshot, change) ?? { server: null, agents: [] };
          const levels = this.#levels.fileWithSnapshot(key, projected, change);
          const actual = synchronizedFromFile(levels, key);
          const previous = this.#baseline[key];
          const saved = this.#members[key];
          let rules = saved ? this.#rulesFromSaved(saved) : notificationRulesFromLegacy(projected);
          if (previous && saved) {
            if (previous.server !== actual.server)
              rules = applyLegacyNotificationLevel(rules, "server", NOTIFICATION_SERVER_SCOPE_ID, actual.server);
            const ids = new Set([...Object.keys(previous.agents), ...Object.keys(actual.agents)]);
            for (const agentId of ids) {
              const before = previous.agents[agentId] ?? null;
              const after = actual.agents[agentId] ?? null;
              if (before !== after) rules = applyLegacyNotificationLevel(rules, "agent", agentId, after);
            }
          } else if (!previous && saved) {
            if (previousSnapshot.server !== actual.server)
              rules = applyLegacyNotificationLevel(rules, "server", NOTIFICATION_SERVER_SCOPE_ID, actual.server);
            const agentIds = new Set([
              ...previousSnapshot.agents.map((entry) => entry.agentId),
              ...Object.keys(actual.agents),
            ]);
            for (const agentId of agentIds) {
              const previousLevel = previousSnapshot.agents.find((entry) => entry.agentId === agentId)?.level ?? null;
              const nextLevel = actual.agents[agentId] ?? null;
              if (previousLevel !== nextLevel) rules = applyLegacyNotificationLevel(rules, "agent", agentId, nextLevel);
            }
          }
          const members = { ...this.#members };
          if (saved) members[key] = savedRules(rules);
          const baseline = { ...this.#baseline, [key]: actual };
          yield* this.#commit(members, levels, baseline);
          this.#notify(key);
        }),
      ),
    );
  }

  #change(
    key: string,
    update: (current: NotificationRules) => NotificationRules | null,
  ): Effect.Effect<NotificationRules, PreferenceFileFailure> {
    return Effect.gen({ self: this }, function* () {
      const written = yield* this.#writes.withPermit(
        Effect.uninterruptible(
          Effect.gen({ self: this }, function* () {
            const next = update(this.rules(key));
            if (!next) return null;
            const currentSaved = savedRules(next);
            const members = { ...this.#members, [key]: currentSaved };
            const previousProjection = legacyLevelsFromNotificationRules(this.rules(key));
            const projected = legacyLevelsFromNotificationRules({ saved: true, ...currentSaved });
            const projectedAgentIds = new Set(projected.agents.map((entry) => entry.agentId));
            const removeAgentIds = previousProjection.agents
              .map((entry) => entry.agentId)
              .filter((agentId) => !projectedAgentIds.has(agentId));
            const levels = this.#levels.fileWithSnapshot(key, projected, { scope: "projection", removeAgentIds });
            const baseline = { ...this.#baseline, [key]: synchronizedFromFile(levels, key) };
            yield* this.#commit(members, levels, baseline);
            return currentSaved;
          }),
        ),
      );
      if (!written) return this.rules(key);
      this.#notify(key);
      return { saved: true, ...written };
    });
  }

  #commit(
    members: Readonly<Record<string, SavedRules>>,
    levels: AgentNotificationLevelFile,
    baseline: Readonly<Record<string, SynchronizedLegacy>>,
  ): Effect.Effect<void, PreferenceFileFailure> {
    const rulesFile: RulesFile = { version: 1, members: { ...members } };
    const levelsFile: AgentNotificationLevelFile = levels;
    const baselineFile: BaselineFile = { version: 1, members: { ...baseline } };
    return commitPreferenceTransaction(this.#journalPath, {
      rules: { path: this.#path, value: rulesFile },
      levels: { path: this.#levels.storagePath(), value: levelsFile },
      baseline: { path: this.#baselinePath, value: baselineFile },
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          this.#members = members;
          this.#baseline = baseline;
          this.#levels.adoptFile(levels);
        }),
      ),
    );
  }

  #notify(key: string): void {
    for (const listener of this.#listeners) listener(key);
  }
}
