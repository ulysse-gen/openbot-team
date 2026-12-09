import { dirname, join } from "node:path";
import {
  type AppBehaviorPreference,
  type AppBehaviorPreferenceChange,
  DEFAULT_QUIT_GUARD,
  QUIT_GUARDS,
  type QuitGuard,
} from "@openbot/contracts/ipc";
import { isDynamicRecord, isOneOf } from "@openbot/contracts/runtime-values";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Effect, Result, Semaphore } from "effect";
import { isMissingFileError } from "../backend/file-errors";
import {
  APP_BEHAVIOR_GPU_PREFERENCE_FILE,
  APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE,
  type AppBehaviorGpuPreferenceFile,
  decodeGpuPreferenceFile,
  type GpuPreferenceFileRead,
  readGpuPreferenceFile,
} from "./app-behavior-gpu-preference";
import type { LoginItem, LoginItemFailure } from "./login-item";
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

const logger = createOpenBotLogger("app-behavior");

export const APP_BEHAVIOR_PREFERENCE_FILE = "openbot-app-behavior-preference-v1.json";

interface AppBehaviorValues {
  keepRunningInBackground: boolean;
  keepAwake: boolean;
  keepAwakeOnBattery: boolean;
  quitGuard: QuitGuard;
  useGpu: boolean;
}

interface AppBehaviorStoredFile {
  version: 1;
  menuBar?: boolean;
  keepRunningInBackground?: boolean;
  keepAwake: boolean;
  keepAwakeOnBattery: boolean;
  quitGuard: QuitGuard;
  useGpu: boolean;
}

type GpuSidecarState = Exclude<GpuPreferenceFileRead["kind"], "value"> | "valid";

function decodeAppBehaviorValues(parsed: unknown, menuBar: boolean): AppBehaviorValues | null {
  if (!isDynamicRecord(parsed) || parsed.version !== 1) return null;
  return {
    keepRunningInBackground: menuBar ? parsed.menuBar !== false : parsed.keepRunningInBackground === true,
    keepAwake: parsed.keepAwake === true,
    keepAwakeOnBattery: parsed.keepAwakeOnBattery === true,
    quitGuard: isOneOf(QUIT_GUARDS, parsed.quitGuard) ? parsed.quitGuard : DEFAULT_QUIT_GUARD,
    useGpu: parsed.useGpu !== false,
  };
}

function encodeAppBehaviorFile(value: AppBehaviorValues, menuBar: boolean): AppBehaviorStoredFile {
  const { keepRunningInBackground, ...rest } = value;
  return menuBar
    ? { version: 1, menuBar: keepRunningInBackground, ...rest }
    : { version: 1, keepRunningInBackground, ...rest };
}

function reconcileAppBehaviorTransaction(
  before: PreferenceTransactionSnapshot,
  intendedValue: unknown,
  current: PreferenceTransactionSnapshot,
  recovered: Readonly<Record<string, { version: number }>>,
  menuBar: boolean,
): PreferenceTransactionRecoveryDecision {
  const intended = decodeAppBehaviorValues(intendedValue, menuBar);
  if (!intended) return { kind: "preserve", conflict: { reason: "application-behavior-candidate-invalid" } };
  if (!current.present)
    return {
      kind: "write",
      value: encodeAppBehaviorFile(intended, menuBar),
      ...(before.present ? { conflict: { reason: "application-behavior-file-missing-during-transaction" } } : {}),
    };
  if (typeof current.raw === "string")
    return { kind: "preserve", conflict: { reason: "application-behavior-file-malformed-during-transaction" } };
  const actual = decodeAppBehaviorValues(current.value, menuBar);
  if (!actual)
    return { kind: "preserve", conflict: { reason: "application-behavior-file-unknown-during-transaction" } };
  const sidecarGpu = decodeGpuPreferenceFile(recovered.gpu)?.useGpu;
  if (!before.present) {
    const merged = { ...actual, useGpu: sidecarGpu ?? intended.useGpu };
    return {
      kind: "write",
      value: encodeAppBehaviorFile(merged, menuBar),
      conflict: { reason: "application-behavior-file-created-during-transaction" },
    };
  }
  if (typeof before.raw === "string")
    return { kind: "preserve", conflict: { reason: "application-behavior-before-image-malformed" } };
  const previous = decodeAppBehaviorValues(before.value, menuBar);
  if (!previous) return { kind: "preserve", conflict: { reason: "application-behavior-before-image-unknown" } };
  const conflicts: string[] = [];
  const merge = <Field extends keyof Omit<AppBehaviorValues, "useGpu">>(field: Field): AppBehaviorValues[Field] => {
    const result = mergePreferenceField(previous[field], intended[field], actual[field]);
    if (result.conflict) conflicts.push(`${field}-same-field-conflict`);
    return result.value;
  };
  const merged: AppBehaviorValues = {
    keepRunningInBackground: merge("keepRunningInBackground"),
    keepAwake: merge("keepAwake"),
    keepAwakeOnBattery: merge("keepAwakeOnBattery"),
    quitGuard: merge("quitGuard"),
    useGpu: sidecarGpu ?? intended.useGpu,
  };
  const value = encodeAppBehaviorFile(merged, menuBar);
  const actualFile = encodeAppBehaviorFile(actual, menuBar);
  const conflict = conflicts.length > 0 ? { reason: conflicts.join(",") } : undefined;
  if (JSON.stringify(value) === JSON.stringify(actualFile))
    return { kind: "preserve", ...(conflict ? { conflict } : {}) };
  return { kind: "write", value, ...(conflict ? { conflict } : {}) };
}

export class AppBehaviorService {
  readonly #path: string;
  readonly #loginItem: LoginItem | null;
  readonly #offersBackground: boolean;
  readonly #menuBar: boolean;
  readonly #offersKeepAwake: boolean;
  readonly #offersQuitGuard: boolean;
  readonly #offersGpuChoice: boolean;
  readonly #useGpuAtStart: () => boolean;
  #gpuSidecarState: GpuSidecarState = "missing";
  #keepRunningInBackground = false;
  #keepAwake = false;
  #keepAwakeOnBattery = false;
  #quitGuard: QuitGuard = DEFAULT_QUIT_GUARD;
  #useGpu = true;
  #writes = Semaphore.makeUnsafe(1);
  readonly #listeners = new Set<() => void>();

  constructor(input: {
    path: string;
    loginItem: LoginItem | null;
    offersBackground: boolean;
    menuBar: boolean;
    offersKeepAwake: boolean;
    offersQuitGuard: boolean;
    offersGpuChoice: boolean;
    useGpuAtStart: () => boolean;
  }) {
    this.#path = input.path;
    this.#loginItem = input.loginItem;
    this.#offersBackground = input.offersBackground;
    this.#menuBar = input.menuBar;
    this.#keepRunningInBackground = input.menuBar;
    this.#offersKeepAwake = input.offersKeepAwake;
    this.#offersQuitGuard = input.offersQuitGuard;
    this.#offersGpuChoice = input.offersGpuChoice;
    this.#useGpuAtStart = input.useGpuAtStart;
  }

  load(): Effect.Effect<void, PreferenceFileFailure> {
    return this.#writes.withPermit(Effect.uninterruptible(this.#loadPreferences()));
  }

  #loadPreferences(): Effect.Effect<void, PreferenceFileFailure> {
    const directory = dirname(this.#path);
    const gpuPath = join(directory, APP_BEHAVIOR_GPU_PREFERENCE_FILE);
    return Effect.gen({ self: this }, function* () {
      yield* recoverPreferenceTransaction(join(directory, APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE), {
        gpu: { path: gpuPath, decode: decodeGpuPreferenceFile, recoveryOrder: 0 },
        behavior: {
          path: this.#path,
          decode: (parsed) => {
            const value = decodeAppBehaviorValues(parsed, this.#menuBar);
            return value ? encodeAppBehaviorFile(value, this.#menuBar) : null;
          },
          recoveryOrder: 1,
          reconcile: (before, intended, current, recovered) =>
            reconcileAppBehaviorTransaction(before, intended, current, recovered, this.#menuBar),
        },
      });
      const loaded = yield* Effect.result(
        readPreferenceFile(this.#path, (parsed) => decodeAppBehaviorValues(parsed, this.#menuBar)),
      );
      let inlineUseGpu = true;
      if (Result.isSuccess(loaded)) {
        if (loaded.success) {
          this.#keepRunningInBackground = loaded.success.keepRunningInBackground;
          this.#keepAwake = loaded.success.keepAwake;
          this.#keepAwakeOnBattery = loaded.success.keepAwakeOnBattery;
          this.#quitGuard = loaded.success.quitGuard;
          inlineUseGpu = loaded.success.useGpu;
        } else this.#resetDefaults();
      } else if (isMissingFileError(loaded.failure.cause) || loaded.failure.cause instanceof SyntaxError)
        this.#resetDefaults();
      else return yield* loaded.failure;
      const sidecar = yield* Effect.tryPromise({
        try: () => readGpuPreferenceFile(gpuPath),
        catch: (cause) => new PreferenceFileFailure({ cause }),
      });
      this.#gpuSidecarState = sidecar.kind === "value" ? "valid" : sidecar.kind;
      if (sidecar.kind === "value") this.#useGpu = sidecar.value;
      else {
        this.#useGpu = inlineUseGpu;
        if (sidecar.kind === "missing") {
          yield* writePreferenceFile(gpuPath, { version: 1, useGpu: inlineUseGpu });
          this.#gpuSidecarState = "valid";
        } else logger.warn("The graphics preference sidecar is invalid; using the inline setting.");
      }
    });
  }

  #resetDefaults(): void {
    this.#keepRunningInBackground = this.#menuBar;
    this.#keepAwake = false;
    this.#keepAwakeOnBattery = false;
    this.#quitGuard = DEFAULT_QUIT_GUARD;
    this.#useGpu = true;
  }

  get keepRunningInBackground(): boolean {
    return this.#offersBackground && this.#keepRunningInBackground;
  }

  get keepAwake(): boolean {
    return this.#offersKeepAwake && this.#keepAwake;
  }

  get keepAwakeOnBattery(): boolean {
    return this.#offersKeepAwake && this.#keepAwakeOnBattery;
  }

  get quitGuard(): QuitGuard {
    return this.#offersQuitGuard ? this.#quitGuard : DEFAULT_QUIT_GUARD;
  }

  readonly get = Effect.fn("AppBehavior.get")(function* (this: AppBehaviorService) {
    const preference: AppBehaviorPreference = {
      launchAtLogin: yield* this.#readLoginItem(),
      keepRunningInBackground: this.#offersBackground ? this.#keepRunningInBackground : null,
      keepAwake: this.#offersKeepAwake ? this.#keepAwake : null,
      keepAwakeOnBattery: this.#offersKeepAwake ? this.#keepAwakeOnBattery : null,
      quitGuard: this.#offersQuitGuard ? this.#quitGuard : null,
      useGpu: this.#offersGpuChoice ? this.#useGpu : null,
      useGpuAtStart: this.#offersGpuChoice ? this.#useGpuAtStart() : null,
    };
    return preference;
  });

  #readLoginItem(): Effect.Effect<boolean | null> {
    if (!this.#loginItem) return Effect.succeed(null);
    return this.#loginItem.read().pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          logger.warn("The login item could not be read.", toLogValue(error));
          return null;
        }),
      ),
    );
  }

  readonly set = Effect.fn("AppBehavior.set")(function* (
    this: AppBehaviorService,
    change: AppBehaviorPreferenceChange,
  ): Effect.fn.Return<AppBehaviorPreference, LoginItemFailure | PreferenceFileFailure> {
    const launchAtLogin = change.launchAtLogin;
    const loginItem = this.#loginItem;
    if (launchAtLogin !== undefined && loginItem)
      yield* this.#writes.withPermit(Effect.uninterruptible(loginItem.write(launchAtLogin)));
    const keepRunningInBackground = this.#offersBackground ? change.keepRunningInBackground : undefined;
    const keepAwake = this.#offersKeepAwake ? change.keepAwake : undefined;
    const keepAwakeOnBattery = this.#offersKeepAwake ? change.keepAwakeOnBattery : undefined;
    const quitGuard = this.#offersQuitGuard ? change.quitGuard : undefined;
    const useGpu = this.#offersGpuChoice ? change.useGpu : undefined;
    if (
      keepRunningInBackground !== undefined ||
      keepAwake !== undefined ||
      keepAwakeOnBattery !== undefined ||
      quitGuard !== undefined ||
      useGpu !== undefined
    ) {
      yield* this.#writes.withPermit(
        Effect.uninterruptible(
          Effect.gen({ self: this }, function* () {
            yield* this.#loadPreferences();
            if (useGpu !== undefined && this.#gpuSidecarState === "unsupported")
              return yield* new PreferenceFileFailure({ cause: new Error("Unsupported graphics preference version") });
            const next = {
              keepRunningInBackground: keepRunningInBackground ?? this.#keepRunningInBackground,
              keepAwake: keepAwake ?? this.#keepAwake,
              keepAwakeOnBattery: keepAwakeOnBattery ?? this.#keepAwakeOnBattery,
              quitGuard: quitGuard ?? this.#quitGuard,
              useGpu: useGpu ?? this.#useGpu,
            };
            const needsGpuWrite =
              this.#gpuSidecarState === "invalid" ||
              this.#gpuSidecarState === "missing" ||
              (useGpu !== undefined && useGpu !== this.#useGpu);
            if (needsGpuWrite) {
              const directory = dirname(this.#path);
              const gpuValue: AppBehaviorGpuPreferenceFile = { version: 1, useGpu: next.useGpu };
              yield* commitPreferenceTransaction(join(directory, APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE), {
                gpu: {
                  path: join(directory, APP_BEHAVIOR_GPU_PREFERENCE_FILE),
                  value: gpuValue,
                },
                behavior: { path: this.#path, value: encodeAppBehaviorFile(next, this.#menuBar) },
              });
              this.#gpuSidecarState = "valid";
            } else yield* writePreferenceFile(this.#path, encodeAppBehaviorFile(next, this.#menuBar));
            this.#keepRunningInBackground = next.keepRunningInBackground;
            this.#keepAwake = next.keepAwake;
            this.#keepAwakeOnBattery = next.keepAwakeOnBattery;
            this.#quitGuard = next.quitGuard;
            this.#useGpu = next.useGpu;
          }),
        ),
      );
      for (const listener of this.#listeners) listener();
    }
    return yield* this.get();
  });

  refreshLoginItem(): Effect.Effect<void, LoginItemFailure> {
    return this.#loginItem ? this.#writes.withPermit(Effect.uninterruptible(this.#loginItem.refresh())) : Effect.void;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}
