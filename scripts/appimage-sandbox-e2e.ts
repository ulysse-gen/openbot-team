import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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

function check(name: string, action: () => void): void {
  try {
    action();
    checks.push({ name, passed: true });
  } catch (error) {
    checks.push({ name, passed: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

function cleanEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.APPDIR;
  delete env.APPIMAGE;
  delete env.APPIMAGE_EXTRACT_AND_RUN;
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.DBUS_SESSION_BUS_ADDRESS;
  env.HOME = join(root, "home");
  env.XDG_CONFIG_HOME = join(env.HOME, ".config");
  env.XDG_DATA_HOME = join(env.HOME, ".local/share");
  env.XDG_CACHE_HOME = join(root, "cache");
  env.XDG_RUNTIME_DIR = join(root, "runtime");
  env.PATH = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  return env;
}

async function extract(appImage: string, pattern: string): Promise<void> {
  const result = spawnSync(appImage, ["--appimage-extract", pattern], {
    cwd: join(root, "extract"),
    env: cleanEnvironment(),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `AppImage extraction failed for ${pattern}: ${result.stderr}`);
}

const dist = resolve(import.meta.dirname, "../dist");
const appImages = (await readdir(dist).catch(() => [])).filter((name) => name.endsWith(".AppImage"));
assert.equal(appImages.length, 1, "Build one AppImage first with `bun run dist:linux`.");
const appImageName = appImages[0];
if (appImageName === undefined) throw new Error("No AppImage was built.");
const appImage = join(dist, appImageName);
report.appImage = appImageName;
await mkdir(join(root, "extract"), { recursive: true });
await mkdir(join(root, "home", ".config"), { recursive: true });
await mkdir(join(root, "home", ".local", "share"), { recursive: true });
await mkdir(join(root, "runtime"), { recursive: true });

try {
  await extract(appImage, "AppRun");
  await extract(appImage, "resources/linux/openbot.apparmor");
  await extract(appImage, "chrome-sandbox");
  await extract(appImage, "*.desktop");
  const extracted = join(root, "extract", "squashfs-root");
  const appRunPath = join(extracted, "AppRun");
  const appRun = await readFile(appRunPath, "utf8");
  const profilePath = join(extracted, "resources", "linux", "openbot.apparmor");
  const profile = await readFile(profilePath, "utf8");
  const sandbox = await readFile(join(extracted, "chrome-sandbox"));
  assert.ok(sandbox.length > 0, "The AppImage contains chrome-sandbox.");
  const desktopEntry = await readFile(join(extracted, "openbot.desktop"), "utf8");

  check("the packaged launcher never adds --no-sandbox automatically", () => {
    assert.doesNotMatch(appRun, /NO_SANDBOX=\(--no-sandbox\)/u);
    assert.match(appRun, /Automatic --no-sandbox is intentionally never added/u);
  });
  check("the packaged desktop entry does not add --no-sandbox", () => {
    assert.match(desktopEntry, /^Exec=AppRun %U$/mu);
    assert.doesNotMatch(desktopEntry, /--no-sandbox/u);
  });
  check("the packaged launcher gives the AppArmor install command", () => {
    assert.match(appRun, /resources\/linux\/openbot\.apparmor/u);
    assert.match(appRun, /\/etc\/apparmor\.d\/openbot/u);
    assert.match(appRun, /sudo systemctl reload apparmor/u);
    assert.match(appRun, /Do not use --no-sandbox/u);
    assert.match(appRun, /trap - EXIT/u);
  });
  check("the packaged profile grants userns to the AppImage", () => {
    assert.match(profile, /userns,/u);
    assert.match(profile, /OpenBot\*\.AppImage/u);
  });
  const parser = spawnSync("apparmor_parser", ["--skip-kernel-load", "--debug", profilePath], {
    env: cleanEnvironment(),
    encoding: "utf8",
    timeout: 15_000,
  });
  check("the packaged AppArmor profile parses with apparmor_parser", () => {
    assert.equal(parser.error, undefined, String(parser.error));
    assert.equal(parser.status, 0, parser.stderr || parser.stdout);
  });

  const fake = join(root, "fake");
  const argsFile = join(fake, "args.txt");
  await mkdir(join(fake, "resources", "linux"), { recursive: true });
  await writeFile(join(fake, "AppRun"), appRun, { mode: 0o755 });
  await writeFile(join(fake, "resources", "linux", "openbot.apparmor"), profile, { mode: 0o644 });
  await writeFile(
    join(fake, "openbot"),
    `#!/bin/sh
printf '%s\\n' "$@" > '${argsFile}'
`,
    { mode: 0o755 },
  );
  const fakeUnshare = async (exitCode: number): Promise<void> => {
    await writeFile(join(fake, "unshare"), `#!/bin/sh\nexit ${exitCode}\n`, { mode: 0o755 });
    await chmod(join(fake, "unshare"), 0o755);
  };
  const runFake = (args: string[]): SpawnSyncReturns<string> => {
    const env = cleanEnvironment();
    env.APPDIR = fake;
    env.APPIMAGE = join(root, "fake.AppImage");
    env.PATH = `${fake}:/usr/local/bin:/usr/bin:/bin`;
    return spawnSync(join(fake, "AppRun"), args, {
      cwd: fake,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
  };

  await fakeUnshare(1);
  await rm(argsFile, { force: true });
  const denied = runFake([]);
  check("a denied user namespace cannot silently launch the app", () => {
    assert.equal(denied.signal, null, `The launcher was killed: ${denied.signal ?? "timeout"}`);
    assert.equal(denied.status, 1, denied.stdout || denied.stderr);
    assert.match(denied.stderr ?? "", /OpenBot cannot start its Chromium sandbox/u);
    assert.match(denied.stderr ?? "", /resources\/linux\/openbot\.apparmor/u);
    assert.match(denied.stderr ?? "", /sudo systemctl reload apparmor/u);
    assert.match(denied.stderr ?? "", /--appimage-extract resources\/linux\/openbot\.apparmor/u);
    assert.equal(existsSync(argsFile), false, "The app executable must not run when the sandbox probe fails.");
    const copiedProfile = join(root, "cache", "openbot", "openbot.apparmor");
    assert.equal(existsSync(copiedProfile), true, "The profile must survive the launcher exit.");
    assert.match(readFileSync(copiedProfile, "utf8"), /userns,/u);
  });

  await fakeUnshare(0);
  await rm(argsFile, { force: true });
  const allowed = runFake(["--user-data-dir=/tmp/appimage-sandbox-test"]);
  check("an allowed user namespace launches without --no-sandbox", () => {
    assert.equal(allowed.signal, null, `The launcher was killed: ${allowed.signal ?? "timeout"}`);
    assert.equal(allowed.status, 0, allowed.stderr);
    const args = readFileSync(argsFile, "utf8");
    assert.match(args, /--user-data-dir=\/tmp\/appimage-sandbox-test/u);
    assert.doesNotMatch(args, /--no-sandbox/u);
  });

  const deniedBin = join(root, "denied-bin");
  await mkdir(deniedBin, { recursive: true });
  await writeFile(join(deniedBin, "unshare"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const packagedDenied = spawnSync(appImage, ["--appimage-extract-and-run"], {
    cwd: join(root, "extract"),
    env: {
      ...cleanEnvironment(),
      PATH: `${deniedBin}:/usr/local/bin:/usr/bin:/bin`,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  check("the packaged AppImage fails closed when the namespace probe is denied", () => {
    assert.equal(packagedDenied.signal, null, `The AppImage was killed: ${packagedDenied.signal ?? "timeout"}`);
    assert.equal(packagedDenied.status, 1, packagedDenied.stderr || packagedDenied.stdout);
    assert.match(packagedDenied.stderr ?? "", /OpenBot cannot start its Chromium sandbox/u);
    assert.match(packagedDenied.stderr ?? "", /resources\/linux\/openbot\.apparmor/u);
    const copiedProfile = join(root, "cache", "openbot", "openbot.apparmor");
    assert.equal(existsSync(copiedProfile), true, "The packaged profile must survive the launcher exit.");
    assert.match(readFileSync(copiedProfile, "utf8"), /userns,/u);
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
