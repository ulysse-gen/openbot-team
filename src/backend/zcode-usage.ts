import { createDecipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AccountUsage, AccountUsageWindow } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import { zcodeDataDirectory } from "./process-confinement";

const CREDENTIAL_OS_PREFIX = "enc:v2:os:";
const CREDENTIAL_ENV_PREFIX = "enc:v2:env:";
const KEYRING_SERVICE = "ZCode Credential Encryption";
const QUOTA_TIMEOUT_MS = 15_000;
const CACHE_MS = 60_000;

interface QuotaLimit {
  type?: string;
  unit?: number;
  number?: number;
  usage?: number;
  currentValue?: number;
  remaining?: number;
  percentage?: number;
  nextResetTime?: number;
}

interface QuotaResponse {
  code?: number;
  msg?: string;
  success?: boolean;
  data?: { level?: string; limits?: QuotaLimit[] } | null;
}

let cached: { key: string; at: number; usage: AccountUsage } | null = null;

function isQuotaResponse(value: unknown): value is QuotaResponse {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "code" in value;
}

export function zcodeCredentialsPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const effective = { ...process.env, ...env };
  const cliFile = effective.ZCODE_CLI_CREDENTIALS_FILE?.trim();
  if (cliFile) {
    if (cliFile === "~" || cliFile.startsWith("~/")) return join(home, cliFile.slice(1));
    return resolve(cliFile);
  }
  const assigned = effective.ZCODE_CREDENTIALS_FILE?.trim();
  if (assigned) return isAbsolute(assigned) ? assigned : null;
  return resolve(zcodeDataDirectory(effective, home), "v2", "credentials.json");
}

export function zcodeSignedIn(env: NodeJS.ProcessEnv = process.env, home = homedir()): boolean {
  return signedInFromCredentials(readCredentials(zcodeCredentialsPath({ ...process.env, ...env }, home)));
}

export type ZCodeActiveProvider = "zai" | "zai_cn" | "bigmodel";

export function zcodeActiveProvider(env: NodeJS.ProcessEnv = process.env): ZCodeActiveProvider | null {
  const effective = { ...process.env, ...env };
  const credentials = readCredentials(zcodeCredentialsPath(effective));
  const active = credentials?.["oauth:active_provider"];
  return active === "zai" || active === "zai_cn" || active === "bigmodel" ? active : null;
}

function readCredentials(path: string | null): Record<string, string> | null {
  if (!path) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return null;
  }
}

function signedInFromCredentials(credentials: Record<string, string> | null): boolean {
  return Boolean(
    credentials?.["oauth:zai:access_token"] ||
      credentials?.["oauth:zai_cn:access_token"] ||
      credentials?.["oauth:bigmodel:access_token"] ||
      credentials?.zcodejwttoken,
  );
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

async function systemKey(filePath: string): Promise<Buffer> {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  const entry = new AsyncEntry(KEYRING_SERVICE, digest(resolve(filePath)).toString("hex"), {
    linux: { store: "secret-service" },
  });
  const encoded = await entry.getPassword();
  if (!encoded || !/^[A-Za-z0-9_-]{43}$/u.test(encoded)) throw new Error("ZCode credential key is unavailable.");
  return Buffer.from(encoded, "base64url");
}

async function managedKey(filePath: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
  const secret = env.ZCODE_CREDENTIAL_SECRET?.trim();
  if (secret) return digest(secret);
  const path = env.ZCODE_CREDENTIAL_SECRET_FILE?.trim() || join(dirname(resolve(filePath)), "credential-secret");
  const value = (await readFile(path, "utf8")).trim();
  if (Buffer.byteLength(value, "utf8") < 32) throw new Error("ZCode credential secret is invalid.");
  return digest(value);
}

async function decryptCredential(value: string, filePath: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (value.startsWith(CREDENTIAL_ENV_PREFIX)) {
    const key = await managedKey(filePath, env);
    return open(value.slice(CREDENTIAL_ENV_PREFIX.length), key);
  }
  if (!value.startsWith(CREDENTIAL_OS_PREFIX)) return value;
  const key = await systemKey(filePath);
  const rest = value.slice(CREDENTIAL_OS_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator < 0) throw new Error("ZCode credential is invalid.");
  return open(rest.slice(separator + 1), key);
}

function open(payload: string, key: Buffer): string {
  const parts = payload.split(".");
  if (parts.length !== 3) throw new Error("ZCode credential is invalid.");
  const [iv, tag, bytes] = parts.map((part) => Buffer.from(part, "base64url"));
  if (!iv || !tag || !bytes || iv.length !== 12 || tag.length !== 16) throw new Error("ZCode credential is invalid.");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8");
}

async function accessToken(
  credentials: Record<string, string>,
  filePath: string,
  env: NodeJS.ProcessEnv,
  activeProvider: ZCodeActiveProvider | null,
): Promise<{ token: string; family: "zai" | "bigmodel" } | null> {
  const families: readonly ZCodeActiveProvider[] = activeProvider ? [activeProvider] : ["zai", "zai_cn", "bigmodel"];
  for (const provider of families) {
    const family = provider === "zai_cn" ? "bigmodel" : provider;
    const value = credentials[`oauth:${provider}:access_token`];
    if (!value) continue;
    try {
      const token = await decryptCredential(value, filePath, env);
      if (token) return { token, family };
    } catch {
      /* Try the other family. */
    }
  }
  return null;
}

function quotaUrl(family: "zai" | "bigmodel") {
  return family === "zai"
    ? "https://api.z.ai/api/monitor/usage/quota/limit"
    : "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
}

function windowFrom(limit: QuotaLimit, fallbackMins: number | null): AccountUsageWindow | null {
  const used =
    limit.percentage ??
    (limit.currentValue !== undefined && limit.usage ? (limit.currentValue / limit.usage) * 100 : null);
  if (used === null || !Number.isFinite(used)) return null;
  const windowMins = limit.unit === 3 ? 5 * 60 : limit.unit === 6 ? 7 * 24 * 60 : fallbackMins;
  return {
    usedPercent: Math.max(0, Math.min(100, used)),
    windowDurationMins: windowMins,
    resetsAt: limit.nextResetTime ? Math.floor(limit.nextResetTime / 1_000) : null,
  };
}

export function mapZCodeQuota(payload: QuotaResponse): AccountUsage {
  const limits = payload.data?.limits ?? [];
  const fiveHour = limits.find((limit) => limit.unit === 3) ?? limits.find((limit) => limit.type === "TIME_LIMIT");
  const weekly = limits.find((limit) => limit.unit === 6) ?? limits.filter((limit) => limit !== fiveHour)[0];
  const primary = fiveHour ? windowFrom(fiveHour, 5 * 60) : null;
  const secondary = weekly ? windowFrom(weekly, 7 * 24 * 60) : null;
  return { limits: [{ id: "zcode", primary, secondary }] };
}

export function readZCodeUsage(env: NodeJS.ProcessEnv = process.env): Effect.Effect<AccountUsage, Error> {
  return Effect.gen(function* () {
    const effective = { ...process.env, ...env };
    const filePath = zcodeCredentialsPath(effective);
    if (!filePath) return yield* Effect.fail(new Error("ZCODE_CREDENTIALS_FILE must be an absolute file path."));
    const credentials = readCredentials(filePath);
    if (!signedInFromCredentials(credentials) || !credentials)
      return yield* Effect.fail(new Error("Z.ai is not signed in."));
    const activeProvider = (() => {
      const active = credentials["oauth:active_provider"];
      return active === "zai" || active === "zai_cn" || active === "bigmodel" ? active : null;
    })();
    const access = yield* Effect.tryPromise({
      try: () => accessToken(credentials, filePath, effective, activeProvider),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!access) return yield* Effect.fail(new Error("Z.ai credentials could not be read."));
    const cacheKey = `${resolve(filePath)}:${activeProvider ?? access.family}:${createHash("sha256").update(access.token).digest("hex")}`;
    if (cached?.key === cacheKey && Date.now() - cached.at < CACHE_MS) return cached.usage;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), QUOTA_TIMEOUT_MS);
    try {
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(quotaUrl(access.family), {
            headers: { Authorization: access.token, "Content-Type": "application/json" },
            signal: controller.signal,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (!response.ok) return yield* Effect.fail(new Error(`Z.ai usage request failed (${response.status}).`));
      const payload = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      if (!isQuotaResponse(payload)) return yield* Effect.fail(new Error("Z.ai usage response is invalid."));
      if (payload.code !== 200 && payload.code !== 0)
        return yield* Effect.fail(new Error(payload.msg || "Z.ai usage request failed."));
      const usage = mapZCodeQuota(payload);
      cached = { key: cacheKey, at: Date.now(), usage };
      return usage;
    } finally {
      clearTimeout(timer);
    }
  });
}
