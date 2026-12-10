import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OUT = resolve(import.meta.dirname, "../.openbot-build/appimage-sandbox-e2e");
const root = await mkdtemp(join(tmpdir(), "openbot-appimage-sandbox-e2e-"));
const XDG_HOME = join(root, "home");
const TEST_HOME = (process.env.HOME ?? "").replace(/\/$/u, "");
assert.match(
  TEST_HOME,
  /^\/home\/[^/]+$/u,
  "The packaged checks need a home directory directly under /home for the shipped profile.",
);
const supportedDir = join(TEST_HOME, "Applications");
const createdSupportedDir = !existsSync(supportedDir);
const testStamp = `${process.pid}-${Date.now()}`;
const supportedImage = join(supportedDir, `OpenBot-e2e-${testStamp}.AppImage`);
const supportedPackaged = join(supportedDir, `OpenBot-e2e-${testStamp}-packaged.AppImage`);
if (createdSupportedDir) await mkdir(supportedDir, { recursive: true });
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
    "OPENBOT_SANDBOX_RETRY",
    "XDG_STATE_HOME",
  ]) {
    delete env[key];
  }
  env.HOME = TEST_HOME;
  env.XDG_STATE_HOME = join(XDG_HOME, ".local/state");
  env.XDG_CONFIG_HOME = join(XDG_HOME, ".config");
  env.XDG_DATA_HOME = join(XDG_HOME, ".local/share");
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
await writeFile(
  supportedImage,
  `#!/bin/sh
printf '%s\\n' "$@" > '${join(root, "appimage-args.txt")}'
printf '%s\\n' "\${OPENBOT_SANDBOX_RETRY:-}" > '${join(root, "appimage-retry.txt")}'
`,
  { mode: 0o755 },
);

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
    assert.match(appRun, /printf '%q'/u);
    assert.match(appRun, /--appimage-extract resources\/linux\/openbot\.apparmor/u);
    assert.match(appRun, /Do not use --no-sandbox/u);
    assert.doesNotMatch(appRun, /XDG_CACHE_HOME/u);
  });
  await check("the privileged install stages root-owned bytes and verifies the installed file", () => {
    assert.match(appRun, /PROFILE_INSTALL_SCRIPT='/u);
    assert.match(appRun, /stage=\$\(mktemp \/tmp\/openbot-apparmor\.XXXXXX\)/u);
    assert.match(appRun, /new=\$\(mktemp \/etc\/apparmor\.d\/\.openbot\.XXXXXX\)/u);
    assert.match(appRun, /install -m 0600 "\$1" "\$stage"/u);
    assert.match(appRun, /sha256sum "\$stage"/u);
    assert.match(appRun, /sha256sum \/etc\/apparmor\.d\/openbot/u);
    assert.match(appRun, /mv -f "\$new" \/etc\/apparmor\.d\/openbot/u);
  });
  await check("pkexec and printed sudo recovery share the privileged install script", () => {
    assert.match(appRun, /pkexec \/bin\/sh -c "\$PROFILE_INSTALL_SCRIPT"/u);
    assert.match(appRun, /\[ -n "\$PROFILE_COPY" \] && \[ -r "\$PROFILE_COPY" \]/u);
    assert.match(appRun, /pkexec \/bin\/sh -c "\$PROFILE_INSTALL_SCRIPT" sh "\$PROFILE_COPY" "\$PROFILE_HASH"/u);
    assert.doesNotMatch(appRun, /pkexec .*"\$PROFILE_SOURCE"/u);
    assert.match(appRun, /sudo \/bin\/sh -c '\$PROFILE_INSTALL_SCRIPT'/u);
    assert.doesNotMatch(appRun, /sudo install -m 0644/u);
  });
  await check("unsupported locations are told to move, not edit the verified profile", () => {
    assert.match(appRun, /PROFILE_LOCATION_OK=1/u);
    assert.match(appRun, /Move it to \$PROFILE_LOCATIONS/u);
    assert.match(appRun, /edited bytes are rejected/u);
    assert.doesNotMatch(appRun, /edit the profile's attachment path/u);
  });
  const functionStart = appRun.indexOf("profile_path_supported()");
  const functionEnd = appRun.indexOf("\n}\n", functionStart);
  assert.ok(functionStart >= 0 && functionEnd > functionStart, "The path matcher function must be present.");
  const functionText = appRun.slice(functionStart, functionEnd + 3);
  const pathCases = [
    { path: "/srv/alice/Applications/OpenBot-test.AppImage", expected: false },
    { path: "/home/alice/Downloads/OpenBot-subdir/payload.AppImage", expected: false },
    { path: "/home/alice/Downloads/OpenBot-test.AppImage", expected: true },
    { path: "/home/alice/Applications/OpenBot.AppImage", expected: true },
    { path: "/home/bob/Applications/OpenBot-test.AppImage", expected: true },
    { path: "/home/alice/.local/bin/OpenBot-test.AppImage", expected: true },
    { path: "/opt/OpenBot/OpenBot-test.AppImage", expected: true },
    { path: "/home/alice/Applications/nested/OpenBot-test.AppImage", expected: false },
    { path: "/home/alice/sub/Applications/OpenBot-test.AppImage", expected: false },
    { path: "/home/alice/sub/.local/bin/OpenBot-test.AppImage", expected: false },
    { path: "/home/alice/.local/bin/nested/OpenBot-test.AppImage", expected: false },
    { path: "/home//Applications/OpenBot-test.AppImage", expected: false },
    { path: "/home/alice/Applications/NotOpenBot.AppImage", expected: false },
    { path: "/home/alice/Applications/OpenBot-test.AppImage.bak", expected: false },
  ];
  const pathProbe = spawnSync(
    "bash",
    [
      "-c",
      `${functionText}
PROFILE_HOME_OK=1
while [ "$#" -gt 0 ]; do
  if profile_path_supported "$1"; then printf 'yes %s\\n' "$1"; else printf 'no %s\\n' "$1"; fi
  shift
done`,
      "sh",
      ...pathCases.map((entry) => entry.path),
    ],
    { env: cleanEnvironment({ HOME: "/home/alice" }), encoding: "utf8", timeout: 15_000 },
  );
  const nonstandardHomeProbe = spawnSync(
    "bash",
    [
      "-c",
      `${functionText}
PROFILE_HOME_OK=0
while [ "$#" -gt 0 ]; do
  if profile_path_supported "$1"; then printf 'yes %s\\n' "$1"; else printf 'no %s\\n' "$1"; fi
  shift
done`,
      "sh",
      "/srv/alice/Applications/OpenBot-test.AppImage",
      "/opt/OpenBot/OpenBot-test.AppImage",
    ],
    { env: cleanEnvironment({ HOME: "/srv/alice" }), encoding: "utf8", timeout: 15_000 },
  );
  await check("path detection matches the AppArmor attachment exactly", () => {
    assert.equal(pathProbe.error, undefined, String(pathProbe.error));
    assert.equal(pathProbe.status, 0, pathProbe.stderr);
    const actual = (pathProbe.stdout ?? "")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const verdict = line.startsWith("yes ");
        return { path: line.replace(/^(?:yes|no) /u, ""), expected: verdict };
      });
    assert.deepEqual(actual, pathCases);
    assert.equal(nonstandardHomeProbe.status, 0, nonstandardHomeProbe.stderr);
    assert.equal(
      (nonstandardHomeProbe.stdout ?? "").trim(),
      "no /srv/alice/Applications/OpenBot-test.AppImage\nyes /opt/OpenBot/OpenBot-test.AppImage",
    );
  });
  await check("the launcher re-executes the AppImage after installing the profile", () => {
    assert.match(appRun, /OPENBOT_SANDBOX_RETRY=1/u);
    assert.match(appRun, /exec "\$APPIMAGE"/u);
    assert.match(appRun, /--appimage-extract-and-run/u);
    assert.match(appRun, /did not apply it after a restart/u);
  });
  await check("the launch log is created once with O_EXCL instead of being reopened", () => {
    assert.match(appRun, /ERROR_LOG="\$ERROR_DIR\/launch-error\.\$\$\./u);
    assert.match(appRun, /set -C ; printf/u);
    assert.doesNotMatch(appRun, /mktemp "\$ERROR_DIR/u);
    assert.doesNotMatch(appRun, /launch-error\.log/u);
  });
  await check("the GUI failure path is plain, selectable, and falls back to notifications", () => {
    assert.match(
      appRun,
      /zenity --text-info --title="OpenBot cannot start" --filename="\$ERROR_LOG" --ok-label="Close"/u,
    );
    assert.match(appRun, /zenity --error --no-markup --title="OpenBot cannot start"/u);
    assert.match(appRun, /SHOWN=0/u);
    assert.match(appRun, /\[ "\$SHOWN" -eq 0 \] && command -v notify-send/u);
    assert.match(appRun, /Log file: %s/u);
    assert.doesNotMatch(appRun, /zenity --error --text=/u);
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
  const fakePath = join(root, "fake-path");
  await mkdir(fakePath, { recursive: true });
  await writeFile(join(fakePath, "notify-send"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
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
      APPIMAGE: supportedImage,
      PATH: `${fakePath}:/usr/local/bin:/usr/bin:/bin`,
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
  const stateDir = join(root, "home", ".local/state/openbot");
  const logSentinel = join(root, "log-sentinel");
  await mkdir(stateDir, { recursive: true });
  await writeFile(logSentinel, "unchanged");
  symlinkSync(logSentinel, join(stateDir, "launch-error.log"));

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
    assert.match(denied.stderr ?? "", /sudo \/bin\/sh -c/u);
    assert.match(denied.stderr ?? "", /sha256sum "\$stage"/u);
    assert.match(denied.stderr ?? "", /Do not use --no-sandbox/u);
    assert.equal(existsSync(argsFile), false, "The app executable must not run when the sandbox probe fails.");
  });
  await check("an unattended launch without a display shows no dialog", () => {
    assert.equal(existsSync(dialogMarker), false, "The launcher must not try to show a dialog without a display.");
  });
  await check("a failed launch records the instructions even when stderr is discarded", async () => {
    const logs = (await readdir(stateDir)).filter((name) => name.startsWith("launch-error."));
    assert.ok(logs.length > 0, "The launcher must persist the failure for the updater relaunch.");
    const texts = await Promise.all(logs.map((name) => readFile(stateDir + "/" + name, "utf8")));
    const log = texts.find((text) => /Ubuntu\/Debian AppArmor blocks unprivileged user namespaces/u.test(text));
    assert.ok(log, "The launch log must contain the diagnosis.");
    assert.match(log, /sudo \/bin\/sh -c/u);
  });
  await check("the launch log does not follow a pre-existing symlink", () => {
    assert.equal(readFileSync(logSentinel, "utf8"), "unchanged");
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

  const manualCommand = (denied.stderr ?? "").match(/sudo \/bin\/sh -c '([\s\S]*?)' sh (\S+) '([0-9a-f]{64})'/u);
  await check("the printed sudo recovery stages and verifies the installed bytes", async () => {
    assert.ok(manualCommand, "The failure output must contain one privileged recovery command.");
    const script = manualCommand[1];
    const source = manualCommand[2];
    const hash = manualCommand[3];
    assert.ok(script && source && hash);
    assert.equal(sha256(source), hash);

    const manualRoot = join(root, "manual-root");
    const manualApparmorDir = join(manualRoot, "etc", "apparmor.d");
    const manualTmp = join(manualRoot, "tmp");
    const manualReload = join(manualRoot, "reloaded");
    const manualSentinel = join(root, "manual-sentinel");
    await mkdir(manualApparmorDir, { recursive: true });
    await mkdir(manualTmp, { recursive: true });
    await writeFile(manualSentinel, "unchanged");
    symlinkSync(manualSentinel, join(manualApparmorDir, "openbot"));
    await writeFile(join(manualRoot, "systemctl"), `#!/bin/sh\ntouch '${manualReload}'\n`, { mode: 0o755 });
    const rewritten = script
      .replaceAll("/etc/apparmor.d", manualApparmorDir)
      .replaceAll("/tmp/openbot-apparmor", join(manualTmp, "openbot-apparmor"))
      .replaceAll("/usr/bin/systemctl", join(manualRoot, "systemctl"));
    const result = spawnSync("bash", ["-c", rewritten, "sh", source, hash], {
      env: cleanEnvironment(),
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const installed = join(manualApparmorDir, "openbot");
    assert.equal(lstatSync(installed).isFile(), true, "The install must replace the symlink, not write through it.");
    assert.equal(sha256(installed), sourceHash);
    assert.equal(statSync(installed).mode & 0o777, 0o644);
    assert.equal(readFileSync(manualSentinel, "utf8"), "unchanged");
    assert.equal(existsSync(manualReload), true, "The script must reload AppArmor.");
    assert.deepEqual(
      (await readdir(manualTmp)).filter((name) => name.startsWith("openbot-apparmor.")),
      [],
    );
    assert.deepEqual(
      (await readdir(manualApparmorDir)).filter((name) => name.startsWith(".openbot.")),
      [],
    );
  });

  await fakeUnshare("deny");
  const outsideDir = join(root, "outside");
  const outsideImage = join(outsideDir, "OpenBot-test.AppImage");
  const outsidePkexec = join(fake, "outside-pkexec");
  await mkdir(outsideDir, { recursive: true });
  await writeFile(outsideImage, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(fake, "pkexec"), `#!/bin/sh\ntouch '${outsidePkexec}'\nexit 0\n`, { mode: 0o755 });
  await rm(outsidePkexec, { force: true });
  const outside = runFake([], {
    APPIMAGE: outsideImage,
    DISPLAY: ":test",
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
  });
  await check("an AppImage outside the profile paths is moved, never edited", () => {
    assert.equal(outside.status, 1, outside.stderr);
    assert.match(outside.stderr ?? "", /path is not covered by the bundled AppArmor profile/u);
    assert.match(outside.stderr ?? "", /Move it to .+/u);
    assert.match(outside.stderr ?? "", /edited bytes are rejected/u);
    assert.doesNotMatch(outside.stderr ?? "", /sudo \/bin\/sh -c/u);
    assert.equal(existsSync(outsidePkexec), false, "An unsupported path must not prompt for root.");
  });
  await rm(join(fake, "pkexec"), { force: true });

  assert.ok(manualCommand, "The manual recovery command must be available for the tamper test.");
  const tamperRoot = join(root, "tamper-root");
  const tamperApparmorDir = join(tamperRoot, "etc", "apparmor.d");
  const tamperTmp = join(tamperRoot, "tmp");
  const tamperReload = join(tamperRoot, "reloaded");
  const tamperSentinel = join(root, "tamper-sentinel");
  await mkdir(tamperApparmorDir, { recursive: true });
  await mkdir(tamperTmp, { recursive: true });
  await writeFile(tamperSentinel, "unchanged");
  symlinkSync(tamperSentinel, join(tamperApparmorDir, "openbot"));
  await writeFile(join(tamperRoot, "systemctl"), `#!/bin/sh\ntouch '${tamperReload}'\n`, { mode: 0o755 });
  const tamperSourcePath = manualCommand[2];
  const tamperHash = manualCommand[3];
  const tamperBaseScript = manualCommand[1];
  assert.ok(tamperSourcePath && tamperHash && tamperBaseScript);
  const tamperedSource = join(root, "tampered.apparmor");
  await writeFile(tamperedSource, `${await readFile(tamperSourcePath, "utf8")}\n# edited\n`);
  const tamperScript = tamperBaseScript
    .replaceAll("/etc/apparmor.d", tamperApparmorDir)
    .replaceAll("/tmp/openbot-apparmor", join(tamperTmp, "openbot-apparmor"))
    .replaceAll("/usr/bin/systemctl", join(tamperRoot, "systemctl"));
  const tampered = spawnSync("bash", ["-c", tamperScript, "sh", tamperedSource, tamperHash], {
    env: cleanEnvironment(),
    encoding: "utf8",
    timeout: 20_000,
  });
  await check("edited profile bytes are rejected before root installs them", async () => {
    assert.notEqual(tampered.status, 0, tampered.stderr);
    assert.match(tampered.stderr ?? "", /bundled profile changed before installation|staged profile does not match/u);
    assert.equal(lstatSync(join(tamperApparmorDir, "openbot")).isSymbolicLink(), true);
    assert.equal(readFileSync(tamperSentinel, "utf8"), "unchanged");
    assert.equal(existsSync(tamperReload), false);
    assert.deepEqual(
      (await readdir(tamperTmp)).filter((name) => name.startsWith("openbot-apparmor.")),
      [],
    );
    assert.deepEqual(
      (await readdir(tamperApparmorDir)).filter((name) => name.startsWith(".openbot.")),
      [],
    );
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

  const dialogBin = join(root, "dialog-bin");
  const dialogArgs = join(root, "zenity-args.txt");
  const dialogNotifyArgs = join(root, "dialog-notify-args.txt");
  const dialogNotifyMarker = join(root, "dialog-notified");
  await mkdir(dialogBin, { recursive: true });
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
    "readlink",
  ]) {
    symlinkSync(`/usr/bin/${tool}`, join(dialogBin, tool));
  }
  symlinkSync(join(fake, "cat"), join(dialogBin, "cat"));
  await writeFile(join(dialogBin, "unshare"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(
    join(dialogBin, "zenity"),
    `#!/bin/sh
printf '%s\\n' "$*" > '${dialogArgs}'
exit "\${ZENITY_EXIT:-0}"
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(dialogBin, "notify-send"),
    `#!/bin/sh
printf '%s\\n' "$*" > '${dialogNotifyArgs}'
touch '${dialogNotifyMarker}'
exit 0
`,
    { mode: 0o755 },
  );

  await fakeUnshare("deny");
  await rm(dialogNotifyMarker, { force: true });
  const dialogShown = runFake([], {
    PATH: dialogBin,
    DISPLAY: ":test",
    ZENITY_EXIT: "0",
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
  });
  await check("the GUI failure dialog is a plain-text selectable log", async () => {
    assert.equal(dialogShown.status, 1, dialogShown.stderr);
    const args = await readFile(dialogArgs, "utf8");
    assert.match(args, /--text-info/u);
    assert.match(args, /--title=OpenBot cannot start/u);
    const logPath = args.match(/--filename=(\S+)/u)?.[1];
    assert.ok(logPath, args);
    const text = await readFile(logPath, "utf8");
    assert.match(text, />&2/u);
    assert.match(text, /sudo \/bin\/sh -c/u);
    assert.match(text, /Log file: /u);
    assert.equal(existsSync(dialogNotifyMarker), false);
  });

  await fakeUnshare("deny");
  await rm(dialogNotifyMarker, { force: true });
  const dialogFailed = runFake([], {
    PATH: dialogBin,
    DISPLAY: ":test",
    ZENITY_EXIT: "1",
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
  });
  await check("a failed Zenity dialog invokes the notification fallback", async () => {
    assert.equal(dialogFailed.status, 1, dialogFailed.stderr);
    assert.equal(existsSync(dialogNotifyMarker), true);
    const args = await readFile(dialogNotifyArgs, "utf8");
    assert.match(args, /OpenBot cannot start/u);
    assert.match(args, /Details: .*launch-error/u);
  });

  const badState = join(root, "bad-state");
  await writeFile(badState, "not a directory");
  await fakeUnshare("deny");
  await rm(dialogNotifyMarker, { force: true });
  const plainFallback = runFake([], {
    PATH: dialogBin,
    DISPLAY: ":test",
    XDG_STATE_HOME: badState,
    ZENITY_EXIT: "0",
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
  });
  await check("without a log file Zenity gets --no-markup plain text", async () => {
    assert.equal(plainFallback.status, 1, plainFallback.stderr);
    const args = await readFile(dialogArgs, "utf8");
    assert.match(args, /--error/u);
    assert.match(args, /--no-markup/u);
    assert.doesNotMatch(args, /--text-info/u);
    assert.equal(existsSync(dialogNotifyMarker), false);
  });
  await writeFile(join(fake, "zenity"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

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
    assert.match(apostrophe.stderr ?? "", /sudo \/bin\/sh -c/u);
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
    assert.match(noCopy.stderr ?? "", new RegExp(supportedImage.replaceAll("/", "\\/"), "u"));
    assert.doesNotMatch(noCopy.stderr ?? "", /\$APPDIR\/resources/u);
  });

  await fakeUnshare("deny");
  const kernelDisabled = runFake([], { FAKE_APPARMOR: "0", FAKE_CLONE: "0", FAKE_MAX: "1" });
  await check("a kernel-disabled namespace gets a non-AppArmor diagnosis", () => {
    assert.equal(kernelDisabled.status, 1, kernelDisabled.stderr);
    assert.match(kernelDisabled.stderr ?? "", /kernel disables unprivileged user namespaces/u);
    assert.match(kernelDisabled.stderr ?? "", /AppArmor profile does not change this kernel setting/u);
    assert.doesNotMatch(kernelDisabled.stderr ?? "", /sudo \/bin\/sh -c/u);
  });

  await fakeUnshare("deny");
  const kernelWithApparmor = runFake([], { FAKE_APPARMOR: "1", FAKE_CLONE: "0", FAKE_MAX: "1" });
  await check("a kernel-disabled namespace wins over an AppArmor restriction", () => {
    assert.equal(kernelWithApparmor.status, 1, kernelWithApparmor.stderr);
    assert.match(kernelWithApparmor.stderr ?? "", /kernel disables unprivileged user namespaces/u);
    assert.doesNotMatch(kernelWithApparmor.stderr ?? "", /sudo \/bin\/sh -c/u);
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
      APPIMAGE: supportedImage,
      PATH: toolbin,
    }),
    encoding: "utf8",
    timeout: 20_000,
  });
  await check("a missing unshare executable gets an accurate non-AppArmor diagnosis", () => {
    assert.equal(missingUnshare.status, 1, missingUnshare.stderr);
    assert.match(missingUnshare.stderr ?? "", /unshare command is missing/u);
    assert.match(missingUnshare.stderr ?? "", /util-linux/u);
    assert.doesNotMatch(missingUnshare.stderr ?? "", /sudo \/bin\/sh -c/u);
  });

  await fakeUnshare("deny");
  const vanished = join(root, "vanished-mount");
  await writeFakeApp(vanished, appRun, null);
  const vanishedRun = spawnSync(join(vanished, "AppRun"), [], {
    cwd: vanished,
    env: cleanEnvironment({
      APPDIR: vanished,
      APPIMAGE: supportedImage,
      FAKE_APPARMOR: "1",
      FAKE_CLONE: "1",
      FAKE_MAX: "1",
      PATH: `${vanished}:/usr/local/bin:/usr/bin:/bin`,
    }),
    encoding: "utf8",
    timeout: 20_000,
  });
  await check("a vanished profile mount asks for a relaunch instead of an unverified install", () => {
    assert.equal(vanishedRun.status, 1, vanishedRun.stderr);
    assert.match(vanishedRun.stderr ?? "", /mount is gone and its profile could not be verified/u);
    assert.match(vanishedRun.stderr ?? "", /Relaunch/u);
    assert.match(vanishedRun.stderr ?? "", /OpenBot-e2e-[^/]+\.AppImage/u);
    assert.doesNotMatch(vanishedRun.stderr ?? "", /--appimage-extract/u);
    assert.doesNotMatch(vanishedRun.stderr ?? "", /sudo \/bin\/sh -c/u);
  });

  await fakeUnshare("deny");
  await rm(argsFile, { force: true });
  const extractedLaunch = runFake([], { APPIMAGE: undefined, FAKE_APPARMOR: "1", FAKE_CLONE: "1", FAKE_MAX: "1" });
  await check("an extracted launch without APPIMAGE is directed to a supported AppImage", () => {
    assert.equal(extractedLaunch.status, 1, extractedLaunch.stderr);
    assert.match(extractedLaunch.stderr ?? "", /path is not covered by the bundled AppArmor profile/u);
    assert.match(extractedLaunch.stderr ?? "", /Move it to .+/u);
    assert.match(extractedLaunch.stderr ?? "", /edited bytes are rejected/u);
    assert.doesNotMatch(extractedLaunch.stderr ?? "", /sudo \/bin\/sh -c/u);
    assert.equal(existsSync(argsFile), false);
  });

  const pkexecRan = join(fake, "pkexec-ran");
  const pkexecSource = join(root, "pkexec-source.txt");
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
    assert.match(cancelled.stderr ?? "", /sudo \/bin\/sh -c/u);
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
    assert.match(failedInstall.stderr ?? "", /sudo \/bin\/sh -c/u);
  });

  await writeFile(join(fake, "pkexec"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await rm(argsFile, { force: true });
  const stillBlocked = runFake([], {
    APPIMAGE: undefined,
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
  });
  await check("an extracted launch without APPIMAGE is told to use a supported AppImage", () => {
    assert.equal(stillBlocked.status, 1, stillBlocked.stderr);
    assert.equal(existsSync(argsFile), false);
    assert.match(stillBlocked.stderr ?? "", /path is not covered by the bundled AppArmor profile/u);
    assert.match(stillBlocked.stderr ?? "", /Move it to .+/u);
    assert.doesNotMatch(stillBlocked.stderr ?? "", /sudo \/bin\/sh -c/u);
  });

  await fakeUnshare("deny");
  await writeFile(join(fake, "zenity"), '#!/bin/sh\nif [ "$1" = "--question" ]; then exit 0; fi\nexit 1\n', {
    mode: 0o755,
  });
  await writeFile(join(fake, "pkexec"), `#!/bin/sh\ntouch '${pkexecRan}'\nexit 0\n`, { mode: 0o755 });
  await rm(pkexecRan, { force: true });
  await rm(argsFile, { force: true });
  const retried = runFake([], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
    OPENBOT_SANDBOX_RETRY: "1",
  });
  await check("a retried launch does not reinstall and reports the attachment failure", () => {
    assert.equal(retried.status, 1, retried.stderr);
    assert.equal(existsSync(pkexecRan), false, "A retried launch must not ask for root again.");
    assert.match(retried.stderr ?? "", /did not apply it after a restart/u);
    assert.doesNotMatch(retried.stderr ?? "", /sudo \/bin\/sh -c/u);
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
printf '%s\n' "$source" > '${pkexecSource}'
case "$source" in
  */resources/linux/openbot.apparmor) echo "pkexec used the FUSE mount source" >&2; exit 1 ;;
esac
[ -r "$source" ] || exit 1
[ "$(sha256sum "$source" | cut -d' ' -f1)" = "$hash" ] || exit 1
touch '${join(fake, "installed")}'
exit 0
`,
    { mode: 0o755 },
  );
  await rm(argsFile, { force: true });
  await rm(pkexecSource, { force: true });
  await rm(join(root, "appimage-args.txt"), { force: true });
  await rm(join(root, "appimage-retry.txt"), { force: true });
  const migrated = runFake(["--user-data-dir=/tmp/pkexec-migration"], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
  });
  await check("the one-time pkexec install passes the verified copy and re-executes the AppImage", () => {
    assert.equal(migrated.status, 0, migrated.stderr);
    assert.equal(existsSync(argsFile), false, "The installed AppImage must be started, not the old mount binary.");
    const source = readFileSync(pkexecSource, "utf8").trim();
    assert.ok(source.startsWith(join(root, "tmp", "tmp.")), source);
    assert.ok(source.endsWith("/openbot.apparmor"), source);
    assert.notEqual(source, join(fake, "resources/linux/openbot.apparmor"));
    const args = readFileSync(join(root, "appimage-args.txt"), "utf8");
    assert.match(args, /--user-data-dir=\/tmp\/pkexec-migration/u);
    assert.doesNotMatch(args, /--no-sandbox/u);
    assert.equal(readFileSync(join(root, "appimage-retry.txt"), "utf8").trim(), "1");
  });

  await rm(join(fake, "installed"), { force: true });
  await rm(join(root, "appimage-args.txt"), { force: true });
  await rm(join(root, "appimage-retry.txt"), { force: true });
  const extractMode = runFake(["--user-data-dir=/tmp/extract-mode"], {
    APPIMAGE_EXTRACT_AND_RUN: "1",
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
  });
  await check("the fresh AppImage exec preserves extract-and-run mode", () => {
    assert.equal(extractMode.status, 0, extractMode.stderr);
    const args = readFileSync(join(root, "appimage-args.txt"), "utf8").trim().split("\n");
    assert.deepEqual(args, ["--appimage-extract-and-run", "--user-data-dir=/tmp/extract-mode"]);
    assert.equal(readFileSync(join(root, "appimage-retry.txt"), "utf8").trim(), "1");
    assert.equal(existsSync(argsFile), false);
  });

  await fakeUnshare("deny");
  const fakeRoot = join(root, "fake-root");
  const fakeApparmorDir = join(fakeRoot, "etc", "apparmor.d");
  const fakeTmp = join(fakeRoot, "tmp");
  const reloadMarker = join(fakeRoot, "reloaded");
  const destinationSentinel = join(root, "destination-sentinel");
  await mkdir(fakeApparmorDir, { recursive: true });
  await mkdir(fakeTmp, { recursive: true });
  await writeFile(destinationSentinel, "unchanged");
  symlinkSync(destinationSentinel, join(fakeApparmorDir, "openbot"));
  await writeFile(join(fakeRoot, "systemctl"), `#!/bin/sh\ntouch '${reloadMarker}'\n`, { mode: 0o755 });
  await writeFile(
    join(fake, "pkexec"),
    `#!/bin/sh
script=$3
script=$(printf '%s\\n' "$script" | sed "s#/etc/apparmor.d#$TEST_ROOT/etc/apparmor.d#g; s#/tmp/openbot-apparmor#$TEST_ROOT/tmp/openbot-apparmor#g; s#/usr/bin/systemctl#$TEST_ROOT/systemctl#g")
exec /bin/sh -c "$script" sh "$5" "$6"
`,
    { mode: 0o755 },
  );
  await rm(join(root, "appimage-args.txt"), { force: true });
  await rm(join(root, "appimage-retry.txt"), { force: true });
  await rm(argsFile, { force: true });
  const staged = runFake(["--user-data-dir=/tmp/staged-install"], {
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
    DISPLAY: ":test",
    TEST_ROOT: fakeRoot,
  });
  await check("the privileged script installs staged bytes over a destination symlink", async () => {
    assert.equal(staged.status, 0, staged.stderr);
    const installed = join(fakeApparmorDir, "openbot");
    assert.equal(lstatSync(installed).isFile(), true, "The install must replace the symlink, not write through it.");
    assert.equal(sha256(installed), sourceHash);
    assert.equal(statSync(installed).mode & 0o777, 0o644);
    assert.equal(readFileSync(destinationSentinel, "utf8"), "unchanged");
    assert.equal(existsSync(reloadMarker), true, "The script must reload AppArmor.");
    const leftovers = (await readdir(fakeTmp)).filter((name) => name.startsWith("openbot-apparmor."));
    assert.deepEqual(leftovers, []);
  });
  const noCopyPkexec = join(fake, "no-copy-pkexec");
  await writeFile(join(fake, "pkexec"), `#!/bin/sh\ntouch '${noCopyPkexec}'\nexit 0\n`, { mode: 0o755 });
  await rm(noCopyPkexec, { force: true });
  await fakeUnshare("deny");
  const noCopyPrompt = runFake([], {
    TMPDIR: join(root, "missing-tmp"),
    DISPLAY: ":test",
    FAKE_APPARMOR: "1",
    FAKE_CLONE: "1",
    FAKE_MAX: "1",
  });
  await check("a failed private copy is never passed to pkexec", () => {
    assert.equal(noCopyPrompt.status, 1, noCopyPrompt.stderr);
    assert.equal(existsSync(noCopyPkexec), false, "pkexec must not run without a verified private copy.");
    assert.match(noCopyPrompt.stderr ?? "", /In an empty writable directory, run:/u);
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
  await copyFile(appImage, supportedPackaged);
  await chmod(supportedPackaged, 0o755);
  await writeFile(join(deniedBin, "unshare"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const packagedDenied = spawnSync(supportedPackaged, ["--appimage-extract-and-run"], {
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
    assert.match(packagedDenied.stderr ?? "", /sudo \/bin\/sh -c/u);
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
  await rm(supportedImage, { force: true });
  await rm(supportedPackaged, { force: true });
  if (createdSupportedDir) await rmdir(supportedDir).catch(() => undefined);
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
