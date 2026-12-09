import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { createOpenBotLogger } from "@openbot/logging";
import { isMissingFileError } from "../backend/file-errors";

export const APP_BEHAVIOR_GPU_PREFERENCE_FILE = "openbot-app-behavior-gpu-v1.json";
export const APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE = "openbot-app-behavior-transaction-v1.json";

const MAX_GPU_PREFERENCE_BYTES = 16 * 1024;
const MAX_PREFERENCE_TRANSACTION_BYTES = 64 * 1024;
const logger = createOpenBotLogger("app-behavior-gpu-preference");

export interface AppBehaviorGpuPreferenceFile {
  version: 1;
  useGpu: boolean;
}

export type GpuPreferenceFileRead =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "unsupported" }
  | { kind: "value"; value: boolean };

export function decodeGpuPreferenceFile(value: unknown): AppBehaviorGpuPreferenceFile | null {
  if (!isDynamicRecord(value) || value.version !== 1 || typeof value.useGpu !== "boolean") return null;
  return { version: 1, useGpu: value.useGpu };
}

export function decodeInlineGpuPreference(value: unknown): boolean | null {
  return isDynamicRecord(value) && value.version === 1 && typeof value.useGpu === "boolean" ? value.useGpu : null;
}

function classifyGpuPreferenceFile(value: unknown): GpuPreferenceFileRead {
  if (!isDynamicRecord(value)) return { kind: "invalid" };
  if (value.version !== 1) return { kind: "unsupported" };
  return typeof value.useGpu === "boolean" ? { kind: "value", value: value.useGpu } : { kind: "invalid" };
}

function classifyGpuPreferenceText(text: string): GpuPreferenceFileRead {
  try {
    return classifyGpuPreferenceFile(JSON.parse(text));
  } catch {
    return { kind: "invalid" };
  }
}

export async function readGpuPreferenceFile(path: string): Promise<GpuPreferenceFileRead> {
  const handle = await open(path, "r").catch((cause) => {
    if (isMissingFileError(cause)) return null;
    throw cause;
  });
  if (!handle) return { kind: "missing" };
  try {
    const { size } = await handle.stat();
    if (!Number.isSafeInteger(size) || size > MAX_GPU_PREFERENCE_BYTES) return { kind: "invalid" };
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    if (bytesRead !== size) return { kind: "invalid" };
    return classifyGpuPreferenceText(buffer.toString("utf8"));
  } finally {
    await handle.close();
  }
}

function readGpuPreferenceFileSync(path: string): GpuPreferenceFileRead {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch (cause) {
    if (isMissingFileError(cause)) return { kind: "missing" };
    return { kind: "invalid" };
  }
  try {
    const { size } = fstatSync(descriptor);
    if (!Number.isSafeInteger(size) || size > MAX_GPU_PREFERENCE_BYTES) return { kind: "invalid" };
    const buffer = Buffer.alloc(size);
    const bytesRead = readSync(descriptor, buffer, 0, size, 0);
    if (bytesRead !== size) return { kind: "invalid" };
    return classifyGpuPreferenceText(buffer.toString("utf8"));
  } catch {
    return { kind: "invalid" };
  } finally {
    closeSync(descriptor);
  }
}

function readInlineGpuPreferenceFileSync(path: string): boolean | null {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch (cause) {
    if (!isMissingFileError(cause)) logger.warn("The legacy graphics preference could not be read.");
    return null;
  }
  try {
    const { size } = fstatSync(descriptor);
    if (!Number.isSafeInteger(size) || size > MAX_GPU_PREFERENCE_BYTES) {
      logger.warn("The legacy graphics preference is too large to read.");
      return null;
    }
    const buffer = Buffer.alloc(size);
    const bytesRead = readSync(descriptor, buffer, 0, size, 0);
    if (bytesRead !== size) return null;
    try {
      return decodeInlineGpuPreference(JSON.parse(buffer.toString("utf8")));
    } catch {
      logger.warn("The legacy graphics preference is malformed.");
      return null;
    }
  } catch {
    logger.warn("The legacy graphics preference could not be read.");
    return null;
  } finally {
    closeSync(descriptor);
  }
}

export function readGpuPreferenceAtStart(userDataPath: string, legacyFileName: string): boolean {
  const pending = readPendingGpuPreferenceAtStart(join(userDataPath, APP_BEHAVIOR_PREFERENCE_TRANSACTION_FILE));
  if (pending !== null) return pending;
  const sidecar = readGpuPreferenceFileSync(join(userDataPath, APP_BEHAVIOR_GPU_PREFERENCE_FILE));
  if (sidecar.kind === "value") return sidecar.value;
  if (sidecar.kind !== "missing") logger.warn("The graphics preference sidecar is invalid; checking the older file.");
  return readInlineGpuPreferenceFileSync(join(userDataPath, legacyFileName)) ?? true;
}

function readPendingGpuPreferenceAtStart(path: string): boolean | null {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch (cause) {
    if (!isMissingFileError(cause)) logger.warn("The pending graphics preference transaction could not be read.");
    return null;
  }
  try {
    const { size } = fstatSync(descriptor);
    if (!Number.isSafeInteger(size) || size > MAX_PREFERENCE_TRANSACTION_BYTES) {
      logger.warn("The pending graphics preference transaction is too large to read.");
      return null;
    }
    const buffer = Buffer.alloc(size);
    const bytesRead = readSync(descriptor, buffer, 0, size, 0);
    if (bytesRead !== size) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.toString("utf8"));
    } catch {
      logger.warn("The pending graphics preference transaction is malformed.");
      return null;
    }
    if (!isDynamicRecord(parsed) || parsed.version !== 2 || !isDynamicRecord(parsed.targets)) return null;
    const gpu = parsed.targets.gpu;
    if (!isDynamicRecord(gpu)) return null;
    return decodeGpuPreferenceFile(gpu.value)?.useGpu ?? null;
  } catch {
    logger.warn("The pending graphics preference transaction could not be read.");
    return null;
  } finally {
    closeSync(descriptor);
  }
}
