import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expectedWindowsProductVersion, matchesWindowsProductVersion } from "./windows-package-version";

const reportPath = resolve(import.meta.dirname, "../.openbot-build/windows-package-version-e2e/report.json");

interface ValidCase {
  packageVersion: string;
  environment: NodeJS.ProcessEnv;
  productVersion: string;
}

interface Result {
  check: string;
  input: string;
  expected: string;
  actual: string;
  passed: boolean;
}

const validCases: ValidCase[] = [
  { packageVersion: "0.87.0", environment: {}, productVersion: "0.87.0.0" },
  { packageVersion: "0.87.0-fork.1", environment: {}, productVersion: "0.87.0.0" },
  { packageVersion: "0.87.0-fork.12", environment: {}, productVersion: "0.87.0.0" },
  { packageVersion: "0.87.0-fork.1", environment: { BUILD_NUMBER: "42" }, productVersion: "0.87.0.42" },
  { packageVersion: "0.87.0", environment: { BUILD_NUMBER: "0042" }, productVersion: "0.87.0.42" },
  {
    packageVersion: "0.87.0-fork.1",
    environment: { BUILD_NUMBER: "not-a-number" },
    productVersion: "0.87.0.0",
  },
  {
    packageVersion: "0.87.0-fork.1",
    environment: { BUILD_NUMBER: "", TRAVIS_BUILD_NUMBER: "7" },
    productVersion: "0.87.0.7",
  },
  { packageVersion: "1.2.3-beta.2+build.7", environment: {}, productVersion: "1.2.3.0" },
  { packageVersion: "0.87.0-fork.1", environment: { BUILD_NUMBER: "999999" }, productVersion: "0.87.0.65535" },
  { packageVersion: "65535.65535.65535", environment: {}, productVersion: "65535.65535.65535.0" },
];

const invalidPackageVersions = [
  "0.87.0-",
  "0.87.0-fork..1",
  "0.87.0+bad+meta",
  "0.87.0.1",
  "0.87",
  "01.2.3",
  "0.87.0-fork.01",
  "0.87.0-ä",
  "v0.87.0",
  "0.87.0-fork.1+",
  "65536.0.0",
  "0.65536.0",
  "0.0.65536",
  "70000.1.2",
  "65536.0.0-fork.1",
];

const mismatchedProductVersions: ValidCase[] = [
  { packageVersion: "0.87.0-fork.1", environment: {}, productVersion: "0.87.0.7" },
  { packageVersion: "0.87.0-fork.1", environment: { BUILD_NUMBER: "42" }, productVersion: "0.87.0.0" },
  { packageVersion: "0.87.0-fork.1", environment: {}, productVersion: "0.87.0" },
  { packageVersion: "0.87.0-fork.1", environment: {}, productVersion: "0.87.0.0.1" },
  { packageVersion: "0.87.0-fork.1", environment: {}, productVersion: "0.87.1.0" },
];

const results: Result[] = [];

for (const { packageVersion, environment, productVersion } of validCases) {
  const actual = expectedWindowsProductVersion(packageVersion, environment);
  results.push({
    check: "expected product version",
    input: packageVersion,
    expected: productVersion,
    actual,
    passed: actual === productVersion,
  });
  const matches = matchesWindowsProductVersion(productVersion, packageVersion, environment);
  results.push({
    check: "valid product version",
    input: `${packageVersion} -> ${productVersion}`,
    expected: "true",
    actual: String(matches),
    passed: matches,
  });
}

for (const packageVersion of invalidPackageVersions) {
  let expectedThrew = false;
  let matchThrew = false;
  try {
    expectedWindowsProductVersion(packageVersion, {});
  } catch {
    expectedThrew = true;
  }
  try {
    matchesWindowsProductVersion("0.87.0.0", packageVersion, {});
  } catch {
    matchThrew = true;
  }
  results.push({
    check: "invalid package version",
    input: packageVersion,
    expected: "throws",
    actual: expectedThrew ? "throws" : "accepted",
    passed: expectedThrew,
  });
  results.push({
    check: "invalid package version match",
    input: packageVersion,
    expected: "throws",
    actual: matchThrew ? "throws" : "accepted",
    passed: matchThrew,
  });
}

for (const { packageVersion, environment, productVersion } of mismatchedProductVersions) {
  const matches = matchesWindowsProductVersion(productVersion, packageVersion, environment);
  results.push({
    check: "mismatched product version",
    input: `${packageVersion} -> ${productVersion}`,
    expected: "false",
    actual: String(matches),
    passed: !matches,
  });
}

const passed = results.every((result) => result.passed);
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify({ passed, results }, null, 2)}\n`);
assert.ok(passed, JSON.stringify(results.filter((result) => !result.passed)));
