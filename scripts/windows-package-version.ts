import { parseReleaseVersion } from "@openbot/contracts/release-version";

const WINDOWS_VERSION_PART_LIMIT = 65535;

const buildNumberEnvironmentVariables = [
  "BUILD_NUMBER",
  "TRAVIS_BUILD_NUMBER",
  "APPVEYOR_BUILD_NUMBER",
  "CIRCLE_BUILD_NUM",
  "BUILD_BUILDNUMBER",
  "CI_PIPELINE_IID",
] as const;

export function expectedWindowsProductVersion(
  packageVersion: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const parsed = parseReleaseVersion(packageVersion);
  if (parsed === null) throw new Error("package.json version is not valid semver.");
  if (parsed.parts.some((part) => part > WINDOWS_VERSION_PART_LIMIT)) {
    throw new Error("package.json version exceeds the Windows version field range.");
  }
  const [major = 0, minor = 0, patch = 0] = parsed.parts;
  return `${major}.${minor}.${patch}.${windowsBuildNumber(environment)}`;
}

export function matchesWindowsProductVersion(
  productVersion: string,
  packageVersion: string,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return productVersion === expectedWindowsProductVersion(packageVersion, environment);
}

function windowsBuildNumber(environment: NodeJS.ProcessEnv): string {
  let configured: string | undefined;
  for (const name of buildNumberEnvironmentVariables) {
    const value = environment[name];
    if (value) {
      configured = value;
      break;
    }
  }
  if (configured === undefined || !/^\d+$/.test(configured)) return "0";
  return String(Math.min(Number(configured), WINDOWS_VERSION_PART_LIMIT));
}
