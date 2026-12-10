import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OUT = resolve(import.meta.dirname, "../.openbot-build/appimage-sandbox-e2e");
const root = await mkdtemp(join(tmpdir(), "openbot-appimage-sandbox-e2e-"));
const checks: { name: string; passed: boolean; detail?: string }[] = [];
const report: { passed: boolean; appImage?: string; checks: typeof checks; failure?: string } = {
  passed: false,
  checks,
};

async function check(name: string, action: () => void | Promise<void>): Promise<void> {
  try {
    await action();
    checks.push({ name, passed: true });
  } catch (error) {
    checks.push({ name, passed: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

function cleanEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "APPDIR",
    "APPIMAGE",
    "APPIMAGE_EXTRACT_AND_RUN",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "FAKE_APPARMOR",
    "FAKE_CLONE",
    "FAKE_MAX",
    "XDG_STATE_HOME",
  ]) {
    delete env[key];
  }
  env.HOME = join(root, "home");
  env.XDG_STATE_HOME = join(env.HOME, ".local/state");
  env.XDG_CONFIG_HOME = join(env.HOME, ".config");
  env.XDG_DATA_HOME = join(env.HOME, ".local/share");
  env.XDG_CACHE_HOME = join(root, "cache");
  env.XDG_RUNTIME_DIR = join(root, "runtime");
  env.TMPDIR = join(root, "tmp");
  env.PATH = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function extract(appImage: string, pattern: string): void {
  const result = spawnSync(appImage, ["--appimage-extract", pattern], {
    cwd: join(root, "extract"),
    env: cleanEnvironment(),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `AppImage extraction failed for ${pattern}: ${result.stderr}`);
}

async function profileCopies(directory: string): Promise<string[]> {
  if (!existsSync(directory)) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(directory, entry.name, "openbot.apparmor"))
    .filter((path) => existsSync(path));
}

async function writeFakeApp(fake: string, appRun: string, profile: string | null): Promise<void> {
  await mkdir(join(fake, "resources", "linux"), { recursive: true });
  await writeFile(join(fake, "AppRun"), appRun, { mode: 0o755 });
  if (profile !== null) {
    await writeFile(join(fake, "resources", "linux", "openbot.apparmor"), profile, { mode: 0o644 });
  }
  await writeFile(
    join(fake, "openbot"),
    `#!/bin/sh
printf '%s\\n' "$@" > '${join(fake, "args.txt")}'
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(fake, "cat"),
    `#!/bin/sh
case "$1" in
  /proc/sys/kernel/apparmor_restrict_unprivileged_userns) echo "\${FAKE_APPARMOR:-1}" ;;
  /proc/sys/kernel/unprivileged_userns_clone) echo "\${FAKE_CLONE:-1}" ;;
  /proc/sys/user/max_user_namespaces) echo "\${FAKE_MAX:-1}" ;;
  *) exec /bin/cat "$@" ;;
esac
`,
    { mode: 0o755 },
  );
}

const dist = resolve(import.meta.dirname, "../dist");
const appImages = (await readdir(dist).catch(() => [])).filter((name) => name.endsWith(".AppImage"));
assert.equal(appImages.length, 1, "Build one AppImage first with `bun run dist:linux`.");
const appImageName = appImages[0];
if (appImageName === undefined) throw new Error("No AppImage was built.");
const appImage = join(dist, appImageName);
report.appImage = appImageName;
for (const directory of [
  join(root, "extract"),
  join(root, "home", ".config"),
  join(root, "home", ".local/share"),
  join(root, "cache"),
  join(root, "runtime"),
  join(root, "tmp"),
]) {
  await mkdir(directory, { recursive: true });
}
await writeFile(join(root, "fake.AppImage"), "");

try {
  extract(appImage, "AppRun");
  extract(appImage, "resources/linux/openbot.apparmor");
  extract(appImage, "chrome-sandbox");
  extract(appImage, "*.desktop");
  const extracted = join(root, "extract", "squashfs-root");
  const appRunPath = join(extracted, "AppRun");
  const appRun = await readFile(appRunPath, "utf8");
  const profilePath = join(extracted, "resources", "linux", "openbot.apparmor");
  const profile = await readFile(profilePath, "utf8");
  const sourceHash = sha256(profilePath);
  const sandbox = await readFile(join(extracted, "chrome-sandbox"));
  assert.ok(sandbox.length > 0, "The AppImage contains chrome-sandbox.");
  const desktopEntry = await readFile(join(extracted, "openbot.desktop"), "utf8");

  await check("the packaged launcher never adds --no-sandbox automatically", () => {
    assert.doesNotMatch(appRun, /NO_SANDBOX=\(--no-sandbox\)/u);
    assert.match(appRun, /Automatic --no-sandbox is intentionally never added/u);
  });
  await check("the packaged desktop entry does not add --no-sandbox", () => {
    assert.match(desktopEntry, /^Exec=AppRun %U$/mu);
    assert.doesNotMatch(desktopEntry, /--no-sandbox/u);
  });
  await check("the launcher diagnoses every sandbox failure class", () => {
    assert.match(appRun, /util-linux/u);
    assert.match(appRun, /apparmor_restrict_unprivileged_userns/u);
    assert.match(appRun, /unprivileged_userns_clone/u);
    assert.match(appRun, /max_user_namespaces/u);
    assert.match(appRun, /kernel disables unprivileged user namespaces/u);
    assert.match(appRun, /This system or container blocks unprivileged user namespaces/u);
  });
  const appRunSyntax = spawnSync("bash", ["-n", appRunPath], {
    env: cleanEnvironment(),
    encoding: "utf8",
    timeout: 15_000,
  });
  await check("the packaged AppRun parses as bash", () => {
    assert.equal(appRunSyntax.error, undefined, String(appRunSyntax.error));
    assert.equal(appRunSyntax.status, 0, appRunSyntax.stderr);
  });
  await check("the launcher verifies and quotes profile installation paths", () => {
    assert.match(appRun, /mktemp -d/u);
    assert.match(appRun, /sha256sum -c -/u);
    assert.match(appRun, /printf '%q'/u);
    assert.match(appRun, /--appimage-extract resources\/linux\/openbot\.apparmor/u);
    assert.match(appRun, /Do not use --no-sandbox/u);
    assert.doesNotMatch(appRun, /XDG_CACHE_HOME/u);
  });
  await check("the packaged profile grants userns to the AppImage", () => {
    assert.match(profile, /userns,/u);
    assert.match(profile, /OpenBot\*\.AppImage/u);
  });
  const parser = spawnSync("apparmor_parser", ["--skip-kernel-load", "--debug", profilePath], {
    env: cleanEnvironment(),
    encoding: "utf8",
    timeout: 15_000,
  });
  await check("the packaged AppArmor profile parses with apparmor_parser", () => {
    assert.equal(parser.error, undefined, String(parser.error));
    assert.equal(parser.status, 0, parser.stderr || parser.stdout);
  });

  const fake = join(root, "fake");
  const argsFile = join(fake, "args.txt");
  await writeFakeApp(fake, appRun, profile);
  const fakeUnshare = async (mode: "deny" | "allow" | "stateful", marker = join(fake, "installed")): Promise<void> => {
    const script =
      mode === "allow"
        ? "#!/bin/sh\nexit 0\n"
        : mode === "deny"
          ? "#!/bin/sh\nexit 1\n"
          : `#!/bin/sh\n[ -f '${marker}' ]\n`;
    await writeFile(join(fake, "unshare"), script, { mode: 0o755 });
    await chmod(join(fake, "unshare"), 0o755);
    await rm(marker, { force: true });
  };
  const runFake = (args: string[], overrides: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> => {
    const env = cleanEnvironment({
      APPDIR: fake,
      APPIMAGE: join(root, "fake.AppImage"),
      PATH: `${fake}:/usr/local/bin:/usr/bin:/bin`,
      ...overrides,
    });
    return spawnSync(join(fake, "AppRun"), args, {
      cwd: fake,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
  };

  const sentinel = join(root, "sentinel");
  await writeFile(sentinel, "unchanged");
  const predictableCache = join(root, "cache", "openbot");
  await mkdir(predictableCache, { recursive: true });
  await rm(join(predictableCache, "openbot.apparmor"), { force: true });
  symlinkSync(sentinel, join(predictableCache, "openbot.apparmor"));

  const dialogMarker = join(root, "dialog-shown");
  await writeFile(
    join(fake, "zenity"),
    `#!/bin/sh
touch '${dialogMarker}'
exit 1
`,
    { mode: 0o755 },
  );

  await fakeUnshare("deny");
  await rm(argsFile, { force: true });
  const denied = runFake([], { FAKE_APPARMOR: "1", FAKE_CLONE: "1", FAKE_MAX: "1" });
  await check("a denied namespace cannot silently launch the app", () => {
    assert.equal(denied.signal, null, `The launcher was killed: ${denied.signal ?? "timeout"}`);
    assert.equal(denied.status, 1, denied.stdout || denied.stderr);
    assert.match(denied.stderr ?? "", /Ubuntu\/Debian AppArmor blocks unprivileged user namespaces/u);
    assert.match(denied.stderr ?? "", /sha256sum -c -/u);
    assert.match(denied.stderr ?? "", /sudo install -m 0644/u);
    assert.match(denied.stderr ?? "", /Do not use --no-sandbox/u);
    assert.equal(existsSync(argsFile), false, "The app executable must not run when the sandbox probe fails.");
  });
  await check("an unattended launch without a display shows no dialog", () => {
    assert.equal(existsSync(dialogMarker), false, "The launcher must not try to show a dialog without a display.");
  });
  await check("a failed launch records the instructions even when stderr is discarded", () => {
    const launchLog = join(root, "home", ".local/state/openbot/launch-error.log");
    assert.equal(existsSync(launchLog), true, "The launcher must persist the failure for the updater relaunch.");
    const log = readFileSync(launchLog, "utf8");
    assert.match(log, /Ubuntu\/Debian AppArmor blocks unprivileged user namespaces/u);
    assert.match(log, /sha256sum -c -/u);
  });
  await check("the profile copy is randomized, private, verified, and ignores the old cache symlink", async () => {
    const copies = await profileCopies(join(root, "tmp"));
    assert.equal(copies.length, 1, `Expected one profile copy, found ${copies.length}.`);
    const copy = copies[0];
    assert.ok(copy);
    assert.equal(sha256(copy), sourceHash);
    assert.equal(statSync(join(root, "tmp", copy.split("/").at(-2) ?? "")).mode & 0o777, 0o700);
    assert.equal(readFileSync(sentinel, "utf8"), "unchanged");
    assert.match(denied.stderr ?? "", new RegExp(copy.replaceAll("/", "\\/"), "u"));
  });

  const notifyBin = join(root, "notify-bin");
  const notifyMarker = join(root, "notified");
  const notifyRan = join(root, "notify-ran");
  await mkdir(notifyBin, { recursive: true });
  for (const tool of [
    "bash",
    "env",
    "cp",
    "mktemp",
    "sha256sum",
    "cut",
    "chmod",
    "rm",
    "mkdir",
    "dirname",
    "timeout",
    "touch",
  ]) {
    symlinkSync(`/usr/bin/${tool}`, join(notifyBin, tool));
  }
  symlinkSync(join(fake, "cat"), join(notifyBin, "cat"));
  await writeFile(join(notifyBin, "unshare"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(
    join(notifyBin, "notify-send"),
    `#!/bin/sh
: > '${notifyRan}'
touch '${notifyMarker}'
exit 0
`,
    { mode: 0o755 },
  );
  await rm(join(fake, "zenity"), { force: true });
  const notified = runFake([], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
    PATH: notifyBin,
  });
  await check("a desktop without zenity or kdialog gets a notification fallback", () => {
    assert.equal(notified.status, 1, notified.stderr);
    assert.equal(
      existsSync(notifyMarker),
      true,
      `notify-send ran: ${existsSync(notifyRan)}; stderr: ${notified.stderr}`,
    );
    assert.match(notified.stderr ?? "", /Ubuntu\/Debian AppArmor blocks unprivileged user namespaces/u);
  });

  await fakeUnshare("deny");
  const apostropheDir = join(root, "tmp'quote");
  await mkdir(apostropheDir, { recursive: true });
  const apostrophe = runFake([], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    TMPDIR: apostropheDir,
  });
  await check("apostrophes in the profile path are shell-quoted", () => {
    assert.equal(apostrophe.status, 1, apostrophe.stderr);
    assert.match(apostrophe.stderr ?? "", /\\'/u);
    assert.match(apostrophe.stderr ?? "", /sha256sum -c -/u);
  });

  await fakeUnshare("deny");
  const noCopy = runFake([], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    TMPDIR: join(root, "missing-tmp"),
  });
  await check("a failed profile copy extracts from the AppImage file, not the mount", () => {
    assert.equal(noCopy.status, 1, noCopy.stderr);
    assert.match(noCopy.stderr ?? "", /In an empty writable directory, run:/u);
    assert.match(noCopy.stderr ?? "", new RegExp(join(root, "fake.AppImage").replaceAll("/", "\\/"), "u"));
    assert.doesNotMatch(noCopy.stderr ?? "", /\$APPDIR\/resources/u);
  });

  await fakeUnshare("deny");
  const kernelDisabled = runFake([], { FAKE_APPARMOR: "0", FAKE_CLONE: "0", FAKE_MAX: "1" });
  await check("a kernel-disabled namespace gets a non-AppArmor diagnosis", () => {
    assert.equal(kernelDisabled.status, 1, kernelDisabled.stderr);
    assert.match(kernelDisabled.stderr ?? "", /kernel disables unprivileged user namespaces/u);
    assert.match(kernelDisabled.stderr ?? "", /AppArmor profile does not change this kernel setting/u);
    assert.doesNotMatch(kernelDisabled.stderr ?? "", /sha256sum -c -/u);
  });

  const missing = join(root, "missing-unshare");
  await writeFakeApp(missing, appRun, profile);
  const toolbin = join(root, "toolbin");
  await mkdir(toolbin, { recursive: true });
  for (const tool of [
    "bash",
    "env",
    "cat",
    "cp",
    "mktemp",
    "sha256sum",
    "cut",
    "chmod",
    "rm",
    "mkdir",
    "dirname",
    "readlink",
  ]) {
    symlinkSync(`/usr/bin/${tool}`, join(toolbin, tool));
  }
  const missingUnshare = spawnSync(join(missing, "AppRun"), [], {
    cwd: missing,
    env: cleanEnvironment({
      APPDIR: missing,
      APPIMAGE: join(root, "fake.AppImage"),
      PATH: toolbin,
    }),
    encoding: "utf8",
    timeout: 20_000,
  });
  await check("a missing unshare executable gets an accurate non-AppArmor diagnosis", () => {
    assert.equal(missingUnshare.status, 1, missingUnshare.stderr);
    assert.match(missingUnshare.stderr ?? "", /unshare command is missing/u);
    assert.match(missingUnshare.stderr ?? "", /util-linux/u);
    assert.doesNotMatch(missingUnshare.stderr ?? "", /sha256sum -c -/u);
  });

  await fakeUnshare("deny");
  const vanished = join(root, "vanished-mount");
  await writeFakeApp(vanished, appRun, null);
  const vanishedRun = spawnSync(join(vanished, "AppRun"), [], {
    cwd: vanished,
    env: cleanEnvironment({
      APPDIR: vanished,
      APPIMAGE: join(root, "fake.AppImage"),
      FAKE_APPARMOR: "1",
      FAKE_CLONE: "1",
      FAKE_MAX: "1",
      PATH: `${vanished}:/usr/local/bin:/usr/bin:/bin`,
    }),
    encoding: "utf8",
    timeout: 20_000,
  });
  await check("a vanished profile mount still points at the AppImage file", () => {
    assert.equal(vanishedRun.status, 1, vanishedRun.stderr);
    assert.match(vanishedRun.stderr ?? "", /In an empty writable directory, run:/u);
    assert.match(vanishedRun.stderr ?? "", /--appimage-extract resources\/linux\/openbot\.apparmor/u);
    assert.doesNotMatch(vanishedRun.stderr ?? "", /sha256sum -c -/u);
  });

  await fakeUnshare("deny");
  await rm(argsFile, { force: true });
  const extractedLaunch = runFake([], { APPIMAGE: undefined, FAKE_APPARMOR: "1", FAKE_CLONE: "1", FAKE_MAX: "1" });
  await check("an extracted launch without APPIMAGE uses the verified copy", () => {
    assert.equal(extractedLaunch.status, 1, extractedLaunch.stderr);
    assert.match(extractedLaunch.stderr ?? "", /sha256sum -c -/u);
    assert.match(extractedLaunch.stderr ?? "", /openbot\.apparmor/u);
    assert.equal(existsSync(argsFile), false);
  });

  const pkexecRan = join(fake, "pkexec-ran");
  await fakeUnshare("deny");
  await writeFile(join(fake, "zenity"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(join(fake, "pkexec"), `#!/bin/sh\ntouch '${pkexecRan}'\nexit 0\n`, { mode: 0o755 });
  await rm(pkexecRan, { force: true });
  await rm(argsFile, { force: true });
  const cancelled = runFake([], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
  });
  await check("cancelling the profile install falls back to printed instructions", () => {
    assert.equal(cancelled.status, 1, cancelled.stderr);
    assert.equal(existsSync(pkexecRan), false, "pkexec must not run without consent.");
    assert.equal(existsSync(argsFile), false);
    assert.match(cancelled.stderr ?? "", /sha256sum -c -/u);
  });

  await writeFile(
    join(fake, "zenity"),
    `#!/bin/sh
if [ "$1" = "--question" ]; then exit 0; fi
exit 1
`,
    { mode: 0o755 },
  );
  await writeFile(join(fake, "pkexec"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await rm(argsFile, { force: true });
  const failedInstall = runFake([], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
  });
  await check("a failed or declined administrator install still fails closed", () => {
    assert.equal(failedInstall.status, 1, failedInstall.stderr);
    assert.equal(existsSync(argsFile), false);
    assert.match(failedInstall.stderr ?? "", /sha256sum -c -/u);
  });

  await writeFile(join(fake, "pkexec"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await rm(argsFile, { force: true });
  const stillBlocked = runFake([], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
  });
  await check("an install that does not unblock namespaces explains the path mismatch", () => {
    assert.equal(stillBlocked.status, 1, stillBlocked.stderr);
    assert.equal(existsSync(argsFile), false);
    assert.match(
      stillBlocked.stderr ?? "",
      /The AppArmor profile was installed, but unprivileged user namespaces are still blocked\./u,
    );
    assert.match(stillBlocked.stderr ?? "", /Confirm this AppImage is in/u);
  });

  await fakeUnshare("stateful");
  await writeFile(
    join(fake, "zenity"),
    `#!/bin/sh
if [ "$1" = "--question" ]; then exit 0; fi
exit 1
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(fake, "pkexec"),
    `#!/bin/sh
source=$5
hash=$6
[ "$(sha256sum "$source" | cut -d' ' -f1)" = "$hash" ] || exit 1
touch '${join(fake, "installed")}'
exit 0
`,
    { mode: 0o755 },
  );
  await rm(argsFile, { force: true });
  const migrated = runFake(["--user-data-dir=/tmp/pkexec-migration"], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
  });
  await check("the one-time pkexec profile install can migrate an existing user", () => {
    assert.equal(migrated.status, 0, migrated.stderr);
    const args = readFileSync(argsFile, "utf8");
    assert.match(args, /--user-data-dir=\/tmp\/pkexec-migration/u);
    assert.doesNotMatch(args, /--no-sandbox/u);
  });
  await rm(join(fake, "zenity"), { force: true });
  await rm(join(fake, "pkexec"), { force: true });

  await fakeUnshare("allow");
  await rm(argsFile, { force: true });
  const allowed = runFake(["--user-data-dir=/tmp/appimage-sandbox-test"]);
  await check("an allowed namespace launches without --no-sandbox", () => {
    assert.equal(allowed.signal, null, `The launcher was killed: ${allowed.signal ?? "timeout"}`);
    assert.equal(allowed.status, 0, allowed.stderr);
    const args = readFileSync(argsFile, "utf8");
    assert.match(args, /--user-data-dir=\/tmp\/appimage-sandbox-test/u);
    assert.doesNotMatch(args, /--no-sandbox/u);
  });

  await fakeUnshare("deny");
  await rm(argsFile, { force: true });
  const manual = runFake(["--no-sandbox", "--user-data-dir=/tmp/manual"]);
  await check("an explicit manual --no-sandbox remains a pass-through escape", () => {
    assert.equal(manual.status, 0, manual.stderr);
    const args = readFileSync(argsFile, "utf8");
    assert.match(args, /--no-sandbox/u);
    assert.match(args, /--user-data-dir=\/tmp\/manual/u);
  });

  const deniedBin = join(root, "denied-bin");
  const packagedTmp = join(root, "packaged-tmp");
  await mkdir(deniedBin, { recursive: true });
  await mkdir(packagedTmp, { recursive: true });
  await writeFile(join(deniedBin, "unshare"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const packagedDenied = spawnSync(appImage, ["--appimage-extract-and-run"], {
    cwd: join(root, "extract"),
    env: cleanEnvironment({
      PATH: `${deniedBin}:/usr/local/bin:/usr/bin:/bin`,
      TMPDIR: packagedTmp,
    }),
    encoding: "utf8",
    timeout: 60_000,
  });
  await check("the packaged AppImage fails closed when the namespace probe is denied", async () => {
    assert.equal(packagedDenied.signal, null, `The AppImage was killed: ${packagedDenied.signal ?? "timeout"}`);
    assert.equal(packagedDenied.status, 1, packagedDenied.stderr || packagedDenied.stdout);
    assert.match(packagedDenied.stderr ?? "", /Ubuntu\/Debian AppArmor blocks unprivileged user namespaces/u);
    assert.match(packagedDenied.stderr ?? "", /sha256sum -c -/u);
    const copies = await profileCopies(packagedTmp);
    assert.equal(copies.length, 1, `Expected one packaged profile copy, found ${copies.length}.`);
    const copy = copies[0];
    assert.ok(copy);
    assert.equal(sha256(copy), sourceHash);
  });

  report.passed = checks.every((entry) => entry.passed);
} catch (error) {
  report.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  await rm(root, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await writeFile(join(OUT, "report.json"), JSON.stringify(report, null, 2));
}

if (!report.passed) {
  process.stderr.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `${JSON.stringify({ passed: true, checks: checks.length, report: join(OUT, "report.json") })}\n`,
  );
}
