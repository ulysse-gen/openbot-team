import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import solidPlugin from "@solidjs/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { z } from "zod";
import { lazyLanguageCatalogs } from "../packages/i18n/src/vite-plugin";

const OUT = resolve(import.meta.dirname, "../.openbot-build/composer-slash-commands-e2e");
const projectRoot = resolve(import.meta.dirname, "..");
const bundleDir = await mkdtemp(join(tmpdir(), "openbot-composer-slash-e2e-"));

await build({
  root: projectRoot,
  configFile: false,
  logLevel: "error",
  define: { __OPENBOT_PERF_PROBES__: JSON.stringify(false) },
  plugins: [solidPlugin({ performanceTracks: false }), tailwindcss({ optimize: false }), lazyLanguageCatalogs()],
  resolve: { dedupe: ["solid-js", "@solidjs/web"] },
  build: {
    outDir: bundleDir,
    emptyOutDir: true,
    minify: false,
    target: "es2022",
    rollupOptions: {
      input: resolve(import.meta.dirname, "composer-slash-commands-e2e-renderer.ts"),
      output: { format: "es", entryFileNames: "driver.mjs" },
    },
  },
});

const mainBuilt = await Bun.build({
  entrypoints: [resolve(import.meta.dirname, "composer-slash-commands-e2e-main.ts")],
  target: "node",
  format: "esm",
  external: ["electron"],
  outdir: bundleDir,
});
assert.ok(mainBuilt.success, `Unable to build the Electron driver: ${mainBuilt.logs.map(String).join("\n")}`);
const mainPath = join(bundleDir, "composer-slash-commands-e2e-main.js");

const reportPath = join(bundleDir, "report.json");
const electron = join(projectRoot, "node_modules", ".bin", "electron");
const electronFlags = process.platform === "linux" ? ["--no-sandbox"] : [];
const ran = Bun.spawn([electron, ...electronFlags, mainPath, bundleDir, reportPath], {
  stdout: "pipe",
  stderr: "pipe",
});
const killTimer = setTimeout(() => ran.kill(), 90_000);
const [stdout, stderr, exitCode] = await Promise.all([
  new Response(ran.stdout).text(),
  new Response(ran.stderr).text(),
  ran.exited,
]);
clearTimeout(killTimer);
const reportText = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
await rm(bundleDir, { recursive: true, force: true });

if (exitCode !== 0 || reportText.length === 0) {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(1);
}

if (ran.exitCode !== 0 || reportText.length === 0) {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(1);
}

const caseSchema = z.object({
  name: z.string(),
  passed: z.boolean(),
  failures: z.array(z.string()),
  submitted: z.boolean().optional(),
  deliveredTexts: z.array(z.string()),
  commandRuns: z.number(),
  composerErrors: z.array(z.string()),
  draftCleared: z.boolean(),
});

const reportSchema = z.object({
  picker: z.record(z.string(), z.boolean()),
  paths: z.record(z.string(), z.boolean()),
  fallbackMessage: z.string(),
  production: z.object({
    desktopCommands: z.string(),
    mobileCommands: z.string(),
    unavailableFeedbackAttempts: z.number(),
    allowedMobileDispatches: z.string(),
    passed: z.boolean(),
  }),
  compactGuard: z.object({
    duplicateBlocked: z.boolean(),
    releasedOnSuccess: z.boolean(),
    releasedOnFailure: z.boolean(),
    passed: z.boolean(),
  }),
  lifecycle: z.object({
    originBlocked: z.boolean(),
    typedAgainDispatches: z.boolean(),
    passed: z.boolean(),
  }),
  originResolution: z.object({
    checks: z.record(z.string(), z.boolean()),
    passed: z.boolean(),
  }),
  autoConfirm: z.object({
    defaultOffUsesDialogs: z.boolean(),
    onRunsDirectly: z.boolean(),
    roundTripRestoresConfirmation: z.boolean(),
    busyGateHolds: z.boolean(),
    offTargetBlocked: z.boolean(),
    failureStaysLocalAndRecoverable: z.boolean(),
    duplicateAutoBlocked: z.boolean(),
    duplicateAutoReleased: z.boolean(),
    mobileOnRunsDirectly: z.boolean(),
    mobileOffConfirms: z.boolean(),
    mobileGatesHold: z.boolean(),
    passed: z.boolean(),
  }),
  preferenceDurability: z.object({
    desktopDefaultOff: z.boolean(),
    desktopInvalidReadDefaultsOff: z.boolean(),
    desktopFailedOptInStaysOff: z.boolean(),
    desktopFailedDisableShowsSafeWarning: z.boolean(),
    desktopRetryClearsWarningAndReloads: z.boolean(),
    newerDesktopChoiceSupersedesRetry: z.boolean(),
    mobileDefaultOff: z.boolean(),
    mobileFailedOptInStaysOff: z.boolean(),
    mobileFailedDisableShowsSafeWarning: z.boolean(),
    mobileRetryClearsWarningAndReloads: z.boolean(),
    newerMobileChoiceSupersedesRetry: z.boolean(),
    mobileOnThenOffLastChoiceWins: z.boolean(),
    mobileOffThenOnLastChoiceWins: z.boolean(),
    mobileDelayedDisableNoticeSurvivesNavigation: z.boolean(),
    mobileStaleFailureNoticeHidesAfterNewChoice: z.boolean(),
    mobileStaleNoticeRetryCannotOverrideNewChoice: z.boolean(),
    desktopSingletonOptInPersists: z.boolean(),
    desktopSingletonFailedDisableEffectiveOff: z.boolean(),
    desktopSingletonRetryKeepsWarningWhileFailing: z.boolean(),
    desktopSingletonRetryClearsWarning: z.boolean(),
    desktopSingletonNewerChoiceIgnoresStaleRetry: z.boolean(),
    desktopSingletonFailedOptInStaysOff: z.boolean(),
    passed: z.boolean(),
  }),
  cases: z.array(caseSchema),
  passed: z.boolean(),
});

const report = reportSchema.parse(JSON.parse(reportText));
assert.ok(report.fallbackMessage.length > 0, "The i18n fallback message must not be empty.");
assert.ok(report.passed, `Composer slash-command cases failed: ${reportText}`);

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "report.json"), `${reportText}\n`);
process.stdout.write(`${reportText}\n`);
