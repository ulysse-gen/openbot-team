import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect, Result, Schema, Semaphore } from "effect";
import {
  type VersionedJsonFile,
  type WriteJsonFileOptions,
  writeJsonFileAtomically,
} from "../backend/atomic-json-file";
import { isMissingFileError } from "../backend/file-errors";

export class PreferenceFileFailure extends Schema.TaggedError<PreferenceFileFailure>()("PreferenceFileFailure", {
  cause: Schema.Defect(),
}) {}

export const readPreferenceFile = Effect.fn("PreferenceFile.read")(function* <A>(
  path: string,
  decode: (value: unknown) => A,
) {
  const text = yield* Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (cause) => new PreferenceFileFailure({ cause }),
  });
  return yield* Effect.try({
    try: () => decode(JSON.parse(text)),
    catch: (cause) => new PreferenceFileFailure({ cause }),
  });
});

export function writePreferenceFile<A extends VersionedJsonFile>(
  path: string,
  value: A,
  options: WriteJsonFileOptions = {},
): Effect.Effect<void, PreferenceFileFailure> {
  return writeJsonFileAtomically(path, value, options).pipe(
    Effect.mapError(({ cause }) => new PreferenceFileFailure({ cause })),
  );
}

export interface PreferenceTransactionTarget {
  path: string;
  value: VersionedJsonFile;
  beforeWrite?: (
    value: VersionedJsonFile,
    context: PreferenceTransactionWriteContext,
  ) => Effect.Effect<void, PreferenceFileFailure>;
}

export interface PreferenceTransactionWriteContext {
  targets: Readonly<Record<string, VersionedJsonFile>>;
  archiveCandidateAssets?: boolean;
}

interface StoredPreferenceTransaction {
  version: 1;
  targets: Record<string, VersionedJsonFile>;
}

interface TransactionSnapshot {
  present: boolean;
  value?: unknown;
  raw?: string;
}

export type PreferenceTransactionSnapshot = TransactionSnapshot;

export type PreferenceTransactionRecoveryDecision =
  | { kind: "preserve"; conflict?: { reason: string; withholdTargets?: string[] } }
  | { kind: "write"; value: VersionedJsonFile; conflict?: { reason: string; withholdTargets?: string[] } };

export interface PreferenceTransactionSpec {
  path: string;
  decode: (parsed: unknown) => VersionedJsonFile | null;
  recoveryOrder?: number;
  reconcile?: (
    before: PreferenceTransactionSnapshot,
    intended: unknown,
    current: PreferenceTransactionSnapshot,
    recovered: Readonly<Record<string, VersionedJsonFile>>,
  ) => PreferenceTransactionRecoveryDecision;
  beforeWrite?: (
    value: VersionedJsonFile,
    context: PreferenceTransactionWriteContext,
  ) => Effect.Effect<void, PreferenceFileFailure>;
}

interface StoredPreferenceTransactionV2 {
  version: 2;
  targets: Record<string, { before: TransactionSnapshot; value: VersionedJsonFile }>;
}

export interface PreferenceRecoveryConflict {
  version: 1;
  id: string;
  reasons: { target: string; reason: string }[];
  transaction: unknown;
  currentSnapshots: unknown[];
}

export function preferenceRecoveryConflictDirectory(journalPath: string): string {
  return `${journalPath}.conflicts-v1`;
}

function decodePreferenceRecoveryConflict(value: unknown): PreferenceRecoveryConflict | null {
  if (
    !isDynamicRecord(value) ||
    value.version !== 1 ||
    typeof value.id !== "string" ||
    !isDynamicRecord(value.transaction) ||
    value.transaction.version !== 2 ||
    !isDynamicRecord(value.transaction.targets) ||
    !Array.isArray(value.reasons) ||
    !Array.isArray(value.currentSnapshots)
  )
    return null;
  const reasons: { target: string; reason: string }[] = [];
  for (const reason of value.reasons) {
    if (!isDynamicRecord(reason) || typeof reason.target !== "string" || typeof reason.reason !== "string") return null;
    reasons.push({ target: reason.target, reason: reason.reason });
  }
  return {
    version: 1,
    id: value.id,
    reasons,
    transaction: value.transaction,
    currentSnapshots: value.currentSnapshots,
  };
}

function writePreferenceRecoveryConflict(
  journalPath: string,
  id: string,
  reasons: readonly { target: string; reason: string }[],
  transaction: StoredPreferenceTransactionV2,
  current: Record<string, TransactionSnapshot>,
): Effect.Effect<void, PreferenceFileFailure> {
  const directory = preferenceRecoveryConflictDirectory(journalPath);
  return Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => mkdir(directory, { recursive: true }),
      catch: (cause) => new PreferenceFileFailure({ cause }),
    });
    for (let suffix = 0; ; suffix += 1) {
      const path = join(directory, suffix === 0 ? `${id}.json` : `${id}-${suffix}.json`);
      const loaded = yield* Effect.result(readPreferenceFile(path, decodePreferenceRecoveryConflict));
      let conflict: PreferenceRecoveryConflict;
      if (Result.isSuccess(loaded)) {
        if (!loaded.success || loaded.success.id !== id) continue;
        const currentSnapshots = [...loaded.success.currentSnapshots];
        if (!currentSnapshots.some((snapshot) => canonicalJson(snapshot) === canonicalJson(current)))
          currentSnapshots.push(current);
        const combinedReasons = [...loaded.success.reasons];
        for (const reason of reasons)
          if (!combinedReasons.some((entry) => entry.target === reason.target && entry.reason === reason.reason))
            combinedReasons.push(reason);
        conflict = { ...loaded.success, reasons: combinedReasons, currentSnapshots };
      } else if (isMissingFileError(loaded.failure.cause)) {
        conflict = { version: 1, id, reasons: [...reasons], transaction, currentSnapshots: [current] };
      } else if (loaded.failure.cause instanceof SyntaxError) {
        continue;
      } else return yield* loaded.failure;
      yield* writePreferenceFile(path, conflict);
      return;
    }
  });
}

/**
 * Lists durable recovery records in `<journalPath>.conflicts-v1/*.json`.
 * Each record keeps the pending transaction and observed current snapshots so
 * an operator can compare the candidate values with the values left active.
 */
export function listPreferenceRecoveryConflicts(
  journalPath: string,
): Effect.Effect<PreferenceRecoveryConflict[], PreferenceFileFailure> {
  const directory = preferenceRecoveryConflictDirectory(journalPath);
  return Effect.gen(function* () {
    const listed = yield* Effect.result(
      Effect.tryPromise({
        try: () => readdir(directory),
        catch: (cause) => new PreferenceFileFailure({ cause }),
      }),
    );
    if (Result.isFailure(listed)) {
      if (isMissingFileError(listed.failure.cause)) return [];
      return yield* listed.failure;
    }
    const conflicts: PreferenceRecoveryConflict[] = [];
    for (const file of listed.success.filter((entry) => entry.endsWith(".json"))) {
      const conflict = yield* readPreferenceFile(join(directory, file), decodePreferenceRecoveryConflict);
      if (!conflict)
        return yield* new PreferenceFileFailure({ cause: new Error("Invalid preference recovery conflict") });
      conflicts.push(conflict);
    }
    return conflicts;
  });
}

function decodePreferenceTransaction(
  parsed: unknown,
  specs: Readonly<Record<string, PreferenceTransactionSpec>>,
): StoredPreferenceTransaction | StoredPreferenceTransactionV2 | null {
  if (
    !isDynamicRecord(parsed) ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    !isDynamicRecord(parsed.targets) ||
    Object.keys(parsed.targets).length === 0 ||
    Object.keys(parsed.targets).some((key) => !Object.hasOwn(specs, key))
  )
    return null;
  if (parsed.version === 1) {
    const targets: Record<string, VersionedJsonFile> = {};
    for (const [key, rawTarget] of Object.entries(parsed.targets)) {
      const value = specs[key]?.decode(rawTarget);
      if (!value) return null;
      targets[key] = value;
    }
    return { version: 1, targets };
  }
  const targets: StoredPreferenceTransactionV2["targets"] = {};
  for (const [key, rawTarget] of Object.entries(parsed.targets)) {
    const spec = specs[key];
    if (!spec || !isDynamicRecord(rawTarget) || !isTransactionSnapshot(rawTarget.before)) return null;
    const value = spec.decode(rawTarget.value);
    if (!value) return null;
    targets[key] = { before: rawTarget.before, value };
  }
  return { version: 2, targets };
}

function isTransactionSnapshot(value: unknown): value is TransactionSnapshot {
  if (!isDynamicRecord(value) || typeof value.present !== "boolean") return false;
  if (!value.present) return !Object.hasOwn(value, "value") && !Object.hasOwn(value, "raw");
  return (Object.hasOwn(value, "value") && !Object.hasOwn(value, "raw")) || typeof value.raw === "string";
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

export interface PreferenceFieldMerge<T> {
  value: T;
  conflict: boolean;
}

/** Keep the current value when both writers changed one field to different values. */
export function mergePreferenceField<T>(before: T, intended: T, current: T): PreferenceFieldMerge<T> {
  if (canonicalJson(current) === canonicalJson(before)) return { value: intended, conflict: false };
  if (canonicalJson(current) === canonicalJson(intended) || canonicalJson(intended) === canonicalJson(before))
    return { value: current, conflict: false };
  return { value: current, conflict: true };
}

function sameSnapshot(left: TransactionSnapshot, right: TransactionSnapshot): boolean {
  if (left.present !== right.present) return false;
  if (!left.present) return true;
  if (Object.hasOwn(left, "raw") || Object.hasOwn(right, "raw")) return left.raw === right.raw;
  return canonicalJson(left.value) === canonicalJson(right.value);
}

function readTransactionSnapshot(path: string): Effect.Effect<TransactionSnapshot, PreferenceFileFailure> {
  return Effect.tryPromise({
    try: async () => {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (cause) {
        if (isMissingFileError(cause)) return { present: false };
        throw cause;
      }
      try {
        return { present: true, value: JSON.parse(text) };
      } catch {
        return { present: true, raw: text };
      }
    },
    catch: (cause) => new PreferenceFileFailure({ cause }),
  });
}

/** Recover versioned preference files after a process stops during a multi-file update. */
export function recoverPreferenceTransaction(
  journalPath: string,
  specs: Readonly<Record<string, PreferenceTransactionSpec>>,
): Effect.Effect<void, PreferenceFileFailure> {
  return Effect.gen(function* () {
    const loaded = yield* Effect.result(
      readPreferenceFile(journalPath, (value) => decodePreferenceTransaction(value, specs)),
    );
    if (Result.isFailure(loaded)) {
      if (isMissingFileError(loaded.failure.cause)) return;
      return yield* loaded.failure;
    }
    if (!loaded.success)
      return yield* new PreferenceFileFailure({ cause: new Error("Invalid preference transaction journal") });
    if (loaded.success.version === 1) return;
    const entries = Object.entries(loaded.success.targets).sort(
      ([left], [right]) => (specs[left]?.recoveryOrder ?? 0) - (specs[right]?.recoveryOrder ?? 0),
    );
    const transactionTargets = Object.fromEntries(entries.map(([key, target]) => [key, target.value]));
    const transactionId = createHash("sha256").update(canonicalJson(loaded.success)).digest("hex");
    const currentSnapshots: Record<string, TransactionSnapshot> = {};
    const recovered: Record<string, VersionedJsonFile> = {};
    const reasons: { target: string; reason: string }[] = [];
    const withholdTargets = new Set<string>();
    for (const [key, transaction] of entries) {
      const target = specs[key];
      if (!target)
        return yield* new PreferenceFileFailure({ cause: new Error("Unknown preference transaction target") });
      const current = yield* readTransactionSnapshot(target.path);
      currentSnapshots[key] = current;
      if (withholdTargets.has(key)) {
        if (current.present && typeof current.raw !== "string") {
          const currentValue = target.decode(current.value);
          if (currentValue) recovered[key] = currentValue;
        }
        continue;
      }
      const intended = { present: true, value: transaction.value };
      let decision: PreferenceTransactionRecoveryDecision;
      if (target.reconcile) decision = target.reconcile(transaction.before, transaction.value, current, recovered);
      else if (sameSnapshot(current, intended)) decision = { kind: "preserve" };
      else if (sameSnapshot(current, transaction.before)) decision = { kind: "write", value: transaction.value };
      else decision = { kind: "preserve", conflict: { reason: "target-changed-during-transaction" } };
      if (decision.conflict) {
        reasons.push({ target: key, reason: decision.conflict.reason });
        for (const withheld of decision.conflict.withholdTargets ?? []) withholdTargets.add(withheld);
      }
      let finalValue: VersionedJsonFile | null = null;
      if (decision.kind === "write") finalValue = decision.value;
      else if (current.present && typeof current.raw !== "string") finalValue = target.decode(current.value);
      if (finalValue && target.beforeWrite) yield* target.beforeWrite(finalValue, { targets: transactionTargets });
      if (decision.kind === "write" && !sameSnapshot(current, { present: true, value: decision.value }))
        yield* writePreferenceFile(target.path, decision.value);
      if (decision.kind === "write") recovered[key] = decision.value;
      else if (finalValue) recovered[key] = finalValue;
    }
    if (reasons.length > 0) {
      for (const [key, transaction] of entries) {
        const target = specs[key];
        if (target?.beforeWrite)
          yield* target.beforeWrite(transaction.value, { targets: transactionTargets, archiveCandidateAssets: true });
      }
      yield* writePreferenceRecoveryConflict(journalPath, transactionId, reasons, loaded.success, currentSnapshots);
    }
    yield* Effect.tryPromise({
      try: () => rm(journalPath, { force: true }),
      catch: (cause) => new PreferenceFileFailure({ cause }),
    });
  });
}

export function commitPreferenceTransaction(
  journalPath: string,
  targets: Readonly<Record<string, PreferenceTransactionTarget>>,
): Effect.Effect<void, PreferenceFileFailure> {
  if (Object.keys(targets).length === 0)
    return Effect.fail(new PreferenceFileFailure({ cause: new Error("An empty preference transaction is invalid") }));
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const existingJournal = yield* Effect.result(
        Effect.tryPromise({
          try: () => readFile(journalPath, "utf8"),
          catch: (cause) => new PreferenceFileFailure({ cause }),
        }),
      );
      if (Result.isSuccess(existingJournal))
        return yield* new PreferenceFileFailure({
          cause: new Error("An existing preference transaction needs recovery"),
        });
      if (!isMissingFileError(existingJournal.failure.cause)) return yield* existingJournal.failure;
      const journalTargets: StoredPreferenceTransactionV2["targets"] = {};
      for (const [key, target] of Object.entries(targets))
        journalTargets[key] = { before: yield* readTransactionSnapshot(target.path), value: target.value };
      const journal: StoredPreferenceTransactionV2 = { version: 2, targets: journalTargets };
      const transactionTargets = Object.fromEntries(
        Object.entries(targets).map(([key, target]) => [key, target.value]),
      );
      yield* writePreferenceFile(journalPath, journal);
      for (const target of Object.values(targets)) {
        if (target.beforeWrite) yield* target.beforeWrite(target.value, { targets: transactionTargets });
        yield* writePreferenceFile(target.path, target.value);
      }
      yield* Effect.tryPromise({
        try: () => rm(journalPath, { force: true }),
        catch: (cause) => new PreferenceFileFailure({ cause }),
      });
    }),
  );
}

export class PreferenceStore<A extends object> {
  readonly #path: string;
  readonly #decode: (parsed: unknown) => A | null;
  #value: A;
  #writes = Semaphore.makeUnsafe(1);

  constructor(options: { path: string; defaultValue: A; decode: (parsed: unknown) => A | null }) {
    this.#path = options.path;
    this.#decode = options.decode;
    this.#value = { ...options.defaultValue };
  }

  load(): Effect.Effect<void, PreferenceFileFailure> {
    return Effect.gen({ self: this }, function* () {
      const loaded = yield* Effect.result(readPreferenceFile(this.#path, this.#decode));
      if (Result.isSuccess(loaded)) {
        if (loaded.success) this.#value = loaded.success;
      } else if (!isMissingFileError(loaded.failure.cause) && !(loaded.failure.cause instanceof SyntaxError))
        return yield* loaded.failure;
    });
  }

  get(): A {
    return { ...this.#value };
  }

  readonly update = Effect.fn("PreferenceStore.update")(function* (
    this: PreferenceStore<A>,
    change: (current: A) => A,
  ) {
    yield* this.#writes.withPermit(
      Effect.uninterruptible(
        Effect.suspend(() => {
          const value = change(this.get());
          return writePreferenceFile(this.#path, { version: 1, ...value }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                this.#value = { ...value };
              }),
            ),
          );
        }),
      ),
    );
    return this.get();
  });

  readonly set = (value: A) => this.update(() => value);
}
