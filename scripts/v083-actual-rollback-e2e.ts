import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type DynamicRecord, isDynamicRecord } from "@openbot/contracts/runtime-values";
import { notificationException } from "@openbot/team-client/notification-rules";
import { Effect } from "effect";
import { AgentNotificationLevelStore } from "../src/main/agent-notification-level-store";
import { APP_BEHAVIOR_GPU_PREFERENCE_FILE, readGpuPreferenceAtStart } from "../src/main/app-behavior-gpu-preference";
import { APP_BEHAVIOR_PREFERENCE_FILE, AppBehaviorService } from "../src/main/app-behavior-service";
import { EmailPreferenceStore } from "../src/main/email/email-preferences";
import { EmailTemplateStore } from "../src/main/email/email-template-store";
import { NotificationRulesStore } from "../src/main/notification-rules-store";
import {
  readUpdatePreference,
  UPDATE_PREFERENCE_FILE,
  writeUpdatePreference,
} from "../src/main/update-preference-store";

const REPO = resolve(import.meta.dirname, "..");
const PINNED_V083 = "30a0b04165be1e301b07df4c6ddd0f1de14fdfc7";
const root = await mkdtemp(join(tmpdir(), "openbot-v083-actual-rollback-"));
const oldRoot = join(root, "v083");
const checks: string[] = [];

async function putJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function json(path: string): Promise<DynamicRecord> {
  const parsed = JSON.parse(await readFile(path, "utf8"));
  return record(parsed);
}

function record(value: unknown): DynamicRecord {
  assert.ok(isDynamicRecord(value), "expected a JSON object");
  return value;
}

function check(name: string, condition: unknown): void {
  assert.ok(condition, name);
  checks.push(name);
}

function oldSource(path: string): string {
  return pathToFileURL(join(oldRoot, path)).href;
}

const archivePaths = [
  "src/main/app-behavior-service.ts",
  "src/main/preference-file.ts",
  "src/main/update-preference-store.ts",
  "src/main/agent-notification-level-store.ts",
  "src/main/email",
  "src/backend/atomic-json-file.ts",
  "src/backend/file-errors.ts",
];

try {
  await mkdir(oldRoot, { recursive: true });
  const archive = execFileSync("git", ["archive", "--format=tar", PINNED_V083, ...archivePaths], { cwd: REPO });
  execFileSync("tar", ["-xf", "-", "-C", oldRoot], { input: archive });
  await symlink(join(REPO, "node_modules"), join(oldRoot, "node_modules"), "dir");

  const oldAppModule = await import(oldSource("src/main/app-behavior-service.ts"));
  const oldUpdateModule = await import(oldSource("src/main/update-preference-store.ts"));
  const oldEmailModule = await import(oldSource("src/main/email/email-preferences.ts"));
  const oldTemplateModule = await import(oldSource("src/main/email/email-template-store.ts"));
  const oldLevelsModule = await import(oldSource("src/main/agent-notification-level-store.ts"));

  const behaviorOptions = {
    loginItem: null,
    offersBackground: true,
    menuBar: false,
    offersKeepAwake: true,
    offersQuitGuard: true,
  } as const;
  const beforeGpuDir = join(root, "before-gpu");
  const beforeGpuPath = join(beforeGpuDir, APP_BEHAVIOR_PREFERENCE_FILE);
  await putJson(beforeGpuPath, {
    version: 1,
    keepAwake: false,
    keepAwakeOnBattery: false,
    quitGuard: "never",
    useGpu: false,
  });
  const oldApp = new oldAppModule.AppBehaviorService({ path: beforeGpuPath, ...behaviorOptions });
  await Effect.runPromise(oldApp.load());
  await Effect.runPromise(oldApp.set({ keepAwake: true }));
  check("pinned v0.83 Keep awake save reproduces inline GPU-off loss", !("useGpu" in (await json(beforeGpuPath))));

  const afterGpuDir = join(root, "after-gpu");
  const afterGpuPath = join(afterGpuDir, APP_BEHAVIOR_PREFERENCE_FILE);
  await putJson(afterGpuPath, {
    version: 1,
    keepAwake: false,
    keepAwakeOnBattery: false,
    quitGuard: "never",
    useGpu: false,
  });
  const modernApp = new AppBehaviorService({
    path: afterGpuPath,
    ...behaviorOptions,
    offersGpuChoice: true,
    useGpuAtStart: () => false,
  });
  await Effect.runPromise(modernApp.load());
  await Effect.runPromise(modernApp.set({ keepAwake: true }));
  const oldAfterMigration = new oldAppModule.AppBehaviorService({ path: afterGpuPath, ...behaviorOptions });
  await Effect.runPromise(oldAfterMigration.load());
  await Effect.runPromise(oldAfterMigration.set({ keepAwake: false }));
  const persistedGpu = await json(join(afterGpuDir, APP_BEHAVIOR_GPU_PREFERENCE_FILE));
  const relaunchedApp = new AppBehaviorService({
    path: afterGpuPath,
    ...behaviorOptions,
    offersGpuChoice: true,
    useGpuAtStart: () => false,
  });
  await Effect.runPromise(relaunchedApp.load());
  const preference = await Effect.runPromise(relaunchedApp.get());
  check(
    "GPU-off sidecar survives actual v0.83 save and reload",
    persistedGpu.useGpu === false &&
      preference.useGpu === false &&
      !readGpuPreferenceAtStart(afterGpuDir, APP_BEHAVIOR_PREFERENCE_FILE),
  );
  await Effect.runPromise(relaunchedApp.set({ useGpu: true }));
  check(
    "explicit GPU re-enable updates the early startup reader",
    (await json(join(afterGpuDir, APP_BEHAVIOR_GPU_PREFERENCE_FILE))).useGpu === true &&
      readGpuPreferenceAtStart(afterGpuDir, APP_BEHAVIOR_PREFERENCE_FILE),
  );

  const beforeUpdatePath = join(root, "before-update", UPDATE_PREFERENCE_FILE);
  await putJson(beforeUpdatePath, {
    version: 1,
    autoDownload: true,
    allowRemoteUpdates: true,
    autoInstall: false,
    earlyAccess: true,
  });
  await Effect.runPromise(oldUpdateModule.writeUpdatePreference(beforeUpdatePath, { autoInstall: true }));
  check(
    "pinned v0.83 updater save reproduces inline early-access loss",
    !("earlyAccess" in (await json(beforeUpdatePath))),
  );

  const afterUpdatePath = join(root, "after-update", UPDATE_PREFERENCE_FILE);
  await putJson(afterUpdatePath, {
    version: 1,
    autoDownload: true,
    allowRemoteUpdates: true,
    autoInstall: false,
    earlyAccess: true,
  });
  await Effect.runPromise(writeUpdatePreference(afterUpdatePath, { autoInstall: true }));
  await Effect.runPromise(oldUpdateModule.writeUpdatePreference(afterUpdatePath, { autoDownload: false }));
  check(
    "early-access sidecar survives actual v0.83 updater save",
    (await Effect.runPromise(readUpdatePreference(afterUpdatePath))).earlyAccess === true,
  );

  const domainRule = { accountId: "account-a", domain: "example.com", folderPath: "Archive" };
  const emailFile = (domain: string) => ({
    version: 1,
    enabled: false,
    defaultAccountId: "account-a",
    tags: [],
    rules: [],
    domainRules: [{ ...domainRule, domain }],
    icons: [],
    order: { tags: [], folders: [] },
  });
  const beforeEmailPath = join(root, "before-email", "email-preferences.json");
  await putJson(beforeEmailPath, emailFile("example.com"));
  const oldBeforeEmail = new oldEmailModule.EmailPreferenceStore(beforeEmailPath);
  await Effect.runPromise(oldBeforeEmail.load());
  await Effect.runPromise(
    oldBeforeEmail.update((current: { enabled?: boolean; [key: string]: unknown }) => ({
      ...current,
      enabled: true,
    })),
  );
  check(
    "pinned v0.83 email save reproduces inline domain-rule and default-account loss",
    !("domainRules" in (await json(beforeEmailPath))) && !("defaultAccountId" in (await json(beforeEmailPath))),
  );

  const afterEmailPath = join(root, "after-email", "email-preferences.json");
  await putJson(afterEmailPath, emailFile("example.com"));
  const modernEmail = new EmailPreferenceStore(afterEmailPath);
  await Effect.runPromise(modernEmail.load());
  const oldAfterEmail = new oldEmailModule.EmailPreferenceStore(afterEmailPath);
  await Effect.runPromise(oldAfterEmail.load());
  await Effect.runPromise(
    oldAfterEmail.update((current: { enabled?: boolean; [key: string]: unknown }) => ({
      ...current,
      enabled: true,
    })),
  );
  const reloadedEmail = new EmailPreferenceStore(afterEmailPath);
  await Effect.runPromise(reloadedEmail.load());
  check(
    "domain-rule and default-account sidecar survive actual v0.83 email save",
    reloadedEmail.get().domainRules.some((rule) => rule.domain === "example.com") &&
      reloadedEmail.get().defaultAccountId === "account-a",
  );

  const png = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(png, 0);
  png.writeUInt32BE(1, 16);
  png.writeUInt32BE(1, 20);
  const signatureId = "sig-card-a";
  const pictureId = "a".repeat(32);
  const cardDir = join(root, "card-picture-retention");
  const pictureDir = join(cardDir, "email-template-pictures");
  const logoPath = join(pictureDir, `${pictureId}.png`);
  await mkdir(pictureDir, { recursive: true });
  await writeFile(logoPath, png);
  const now = Date.now();
  await utimes(logoPath, (now - 3 * 24 * 60 * 60 * 1000) / 1000, (now - 3 * 24 * 60 * 60 * 1000) / 1000);
  await putJson(join(cardDir, "email-templates.json"), {
    version: 1,
    templates: [],
    signatures: [{ id: signatureId, name: "Ada", text: "Ada Lovelace", updatedAt: 1 }],
    defaults: [],
    keptPictures: [],
  });
  await putJson(join(cardDir, "email-signature-cards-v1.json"), {
    version: 1,
    cards: {
      [signatureId]: {
        color: "#7c5cbf",
        logo: { id: pictureId, width: 1, height: 1 },
        fullName: "Ada Lovelace",
        jobTitle: "Mathematician",
        lines: [],
        links: [],
      },
    },
    baseline: { [signatureId]: { name: "Ada", text: "Ada Lovelace" } },
    stale: [],
  });
  const modernTemplates = new EmailTemplateStore({ directory: cardDir });
  await Effect.runPromise(modernTemplates.load());
  const oldTemplates = new oldTemplateModule.EmailTemplateStore({ directory: cardDir });
  await Effect.runPromise(oldTemplates.load());
  await Effect.runPromise(oldTemplates.addPicture({ type: "image/png", data: png.toString("base64") }, now));
  await access(logoPath);
  const templateState = await json(join(cardDir, "email-templates.json"));
  const keptPictures = templateState.keptPictures;
  check(
    "signature-card logo is retained through actual v0.83 aged-picture cleanup",
    Array.isArray(keptPictures) && keptPictures.includes(pictureId),
  );

  const notificationDir = join(root, "notification-level-reconcile");
  const levelsPath = join(notificationDir, "openbot-agent-notification-levels-v1.json");
  const rulesPath = join(notificationDir, "openbot-notification-rules-v1.json");
  await mkdir(notificationDir, { recursive: true });
  const currentLevels = new AgentNotificationLevelStore(levelsPath);
  const currentRules = new NotificationRulesStore(rulesPath, currentLevels);
  await Effect.runPromise(currentRules.load());
  await Effect.runPromise(
    currentRules.setException("member", {
      ...notificationException("agent", "agent", "custom", ["reply", "workflow"]),
      devices: { computer: true, phone: false },
      mute: { until: 9_999_999_999_999 },
    }),
  );
  const oldLevels = new oldLevelsModule.AgentNotificationLevelStore(levelsPath);
  await Effect.runPromise(oldLevels.load());
  await Effect.runPromise(oldLevels.set("member", { agentId: "agent", level: "needs-me" }));
  const beforeRecovery = await json(rulesPath);
  const beforeMember = record(record(beforeRecovery.members).member);
  const beforeExceptions = Array.isArray(beforeMember.exceptions) ? beforeMember.exceptions : [];
  const beforeSavedException = record(beforeExceptions[0]);
  const writtenLevels = await json(levelsPath);
  const writtenMember = record(record(writtenLevels.members).member);
  const writtenAgents = record(writtenMember.agents);
  check(
    "pinned v0.83 level change reproduces rich-rule/legacy-level mismatch before reload",
    beforeSavedException.level === "custom" && writtenAgents.agent === "needs-me",
  );
  const reconciledRules = new NotificationRulesStore(rulesPath, new AgentNotificationLevelStore(levelsPath));
  await Effect.runPromise(reconciledRules.load());
  const reconciled = reconciledRules.savedRules("member")?.exceptions.find((entry) => entry.id === "agent");
  check(
    "rich rules reconcile an actual v0.83 level change while retaining finer settings",
    reconciled?.level === "needs-me" &&
      reconciled.kinds.join(",") === "reply,workflow" &&
      !reconciled.devices.phone &&
      reconciled.mute?.until === 9_999_999_999_999,
  );

  const pendingDir = join(root, "notification-pending-journal");
  const pendingLevelsPath = join(pendingDir, "openbot-agent-notification-levels-v1.json");
  const pendingRulesPath = join(pendingDir, "openbot-notification-rules-v1.json");
  const baselinePath = join(pendingDir, "openbot-notification-rules-legacy-baseline-v1.json");
  const journalPath = join(pendingDir, "openbot-notification-rules-transaction-v1.json");
  const defaults = { kinds: ["input", "reply"], phoneOnlyWhenAway: true, awayAfterSeconds: 30, updatedAt: 1 };
  const beforeException = {
    ...notificationException("agent", "agent", "custom", ["reply", "workflow"]),
    devices: { computer: true, phone: false },
    mute: { until: 9_999_999_999_999 },
  };
  const targetException = { ...beforeException, devices: { computer: false, phone: false } };
  const beforeRules = { version: 1, members: { member: { defaults, exceptions: [beforeException] } } };
  const targetRules = { version: 1, members: { member: { defaults, exceptions: [targetException] } } };
  const beforeLevels = { version: 2, members: { member: { server: null, agents: { agent: "all" } } } };
  const beforeBaseline = { version: 1, members: { member: { present: true, server: null, agents: { agent: "all" } } } };
  await mkdir(pendingDir, { recursive: true });
  await putJson(pendingRulesPath, targetRules);
  await putJson(pendingLevelsPath, beforeLevels);
  await putJson(baselinePath, beforeBaseline);
  await putJson(journalPath, {
    version: 2,
    targets: {
      rules: { before: { present: true, value: beforeRules }, value: targetRules },
      levels: { before: { present: true, value: beforeLevels }, value: beforeLevels },
      baseline: { before: { present: true, value: beforeBaseline }, value: beforeBaseline },
    },
  });
  const oldPendingLevels = new oldLevelsModule.AgentNotificationLevelStore(pendingLevelsPath);
  await Effect.runPromise(oldPendingLevels.load());
  await Effect.runPromise(oldPendingLevels.set("member", { agentId: "agent", level: "needs-me" }));
  const recoveredRules = new NotificationRulesStore(
    pendingRulesPath,
    new AgentNotificationLevelStore(pendingLevelsPath),
  );
  await Effect.runPromise(recoveredRules.load());
  const recovered = recoveredRules.savedRules("member")?.exceptions.find((entry) => entry.id === "agent");
  check(
    "pending multi-file journal recovers around an actual v0.83 level write",
    recovered?.level === "needs-me" &&
      recovered.kinds.join(",") === "reply,workflow" &&
      !recovered.devices.computer &&
      recovered.mute?.until === 9_999_999_999_999,
  );

  process.stdout.write(`PASS: ${checks.length} actual pinned-v0.83 rollback checks\n`);
} finally {
  await import("node:fs/promises").then(({ rm }) => rm(root, { recursive: true, force: true }));
}
