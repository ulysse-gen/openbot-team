import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_QUIT_GUARD } from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect } from "effect";
import { parseStoredJson } from "../src/backend/atomic-json-file";
import {
  APP_BEHAVIOR_GPU_PREFERENCE_FILE,
  APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE,
  decodeGpuPreferenceFile,
  readGpuPreferenceAtStart,
} from "../src/main/app-behavior-gpu-preference";
import { APP_BEHAVIOR_PREFERENCE_FILE, AppBehaviorService } from "../src/main/app-behavior-service";
import { writePreferenceFile } from "../src/main/preference-file";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, ".openbot-build", "app-behavior-gpu-rollback-e2e");
const OLD_BUILD = "30a0b04165be1e301b07df4c6ddd0f1de14fdfc7";
const root = await mkdtemp(join(tmpdir(), "openbot-app-behavior-gpu-rollback-"));
const checks: { name: string; passed: boolean }[] = [];
let activeCheck = "tagged old writer fixture";
let passed = false;
let error: string | undefined;

try {
  const taggedSource = execFileSync("git", ["show", `${OLD_BUILD}:src/main/app-behavior-service.ts`], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.match(
    taggedSource,
    /const file = this\.#menuBar[\s\S]+?\? \{ menuBar: running, \.\.\.others \}[\s\S]+?: \{ keepRunningInBackground: running, \.\.\.others \};/u,
  );
  assert.doesNotMatch(taggedSource, /\buseGpu\b/u);
  checks.push({ name: "old writer fixture is checked against published v0.83 source", passed: true });

  activeCheck = "GPU off survives a tagged old save";
  const offDirectory = join(root, "gpu-off");
  await mkdir(offDirectory, { recursive: true });
  const offPath = join(offDirectory, APP_BEHAVIOR_PREFERENCE_FILE);
  const offService = await loadBehavior(offPath);
  await Effect.runPromise(offService.set({ useGpu: false }));
  await saveV083Preference(offPath, { keepAwake: true });
  const oldSavedOff = JSON.parse(await readFile(offPath, "utf8"));
  assert.equal(Object.hasOwn(oldSavedOff, "useGpu"), false);
  assert.deepEqual(await readGpuSidecar(offDirectory), { version: 1, useGpu: false });
  const reopenedOff = await loadBehavior(offPath);
  const offPreference = await Effect.runPromise(reopenedOff.get());
  assert.equal(offPreference.useGpu, false);
  assert.equal(offPreference.keepAwake, true);
  assert.equal(readGpuPreferenceAtStart(offDirectory, APP_BEHAVIOR_PREFERENCE_FILE), false);
  checks.push({ name: activeCheck, passed: true });

  activeCheck = "GPU can be re-enabled and survives another tagged old save";
  await Effect.runPromise(reopenedOff.set({ useGpu: true }));
  await saveV083Preference(offPath, { keepAwake: false });
  const reopenedOn = await loadBehavior(offPath);
  const onPreference = await Effect.runPromise(reopenedOn.get());
  assert.equal(onPreference.useGpu, true);
  assert.equal(onPreference.keepAwake, false);
  assert.equal(readGpuPreferenceAtStart(offDirectory, APP_BEHAVIOR_PREFERENCE_FILE), true);
  checks.push({ name: activeCheck, passed: true });

  activeCheck = "a new-build save without an old writer keeps GPU off";
  const controlDirectory = join(root, "no-old-save");
  await mkdir(controlDirectory, { recursive: true });
  const controlPath = join(controlDirectory, APP_BEHAVIOR_PREFERENCE_FILE);
  const control = await loadBehavior(controlPath);
  await Effect.runPromise(control.set({ useGpu: false }));
  const reopenedControl = await loadBehavior(controlPath);
  assert.equal((await Effect.runPromise(reopenedControl.get())).useGpu, false);
  assert.equal(readGpuPreferenceAtStart(controlDirectory, APP_BEHAVIOR_PREFERENCE_FILE), false);
  checks.push({ name: activeCheck, passed: true });

  activeCheck = "legacy inline-only profiles migrate both GPU choices";
  for (const useGpu of [false, true]) {
    const directory = join(root, useGpu ? "legacy-inline-on" : "legacy-inline-off");
    await mkdir(directory, { recursive: true });
    const path = join(directory, APP_BEHAVIOR_PREFERENCE_FILE);
    await writeFile(path, JSON.stringify(legacyPreference(useGpu)));
    assert.equal(readGpuPreferenceAtStart(directory, APP_BEHAVIOR_PREFERENCE_FILE), useGpu);
    const service = await loadBehavior(path);
    assert.equal((await Effect.runPromise(service.get())).useGpu, useGpu);
    assert.deepEqual(await readGpuSidecar(directory), { version: 1, useGpu });
  }
  checks.push({ name: activeCheck, passed: true });

  activeCheck = "missing and malformed preferences use safe defaults";
  const emptyDirectory = join(root, "empty-profile");
  await mkdir(emptyDirectory, { recursive: true });
  assert.equal(readGpuPreferenceAtStart(emptyDirectory, APP_BEHAVIOR_PREFERENCE_FILE), true);
  const empty = await loadBehavior(join(emptyDirectory, APP_BEHAVIOR_PREFERENCE_FILE));
  assert.equal((await Effect.runPromise(empty.get())).useGpu, true);
  assert.deepEqual(await readGpuSidecar(emptyDirectory), { version: 1, useGpu: true });
  const malformedDirectory = join(root, "malformed-profile");
  await mkdir(malformedDirectory, { recursive: true });
  const malformedPath = join(malformedDirectory, APP_BEHAVIOR_PREFERENCE_FILE);
  await writeFile(malformedPath, "{");
  assert.equal(readGpuPreferenceAtStart(malformedDirectory, APP_BEHAVIOR_PREFERENCE_FILE), true);
  const malformed = await loadBehavior(malformedPath);
  assert.equal((await Effect.runPromise(malformed.get())).useGpu, true);
  checks.push({ name: activeCheck, passed: true });

  activeCheck = "malformed and oversized sidecars fall back and repair on save";
  for (const [name, content] of [
    ["malformed", "{"],
    ["oversized", "x".repeat(20_000)],
  ] as const) {
    const directory = join(root, `${name}-sidecar`);
    await mkdir(directory, { recursive: true });
    const path = join(directory, APP_BEHAVIOR_PREFERENCE_FILE);
    await writeFile(path, JSON.stringify(legacyPreference(false)));
    const sidecarPath = join(directory, APP_BEHAVIOR_GPU_PREFERENCE_FILE);
    await writeFile(sidecarPath, content);
    assert.equal(readGpuPreferenceAtStart(directory, APP_BEHAVIOR_PREFERENCE_FILE), false);
    const service = await loadBehavior(path);
    assert.equal((await Effect.runPromise(service.get())).useGpu, false);
    await Effect.runPromise(service.set({ useGpu: false }));
    assert.deepEqual(await readGpuSidecar(directory), { version: 1, useGpu: false });
  }
  checks.push({ name: activeCheck, passed: true });

  activeCheck = "interrupted sidecar-first transaction recovers and accepts a retry";
  const interruptedDirectory = join(root, "interrupted-transaction");
  await mkdir(interruptedDirectory, { recursive: true });
  const interruptedPath = join(interruptedDirectory, APP_BEHAVIOR_PREFERENCE_FILE);
  const before = legacyPreference(false);
  const intended = legacyPreference(true);
  const gpuBefore = { version: 1, useGpu: false };
  const gpuIntended = { version: 1, useGpu: true };
  await writeFile(interruptedPath, JSON.stringify(before));
  await writeFile(join(interruptedDirectory, APP_BEHAVIOR_GPU_PREFERENCE_FILE), JSON.stringify(gpuBefore));
  await writeFile(
    join(interruptedDirectory, APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE),
    JSON.stringify({
      version: 2,
      targets: {
        gpu: { before: { present: true, value: gpuBefore }, value: gpuIntended },
        behavior: { before: { present: true, value: before }, value: intended },
      },
    }),
  );
  await saveV083Preference(interruptedPath, { keepAwake: true });
  assert.deepEqual(await readGpuSidecar(interruptedDirectory), gpuBefore);
  assert.equal(
    readGpuPreferenceAtStart(interruptedDirectory, APP_BEHAVIOR_PREFERENCE_FILE),
    true,
    "early startup honors a pending GPU choice before service recovery writes the sidecar",
  );
  const recovered = await loadBehavior(interruptedPath);
  const recoveredPreference = await Effect.runPromise(recovered.get());
  assert.equal(recoveredPreference.useGpu, true);
  assert.equal(recoveredPreference.keepAwake, true);
  assert.equal(existsSync(join(interruptedDirectory, APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE)), false);
  assert.equal(readGpuPreferenceAtStart(interruptedDirectory, APP_BEHAVIOR_PREFERENCE_FILE), true);
  await Effect.runPromise(recovered.set({ useGpu: false }));
  assert.equal((await Effect.runPromise(recovered.get())).useGpu, false);
  assert.deepEqual(await readGpuSidecar(interruptedDirectory), { version: 1, useGpu: false });
  checks.push({ name: activeCheck, passed: true });

  passed = true;
} catch (cause) {
  error = cause instanceof Error ? cause.message : String(cause);
  checks.push({ name: activeCheck, passed: false });
} finally {
  await rm(root, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await writeFile(
    join(OUT, "report.json"),
    `${JSON.stringify({ pinnedOldBuild: OLD_BUILD, passed, checks, error }, null, 2)}\n`,
  );
  process.stdout.write(
    `${passed ? "PASS" : "FAIL"}${error ? `: ${error}` : ""}: report in ${join(OUT, "report.json")}\n`,
  );
  if (!passed) process.exitCode = 1;
}

function legacyPreference(useGpu: boolean) {
  return {
    version: 1,
    keepRunningInBackground: false,
    keepAwake: false,
    keepAwakeOnBattery: false,
    quitGuard: DEFAULT_QUIT_GUARD,
    useGpu,
  };
}

async function loadBehavior(path: string): Promise<AppBehaviorService> {
  const behavior = new AppBehaviorService({
    path,
    loginItem: null,
    offersBackground: true,
    menuBar: false,
    offersKeepAwake: true,
    offersQuitGuard: true,
    offersGpuChoice: true,
    useGpuAtStart: () => readGpuPreferenceAtStart(dirname(path), APP_BEHAVIOR_PREFERENCE_FILE),
  });
  await Effect.runPromise(behavior.load());
  return behavior;
}

async function saveV083Preference(path: string, change: { keepAwake: boolean }): Promise<void> {
  const parsed = parseStoredJson(path, await readFile(path, "utf8"), (value) => {
    if (!isDynamicRecord(value)) throw new Error("Invalid old preference fixture");
    return value;
  });
  const next = {
    keepRunningInBackground: parsed.keepRunningInBackground === true,
    keepAwake: change.keepAwake,
    keepAwakeOnBattery: parsed.keepAwakeOnBattery === true,
    quitGuard:
      parsed.quitGuard === "always" || parsed.quitGuard === "never" || parsed.quitGuard === "working"
        ? parsed.quitGuard
        : DEFAULT_QUIT_GUARD,
  };
  const { keepRunningInBackground, ...others } = next;
  await Effect.runPromise(writePreferenceFile(path, { version: 1, keepRunningInBackground, ...others }));
}

async function readGpuSidecar(directory: string) {
  return parseStoredJson(
    join(directory, APP_BEHAVIOR_GPU_PREFERENCE_FILE),
    await readFile(join(directory, APP_BEHAVIOR_GPU_PREFERENCE_FILE), "utf8"),
    (value) => {
      const decoded = decodeGpuPreferenceFile(value);
      if (!decoded) throw new Error("Invalid GPU preference fixture");
      return decoded;
    },
  );
}
