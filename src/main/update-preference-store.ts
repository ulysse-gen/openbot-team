import { dirname, join } from "node:path";
import type { UpdatePreference, UpdatePreferenceChange } from "@openbot/contracts/ipc";
import { isBoolean, isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect, Result, Semaphore } from "effect";
import { isMissingFileError } from "../backend/file-errors";
import {
  commitPreferenceTransaction,
  mergePreferenceField,
  PreferenceFileFailure,
  type PreferenceTransactionRecoveryDecision,
  type PreferenceTransactionSnapshot,
  readPreferenceFile,
  recoverPreferenceTransaction,
  writePreferenceFile,
} from "./preference-file";

export const UPDATE_PREFERENCE_FILE = "openbot-update-preference-v1.json";

const DEFAULT_PREFERENCE: UpdatePreference = {
  autoDownload: true,
  allowRemoteUpdates: true,
  autoInstall: false,
  earlyAccess: false,
};

interface LegacyUpdatePreference {
  autoDownload: boolean;
  allowRemoteUpdates: boolean;
  autoInstall: boolean;
}

interface DecodedLegacyUpdatePreference {
  preference: LegacyUpdatePreference;
  inlineEarlyAccess: boolean;
}

interface EarlyAccessFile {
  version: 1;
  earlyAccess: boolean;
}

function decodeLegacy(parsed: unknown): DecodedLegacyUpdatePreference {
  const inlineEarlyAccess =
    isDynamicRecord(parsed) && parsed.version === 1 && isBoolean(parsed.earlyAccess)
      ? parsed.earlyAccess
      : DEFAULT_PREFERENCE.earlyAccess;
  if (!isDynamicRecord(parsed) || parsed.version !== 1 || !isBoolean(parsed.autoDownload))
    return {
      preference: {
        autoDownload: DEFAULT_PREFERENCE.autoDownload,
        allowRemoteUpdates: DEFAULT_PREFERENCE.allowRemoteUpdates,
        autoInstall: DEFAULT_PREFERENCE.autoInstall,
      },
      inlineEarlyAccess,
    };
  return {
    preference: {
      autoDownload: parsed.autoDownload,
      allowRemoteUpdates: isBoolean(parsed.allowRemoteUpdates)
        ? parsed.allowRemoteUpdates
        : DEFAULT_PREFERENCE.allowRemoteUpdates,
      autoInstall: isBoolean(parsed.autoInstall) ? parsed.autoInstall : DEFAULT_PREFERENCE.autoInstall,
    },
    inlineEarlyAccess,
  };
}

function reconcileLegacyUpdate(
  before: PreferenceTransactionSnapshot,
  intendedValue: unknown,
  current: PreferenceTransactionSnapshot,
): PreferenceTransactionRecoveryDecision {
  if (!before.present && !current.present) {
    const intended = decodeLegacyTarget(intendedValue);
    if (intended) return { kind: "write", value: intended };
    return { kind: "preserve", conflict: { reason: "new-update-preference-file-is-ambiguous" } };
  }
  if (!before.present || typeof before.raw === "string")
    return { kind: "preserve", conflict: { reason: "update-before-image-ambiguous" } };
  if (!current.present || typeof current.raw === "string")
    return { kind: "preserve", conflict: { reason: "update-current-file-missing-or-malformed" } };
  const previousRaw = before.value;
  const currentRaw = current.value;
  if (
    !isDynamicRecord(previousRaw) ||
    previousRaw.version !== 1 ||
    !isBoolean(previousRaw.autoDownload) ||
    !isDynamicRecord(currentRaw) ||
    currentRaw.version !== 1 ||
    !isBoolean(currentRaw.autoDownload)
  )
    return { kind: "preserve", conflict: { reason: "update-snapshot-cannot-be-reconciled" } };
  const previous = decodeLegacy(previousRaw);
  const actual = decodeLegacy(currentRaw);
  const intended = decodeLegacyTarget(intendedValue);
  if (!previous || !actual || !intended)
    return { kind: "preserve", conflict: { reason: "update-snapshot-cannot-be-decoded" } };
  if (
    ["autoDownload", "allowRemoteUpdates", "autoInstall"].some(
      (field) => Object.hasOwn(currentRaw, field) && !isBoolean(currentRaw[field]),
    )
  )
    return { kind: "preserve", conflict: { reason: "update-current-field-invalid" } };
  const conflictReasons: string[] = [];
  const merge = (field: keyof LegacyUpdatePreference) => {
    const result = mergePreferenceField(previous.preference[field], intended[field], actual.preference[field]);
    if (result.conflict) conflictReasons.push(`${field}-same-field-conflict`);
    return result.value;
  };
  const merged: LegacyUpdatePreference = {
    autoDownload: merge("autoDownload"),
    allowRemoteUpdates: merge("allowRemoteUpdates"),
    autoInstall: merge("autoInstall"),
  };
  if (
    merged.autoDownload === actual.preference.autoDownload &&
    merged.allowRemoteUpdates === actual.preference.allowRemoteUpdates &&
    merged.autoInstall === actual.preference.autoInstall
  )
    return { kind: "preserve", ...(conflictReasons.length ? { conflict: { reason: conflictReasons.join(",") } } : {}) };
  return {
    kind: "write",
    value: legacyFile(merged),
    ...(conflictReasons.length ? { conflict: { reason: conflictReasons.join(",") } } : {}),
  };
}

function legacyFile(preference: LegacyUpdatePreference): { version: 1 } & LegacyUpdatePreference {
  return { version: 1, ...preference };
}

function decodeLegacyTarget(parsed: unknown): ({ version: 1 } & LegacyUpdatePreference) | null {
  if (!isDynamicRecord(parsed) || parsed.version !== 1 || !isBoolean(parsed.autoDownload)) return null;
  const decoded = decodeLegacy(parsed);
  return legacyFile(decoded.preference);
}

function decodeEarlyAccess(parsed: unknown): EarlyAccessFile | null {
  return isDynamicRecord(parsed) && parsed.version === 1 && isBoolean(parsed.earlyAccess)
    ? { version: 1, earlyAccess: parsed.earlyAccess }
    : null;
}

function paths(path: string) {
  const directory = dirname(path);
  return {
    earlyAccess: join(directory, "openbot-update-preference-early-access-v1.json"),
    transaction: join(directory, "openbot-update-preference-transaction-v1.json"),
  };
}

const writeLocks = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>();

function lockFor(path: string) {
  let lock = writeLocks.get(path);
  if (!lock) {
    lock = Semaphore.makeUnsafe(1);
    writeLocks.set(path, lock);
  }
  return lock;
}

function readUnlocked(path: string): Effect.Effect<UpdatePreference, PreferenceFileFailure> {
  const sidecar = paths(path);
  return Effect.gen(function* () {
    yield* recoverPreferenceTransaction(sidecar.transaction, {
      legacy: { path, decode: decodeLegacyTarget, reconcile: reconcileLegacyUpdate },
      earlyAccess: { path: sidecar.earlyAccess, decode: decodeEarlyAccess },
    });
    const legacy = yield* Effect.result(readPreferenceFile(path, decodeLegacy));
    let preference: LegacyUpdatePreference;
    let inlineEarlyAccess = DEFAULT_PREFERENCE.earlyAccess;
    if (Result.isSuccess(legacy)) {
      if (!legacy.success)
        return yield* new PreferenceFileFailure({ cause: new Error("Invalid legacy update preference file") });
      preference = legacy.success.preference;
      inlineEarlyAccess = legacy.success.inlineEarlyAccess;
    } else if (isMissingFileError(legacy.failure.cause) || legacy.failure.cause instanceof SyntaxError)
      preference = {
        autoDownload: DEFAULT_PREFERENCE.autoDownload,
        allowRemoteUpdates: DEFAULT_PREFERENCE.allowRemoteUpdates,
        autoInstall: DEFAULT_PREFERENCE.autoInstall,
      };
    else return yield* legacy.failure;

    let earlyAccess: boolean;
    const extension = yield* Effect.result(readPreferenceFile(sidecar.earlyAccess, decodeEarlyAccess));
    if (Result.isSuccess(extension)) {
      if (!extension.success)
        return yield* new PreferenceFileFailure({ cause: new Error("Invalid early-access preference sidecar") });
      earlyAccess = extension.success.earlyAccess;
    } else if (isMissingFileError(extension.failure.cause)) {
      earlyAccess = inlineEarlyAccess;
      yield* writePreferenceFile(sidecar.earlyAccess, { version: 1, earlyAccess });
    } else return yield* extension.failure;

    return { ...preference, earlyAccess };
  });
}

export const readUpdatePreference = Effect.fn("readUpdatePreference")((path: string) =>
  lockFor(path).withPermit(Effect.uninterruptible(readUnlocked(path))),
);

export const writeUpdatePreference = Effect.fn("writeUpdatePreference")(
  (path: string, change: UpdatePreferenceChange) =>
    lockFor(path).withPermit(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* readUnlocked(path);
          const next = { ...current, ...change };
          const currentLegacy = {
            autoDownload: current.autoDownload,
            allowRemoteUpdates: current.allowRemoteUpdates,
            autoInstall: current.autoInstall,
          };
          const nextLegacy = {
            autoDownload: next.autoDownload,
            allowRemoteUpdates: next.allowRemoteUpdates,
            autoInstall: next.autoInstall,
          };
          const legacyChanged =
            currentLegacy.autoDownload !== nextLegacy.autoDownload ||
            currentLegacy.allowRemoteUpdates !== nextLegacy.allowRemoteUpdates ||
            currentLegacy.autoInstall !== nextLegacy.autoInstall;
          const earlyAccessChanged = current.earlyAccess !== next.earlyAccess;
          const sidecar = paths(path);
          if (legacyChanged && earlyAccessChanged) {
            const earlyAccessFile: EarlyAccessFile = { version: 1, earlyAccess: next.earlyAccess };
            yield* commitPreferenceTransaction(sidecar.transaction, {
              legacy: { path, value: legacyFile(nextLegacy) },
              earlyAccess: { path: sidecar.earlyAccess, value: earlyAccessFile },
            });
          } else if (legacyChanged) yield* writePreferenceFile(path, legacyFile(nextLegacy));
          else if (earlyAccessChanged)
            yield* writePreferenceFile(sidecar.earlyAccess, { version: 1, earlyAccess: next.earlyAccess });
          return next;
        }),
      ),
    ),
);
