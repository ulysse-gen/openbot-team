import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type EmailDomainRule,
  type EmailFolderIcon,
  type EmailFolderPlace,
  type EmailRule,
  type EmailSignature,
  type EmailSignatureCard,
  type EmailTag,
  type EmailTemplate,
  type EmailTemplateLibrary,
  isEmailFolderIcon,
  isEmailFolderPlace,
  isEmailPictureId,
  isEmailRule,
  isEmailSignature,
  isEmailSignatureDefault,
  isEmailTag,
  isEmailTemplate,
  type ServerNotificationLevel,
  type UpdatePreference,
} from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { notificationException } from "@openbot/team-client/notification-rules";
import { Effect } from "effect";
import { AgentNotificationLevelStore } from "../src/main/agent-notification-level-store";
import { placesAfterRename, rulesAfterRename } from "../src/main/email/email-apply";
import { EmailPreferenceStore, type EmailPreferences } from "../src/main/email/email-preferences";
import { EmailTemplateStore, recoverEmailTemplateTransaction } from "../src/main/email/email-template-store";
import { NotificationRulesStore } from "../src/main/notification-rules-store";
import { listPreferenceRecoveryConflicts, preferenceRecoveryConflictDirectory } from "../src/main/preference-file";
import {
  readUpdatePreference,
  UPDATE_PREFERENCE_FILE,
  writeUpdatePreference,
} from "../src/main/update-preference-store";

const REPO = resolve(import.meta.dirname, "..");
const OUT = join(REPO, ".openbot-build", "rollback-preferences-e2e");
const OLD_BUILD = "30a0b04165be1e301b07df4c6ddd0f1de14fdfc7";
const root = await mkdtemp(join(tmpdir(), "openbot-rollback-preferences-"));

interface Check {
  name: string;
  passed: boolean;
  detail?: string;
}

const report: {
  pinnedOldBuild: string;
  fixtureSources: string[];
  checks: Check[];
  limitations: string[];
  passed: boolean;
  error?: string;
} = {
  pinnedOldBuild: OLD_BUILD,
  fixtureSources: [],
  checks: [],
  limitations: [
    "A value already erased by the older build cannot be recovered when neither its inline copy nor another surviving copy remains.",
    "A v0.83 levels file cannot distinguish deleting a member from clearing its last legacy level; startup clears only legacy scopes, keeps finer rich settings recoverable, and does not project them back.",
    "A signature-card sidecar without a signature baseline is preserved but hidden as stale until the card is explicitly saved again.",
    "An old signature name or text edit can conflict with its card. The current policy keeps legacy text active and the sidecar card stored but hidden; exposing both would need an explicit reapply choice and could overwrite the old edit. Recommend keeping both copies and the current hidden-card behavior until that product choice is made.",
    "Email recovery cannot distinguish an old same-value save from no save. A value equal to the before-image leaves the pending candidate value in place; a different observed old edit wins only for that field, while stable-identity collections merge other items and fields. The old order stays active on a conflicting reorder; the candidate transaction and observed old snapshots are saved in a conflict copy.",
    "Conflict copies are written beside each transaction journal at <journal>.conflicts-v1/*.json before the journal is removed; listPreferenceRecoveryConflicts lists the records, whose transaction field holds pending candidate data and currentSnapshots hold active values. Candidate template logos, embedded pictures, and card logos are kept at <journal>.conflicts-v1/assets/<pictureId>.<extension>, including when the legacy template library is missing. There is no in-app resolution UI; reapplying a saved signature, template, or card requires an explicit later save from the conflict copy.",
    "For a same-field conflict on a stable item, recovery keeps the old on-disk value active and stores the candidate value in the conflict copy. This lets later writes proceed without discarding either value.",
    "A retained version-1 preference journal has no before-image, so recovery leaves it and current files untouched; later multi-file writes stay blocked until it is resolved. This does not establish that version-1 journals shipped.",
  ],
  passed: false,
};

function check(name: string, condition: unknown, detail?: string): asserts condition {
  report.checks.push({ name, passed: Boolean(condition), ...(detail ? { detail } : {}) });
}

async function json(path: string) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function recoveryConflicts(journalPath: string): Promise<unknown[]> {
  return Effect.runPromise(listPreferenceRecoveryConflicts(journalPath));
}

function oldEmailOrderFromConflicts(conflicts: readonly unknown[]): string[] | undefined {
  for (const conflict of conflicts) {
    if (!isDynamicRecord(conflict) || !Array.isArray(conflict.currentSnapshots)) continue;
    for (const snapshot of conflict.currentSnapshots) {
      if (!isDynamicRecord(snapshot) || !isDynamicRecord(snapshot.legacy)) continue;
      const legacyValue = snapshot.legacy.value;
      if (!isDynamicRecord(legacyValue) || !isDynamicRecord(legacyValue.order)) continue;
      const tags = legacyValue.order.tags;
      if (Array.isArray(tags) && tags.every((tag) => typeof tag === "string")) return tags;
    }
  }
  return undefined;
}

async function putJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function pinnedSource(path: string): string {
  const source = execFileSync("git", ["show", `${OLD_BUILD}:${path}`], { cwd: REPO, encoding: "utf8" });
  report.fixtureSources.push(`${OLD_BUILD}:${path}`);
  return source;
}

const oldEmailPrefsSource = pinnedSource("src/main/email/email-preferences.ts");
const oldUpdateSource = pinnedSource("src/main/update-preference-store.ts");
const oldTemplateSource = pinnedSource("src/main/email/email-template-store.ts");
const oldLevelsSource = pinnedSource("src/main/agent-notification-level-store.ts");
check("old email decoder only knows the legacy preference fields", !oldEmailPrefsSource.includes("domainRules"));
check("old updater only knows the three legacy update flags", !oldUpdateSource.includes("earlyAccess"));
check("old template writer has no card sidecar support", !oldTemplateSource.includes("signature-cards"));
check(
  "old picture fixture is anchored to the shipped 24-hour cleanup behavior",
  oldTemplateSource.includes("UNUSED_PICTURE_AGE_MS = 24 * 60 * 60 * 1000") &&
    oldTemplateSource.includes("now - mtimeMs > UNUSED_PICTURE_AGE_MS"),
);
check(
  "old level writer persists coarse v2 snapshots",
  oldLevelsSource.includes("version: 2") && oldLevelsSource.includes("writePreferenceFile(this.#path"),
);
check(
  "tagged updater defaults all legacy flags when the required autoDownload field is invalid",
  oldUpdateSource.includes("!isDynamicRecord(parsed) || parsed.version !== 1 || !isBoolean(parsed.autoDownload)"),
);

function oldEmailDecode(input: unknown): Omit<EmailPreferences, "defaultAccountId" | "domainRules"> {
  const parsed = isDynamicRecord(input) ? input : {};
  const tags = Array.isArray(parsed.tags) ? parsed.tags.filter(isEmailTag) : [];
  const tagIds = new Set(tags.map((tag) => tag.id));
  const order = isDynamicRecord(parsed.order) ? parsed.order : {};
  const orderTags: unknown[] = Array.isArray(order.tags) ? order.tags : [];
  return {
    enabled: parsed.enabled === true,
    tags,
    rules: Array.isArray(parsed.rules) ? parsed.rules.filter(isEmailRule) : [],
    icons: Array.isArray(parsed.icons) ? parsed.icons.filter(isEmailFolderIcon) : [],
    order: {
      tags: Array.isArray(order.tags)
        ? [...new Set(orderTags)].filter((id): id is string => typeof id === "string" && tagIds.has(id))
        : [],
      folders: Array.isArray(order.folders) ? order.folders.filter(isEmailFolderPlace) : [],
    },
  };
}

function oldSaveEmail(path: string, change: Partial<Omit<EmailPreferences, "domainRules">>): void {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const next = { ...oldEmailDecode(parsed), ...change };
  writeFileSync(path, `${JSON.stringify({ version: 1, ...next })}\n`);
}

function oldSaveUpdate(
  path: string,
  change: { autoDownload?: boolean; allowRemoteUpdates?: boolean; autoInstall?: boolean },
): void {
  let autoDownload = true;
  let allowRemoteUpdates = true;
  let autoInstall = false;
  try {
    const candidate = JSON.parse(readFileSync(path, "utf8"));
    if (isDynamicRecord(candidate) && candidate.version === 1 && typeof candidate.autoDownload === "boolean") {
      autoDownload = candidate.autoDownload;
      if (typeof candidate.allowRemoteUpdates === "boolean") allowRemoteUpdates = candidate.allowRemoteUpdates;
      if (typeof candidate.autoInstall === "boolean") autoInstall = candidate.autoInstall;
    }
  } catch {}
  const current = { autoDownload, allowRemoteUpdates, autoInstall };
  writeFileSync(path, `${JSON.stringify({ version: 1, ...current, ...change })}\n`);
}

function transactionEntry(before: unknown, value: unknown, beforePresent = true) {
  return { before: beforePresent ? { present: true, value: before } : { present: false }, value };
}

interface OldLibrary extends EmailTemplateLibrary {
  keptPictures: string[];
}

function oldDecodeTemplate(input: unknown): OldLibrary {
  const parsed = isDynamicRecord(input) ? input : {};
  const signatures = Array.isArray(parsed.signatures) ? parsed.signatures.filter(isEmailSignature) : [];
  const known = new Set(signatures.map((signature: EmailSignature) => signature.id));
  return {
    templates: Array.isArray(parsed.templates) ? parsed.templates.filter(isEmailTemplate) : [],
    signatures,
    defaults: Array.isArray(parsed.defaults)
      ? parsed.defaults
          .filter(isEmailSignatureDefault)
          .filter((entry) => entry.signatureId !== null && known.has(entry.signatureId))
      : [],
    keptPictures: Array.isArray(parsed.keptPictures) ? parsed.keptPictures.filter(isEmailPictureId) : [],
  };
}

function oldSaveTemplateLibrary(path: string, change: (library: OldLibrary) => OldLibrary): void {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const next = change(oldDecodeTemplate(parsed));
  writeFileSync(path, `${JSON.stringify({ version: 1, ...next })}\n`);
}

function oldEditSignature(
  path: string,
  signatureId: string,
  fields: { name?: string; text?: string },
  now: number,
): void {
  oldSaveTemplateLibrary(path, (library) => ({
    ...library,
    signatures: library.signatures.map((signature) =>
      signature.id === signatureId ? { ...signature, ...fields, updatedAt: now } : signature,
    ),
  }));
}

function oldDeleteSignature(path: string, signatureId: string): void {
  oldSaveTemplateLibrary(path, (library) => ({
    ...library,
    signatures: library.signatures.filter((signature) => signature.id !== signatureId),
    defaults: library.defaults.filter((entry) => entry.signatureId !== signatureId),
  }));
}

async function oldPictureCleanup(
  directory: string,
  library: OldLibrary,
  now: number,
): Promise<{ deleted: string[]; retained: string[] }> {
  const kept = new Set([
    ...library.keptPictures,
    ...library.templates.flatMap((template) =>
      [template.logo?.id, template.picture?.id].filter((id): id is string => Boolean(id)),
    ),
  ]);
  const deleted: string[] = [];
  const retained: string[] = [];
  for (const file of await readdir(directory)) {
    const id = file.split(".", 1)[0] ?? "";
    if (kept.has(id)) continue;
    const path = join(directory, file);
    const details = await stat(path);
    if (now - details.mtimeMs > 24 * 60 * 60 * 1000) {
      await rm(path, { force: true });
      deleted.push(id);
    } else retained.push(id);
  }
  return { deleted, retained };
}

function oldSetAgentLevel(path: string, key: string, agentId: string, level: ServerNotificationLevel | null): void {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const members = { ...parsed.members };
  const current = members[key] ?? { server: null, agents: {} };
  const agents = { ...current.agents };
  if (level === null) delete agents[agentId];
  else agents[agentId] = level;
  if (current.server === null && Object.keys(agents).length === 0) delete members[key];
  else members[key] = { server: current.server, agents };
  writeFileSync(path, `${JSON.stringify({ version: 2, members })}\n`);
}

function oldRemoveNotificationMember(path: string, key: string): void {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const members = { ...parsed.members };
  delete members[key];
  writeFileSync(path, `${JSON.stringify({ version: 2, members })}\n`);
}

function minimalPng(): Buffer {
  const bytes = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(bytes, 0);
  bytes.writeUInt32BE(1, 16);
  bytes.writeUInt32BE(1, 20);
  return bytes;
}

async function makePicture(directory: string, id: string, ageMs: number, now: number): Promise<void> {
  const pictures = join(directory, "email-template-pictures");
  await mkdir(pictures, { recursive: true });
  const path = join(pictures, `${id}.png`);
  await writeFile(path, minimalPng());
  const time = new Date(now - ageMs);
  await utimes(path, time, time);
}

function card(logoId: string | null = null): EmailSignatureCard {
  return {
    color: "#445566",
    logo: logoId ? { id: logoId, width: 1, height: 1 } : null,
    fullName: "Ada Lovelace",
    jobTitle: "Engineer",
    lines: ["OpenBot"],
    links: [],
  };
}

async function testEmailPreferenceRollback(): Promise<void> {
  const directory = join(root, "email-preferences");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "email-preferences.json");
  const sidecar = join(directory, "email-preferences-domain-rules-v1.json");
  const ruleOne: EmailDomainRule = { accountId: "acct-a", domain: "example.com", folderPath: "INBOX/Receipts" };
  const ruleTwo: EmailDomainRule = { accountId: "acct-a", domain: "example.org", folderPath: "INBOX/Other" };
  await putJson(path, {
    version: 1,
    enabled: true,
    tags: [],
    rules: [],
    domainRules: [ruleOne],
    icons: [],
    order: { tags: [], folders: [] },
  });
  const fixed = new EmailPreferenceStore(path);
  await Effect.runPromise(fixed.load());
  check(
    "inline domain rules migrate into a versioned sidecar",
    fixed.get().domainRules[0]?.domain === "example.com" && (await json(sidecar)).version === 1,
  );

  oldSaveEmail(path, { enabled: false });
  const afterOldSave = new EmailPreferenceStore(path);
  await Effect.runPromise(afterOldSave.load());
  check(
    "v0.83 read-save drops the inline field but fixed reload retains its sidecar value",
    !Object.hasOwn(await json(path), "domainRules") && afterOldSave.get().domainRules[0]?.domain === "example.com",
  );

  const recoveringDirectory = join(root, "email-field-recovery");
  const recoveringPath = join(recoveringDirectory, "email-preferences.json");
  const recoveringSidecar = join(recoveringDirectory, "email-preferences-domain-rules-v1.json");
  const recoveringJournal = join(recoveringDirectory, "email-preferences-transaction-v1.json");
  const beforeLegacy = {
    version: 1,
    enabled: false,
    tags: [],
    rules: [],
    icons: [],
    order: { tags: [], folders: [] },
  };
  const intendedLegacy = { ...beforeLegacy, enabled: true };
  const beforeDomains = { version: 1, domainRules: [] };
  const intendedDomains = { version: 1, domainRules: [ruleOne] };
  const oldTag: EmailTag = { id: "old-tag", name: "Old tag", hue: 120 };
  const candidateTag: EmailTag = { id: "candidate-tag", name: "Candidate", hue: 240 };
  await putJson(recoveringPath, beforeLegacy);
  await putJson(recoveringSidecar, beforeDomains);
  await putJson(recoveringJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeLegacy, intendedLegacy),
      domains: transactionEntry(beforeDomains, intendedDomains),
    },
  });
  oldSaveEmail(recoveringPath, { tags: [oldTag] });
  const recoveredOnce = new EmailPreferenceStore(recoveringPath);
  await Effect.runPromise(recoveredOnce.load());
  check(
    "email recovery keeps pending enabled and domain changes with an unrelated tagged v0.83 tag save",
    recoveredOnce.get().enabled &&
      recoveredOnce.get().tags[0]?.id === oldTag.id &&
      recoveredOnce.get().domainRules[0]?.domain === ruleOne.domain &&
      !(await readdir(recoveringDirectory)).includes("email-preferences-transaction-v1.json"),
  );
  await putJson(recoveringJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeLegacy, intendedLegacy),
      domains: transactionEntry(beforeDomains, intendedDomains),
    },
  });
  await putJson(recoveringSidecar, beforeDomains);
  const recoveredAgain = new EmailPreferenceStore(recoveringPath);
  await Effect.runPromise(recoveredAgain.load());
  check(
    "email recovery after a second interruption keeps all independent legacy and domain fields",
    recoveredAgain.get().enabled &&
      recoveredAgain.get().tags[0]?.id === oldTag.id &&
      recoveredAgain.get().domainRules[0]?.domain === ruleOne.domain &&
      !(await readdir(recoveringDirectory)).includes("email-preferences-transaction-v1.json"),
  );

  const overlappingDirectory = join(root, "email-overlapping-field-recovery");
  const overlappingPath = join(overlappingDirectory, "email-preferences.json");
  const overlappingSidecar = join(overlappingDirectory, "email-preferences-domain-rules-v1.json");
  const overlappingJournal = join(overlappingDirectory, "email-preferences-transaction-v1.json");
  const intendedTagsLegacy = { ...beforeLegacy, enabled: true, tags: [candidateTag] };
  await putJson(overlappingPath, beforeLegacy);
  await putJson(overlappingSidecar, beforeDomains);
  await putJson(overlappingJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeLegacy, intendedTagsLegacy),
      domains: transactionEntry(beforeDomains, intendedDomains),
    },
  });
  oldSaveEmail(overlappingPath, { tags: [oldTag] });
  const overlapping = new EmailPreferenceStore(overlappingPath);
  await Effect.runPromise(overlapping.load());
  check(
    "email collections retain candidate and old additions plus fieldwise same-tag edits",
    overlapping.get().enabled &&
      overlapping.get().tags.length === 2 &&
      overlapping.get().tags.some((entry) => entry.id === candidateTag.id) &&
      overlapping.get().domainRules[0]?.domain === ruleOne.domain,
  );

  const sameRuleDirectory = join(root, "email-same-rule-field-conflict");
  const sameRulePath = join(sameRuleDirectory, "email-preferences.json");
  const sameRuleDomains = join(sameRuleDirectory, "email-preferences-domain-rules-v1.json");
  const sameRuleJournal = join(sameRuleDirectory, "email-preferences-transaction-v1.json");
  const sameRuleValue: EmailRule = { accountId: "acct-a", address: "a@example.com", folderPath: "INBOX/Old" };
  const sameRuleBefore = {
    ...beforeLegacy,
    rules: [sameRuleValue],
  };
  const sameRuleCandidate = {
    ...sameRuleBefore,
    rules: [{ ...sameRuleValue, folderPath: "INBOX/New" }],
  };
  const sameRuleOld = {
    ...sameRuleBefore,
    rules: [{ ...sameRuleValue, folderPath: "INBOX/Other" }],
  };
  await putJson(sameRulePath, sameRuleBefore);
  await putJson(sameRuleDomains, beforeDomains);
  await putJson(sameRuleJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(sameRuleBefore, sameRuleCandidate),
      domains: transactionEntry(beforeDomains, intendedDomains),
    },
  });
  oldSaveEmail(sameRulePath, { rules: sameRuleOld.rules });
  const sameRuleRecovery = new EmailPreferenceStore(sameRulePath);
  await Effect.runPromise(sameRuleRecovery.load());
  check(
    "same-rule old folder stays active while the displaced pending folder and domain rule are recoverable",
    sameRuleRecovery.get().rules[0]?.folderPath === "INBOX/Other" &&
      sameRuleRecovery.get().domainRules[0]?.domain === ruleOne.domain &&
      JSON.stringify(await recoveryConflicts(sameRuleJournal)).includes("INBOX/New") &&
      !(await readdir(sameRuleDirectory)).includes("email-preferences-transaction-v1.json"),
  );
  await putJson(sameRuleJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(sameRuleBefore, sameRuleCandidate),
      domains: transactionEntry(beforeDomains, intendedDomains),
    },
  });
  const sameRuleRepeated = new EmailPreferenceStore(sameRulePath);
  await Effect.runPromise(sameRuleRepeated.load());
  check(
    "same-rule recovery is idempotent and a later multi-file edit succeeds",
    sameRuleRepeated.get().rules[0]?.folderPath === "INBOX/Other" &&
      (await recoveryConflicts(sameRuleJournal)).length === 1 &&
      !(await readdir(sameRuleDirectory)).includes("email-preferences-transaction-v1.json"),
  );
  await Effect.runPromise(sameRuleRepeated.update((current) => ({ ...current, domainRules: [] })));
  check(
    "later email writes proceed after a same-field conflict",
    (await json(sameRulePath)).rules[0]?.folderPath === "INBOX/Other" &&
      (await json(sameRuleDomains)).domainRules.length === 0,
  );

  const renameDirectory = join(root, "email-folder-rename-recovery");
  const renamePath = join(renameDirectory, "email-preferences.json");
  const renameSidecar = join(renameDirectory, "email-preferences-domain-rules-v1.json");
  const renameJournal = join(renameDirectory, "email-preferences-transaction-v1.json");
  const beforeRules: EmailRule[] = [
    { accountId: "acct-a", address: "a@example.com", folderPath: "INBOX/Old" },
    { accountId: "acct-a", address: "b@example.com", folderPath: "INBOX/B" },
    { accountId: "acct-b", address: "c@example.com", folderPath: "INBOX/Old" },
    { accountId: "acct-a", address: "d@example.com", folderPath: "INBOX/Oldish" },
  ];
  const beforeIcons: EmailFolderIcon[] = [
    { accountId: "acct-a", path: "INBOX/Old", icon: "📁" },
    { accountId: "acct-a", path: "INBOX/B", icon: "📂" },
    { accountId: "acct-b", path: "INBOX/Old", icon: "🗂️" },
    { accountId: "acct-a", path: "INBOX/Oldish", icon: "🗃️" },
  ];
  const beforePlaces: EmailFolderPlace[] = beforeIcons.map(({ accountId, path }) => ({ accountId, path }));
  const beforeRenameLegacy = {
    version: 1,
    enabled: true,
    tags: [],
    rules: beforeRules,
    icons: beforeIcons,
    order: { tags: [], folders: beforePlaces },
  };
  const renamedRules = rulesAfterRename(beforeRules, "acct-a", "INBOX/Old", "INBOX/New", "/");
  const renamedIcons = placesAfterRename(beforeIcons, "acct-a", "INBOX/Old", "INBOX/New", "/");
  const renamedPlaces = placesAfterRename(beforePlaces, "acct-a", "INBOX/Old", "INBOX/New", "/");
  const targetRenameLegacy = {
    ...beforeRenameLegacy,
    rules: renamedRules,
    icons: renamedIcons,
    order: { tags: [], folders: renamedPlaces },
  };
  const renameDomainsBefore = { version: 1, domainRules: [] };
  const renameDomainsTarget = {
    version: 1,
    domainRules: [{ accountId: "acct-a", domain: "new.example", folderPath: "INBOX/New" }],
  };
  await putJson(renamePath, beforeRenameLegacy);
  await putJson(renameSidecar, renameDomainsBefore);
  await putJson(renameJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeRenameLegacy, targetRenameLegacy),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  const oldEditedRules = beforeRules.map((entry) =>
    entry.address === "b@example.com" ? { ...entry, folderPath: "INBOX/Edited" } : entry,
  );
  oldSaveEmail(renamePath, { rules: oldEditedRules });
  const renamedRecovery = new EmailPreferenceStore(renamePath);
  await Effect.runPromise(renamedRecovery.load());
  const renamedResult = renamedRecovery.get();
  check(
    "folder rename recovery keeps rule A's rename, the old B edit, sidecar addition, icons, and ordered places by account",
    renamedResult.rules.find((entry) => entry.address === "a@example.com")?.folderPath === "INBOX/New" &&
      renamedResult.rules.find((entry) => entry.address === "b@example.com")?.folderPath === "INBOX/Edited" &&
      renamedResult.rules.find((entry) => entry.address === "c@example.com")?.folderPath === "INBOX/Old" &&
      renamedResult.rules.find((entry) => entry.address === "d@example.com")?.folderPath === "INBOX/Oldish" &&
      renamedResult.domainRules[0]?.folderPath === "INBOX/New" &&
      renamedResult.icons.some((entry) => entry.accountId === "acct-a" && entry.path === "INBOX/New") &&
      renamedResult.icons.some((entry) => entry.accountId === "acct-b" && entry.path === "INBOX/Old") &&
      renamedResult.order.folders.some((entry) => entry.accountId === "acct-a" && entry.path === "INBOX/New") &&
      renamedResult.order.folders.some((entry) => entry.accountId === "acct-a" && entry.path === "INBOX/B") &&
      renamedResult.order.folders.some((entry) => entry.accountId === "acct-b" && entry.path === "INBOX/Old"),
  );
  await putJson(renameJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeRenameLegacy, targetRenameLegacy),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  await putJson(renameSidecar, renameDomainsBefore);
  const renameRepeated = new EmailPreferenceStore(renamePath);
  await Effect.runPromise(renameRepeated.load());
  check(
    "repeated recovery keeps both folder updates and does not rename a sibling prefix",
    renameRepeated.get().rules.find((entry) => entry.address === "a@example.com")?.folderPath === "INBOX/New" &&
      renameRepeated.get().rules.find((entry) => entry.address === "b@example.com")?.folderPath === "INBOX/Edited" &&
      renameRepeated.get().rules.find((entry) => entry.address === "d@example.com")?.folderPath === "INBOX/Oldish",
  );

  const malformedDirectory = join(root, "email-malformed-baseline");
  const malformedBaselinePath = join(malformedDirectory, "email-preferences.json");
  const malformedBaselineSidecar = join(malformedDirectory, "email-preferences-domain-rules-v1.json");
  const malformedBaselineJournal = join(malformedDirectory, "email-preferences-transaction-v1.json");
  const malformedTag = { id: "malformed-tag", name: 18, hue: 10 };
  const validTag: EmailTag = { id: "valid-tag", name: "Valid", hue: 20 };
  const malformedBeforeImage = {
    ...beforeRenameLegacy,
    tags: [validTag, malformedTag],
    order: { tags: [validTag.id], folders: beforePlaces },
  };
  const malformedCandidate = {
    ...malformedBeforeImage,
    tags: [validTag],
    rules: renamedRules,
    icons: renamedIcons,
    order: { tags: [validTag.id], folders: renamedPlaces },
  };
  await putJson(malformedBaselinePath, malformedBeforeImage);
  await putJson(malformedBaselineSidecar, renameDomainsBefore);
  await putJson(malformedBaselineJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(malformedBeforeImage, malformedCandidate),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  oldSaveEmail(malformedBaselinePath, {
    rules: oldEditedRules,
    tags: [validTag],
  });
  const malformedRecovery = new EmailPreferenceStore(malformedBaselinePath);
  await Effect.runPromise(malformedRecovery.load());
  const malformedConflicts = await recoveryConflicts(malformedBaselineJournal);
  check(
    "malformed baseline tag does not block valid folder and domain recovery, and stays in the conflict copy",
    malformedRecovery.get().rules.find((entry) => entry.address === "a@example.com")?.folderPath === "INBOX/New" &&
      malformedRecovery.get().rules.find((entry) => entry.address === "b@example.com")?.folderPath === "INBOX/Edited" &&
      malformedRecovery.get().domainRules[0]?.domain === "new.example" &&
      JSON.stringify(malformedConflicts).includes("malformed-tag") &&
      !(await readdir(malformedDirectory)).includes("email-preferences-transaction-v1.json"),
  );
  await Effect.runPromise(
    malformedRecovery.update((current) => ({ ...current, enabled: !current.enabled, domainRules: [] })),
  );
  check(
    "later multi-file email writes proceed after malformed baseline data is copied safely",
    (await json(malformedBaselinePath)).enabled === false &&
      (await json(malformedBaselineSidecar)).domainRules.length === 0 &&
      (await recoveryConflicts(malformedBaselineJournal)).length === 1,
  );

  const duplicateDirectory = join(root, "email-duplicate-baseline");
  const duplicatePath = join(duplicateDirectory, "email-preferences.json");
  const duplicateSidecar = join(duplicateDirectory, "email-preferences-domain-rules-v1.json");
  const duplicateJournal = join(duplicateDirectory, "email-preferences-transaction-v1.json");
  const duplicateTag: EmailTag = { id: "duplicate-tag", name: "Duplicate", hue: 10 };
  const duplicateBefore = {
    version: 1,
    enabled: false,
    tags: [duplicateTag, duplicateTag],
    rules: [],
    icons: [],
    order: { tags: [duplicateTag.id], folders: [] },
  };
  const duplicateCandidate = {
    ...duplicateBefore,
    enabled: true,
    tags: [duplicateTag, duplicateTag, candidateTag],
    order: { tags: [duplicateTag.id, candidateTag.id], folders: [] },
  };
  await putJson(duplicatePath, duplicateBefore);
  await putJson(duplicateSidecar, renameDomainsBefore);
  await putJson(duplicateJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(duplicateBefore, duplicateCandidate),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  oldSaveEmail(duplicatePath, { enabled: false });
  const duplicateRecovery = new EmailPreferenceStore(duplicatePath);
  await Effect.runPromise(duplicateRecovery.load());
  check(
    "duplicate identities retain current values and pending edits in a conflict copy",
    duplicateRecovery.get().tags.length === 2 &&
      duplicateRecovery.get().enabled &&
      JSON.stringify(await recoveryConflicts(duplicateJournal)).includes(candidateTag.id) &&
      (await json(duplicateSidecar)).domainRules[0]?.domain === renameDomainsTarget.domainRules[0]?.domain &&
      !(await readdir(duplicateDirectory)).includes("email-preferences-transaction-v1.json"),
  );
  await Effect.runPromise(duplicateRecovery.update((current) => ({ ...current, domainRules: [] })));
  check(
    "later multi-file email writes proceed after duplicate identity recovery",
    (await json(duplicatePath)).tags.length === 2 &&
      (await json(duplicateSidecar)).domainRules.length === 0 &&
      (await recoveryConflicts(duplicateJournal)).length === 1,
  );

  const iconConflictDirectory = join(root, "email-icon-conflict");
  const iconConflictPath = join(iconConflictDirectory, "email-preferences.json");
  const iconConflictSidecar = join(iconConflictDirectory, "email-preferences-domain-rules-v1.json");
  const iconConflictJournal = join(iconConflictDirectory, "email-preferences-transaction-v1.json");
  const beforeIconConflict = { ...beforeRenameLegacy, rules: beforeRules.slice(0, 2), icons: beforeIcons.slice(0, 2) };
  const candidateNewIcon = { accountId: "acct-a", path: "INBOX/New", icon: "🆕" };
  const targetIconConflict = {
    ...beforeIconConflict,
    icons: placesAfterRename(beforeIconConflict.icons, "acct-a", "INBOX/Old", "INBOX/New", "/").map((icon) =>
      icon.path === "INBOX/New" ? { ...icon, icon: "🆕" } : icon,
    ),
  };
  await putJson(iconConflictPath, beforeIconConflict);
  await putJson(iconConflictSidecar, renameDomainsBefore);
  await putJson(iconConflictJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeIconConflict, targetIconConflict),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  oldSaveEmail(iconConflictPath, {
    icons: [...beforeIconConflict.icons, { ...candidateNewIcon, icon: "📂" }],
  });
  const iconConflictRecovery = new EmailPreferenceStore(iconConflictPath);
  await Effect.runPromise(iconConflictRecovery.load());
  const activeNewIcons = iconConflictRecovery
    .get()
    .icons.filter((icon) => icon.accountId === "acct-a" && icon.path === "INBOX/New");
  check(
    "a same-key old icon addition stays active once while the candidate value stays recoverable",
    activeNewIcons.length === 1 &&
      activeNewIcons[0]?.icon === "📂" &&
      JSON.stringify(await recoveryConflicts(iconConflictJournal)).includes("🆕") &&
      !(await readdir(iconConflictDirectory)).includes("email-preferences-transaction-v1.json"),
    JSON.stringify({ activeNewIcons, conflicts: await recoveryConflicts(iconConflictJournal) }),
  );
  await Effect.runPromise(iconConflictRecovery.update((current) => ({ ...current, enabled: true })));
  check(
    "later legacy email writes proceed after a same-key icon conflict",
    (await json(iconConflictPath)).enabled === true && (await recoveryConflicts(iconConflictJournal)).length === 1,
  );

  const additionsDirectory = join(root, "email-collection-additions");
  const additionsPath = join(additionsDirectory, "email-preferences.json");
  const additionsSidecar = join(additionsDirectory, "email-preferences-domain-rules-v1.json");
  const additionsJournal = join(additionsDirectory, "email-preferences-transaction-v1.json");
  const sharedTag: EmailTag = { id: "shared-tag", name: "Before", hue: 10 };
  const beforeAdditionLegacy = {
    ...beforeRenameLegacy,
    tags: [sharedTag],
    rules: beforeRules.slice(0, 2),
    icons: [],
    order: { tags: [sharedTag.id], folders: [] },
  };
  const firstBeforeRule = beforeRules[0];
  if (!firstBeforeRule) throw new Error("Missing baseline email rule");
  const targetAdditionLegacy = {
    ...beforeAdditionLegacy,
    tags: [candidateTag, { ...sharedTag, name: "Candidate", hue: 10 }],
    rules: [firstBeforeRule, { accountId: "acct-a", address: "candidate@example.com", folderPath: "INBOX/C" }],
    order: { tags: [candidateTag.id, sharedTag.id], folders: [] },
  };
  await putJson(additionsPath, beforeAdditionLegacy);
  await putJson(additionsSidecar, renameDomainsBefore);
  await putJson(additionsJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeAdditionLegacy, targetAdditionLegacy),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  oldSaveEmail(additionsPath, {
    tags: [oldTag, { ...sharedTag, name: "Before", hue: 210 }],
    rules: [firstBeforeRule, { accountId: "acct-a", address: "old@example.com", folderPath: "INBOX/Old" }],
    order: { tags: [oldTag.id, sharedTag.id], folders: [] },
  });
  const additions = new EmailPreferenceStore(additionsPath);
  await Effect.runPromise(additions.load());
  check(
    "email collections merge candidate and old additions, preserve independent same-tag fields, and keep both tag orders",
    additions.get().tags.some((entry) => entry.id === candidateTag.id) &&
      additions.get().tags.some((entry) => entry.id === oldTag.id) &&
      additions
        .get()
        .tags.some((entry) => entry.id === sharedTag.id && entry.name === "Candidate" && entry.hue === 210) &&
      additions.get().rules.some((entry) => entry.address === "candidate@example.com") &&
      additions.get().rules.some((entry) => entry.address === "old@example.com") &&
      additions.get().order.tags.includes(candidateTag.id) &&
      additions.get().order.tags.includes(oldTag.id),
  );

  const deletionDirectory = join(root, "email-collection-deletion");
  const deletionPath = join(deletionDirectory, "email-preferences.json");
  const deletionSidecar = join(deletionDirectory, "email-preferences-domain-rules-v1.json");
  const deletionJournal = join(deletionDirectory, "email-preferences-transaction-v1.json");
  const removedTag: EmailTag = { id: "removed-tag", name: "Remove me", hue: 180 };
  const beforeDeletion = {
    ...beforeAdditionLegacy,
    tags: [sharedTag, removedTag],
    order: { tags: [sharedTag.id, removedTag.id], folders: [] },
  };
  const targetDeletion = {
    ...beforeDeletion,
    tags: [candidateTag, { ...sharedTag, name: "Candidate", hue: 10 }, removedTag],
    order: { tags: [candidateTag.id, sharedTag.id, removedTag.id], folders: [] },
  };
  await putJson(deletionPath, beforeDeletion);
  await putJson(deletionSidecar, renameDomainsBefore);
  await putJson(deletionJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeDeletion, targetDeletion),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  oldSaveEmail(deletionPath, {
    tags: [oldTag, { ...sharedTag, name: "Before", hue: 210 }],
    order: { tags: [oldTag.id, sharedTag.id], folders: [] },
  });
  const deletionRecovery = new EmailPreferenceStore(deletionPath);
  await Effect.runPromise(deletionRecovery.load());
  check(
    "old tag deletion wins while the pending addition and independent same-tag fields survive",
    deletionRecovery.get().tags.some((entry) => entry.id === candidateTag.id) &&
      deletionRecovery
        .get()
        .tags.some((entry) => entry.id === sharedTag.id && entry.name === "Candidate" && entry.hue === 210) &&
      !deletionRecovery.get().tags.some((entry) => entry.id === removedTag.id) &&
      deletionRecovery.get().order.tags.includes(candidateTag.id) &&
      !deletionRecovery.get().order.tags.includes(removedTag.id),
  );

  const orderConflictDirectory = join(root, "email-order-conflict");
  const orderConflictPath = join(orderConflictDirectory, "email-preferences.json");
  const orderConflictSidecar = join(orderConflictDirectory, "email-preferences-domain-rules-v1.json");
  const orderConflictJournal = join(orderConflictDirectory, "email-preferences-transaction-v1.json");
  const orderTags: EmailTag[] = [
    { id: "order-a", name: "A", hue: 10 },
    { id: "order-b", name: "B", hue: 20 },
    { id: "order-c", name: "C", hue: 30 },
  ];
  const orderBefore = {
    version: 1,
    enabled: false,
    tags: orderTags,
    rules: [],
    icons: [],
    order: { tags: orderTags.map((tag) => tag.id), folders: [] },
  };
  const orderCandidate = {
    ...orderBefore,
    tags: [...orderTags, candidateTag],
    order: { tags: ["order-b", "order-a", "order-c", candidateTag.id], folders: [] },
  };
  await putJson(orderConflictPath, orderBefore);
  await putJson(orderConflictSidecar, renameDomainsBefore);
  await putJson(orderConflictJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(orderBefore, orderCandidate),
      domains: transactionEntry(renameDomainsBefore, renameDomainsTarget),
    },
  });
  oldSaveEmail(orderConflictPath, {
    order: { tags: ["order-a", "order-c", "order-b"], folders: [] },
  });
  const orderConflictRecovery = new EmailPreferenceStore(orderConflictPath);
  await Effect.runPromise(orderConflictRecovery.load());
  const orderConflicts = await recoveryConflicts(orderConflictJournal);
  const observedOldOrder = oldEmailOrderFromConflicts(orderConflicts);
  const activeOldTagOrder = orderConflictRecovery
    .get()
    .order.tags.filter((id) => ["order-a", "order-b", "order-c"].includes(id));
  check(
    "conflicting old and candidate order edits keep the old order active and both values recoverable in a conflict copy",
    activeOldTagOrder.join(",") === "order-a,order-c,order-b" &&
      orderConflictRecovery.get().order.tags.includes(candidateTag.id) &&
      JSON.stringify(orderConflicts).includes(candidateTag.id) &&
      observedOldOrder?.join(",") === "order-a,order-c,order-b" &&
      (await json(orderConflictSidecar)).domainRules[0]?.domain === renameDomainsTarget.domainRules[0]?.domain,
    JSON.stringify({ active: orderConflictRecovery.get().order.tags, observedOldOrder, conflicts: orderConflicts }),
  );
  check(
    "order conflict is stored before its journal is removed",
    !(await readdir(orderConflictDirectory)).includes("email-preferences-transaction-v1.json") &&
      (await recoveryConflicts(orderConflictJournal)).length === 1,
  );
  await Effect.runPromise(orderConflictRecovery.update((current) => ({ ...current, domainRules: [], enabled: true })));
  check(
    "later multi-file email writes proceed after a conflicting reorder is stored",
    (await json(orderConflictPath)).enabled === true && (await json(orderConflictSidecar)).domainRules.length === 0,
  );
  await Effect.runPromise(afterOldSave.update((current) => ({ ...current, domainRules: [], enabled: true })));
  oldSaveEmail(path, { enabled: false });
  const afterEmpty = new EmailPreferenceStore(path);
  await Effect.runPromise(afterEmpty.load());
  check(
    "an established empty sidecar wins over stale inline rules across another rollback cycle",
    afterEmpty.get().domainRules.length === 0 && afterEmpty.get().enabled === false,
  );

  const importPath = join(root, "email-inline-only", "email-preferences.json");
  await putJson(importPath, {
    version: 1,
    enabled: true,
    tags: [],
    rules: [],
    domainRules: [ruleTwo],
    icons: [],
    order: { tags: [], folders: [] },
  });
  const imported = new EmailPreferenceStore(importPath);
  await Effect.runPromise(imported.load());
  check("legacy-only profile imports valid inline rules", imported.get().domainRules[0]?.domain === "example.org");

  const malformedPath = join(root, "email-malformed", "email-preferences.json");
  const malformedSidecar = join(dirname(malformedPath), "email-preferences-domain-rules-v1.json");
  await putJson(malformedPath, {
    version: 1,
    enabled: true,
    tags: [],
    rules: [],
    domainRules: [ruleOne],
    icons: [],
    order: { tags: [], folders: [] },
  });
  await mkdir(dirname(malformedSidecar), { recursive: true });
  await writeFile(malformedSidecar, "{broken\n");
  const malformedBefore = await readFile(malformedSidecar, "utf8");
  await assert.rejects(Effect.runPromise(new EmailPreferenceStore(malformedPath).load()));
  check(
    "malformed domain sidecar fails closed without changing either candidate copy",
    (await readFile(malformedSidecar, "utf8")) === malformedBefore &&
      (await json(malformedPath)).domainRules[0].domain === "example.com",
  );

  const conflictPath = join(root, "email-sidecar-wins", "email-preferences.json");
  const conflictSidecar = join(dirname(conflictPath), "email-preferences-domain-rules-v1.json");
  await putJson(conflictPath, {
    version: 1,
    enabled: false,
    tags: [],
    rules: [],
    domainRules: [ruleOne],
    icons: [],
    order: { tags: [], folders: [] },
  });
  await putJson(conflictSidecar, { version: 1, domainRules: [] });
  const conflict = new EmailPreferenceStore(conflictPath);
  await Effect.runPromise(conflict.load());
  check("valid established empty sidecar wins a conflicting inline value", conflict.get().domainRules.length === 0);

  const concurrentPath = join(root, "email-concurrent", "email-preferences.json");
  await mkdir(dirname(concurrentPath), { recursive: true });
  const concurrent = new EmailPreferenceStore(concurrentPath);
  await Effect.runPromise(concurrent.load());
  await Promise.all(
    Array.from({ length: 8 }, (_, index) => {
      const rule: EmailDomainRule = { accountId: "acct-a", domain: `d${index}.example`, folderPath: `INBOX/${index}` };
      return Effect.runPromise(
        concurrent.update((current) => ({ ...current, domainRules: [...current.domainRules, rule] })),
      );
    }),
  );
  check(
    "concurrent same-process domain preference updates serialize without lost rules",
    concurrent.get().domainRules.length === 8,
  );

  const failurePath = join(root, "email-retry", "email-preferences.json");
  await mkdir(dirname(failurePath), { recursive: true });
  await putJson(failurePath, {
    version: 1,
    enabled: false,
    tags: [],
    rules: [],
    icons: [],
    order: { tags: [], folders: [] },
  });
  const failureStore = new EmailPreferenceStore(failurePath);
  await Effect.runPromise(failureStore.load());
  const failureSidecar = join(dirname(failurePath), "email-preferences-domain-rules-v1.json");
  const failureRule: EmailDomainRule = { accountId: "acct-a", domain: "retry.example", folderPath: "INBOX/Retry" };
  const failureBefore = failureStore.get();
  const failureLegacyBefore = await json(failurePath);
  const failureSidecarBefore = await json(failureSidecar);
  const failureLegacyTarget = { ...failureLegacyBefore, enabled: true };
  const failureSidecarTarget = { version: 1, domainRules: [failureRule] };
  await putJson(join(dirname(failurePath), "email-preferences-transaction-v1.json"), {
    version: 2,
    targets: {
      legacy: transactionEntry(failureLegacyBefore, failureLegacyTarget),
      domains: transactionEntry(failureSidecarBefore, failureSidecarTarget),
    },
  });
  await putJson(failurePath, failureLegacyTarget);
  await Effect.runPromise(failureStore.update((current) => current));
  check(
    "retry recovers the pending multi-file target before another update",
    (await json(failureSidecar)).domainRules[0]?.domain === "retry.example" &&
      (await json(failurePath)).enabled === true &&
      failureBefore.enabled === false,
  );

  for (let interruptedAfter = 0; interruptedAfter <= 2; interruptedAfter += 1) {
    const directory = join(root, `email-conflict-${interruptedAfter}`);
    const legacyPath = join(directory, "email-preferences.json");
    const domainPath = join(directory, "email-preferences-domain-rules-v1.json");
    const journalPath = join(directory, "email-preferences-transaction-v1.json");
    const before = {
      version: 1,
      enabled: true,
      tags: [],
      rules: [],
      domainRules: [ruleOne],
      icons: [],
      order: { tags: [], folders: [] },
    };
    const target = { version: 1, enabled: false, tags: [], rules: [], icons: [], order: { tags: [], folders: [] } };
    const sidecarBefore = { version: 1, domainRules: [ruleOne] };
    const sidecarTarget = { version: 1, domainRules: [ruleTwo] };
    await mkdir(directory, { recursive: true });
    await putJson(legacyPath, before);
    await putJson(domainPath, sidecarBefore);
    await putJson(journalPath, {
      version: 2,
      targets: {
        legacy: transactionEntry(before, target),
        domains: transactionEntry(sidecarBefore, sidecarTarget),
      },
    });
    if (interruptedAfter >= 1) await putJson(legacyPath, target);
    if (interruptedAfter >= 2) await putJson(domainPath, sidecarTarget);
    const deleted = interruptedAfter === 1;
    if (deleted) await rm(legacyPath, { force: true });
    else oldSaveEmail(legacyPath, { enabled: true });
    const loaded = new EmailPreferenceStore(legacyPath);
    await Effect.runPromise(loaded.load());
    await Effect.runPromise(new EmailPreferenceStore(legacyPath).load());
    check(
      `recovery preserves an old email-preference ${deleted ? "deletion" : "save"} after ${interruptedAfter} target writes and stays stable on repeat`,
      loaded.get().domainRules[0]?.domain === "example.org" &&
        loaded.get().enabled === false &&
        (deleted
          ? !(await readdir(directory)).includes("email-preferences.json")
          : (await json(legacyPath)).enabled === false),
    );
  }
}

async function testUpdatePreferenceRollback(): Promise<void> {
  const path = join(root, "update-preferences", UPDATE_PREFERENCE_FILE);
  const sidecar = join(dirname(path), "openbot-update-preference-early-access-v1.json");
  await putJson(path, {
    version: 1,
    autoDownload: false,
    allowRemoteUpdates: true,
    autoInstall: false,
    earlyAccess: true,
  });
  const migrated = await Effect.runPromise(readUpdatePreference(path));
  check("inline true update preference is imported", migrated.earlyAccess === true);
  oldSaveUpdate(path, { autoInstall: true });
  const restored = await Effect.runPromise(readUpdatePreference(path));
  check(
    "old update save drops inline early access while sidecar retains it",
    !Object.hasOwn(await json(path), "earlyAccess") && restored.earlyAccess === true && restored.autoInstall,
  );

  await putJson(sidecar, { version: 1, earlyAccess: false });
  const conflict = await Effect.runPromise(readUpdatePreference(path));
  check("valid false sidecar beats an inline true candidate", conflict.earlyAccess === false);

  const oldOnly = join(root, "update-old-only", UPDATE_PREFERENCE_FILE);
  await mkdir(dirname(oldOnly), { recursive: true });
  const oldOnlyRead = await Effect.runPromise(readUpdatePreference(oldOnly));
  check(
    "fresh profile establishes the default false sidecar",
    oldOnlyRead.earlyAccess === false &&
      (await json(join(dirname(oldOnly), "openbot-update-preference-early-access-v1.json")).then(
        (v) => v.earlyAccess,
      )) === false,
  );

  const malformedPath = join(root, "update-malformed", UPDATE_PREFERENCE_FILE);
  const malformedSidecar = join(dirname(malformedPath), "openbot-update-preference-early-access-v1.json");
  await mkdir(dirname(malformedPath), { recursive: true });
  await writeFile(malformedPath, "{broken\n");
  await putJson(malformedSidecar, { version: 1, earlyAccess: true });
  const malformed = await Effect.runPromise(readUpdatePreference(malformedPath));
  check(
    "malformed legacy update JSON uses historical defaults and keeps the valid sidecar and bad file",
    malformed.autoDownload &&
      malformed.allowRemoteUpdates &&
      !malformed.autoInstall &&
      malformed.earlyAccess &&
      (await readFile(malformedPath, "utf8")) === "{broken\n",
  );

  const concurrent = join(root, "update-concurrent", UPDATE_PREFERENCE_FILE);
  await mkdir(dirname(concurrent), { recursive: true });
  await Promise.all([
    Effect.runPromise(writeUpdatePreference(concurrent, { autoDownload: false })),
    Effect.runPromise(writeUpdatePreference(concurrent, { earlyAccess: true })),
  ]);
  const concurrentRead = await Effect.runPromise(readUpdatePreference(concurrent));
  check(
    "concurrent legacy and sidecar update writes retain both changes",
    !concurrentRead.autoDownload && concurrentRead.earlyAccess,
  );

  const recovery = join(root, "update-recovery", UPDATE_PREFERENCE_FILE);
  const recoveryDirectory = dirname(recovery);
  const recoverySidecar = join(recoveryDirectory, "openbot-update-preference-early-access-v1.json");
  const journal = join(recoveryDirectory, "openbot-update-preference-transaction-v1.json");
  const targetLegacy = { version: 1, autoDownload: false, allowRemoteUpdates: true, autoInstall: true };
  const targetSidecar = { version: 1, earlyAccess: true };
  const beforeLegacy = { version: 1, autoDownload: true, allowRemoteUpdates: true, autoInstall: false };
  const beforeSidecar = { version: 1, earlyAccess: false };
  await putJson(recovery, beforeLegacy);
  await putJson(recoverySidecar, beforeSidecar);
  await putJson(journal, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeLegacy, targetLegacy),
      earlyAccess: transactionEntry(beforeSidecar, targetSidecar),
    },
  });
  await putJson(recovery, targetLegacy);
  const recovered = await Effect.runPromise(readUpdatePreference(recovery));
  check(
    "restart replays interrupted update legacy-sidecar transaction",
    !recovered.autoDownload &&
      recovered.autoInstall &&
      recovered.earlyAccess &&
      !(await readdir(recoveryDirectory)).includes("openbot-update-preference-transaction-v1.json"),
  );

  const fieldMergePath = join(root, "update-field-merge", UPDATE_PREFERENCE_FILE);
  const fieldMergeDirectory = dirname(fieldMergePath);
  const fieldMergeSidecar = join(fieldMergeDirectory, "openbot-update-preference-early-access-v1.json");
  const fieldMergeJournal = join(fieldMergeDirectory, "openbot-update-preference-transaction-v1.json");
  const fieldMergeBefore = { version: 1, autoDownload: true, allowRemoteUpdates: true, autoInstall: false };
  const fieldMergeTarget = { version: 1, autoDownload: false, allowRemoteUpdates: true, autoInstall: false };
  const fieldMergeSidecarBefore = { version: 1, earlyAccess: false };
  const fieldMergeSidecarTarget = { version: 1, earlyAccess: true };
  await putJson(fieldMergePath, fieldMergeBefore);
  await putJson(fieldMergeSidecar, fieldMergeSidecarBefore);
  await putJson(fieldMergeJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(fieldMergeBefore, fieldMergeTarget),
      earlyAccess: transactionEntry(fieldMergeSidecarBefore, fieldMergeSidecarTarget),
    },
  });
  oldSaveUpdate(fieldMergePath, { autoInstall: true });
  const fieldMerged = await Effect.runPromise(readUpdatePreference(fieldMergePath));
  check(
    "recovery combines the pending autoDownload and earlyAccess changes with an old autoInstall edit",
    !fieldMerged.autoDownload && fieldMerged.earlyAccess && fieldMerged.autoInstall,
  );
  check(
    "independent boolean update edits do not create a conflict copy",
    (await recoveryConflicts(fieldMergeJournal)).length === 0,
  );

  const fieldDeletionPath = join(root, "update-field-deletion", UPDATE_PREFERENCE_FILE);
  const fieldDeletionDirectory = dirname(fieldDeletionPath);
  const fieldDeletionSidecar = join(fieldDeletionDirectory, "openbot-update-preference-early-access-v1.json");
  const fieldDeletionJournal = join(fieldDeletionDirectory, "openbot-update-preference-transaction-v1.json");
  const fieldDeletionBefore = { version: 1, autoDownload: true, allowRemoteUpdates: true, autoInstall: false };
  const fieldDeletionTarget = { version: 1, autoDownload: false, allowRemoteUpdates: true, autoInstall: false };
  await putJson(fieldDeletionPath, fieldDeletionBefore);
  await putJson(fieldDeletionSidecar, fieldMergeSidecarBefore);
  await putJson(fieldDeletionJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(fieldDeletionBefore, fieldDeletionTarget),
      earlyAccess: transactionEntry(fieldMergeSidecarBefore, fieldMergeSidecarTarget),
    },
  });
  await putJson(fieldDeletionPath, { version: 1, allowRemoteUpdates: true, autoInstall: false });
  const fieldDeletion = await Effect.runPromise(readUpdatePreference(fieldDeletionPath));
  check(
    "recovery keeps the old default from an omitted legacy field while applying the independent sidecar change",
    fieldDeletion.autoDownload && fieldDeletion.earlyAccess,
  );

  const invalidFieldsPath = join(root, "update-invalid-fields", UPDATE_PREFERENCE_FILE);
  const invalidFieldsSidecar = join(dirname(invalidFieldsPath), "openbot-update-preference-early-access-v1.json");
  await putJson(invalidFieldsPath, {
    version: 1,
    autoDownload: "invalid",
    allowRemoteUpdates: false,
    autoInstall: true,
    earlyAccess: true,
  });
  const invalidFieldsBefore = await readFile(invalidFieldsPath, "utf8");
  const invalidFields = await Effect.runPromise(readUpdatePreference(invalidFieldsPath));
  check(
    "tagged v0.83 defaults every legacy flag on an invalid required field while inline early access and source bytes survive",
    invalidFields.autoDownload &&
      invalidFields.allowRemoteUpdates &&
      !invalidFields.autoInstall &&
      invalidFields.earlyAccess &&
      (await json(invalidFieldsSidecar)).earlyAccess === true &&
      (await readFile(invalidFieldsPath, "utf8")) === invalidFieldsBefore,
  );

  for (const [name, raw] of [
    ["non-object", "[]\n"],
    [
      "wrong-version",
      `${JSON.stringify({ version: 2, autoDownload: false, allowRemoteUpdates: false, autoInstall: true })}\n`,
    ],
  ] as const) {
    const path = join(root, `update-${name}`, UPDATE_PREFERENCE_FILE);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, raw);
    let loaded: UpdatePreference | null = null;
    try {
      loaded = await Effect.runPromise(readUpdatePreference(path));
    } catch {}
    check(
      `tagged v0.83 defaults all legacy update flags for valid JSON ${name} without rewriting it`,
      loaded?.autoDownload &&
        loaded.allowRemoteUpdates &&
        !loaded.autoInstall &&
        (await readFile(path, "utf8")) === raw,
    );
  }

  const repeatedMergeBefore = { version: 1, autoDownload: true, allowRemoteUpdates: true, autoInstall: false };
  const repeatedMergeTarget = { version: 1, autoDownload: false, allowRemoteUpdates: false, autoInstall: false };
  const repeatedDirectory = join(root, "update-recovery-interrupted-again");
  const repeatedPath = join(repeatedDirectory, UPDATE_PREFERENCE_FILE);
  const repeatedSidecar = join(repeatedDirectory, "openbot-update-preference-early-access-v1.json");
  const repeatedJournal = join(repeatedDirectory, "openbot-update-preference-transaction-v1.json");
  await putJson(repeatedPath, { ...repeatedMergeTarget, autoInstall: true });
  await putJson(repeatedSidecar, fieldMergeSidecarTarget);
  await putJson(repeatedJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(repeatedMergeBefore, repeatedMergeTarget),
      earlyAccess: transactionEntry(fieldMergeSidecarBefore, fieldMergeSidecarTarget),
    },
  });
  const repeatedFirst = await Effect.runPromise(readUpdatePreference(repeatedPath));
  const repeatedSecond = await Effect.runPromise(readUpdatePreference(repeatedPath));
  check(
    "a second interruption during update recovery keeps the fieldwise merge stable",
    !repeatedFirst.autoDownload &&
      !repeatedFirst.allowRemoteUpdates &&
      repeatedFirst.autoInstall &&
      !repeatedSecond.autoDownload &&
      !repeatedSecond.allowRemoteUpdates &&
      repeatedSecond.autoInstall,
  );

  const staleJournalPath = join(root, "update-version-one-journal", UPDATE_PREFERENCE_FILE);
  const staleJournalDir = dirname(staleJournalPath);
  const staleJournal = join(staleJournalDir, "openbot-update-preference-transaction-v1.json");
  await mkdir(staleJournalDir, { recursive: true });
  const oldCurrent = { version: 1, autoDownload: true, allowRemoteUpdates: true, autoInstall: false };
  const oldTarget = { version: 1, autoDownload: false, allowRemoteUpdates: true, autoInstall: true };
  await putJson(staleJournalPath, oldCurrent);
  await putJson(staleJournal, { version: 1, targets: { legacy: oldTarget } });
  await oldSaveUpdate(staleJournalPath, { autoInstall: true });
  await Effect.runPromise(readUpdatePreference(staleJournalPath));
  await assert.rejects(
    Effect.runPromise(writeUpdatePreference(staleJournalPath, { autoDownload: false, earlyAccess: true })),
  );
  check(
    "version-one journal without a before-image stays inert, preserves the old save, and blocks overwrite",
    (await json(staleJournalPath)).autoDownload &&
      (await json(staleJournalPath)).autoInstall &&
      (await readdir(staleJournalDir)).includes("openbot-update-preference-transaction-v1.json"),
  );

  for (let interruptedAfter = 0; interruptedAfter <= 2; interruptedAfter += 1) {
    const directory = join(root, `update-conflict-${interruptedAfter}`);
    const legacyPath = join(directory, UPDATE_PREFERENCE_FILE);
    const sidecarPath = join(directory, "openbot-update-preference-early-access-v1.json");
    const journalPath = join(directory, "openbot-update-preference-transaction-v1.json");
    const before = { version: 1, autoDownload: true, allowRemoteUpdates: true, autoInstall: false };
    const sidecarBefore = { version: 1, earlyAccess: false };
    const target = { version: 1, autoDownload: false, allowRemoteUpdates: true, autoInstall: false };
    const sidecarTarget = { version: 1, earlyAccess: true };
    await mkdir(directory, { recursive: true });
    await putJson(legacyPath, before);
    await putJson(sidecarPath, sidecarBefore);
    await putJson(journalPath, {
      version: 2,
      targets: {
        legacy: transactionEntry(before, target),
        earlyAccess: transactionEntry(sidecarBefore, sidecarTarget),
      },
    });
    if (interruptedAfter >= 1) await putJson(legacyPath, target);
    if (interruptedAfter >= 2) await putJson(sidecarPath, sidecarTarget);
    const deleted = interruptedAfter === 1;
    const oldAutoInstall = true;
    if (deleted) await rm(legacyPath, { force: true });
    else oldSaveUpdate(legacyPath, { autoInstall: oldAutoInstall });
    const loaded = await Effect.runPromise(readUpdatePreference(legacyPath));
    await Effect.runPromise(readUpdatePreference(legacyPath));
    check(
      `recovery preserves an old update ${deleted ? "deletion" : "save"} after ${interruptedAfter} target writes and stays stable on repeat`,
      loaded.earlyAccess &&
        (deleted
          ? !(await readdir(directory)).includes(UPDATE_PREFERENCE_FILE) && loaded.autoDownload && !loaded.autoInstall
          : (await json(legacyPath)).autoInstall === oldAutoInstall &&
            !loaded.autoDownload &&
            loaded.autoInstall === oldAutoInstall),
    );
  }
}

async function testTemplateRollback(): Promise<void> {
  const directory = join(root, "templates");
  const path = join(directory, "email-templates.json");
  const pictures = join(directory, "email-template-pictures");
  const logo = "a".repeat(32);
  const orphanOld = "b".repeat(32);
  const orphanYoung = "c".repeat(32);
  const now = Date.now();
  await makePicture(directory, logo, 48 * 60 * 60 * 1000, now);
  await makePicture(directory, orphanOld, 48 * 60 * 60 * 1000, now);
  await makePicture(directory, orphanYoung, 60 * 60 * 1000, now);
  const sig1: EmailSignature = { id: "sig-one", name: "Sales", text: "old one", updatedAt: 1 };
  const sig2: EmailSignature = { id: "sig-two", name: "Engineering", text: "old two", updatedAt: 1 };
  const inlineCards = [
    { signatureId: sig1.id, card: card(logo) },
    { signatureId: sig2.id, card: card(logo) },
  ];
  await putJson(path, {
    version: 1,
    templates: [],
    signatures: [sig1, sig2],
    defaults: [{ accountId: "acct-a", signatureId: sig1.id }],
    keptPictures: [],
    cards: inlineCards,
  });
  const store = new EmailTemplateStore({ directory });
  await Effect.runPromise(store.load());
  const migratedLegacy = await json(path);
  const cardsSidecar = await json(join(directory, "email-signature-cards-v1.json"));
  check(
    "inline cards migrate with a signature baseline and legacy logo protection",
    cardsSidecar.cards[sig1.id] !== undefined &&
      cardsSidecar.baseline[sig1.id].text === sig1.text &&
      migratedLegacy.keptPictures.includes(logo) &&
      !Object.hasOwn(migratedLegacy, "cards"),
  );

  oldDeleteSignature(path, sig1.id);
  const afterDelete = new EmailTemplateStore({ directory });
  await Effect.runPromise(afterDelete.load());
  const afterDeleteCards = await json(join(directory, "email-signature-cards-v1.json"));
  check(
    "old signature deletion prunes only that card and does not recreate its default",
    !afterDeleteCards.cards[sig1.id] &&
      Boolean(afterDeleteCards.cards[sig2.id]) &&
      afterDelete.library().defaults.every((entry) => entry.signatureId !== sig1.id),
  );

  oldEditSignature(path, sig2.id, { name: sig2.name, text: sig2.text }, 2);
  const afterSameSave = new EmailTemplateStore({ directory });
  await Effect.runPromise(afterSameSave.load());
  const sameSaveSidecar = await json(join(directory, "email-signature-cards-v1.json"));
  check(
    "old same-value signature save changes updatedAt without hiding its card or changing legacy text",
    afterSameSave.card(sig2.id) !== null &&
      afterSameSave.library().signatures.find((entry) => entry.id === sig2.id)?.text === sig2.text &&
      !sameSaveSidecar.stale.includes(sig2.id),
  );

  oldEditSignature(path, sig2.id, { text: "edited by the old build" }, 10);
  const afterEdit = new EmailTemplateStore({ directory });
  await Effect.runPromise(afterEdit.load());
  const preservedSidecar = await json(join(directory, "email-signature-cards-v1.json"));
  check(
    "old text edit stays authoritative while stale card data remains recoverable",
    afterEdit.library().signatures.find((entry) => entry.id === sig2.id)?.text === "edited by the old build" &&
      afterEdit.card(sig2.id) === null &&
      Boolean(preservedSidecar.cards[sig2.id]) &&
      preservedSidecar.stale.includes(sig2.id),
  );

  await Effect.runPromise(
    afterEdit.saveSignature({ id: sig2.id, name: sig2.name, text: "edited by the old build" }, 11),
  );
  const afterUnchangedSave = await json(join(directory, "email-signature-cards-v1.json"));
  const legacyAfterUnchangedSave = await json(path);
  check(
    "an unchanged plain signature save keeps a hidden card, baseline, and its logo safe from old cleanup",
    Boolean(afterUnchangedSave.cards[sig2.id]) &&
      Boolean(afterUnchangedSave.baseline[sig2.id]) &&
      afterUnchangedSave.stale.includes(sig2.id) &&
      legacyAfterUnchangedSave.keptPictures.includes(logo) &&
      (await readFile(join(pictures, `${logo}.png`))).length > 0,
  );

  await Effect.runPromise(
    afterEdit.saveSignature({ id: sig2.id, name: sig2.name, text: "explicit plain text replacement" }, 12),
  );
  const afterPlainReplacement = await json(join(directory, "email-signature-cards-v1.json"));
  check(
    "an explicit plain-text replacement still removes the hidden card and its baseline",
    !afterPlainReplacement.cards[sig2.id] &&
      !afterPlainReplacement.baseline[sig2.id] &&
      !afterPlainReplacement.stale.includes(sig2.id),
  );

  const sameFieldDirectory = join(root, "template-same-signature-field-conflict");
  const sameFieldLegacyPath = join(sameFieldDirectory, "email-templates.json");
  const sameFieldCardsPath = join(sameFieldDirectory, "email-signature-cards-v1.json");
  const sameFieldJournal = join(sameFieldDirectory, "email-template-transaction-v1.json");
  const sameFieldLogo = "b".repeat(32);
  await makePicture(sameFieldDirectory, sameFieldLogo, 48 * 60 * 60 * 1000, now);
  const sameFieldSignature: EmailSignature = {
    id: "same-field-signature",
    name: "Before name",
    text: "Before text",
    updatedAt: 1,
  };
  const sameFieldCandidateSignature: EmailSignature = {
    ...sameFieldSignature,
    name: "Pending name",
    text: "Pending text",
    updatedAt: 2,
  };
  const sameFieldBeforeLibrary = {
    version: 1,
    templates: [],
    signatures: [sameFieldSignature],
    defaults: [],
    keptPictures: [],
  };
  const sameFieldCandidateLibrary = {
    ...sameFieldBeforeLibrary,
    signatures: [sameFieldCandidateSignature],
    keptPictures: [sameFieldLogo],
  };
  const sameFieldBeforeCards = {
    version: 1,
    cards: { [sameFieldSignature.id]: card() },
    baseline: { [sameFieldSignature.id]: { name: sameFieldSignature.name, text: sameFieldSignature.text } },
    stale: [],
  };
  const sameFieldCandidateCards = {
    version: 1,
    cards: { [sameFieldSignature.id]: card(sameFieldLogo) },
    baseline: {
      [sameFieldSignature.id]: {
        name: sameFieldCandidateSignature.name,
        text: sameFieldCandidateSignature.text,
      },
    },
    stale: [],
  };
  await putJson(sameFieldLegacyPath, sameFieldBeforeLibrary);
  await putJson(sameFieldCardsPath, sameFieldBeforeCards);
  await putJson(sameFieldJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(sameFieldBeforeLibrary, sameFieldCandidateLibrary),
      cards: transactionEntry(sameFieldBeforeCards, sameFieldCandidateCards),
    },
  });
  oldEditSignature(sameFieldLegacyPath, sameFieldSignature.id, { name: "Old name" }, 3);
  const sameFieldStore = new EmailTemplateStore({ directory: sameFieldDirectory });
  await Effect.runPromise(sameFieldStore.load());
  const sameFieldRecords = await recoveryConflicts(sameFieldJournal);
  check(
    "same-signature old name remains active while the pending name, card, and logo stay recoverable",
    sameFieldStore.library().signatures[0]?.name === "Old name" &&
      sameFieldStore.library().signatures[0]?.text === "Pending text" &&
      sameFieldStore.card(sameFieldSignature.id) === null &&
      JSON.stringify(sameFieldRecords).includes("Pending name") &&
      JSON.stringify(sameFieldRecords).includes(sameFieldLogo) &&
      (await json(sameFieldLegacyPath)).keptPictures.includes(sameFieldLogo),
  );
  await putJson(sameFieldJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(sameFieldBeforeLibrary, sameFieldCandidateLibrary),
      cards: transactionEntry(sameFieldBeforeCards, sameFieldCandidateCards),
    },
  });
  const sameFieldRepeated = new EmailTemplateStore({ directory: sameFieldDirectory });
  await Effect.runPromise(sameFieldRepeated.load());
  await Effect.runPromise(
    sameFieldRepeated.saveSignature({ id: sameFieldSignature.id, name: "Old name", text: "Pending text" }, now + 1),
  );
  check(
    "same-signature conflict repeats once and later signature writes proceed",
    (await recoveryConflicts(sameFieldJournal)).length === 1 &&
      (await json(sameFieldLegacyPath)).signatures[0]?.name === "Old name" &&
      !(await readdir(sameFieldDirectory)).includes("email-template-transaction-v1.json"),
  );

  const convergentDirectory = join(root, "template-convergent-edit");
  const convergentPath = join(convergentDirectory, "email-templates.json");
  const convergentCards = join(convergentDirectory, "email-signature-cards-v1.json");
  const convergentJournal = join(convergentDirectory, "email-template-transaction-v1.json");
  const convergentBefore = {
    version: 1,
    templates: [],
    signatures: [sameFieldSignature],
    defaults: [],
    keptPictures: [],
  };
  const convergentTarget = {
    ...convergentBefore,
    signatures: [{ ...sameFieldSignature, name: "Agreed name", updatedAt: 2 }],
  };
  const convergentCardFile = { version: 1, cards: {}, baseline: {}, stale: [] };
  await putJson(convergentPath, convergentBefore);
  await putJson(convergentCards, convergentCardFile);
  await putJson(convergentJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(convergentBefore, convergentTarget),
      cards: transactionEntry(convergentCardFile, convergentCardFile),
    },
  });
  oldEditSignature(convergentPath, sameFieldSignature.id, { name: "Agreed name" }, 3);
  await Effect.runPromise(new EmailTemplateStore({ directory: convergentDirectory }).load());
  check(
    "equal old and candidate signature edits converge without a conflict copy",
    (await json(convergentPath)).signatures[0]?.name === "Agreed name" &&
      (await recoveryConflicts(convergentJournal)).length === 0,
  );

  const metadataDirectory = join(root, "template-metadata-only-edit");
  const metadataPath = join(metadataDirectory, "email-templates.json");
  const metadataCards = join(metadataDirectory, "email-signature-cards-v1.json");
  const metadataJournal = join(metadataDirectory, "email-template-transaction-v1.json");
  const metadataTarget = {
    ...convergentBefore,
    signatures: [{ ...sameFieldSignature, updatedAt: 2 }],
  };
  await putJson(metadataPath, convergentBefore);
  await putJson(metadataCards, convergentCardFile);
  await putJson(metadataJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(convergentBefore, metadataTarget),
      cards: transactionEntry(convergentCardFile, convergentCardFile),
    },
  });
  oldEditSignature(metadataPath, sameFieldSignature.id, {}, 3);
  await Effect.runPromise(new EmailTemplateStore({ directory: metadataDirectory }).load());
  check(
    "signature timestamp-only edits do not create a meaningful-field conflict",
    (await json(metadataPath)).signatures[0]?.updatedAt === 3 &&
      (await recoveryConflicts(metadataJournal)).length === 0,
  );

  const nullDefault = oldDecodeTemplate({
    version: 1,
    templates: [],
    signatures: [sig2],
    defaults: [{ accountId: "acct-null", signatureId: null }],
    keptPictures: [],
  });
  check(
    "tagged v0.83 decoder discards a null signature default",
    nullDefault.defaults.length === 0 &&
      oldTemplateSource.includes("entry.signatureId !== null && known.has(entry.signatureId)"),
  );

  const missingLegacyDirectory = join(root, "template-missing-legacy-conflict");
  const missingLegacyPath = join(missingLegacyDirectory, "email-templates.json");
  const missingLegacyCardsPath = join(missingLegacyDirectory, "email-signature-cards-v1.json");
  const missingLegacyJournal = join(missingLegacyDirectory, "email-template-transaction-v1.json");
  const missingLegacyLogo = "c".repeat(32);
  await makePicture(missingLegacyDirectory, missingLegacyLogo, 48 * 60 * 60 * 1000, now);
  const missingLegacyBefore = { version: 1, templates: [], signatures: [], defaults: [], keptPictures: [] };
  const missingLegacySignature: EmailSignature = {
    id: "pending-with-missing-legacy",
    name: "Pending signature",
    text: "Pending text",
    updatedAt: 2,
  };
  const missingLegacyTarget = {
    ...missingLegacyBefore,
    signatures: [missingLegacySignature],
    defaults: [{ accountId: "acct-missing", signatureId: missingLegacySignature.id }],
  };
  const missingLegacyCardsBefore = { version: 1, cards: {}, baseline: {}, stale: [] };
  const missingLegacyCardsTarget = {
    version: 1,
    cards: { [missingLegacySignature.id]: card(missingLegacyLogo) },
    baseline: {
      [missingLegacySignature.id]: { name: missingLegacySignature.name, text: missingLegacySignature.text },
    },
    stale: [],
  };
  await putJson(missingLegacyPath, missingLegacyBefore);
  await putJson(missingLegacyCardsPath, missingLegacyCardsBefore);
  await putJson(missingLegacyJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(missingLegacyBefore, missingLegacyTarget),
      cards: transactionEntry(missingLegacyCardsBefore, missingLegacyCardsTarget),
    },
  });
  await rm(missingLegacyPath, { force: true });
  let missingLegacyLoadError: unknown = null;
  const missingLegacyStore = new EmailTemplateStore({ directory: missingLegacyDirectory });
  try {
    await Effect.runPromise(missingLegacyStore.load());
  } catch (cause) {
    missingLegacyLoadError = cause;
  }
  const missingLegacyConflictAssets = join(preferenceRecoveryConflictDirectory(missingLegacyJournal), "assets");
  const missingLegacyRecords = await recoveryConflicts(missingLegacyJournal);
  check(
    "missing legacy file keeps the empty library active and saves the pending card and logo without publishing an orphan",
    missingLegacyLoadError === null &&
      missingLegacyStore.library().signatures.length === 0 &&
      missingLegacyStore.card(missingLegacySignature.id) === null &&
      !(await json(missingLegacyCardsPath)).cards[missingLegacySignature.id] &&
      JSON.stringify(missingLegacyRecords).includes(missingLegacySignature.id) &&
      JSON.stringify(missingLegacyRecords).includes(missingLegacyLogo) &&
      (await readFile(join(missingLegacyConflictAssets, `${missingLegacyLogo}.png`))).length > 0 &&
      !(await readdir(missingLegacyDirectory)).includes("email-template-transaction-v1.json"),
  );
  await putJson(missingLegacyJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(missingLegacyBefore, missingLegacyTarget),
      cards: transactionEntry(missingLegacyCardsBefore, missingLegacyCardsTarget),
    },
  });
  const missingLegacyRepeated = new EmailTemplateStore({ directory: missingLegacyDirectory });
  await Effect.runPromise(missingLegacyRepeated.load());
  const missingLegacyCleanup = await oldPictureCleanup(
    join(missingLegacyDirectory, "email-template-pictures"),
    oldDecodeTemplate({}),
    now + 72 * 60 * 60 * 1000,
  );
  await Effect.runPromise(
    missingLegacyRepeated.saveSignatureCard({ id: null, name: "Later signature", card: card() }, now + 1),
  );
  check(
    "missing legacy recovery repeats, keeps its recoverable logo after old cleanup, and permits later saves",
    missingLegacyRepeated.library().signatures.length === 1 &&
      missingLegacyRepeated.library().signatures[0]?.name === "Later signature" &&
      (await recoveryConflicts(missingLegacyJournal)).length === 1 &&
      missingLegacyCleanup.deleted.includes(missingLegacyLogo) &&
      (await readFile(join(missingLegacyConflictAssets, `${missingLegacyLogo}.png`))).length > 0 &&
      !(await readdir(missingLegacyDirectory)).includes("email-template-transaction-v1.json"),
  );

  const missingTemplateDirectory = join(root, "template-only-assets-missing-library");
  const missingTemplatePath = join(missingTemplateDirectory, "email-templates.json");
  const missingTemplateCardsPath = join(missingTemplateDirectory, "email-signature-cards-v1.json");
  const missingTemplateJournal = join(missingTemplateDirectory, "email-template-transaction-v1.json");
  const pendingTemplateLogo = "d".repeat(32);
  const pendingTemplatePicture = "f".repeat(32);
  await makePicture(missingTemplateDirectory, pendingTemplateLogo, 48 * 60 * 60 * 1000, now);
  await makePicture(missingTemplateDirectory, pendingTemplatePicture, 48 * 60 * 60 * 1000, now);
  const missingTemplateBefore = { version: 1, templates: [], signatures: [], defaults: [], keptPictures: [] };
  const pendingTemplate: EmailTemplate = {
    id: "pending-template-with-missing-library",
    name: "Pending template",
    subject: "Pending subject",
    text: "Pending text",
    design: "letter",
    color: "#445566",
    logo: { id: pendingTemplateLogo, width: 1, height: 1 },
    picture: { id: pendingTemplatePicture, width: 1, height: 1 },
    updatedAt: 2,
  };
  const missingTemplateTarget = { ...missingTemplateBefore, templates: [pendingTemplate] };
  const missingTemplateCards = { version: 1, cards: {}, baseline: {}, stale: [] };
  await putJson(missingTemplatePath, missingTemplateBefore);
  await putJson(missingTemplateCardsPath, missingTemplateCards);
  await putJson(missingTemplateJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(missingTemplateBefore, missingTemplateTarget),
      cards: transactionEntry(missingTemplateCards, missingTemplateCards),
    },
  });
  await rm(missingTemplatePath, { force: true });
  const missingTemplateStore = new EmailTemplateStore({ directory: missingTemplateDirectory });
  await Effect.runPromise(missingTemplateStore.load());
  const missingTemplateConflictAssets = join(preferenceRecoveryConflictDirectory(missingTemplateJournal), "assets");
  const pendingTemplateBytes = minimalPng();
  const archivedTemplateBytesAfterFirstRecovery = await Promise.all(
    [pendingTemplateLogo, pendingTemplatePicture].map((id) =>
      readFile(join(missingTemplateConflictAssets, `${id}.png`)),
    ),
  );
  check(
    "missing legacy recovery leaves the template inactive and archives its logo and embedded picture bytes",
    missingTemplateStore.library().templates.length === 0 &&
      missingTemplateStore.library().signatures.length === 0 &&
      archivedTemplateBytesAfterFirstRecovery.every((bytes) => bytes.equals(pendingTemplateBytes)) &&
      !(await readdir(missingTemplateDirectory)).includes("email-template-transaction-v1.json"),
  );
  await putJson(missingTemplateJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(missingTemplateBefore, missingTemplateTarget),
      cards: transactionEntry(missingTemplateCards, missingTemplateCards),
    },
  });
  const missingTemplateRepeated = new EmailTemplateStore({ directory: missingTemplateDirectory });
  await Effect.runPromise(missingTemplateRepeated.load());
  await Effect.runPromise(
    missingTemplateRepeated.saveSignature(
      { id: null, name: "Later signature", text: "Later text" },
      now + 72 * 60 * 60 * 1000,
    ),
  );
  const archivedTemplateBytesAfterCleanup = await Promise.all(
    [pendingTemplateLogo, pendingTemplatePicture].map((id) =>
      readFile(join(missingTemplateConflictAssets, `${id}.png`)),
    ),
  );
  check(
    "repeat recovery and later save cleanup keep pending template logo and picture bytes in the conflict archive",
    missingTemplateRepeated.library().templates.length === 0 &&
      missingTemplateRepeated.library().signatures[0]?.name === "Later signature" &&
      archivedTemplateBytesAfterCleanup.every((bytes) => bytes.equals(pendingTemplateBytes)) &&
      !(await readdir(join(missingTemplateDirectory, "email-template-pictures"))).includes(
        `${pendingTemplateLogo}.png`,
      ) &&
      !(await readdir(join(missingTemplateDirectory, "email-template-pictures"))).includes(
        `${pendingTemplatePicture}.png`,
      ) &&
      (await recoveryConflicts(missingTemplateJournal)).length === 1 &&
      !(await readdir(missingTemplateDirectory)).includes("email-template-transaction-v1.json"),
  );

  const templateConflictDirectory = join(root, "template-same-field-asset-conflict");
  const templateConflictPath = join(templateConflictDirectory, "email-templates.json");
  const templateConflictCardsPath = join(templateConflictDirectory, "email-signature-cards-v1.json");
  const templateConflictJournal = join(templateConflictDirectory, "email-template-transaction-v1.json");
  const activeLogo = "1".repeat(32);
  const activePicture = "2".repeat(32);
  const pendingConflictLogo = "3".repeat(32);
  const pendingConflictPicture = "4".repeat(32);
  await Promise.all(
    [activeLogo, activePicture, pendingConflictLogo, pendingConflictPicture].map((id) =>
      makePicture(templateConflictDirectory, id, 48 * 60 * 60 * 1000, now),
    ),
  );
  const templateBefore: EmailTemplate = {
    id: "same-item-template",
    name: "Template",
    subject: "Subject",
    text: "Text",
    design: "letter",
    color: "#445566",
    logo: null,
    picture: null,
    updatedAt: 1,
  };
  const templateIntended: EmailTemplate = {
    ...templateBefore,
    logo: { id: pendingConflictLogo, width: 1, height: 1 },
    picture: { id: pendingConflictPicture, width: 1, height: 1 },
    updatedAt: 2,
  };
  const templateCurrent: EmailTemplate = {
    ...templateBefore,
    logo: { id: activeLogo, width: 1, height: 1 },
    picture: { id: activePicture, width: 1, height: 1 },
    updatedAt: 3,
  };
  const templateConflictBefore = {
    version: 1,
    templates: [templateBefore],
    signatures: [],
    defaults: [],
    keptPictures: [],
  };
  const templateConflictTarget = { ...templateConflictBefore, templates: [templateIntended] };
  const templateConflictCurrent = { ...templateConflictBefore, templates: [templateCurrent] };
  const templateConflictCards = { version: 1, cards: {}, baseline: {}, stale: [] };
  await putJson(templateConflictPath, templateConflictCurrent);
  await putJson(templateConflictCardsPath, templateConflictCards);
  await putJson(templateConflictJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(templateConflictBefore, templateConflictTarget),
      cards: transactionEntry(templateConflictCards, templateConflictCards),
    },
  });
  const templateConflictStore = new EmailTemplateStore({ directory: templateConflictDirectory });
  await Effect.runPromise(templateConflictStore.load());
  const templateConflictAssets = join(preferenceRecoveryConflictDirectory(templateConflictJournal), "assets");
  check(
    "same-field template logo and embedded-picture conflicts keep the old active view and archive candidate bytes",
    templateConflictStore.library().templates[0]?.logo?.id === activeLogo &&
      templateConflictStore.library().templates[0]?.picture?.id === activePicture &&
      (await readFile(join(templateConflictAssets, `${pendingConflictLogo}.png`))).equals(minimalPng()) &&
      (await readFile(join(templateConflictAssets, `${pendingConflictPicture}.png`))).equals(minimalPng()) &&
      !(await json(templateConflictPath)).keptPictures.includes(pendingConflictLogo) &&
      !(await json(templateConflictPath)).keptPictures.includes(pendingConflictPicture),
  );
  await putJson(templateConflictJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(templateConflictBefore, templateConflictTarget),
      cards: transactionEntry(templateConflictCards, templateConflictCards),
    },
  });
  await Effect.runPromise(templateConflictStore.load());
  await Effect.runPromise(
    templateConflictStore.saveSignature(
      { id: null, name: "Later signature", text: "Later text" },
      now + 72 * 60 * 60 * 1000,
    ),
  );
  const templateConflictPictures = await readdir(join(templateConflictDirectory, "email-template-pictures"));
  check(
    "repeated template conflict recovery and later signature save retain candidate assets after cleanup",
    (await readFile(join(templateConflictAssets, `${pendingConflictLogo}.png`))).equals(minimalPng()) &&
      (await readFile(join(templateConflictAssets, `${pendingConflictPicture}.png`))).equals(minimalPng()) &&
      !templateConflictPictures.includes(`${pendingConflictLogo}.png`) &&
      !templateConflictPictures.includes(`${pendingConflictPicture}.png`) &&
      (await recoveryConflicts(templateConflictJournal)).length === 1 &&
      !(await readdir(templateConflictDirectory)).includes("email-template-transaction-v1.json"),
  );

  for (const oldAction of ["edit", "delete"] as const) {
    const pendingDirectory = join(root, `template-pending-card-${oldAction}`);
    const pendingLegacyPath = join(pendingDirectory, "email-templates.json");
    const pendingCardsPath = join(pendingDirectory, "email-signature-cards-v1.json");
    const pendingJournalPath = join(pendingDirectory, "email-template-transaction-v1.json");
    const pendingPictures = join(pendingDirectory, "email-template-pictures");
    const pendingLogo = (oldAction === "edit" ? "d" : "e").repeat(32);
    await makePicture(pendingDirectory, pendingLogo, 48 * 60 * 60 * 1000, now);
    const legacySignature: EmailSignature = {
      id: `legacy-signature-${oldAction}`,
      name: "Legacy signature",
      text: "legacy text",
      updatedAt: 1,
    };
    const pendingSignature: EmailSignature = {
      id: `pending-signature-${oldAction}`,
      name: "Pending signature",
      text: "Pending card text",
      updatedAt: 2,
    };
    const legacyTemplate: EmailTemplate = {
      id: `legacy-template-${oldAction}`,
      design: "letter",
      color: "#445566",
      logo: null,
      picture: null,
      name: "Legacy template",
      subject: "Legacy subject",
      text: "Legacy body",
      updatedAt: 1,
    };
    const pendingTemplate: EmailTemplate = {
      id: `pending-template-${oldAction}`,
      design: "card",
      color: "#556677",
      logo: { id: pendingLogo, width: 1, height: 1 },
      picture: null,
      name: "Pending template",
      subject: "Pending subject",
      text: "Pending body",
      updatedAt: 2,
    };
    const beforeLibrary = {
      version: 1,
      templates: [legacyTemplate],
      signatures: [legacySignature],
      defaults: [{ accountId: "acct-legacy", signatureId: legacySignature.id }],
      keptPictures: [],
    };
    const targetLibrary = {
      version: 1,
      templates: [legacyTemplate, pendingTemplate],
      signatures: [legacySignature, pendingSignature],
      defaults: [{ accountId: "acct-legacy", signatureId: pendingSignature.id }],
      keptPictures: [pendingLogo],
    };
    const beforeCards = { version: 1, cards: {}, baseline: {}, stale: [] };
    const targetCards = {
      version: 1,
      cards: { [pendingSignature.id]: card(pendingLogo) },
      baseline: { [pendingSignature.id]: { name: pendingSignature.name, text: pendingSignature.text } },
      stale: [],
    };
    await putJson(pendingLegacyPath, beforeLibrary);
    await putJson(pendingCardsPath, beforeCards);
    await putJson(pendingJournalPath, {
      version: 2,
      targets: {
        legacy: transactionEntry(beforeLibrary, targetLibrary),
        cards: transactionEntry(beforeCards, targetCards),
      },
    });
    oldSaveTemplateLibrary(pendingLegacyPath, (current) => ({
      ...current,
      templates:
        oldAction === "delete"
          ? []
          : current.templates.map((entry) =>
              entry.id === legacyTemplate.id ? { ...entry, text: "Edited by the old build" } : entry,
            ),
      signatures:
        oldAction === "delete"
          ? []
          : current.signatures.map((entry) =>
              entry.id === legacySignature.id ? { ...entry, text: "Edited by the old build" } : entry,
            ),
      defaults: oldAction === "delete" ? [] : [{ accountId: "acct-legacy", signatureId: legacySignature.id }],
    }));
    const pendingStore = new EmailTemplateStore({ directory: pendingDirectory });
    await Effect.runPromise(pendingStore.load());
    const firstPendingLibrary = pendingStore.library();
    const firstPendingCards = await json(pendingCardsPath);
    check(
      `pending template and card B survive an old ${oldAction} of A with scoped default edits`,
      firstPendingLibrary.templates.some((entry) => entry.id === pendingTemplate.id) &&
        firstPendingLibrary.signatures.some((entry) => entry.id === pendingSignature.id) &&
        (oldAction === "delete"
          ? !firstPendingLibrary.templates.some((entry) => entry.id === legacyTemplate.id) &&
            !firstPendingLibrary.signatures.some((entry) => entry.id === legacySignature.id)
          : firstPendingLibrary.templates.find((entry) => entry.id === legacyTemplate.id)?.text ===
              "Edited by the old build" &&
            firstPendingLibrary.signatures.find((entry) => entry.id === legacySignature.id)?.text ===
              "Edited by the old build") &&
        firstPendingLibrary.defaults.some(
          (entry) => entry.accountId === "acct-legacy" && entry.signatureId === pendingSignature.id,
        ) &&
        pendingStore.card(pendingSignature.id) !== null &&
        Boolean(firstPendingCards.cards[pendingSignature.id]) &&
        (await json(pendingLegacyPath)).keptPictures.includes(pendingLogo),
    );
    await putJson(pendingJournalPath, {
      version: 2,
      targets: {
        legacy: transactionEntry(beforeLibrary, targetLibrary),
        cards: transactionEntry(beforeCards, targetCards),
      },
    });
    await putJson(pendingCardsPath, beforeCards);
    const repeatedPendingStore = new EmailTemplateStore({ directory: pendingDirectory });
    await Effect.runPromise(repeatedPendingStore.load());
    const repeatedPending = repeatedPendingStore.library();
    const pendingCleanup = await oldPictureCleanup(
      pendingPictures,
      oldDecodeTemplate(await json(pendingLegacyPath)),
      now + 72 * 60 * 60 * 1000,
    );
    check(
      `repeated recovery after an old ${oldAction} keeps B's card and protects its aged logo`,
      repeatedPending.signatures.some((entry) => entry.id === pendingSignature.id) &&
        repeatedPendingStore.card(pendingSignature.id) !== null &&
        repeatedPending.defaults.some((entry) => entry.accountId === "acct-legacy") &&
        !pendingCleanup.deleted.includes(pendingLogo) &&
        !(await readdir(pendingDirectory)).includes("email-template-transaction-v1.json"),
    );
  }

  const deletedConflictDirectory = join(root, "template-edit-delete-conflict");
  const deletedConflictPath = join(deletedConflictDirectory, "email-templates.json");
  const deletedConflictCardsPath = join(deletedConflictDirectory, "email-signature-cards-v1.json");
  const deletedConflictJournal = join(deletedConflictDirectory, "email-template-transaction-v1.json");
  const deletedConflictLogo = "f".repeat(32);
  await makePicture(deletedConflictDirectory, deletedConflictLogo, 48 * 60 * 60 * 1000, now);
  const deletedConflictSignature: EmailSignature = {
    id: "delete-conflict-signature",
    name: "Before delete",
    text: "Before text",
    updatedAt: 1,
  };
  const editedConflictSignature: EmailSignature = {
    ...deletedConflictSignature,
    name: "Pending edit",
    text: "Pending text",
    updatedAt: 2,
  };
  const deletedConflictBefore = {
    version: 1,
    templates: [],
    signatures: [deletedConflictSignature],
    defaults: [{ accountId: "acct-delete", signatureId: deletedConflictSignature.id }],
    keptPictures: [],
  };
  const deletedConflictTarget = {
    ...deletedConflictBefore,
    signatures: [editedConflictSignature],
    keptPictures: [deletedConflictLogo],
  };
  const deletedConflictBeforeCards = {
    version: 1,
    cards: { [deletedConflictSignature.id]: card() },
    baseline: {
      [deletedConflictSignature.id]: {
        name: deletedConflictSignature.name,
        text: deletedConflictSignature.text,
      },
    },
    stale: [],
  };
  const deletedConflictTargetCards = {
    version: 1,
    cards: { [deletedConflictSignature.id]: card(deletedConflictLogo) },
    baseline: {
      [deletedConflictSignature.id]: { name: editedConflictSignature.name, text: editedConflictSignature.text },
    },
    stale: [],
  };
  await putJson(deletedConflictPath, deletedConflictBefore);
  await putJson(deletedConflictCardsPath, deletedConflictBeforeCards);
  await putJson(deletedConflictJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(deletedConflictBefore, deletedConflictTarget),
      cards: transactionEntry(deletedConflictBeforeCards, deletedConflictTargetCards),
    },
  });
  oldDeleteSignature(deletedConflictPath, deletedConflictSignature.id);
  const deletedConflictStore = new EmailTemplateStore({ directory: deletedConflictDirectory });
  await Effect.runPromise(deletedConflictStore.load());
  const deletedConflictSidecar = await json(deletedConflictCardsPath);
  const deletedConflictRecords = await recoveryConflicts(deletedConflictJournal);
  const deletedConflictCleanup = await oldPictureCleanup(
    join(deletedConflictDirectory, "email-template-pictures"),
    oldDecodeTemplate(await json(deletedConflictPath)),
    now + 72 * 60 * 60 * 1000,
  );
  check(
    "old signature deletion stays active while the pending edit, card, and logo move to durable conflict storage",
    deletedConflictStore.library().signatures.length === 0 &&
      deletedConflictStore.card(deletedConflictSignature.id) === null &&
      !deletedConflictSidecar.cards[deletedConflictSignature.id] &&
      JSON.stringify(deletedConflictRecords).includes("Pending edit") &&
      JSON.stringify(deletedConflictRecords).includes(deletedConflictLogo) &&
      (await json(deletedConflictPath)).keptPictures.includes(deletedConflictLogo) &&
      !deletedConflictCleanup.deleted.includes(deletedConflictLogo) &&
      !(await readdir(deletedConflictDirectory)).includes("email-template-transaction-v1.json"),
  );
  await putJson(deletedConflictJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(deletedConflictBefore, deletedConflictTarget),
      cards: transactionEntry(deletedConflictBeforeCards, deletedConflictTargetCards),
    },
  });
  await Effect.runPromise(new EmailTemplateStore({ directory: deletedConflictDirectory }).load());
  check(
    "repeated signature delete recovery reuses its durable conflict and keeps the deletion active",
    (await recoveryConflicts(deletedConflictJournal)).length === 1 &&
      (await json(deletedConflictPath)).signatures.length === 0 &&
      !(await readdir(deletedConflictDirectory)).includes("email-template-transaction-v1.json"),
  );
  const postConflictStore = new EmailTemplateStore({ directory: deletedConflictDirectory });
  await Effect.runPromise(postConflictStore.load());
  await Effect.runPromise(
    postConflictStore.saveSignatureCard({ id: null, name: "New signature", card: card(deletedConflictLogo) }, now + 1),
  );
  check(
    "a later signature and card write succeeds after the conflict is stored",
    (await json(deletedConflictPath)).signatures.length === 1 &&
      Object.keys((await json(deletedConflictCardsPath)).cards).length === 1,
  );

  const capacityDirectory = join(root, "template-capacity-conflict");
  const capacityPath = join(capacityDirectory, "email-templates.json");
  const capacityCardsPath = join(capacityDirectory, "email-signature-cards-v1.json");
  const capacityJournal = join(capacityDirectory, "email-template-transaction-v1.json");
  const capacityLogo = "e".repeat(32);
  await makePicture(capacityDirectory, capacityLogo, 48 * 60 * 60 * 1000, now);
  const capacityBeforeSignatures: EmailSignature[] = Array.from({ length: 49 }, (_, index) => ({
    id: `base-signature-${index}`,
    name: `Base ${index}`,
    text: `Base text ${index}`,
    updatedAt: 1,
  }));
  const candidateCapacitySignature: EmailSignature = {
    id: "pending-capacity-signature",
    name: "Pending B",
    text: "Pending B text",
    updatedAt: 2,
  };
  const oldCapacitySignature: EmailSignature = {
    id: "old-capacity-signature",
    name: "Old A",
    text: "Old A text",
    updatedAt: 2,
  };
  const capacityBefore = {
    version: 1,
    templates: [],
    signatures: capacityBeforeSignatures,
    defaults: [],
    keptPictures: [],
  };
  const capacityTarget = {
    ...capacityBefore,
    signatures: [...capacityBeforeSignatures, candidateCapacitySignature],
    keptPictures: [capacityLogo],
  };
  const capacityOldCurrent = {
    ...capacityBefore,
    signatures: [...capacityBeforeSignatures, oldCapacitySignature],
  };
  const capacityBeforeCards = { version: 1, cards: {}, baseline: {}, stale: [] };
  const capacityTargetCards = {
    version: 1,
    cards: { [candidateCapacitySignature.id]: card(capacityLogo) },
    baseline: {
      [candidateCapacitySignature.id]: {
        name: candidateCapacitySignature.name,
        text: candidateCapacitySignature.text,
      },
    },
    stale: [],
  };
  await putJson(capacityPath, capacityBefore);
  await putJson(capacityCardsPath, capacityBeforeCards);
  await putJson(capacityJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(capacityBefore, capacityTarget),
      cards: transactionEntry(capacityBeforeCards, capacityTargetCards),
    },
  });
  oldSaveTemplateLibrary(capacityPath, () => capacityOldCurrent);
  const capacityStore = new EmailTemplateStore({ directory: capacityDirectory });
  await Effect.runPromise(capacityStore.load());
  const capacityActive = await json(capacityPath);
  const capacitySidecar = await json(capacityCardsPath);
  const capacityConflicts = await recoveryConflicts(capacityJournal);
  check(
    "signature capacity keeps old A active and stores pending B with its card without an orphan or retained journal",
    capacityStore.library().signatures.length === 50 &&
      capacityStore.library().signatures.some((signature) => signature.id === oldCapacitySignature.id) &&
      !capacityStore.library().signatures.some((signature) => signature.id === candidateCapacitySignature.id) &&
      !capacitySidecar.cards[candidateCapacitySignature.id] &&
      JSON.stringify(capacityConflicts).includes(candidateCapacitySignature.id) &&
      JSON.stringify(capacityConflicts).includes(capacityLogo) &&
      capacityActive.keptPictures.includes(capacityLogo) &&
      !(await readdir(capacityDirectory)).includes("email-template-transaction-v1.json"),
  );
  await putJson(capacityJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(capacityBefore, capacityTarget),
      cards: transactionEntry(capacityBeforeCards, capacityTargetCards),
    },
  });
  await Effect.runPromise(new EmailTemplateStore({ directory: capacityDirectory }).load());
  check(
    "interrupted capacity recovery does not duplicate its conflict or publish B's card",
    (await recoveryConflicts(capacityJournal)).length === 1 &&
      !(await json(capacityCardsPath)).cards[candidateCapacitySignature.id] &&
      !(await readdir(capacityDirectory)).includes("email-template-transaction-v1.json"),
  );
  const capacityPictureCleanup = await oldPictureCleanup(
    join(capacityDirectory, "email-template-pictures"),
    oldDecodeTemplate(await json(capacityPath)),
    now + 72 * 60 * 60 * 1000,
  );
  const capacityAfterRepeat = new EmailTemplateStore({ directory: capacityDirectory });
  await Effect.runPromise(capacityAfterRepeat.load());
  const activeOldSignature = capacityAfterRepeat
    .library()
    .signatures.find((signature) => signature.id === oldCapacitySignature.id);
  if (!activeOldSignature) throw new Error("Missing active old signature after capacity recovery");
  await Effect.runPromise(
    capacityAfterRepeat.saveSignatureCard(
      { id: activeOldSignature.id, name: activeOldSignature.name, card: card(capacityLogo) },
      now + 1,
    ),
  );
  check(
    "aged pending B logo survives cleanup and later multi-file card writes proceed",
    !capacityPictureCleanup.deleted.includes(capacityLogo) &&
      Object.hasOwn((await json(capacityCardsPath)).cards, oldCapacitySignature.id) &&
      !(await readdir(capacityDirectory)).includes("email-template-transaction-v1.json"),
  );

  const cleanup = await oldPictureCleanup(pictures, oldDecodeTemplate(await json(path)), now);
  check(
    "old 24-hour logo cleanup preserves protected shared logos and ages only unkept assets",
    !cleanup.deleted.includes(logo) && cleanup.deleted.includes(orphanOld) && cleanup.retained.includes(orphanYoung),
  );

  const noBaselineDirectory = join(root, "template-no-baseline");
  const noBaselinePath = join(noBaselineDirectory, "email-templates.json");
  await putJson(noBaselinePath, { version: 1, templates: [], signatures: [sig2], defaults: [], keptPictures: [] });
  await putJson(join(noBaselineDirectory, "email-signature-cards-v1.json"), {
    version: 1,
    cards: { [sig2.id]: card() },
  });
  const noBaseline = new EmailTemplateStore({ directory: noBaselineDirectory });
  await Effect.runPromise(noBaseline.load());
  const noBaselineSidecar = await json(join(noBaselineDirectory, "email-signature-cards-v1.json"));
  check(
    "card sidecar without a baseline keeps the data but hides it as stale",
    noBaseline.card(sig2.id) === null &&
      Boolean(noBaselineSidecar.cards[sig2.id]) &&
      noBaselineSidecar.stale.includes(sig2.id),
  );

  const badDirectory = join(root, "template-malformed");
  const badPath = join(badDirectory, "email-templates.json");
  await putJson(badPath, { version: 1, templates: [], signatures: [sig2], defaults: [], keptPictures: [] });
  const badCardPath = join(badDirectory, "email-signature-cards-v1.json");
  await writeFile(badCardPath, "not-json\n");
  await assert.rejects(Effect.runPromise(new EmailTemplateStore({ directory: badDirectory }).load()));
  check(
    "malformed card sidecar is never replaced with an empty library",
    (await readFile(badCardPath, "utf8")) === "not-json\n" && (await json(badPath)).signatures[0].id === sig2.id,
  );

  const saveDirectory = join(root, "template-card-save");
  const saveLogo = "d".repeat(32);
  await makePicture(saveDirectory, saveLogo, 48 * 60 * 60 * 1000, now);
  const saver = new EmailTemplateStore({ directory: saveDirectory });
  await Effect.runPromise(saver.load());
  await Effect.runPromise(saver.saveSignatureCard({ id: null, name: "Card", card: card(saveLogo) }, now));
  const savedLegacy = await json(join(saveDirectory, "email-templates.json"));
  const savedCards = await json(join(saveDirectory, "email-signature-cards-v1.json"));
  check(
    "saving a card durably records its logo in legacy keptPictures before sidecar publication",
    savedLegacy.keptPictures.includes(saveLogo) && Object.keys(savedCards.cards).length === 1,
  );

  const interruptedDirectory = join(root, "template-interrupted");
  const interruptedPath = join(interruptedDirectory, "email-templates.json");
  const interruptedCardsPath = join(interruptedDirectory, "email-signature-cards-v1.json");
  await putJson(interruptedPath, { version: 1, templates: [], signatures: [sig2], defaults: [], keptPictures: [] });
  await putJson(interruptedCardsPath, { version: 1, cards: {}, baseline: {}, stale: [] });
  const finalLegacy = savedLegacy;
  const finalCards = savedCards;
  const journalPath = join(interruptedDirectory, "email-template-transaction-v1.json");
  const beforeLegacy = await json(interruptedPath);
  const beforeCards = await json(interruptedCardsPath);
  await putJson(journalPath, {
    version: 2,
    targets: {
      legacy: transactionEntry(beforeLegacy, finalLegacy),
      cards: transactionEntry(beforeCards, finalCards),
    },
  });
  await putJson(interruptedPath, finalLegacy);
  const restarted = new EmailTemplateStore({ directory: interruptedDirectory });
  await Effect.runPromise(restarted.load());
  check(
    "restart recovers a card-save journal interrupted after legacy logo protection",
    Object.keys((await json(interruptedCardsPath)).cards).length === 1 &&
      (await json(interruptedPath)).keptPictures.includes(saveLogo),
  );

  const templateRecoveryDirectory = join(root, "template-recovery-logo");
  const templateRecoveryLegacy = join(templateRecoveryDirectory, "email-templates.json");
  const templateRecoveryCards = join(templateRecoveryDirectory, "email-signature-cards-v1.json");
  const templateRecoveryJournal = join(templateRecoveryDirectory, "email-template-transaction-v1.json");
  const templateRecoveryLogo = "e".repeat(32);
  await makePicture(templateRecoveryDirectory, templateRecoveryLogo, 48 * 60 * 60 * 1000, now);
  const templateRecoverySignature: EmailSignature = {
    id: "signature-recovery-logo",
    name: "Recovery",
    text: "legacy text",
    updatedAt: 1,
  };
  const templateRecoveryBefore = {
    version: 1,
    templates: [],
    signatures: [templateRecoverySignature],
    defaults: [],
    keptPictures: [],
  };
  const templateRecoveryTarget = {
    ...templateRecoveryBefore,
    keptPictures: [templateRecoveryLogo],
  };
  const templateRecoveryCardsBefore = { version: 1, cards: {}, baseline: {}, stale: [] };
  const templateRecoveryCardsTarget = {
    version: 1,
    cards: { [templateRecoverySignature.id]: card(templateRecoveryLogo) },
    baseline: {
      [templateRecoverySignature.id]: { name: templateRecoverySignature.name, text: templateRecoverySignature.text },
    },
    stale: [],
  };
  await putJson(templateRecoveryLegacy, templateRecoveryBefore);
  await putJson(templateRecoveryCards, templateRecoveryCardsBefore);
  await putJson(templateRecoveryJournal, {
    version: 2,
    targets: {
      legacy: transactionEntry(templateRecoveryBefore, templateRecoveryTarget),
      cards: transactionEntry(templateRecoveryCardsBefore, templateRecoveryCardsTarget),
    },
  });
  oldEditSignature(templateRecoveryLegacy, templateRecoverySignature.id, { text: templateRecoverySignature.text }, 2);
  await Effect.runPromise(recoverEmailTemplateTransaction(templateRecoveryDirectory));
  const immediatelyRecoveredLegacy = await json(templateRecoveryLegacy);
  const journalRemoved = !(await readdir(templateRecoveryDirectory)).includes("email-template-transaction-v1.json");
  oldEditSignature(templateRecoveryLegacy, templateRecoverySignature.id, { text: templateRecoverySignature.text }, 3);
  const cleanupAfterRecovery = await oldPictureCleanup(
    join(templateRecoveryDirectory, "email-template-pictures"),
    oldDecodeTemplate(await json(templateRecoveryLegacy)),
    now,
  );
  check(
    "template recovery protects card logos before publishing cards and removing the journal",
    journalRemoved &&
      immediatelyRecoveredLegacy.keptPictures.includes(templateRecoveryLogo) &&
      !cleanupAfterRecovery.deleted.includes(templateRecoveryLogo),
  );

  for (let interruptedAfter = 0; interruptedAfter <= 2; interruptedAfter += 1) {
    for (const deleted of [false, true]) {
      const conflictDirectory = join(root, `template-conflict-${interruptedAfter}-${deleted ? "delete" : "edit"}`);
      const legacyPath = join(conflictDirectory, "email-templates.json");
      const cardsPath = join(conflictDirectory, "email-signature-cards-v1.json");
      const conflictJournal = join(conflictDirectory, "email-template-transaction-v1.json");
      const signature: EmailSignature = {
        id: `rollback-signature-${interruptedAfter}-${deleted ? "d" : "e"}`,
        name: "Before",
        text: "before text",
        updatedAt: 1,
      };
      const targetSignature = { ...signature, name: "Candidate", text: "candidate text", updatedAt: 2 };
      const before = { version: 1, templates: [], signatures: [signature], defaults: [], keptPictures: [] };
      const target = { version: 1, templates: [], signatures: [targetSignature], defaults: [], keptPictures: [] };
      const beforeCards = {
        version: 1,
        cards: { [signature.id]: card() },
        baseline: { [signature.id]: { name: signature.name, text: signature.text, updatedAt: signature.updatedAt } },
        stale: [],
      };
      const targetCards = {
        version: 1,
        cards: { [signature.id]: card() },
        baseline: {
          [signature.id]: {
            name: targetSignature.name,
            text: targetSignature.text,
            updatedAt: targetSignature.updatedAt,
          },
        },
        stale: [],
      };
      await mkdir(conflictDirectory, { recursive: true });
      await putJson(legacyPath, before);
      await putJson(cardsPath, beforeCards);
      await putJson(conflictJournal, {
        version: 2,
        targets: {
          legacy: transactionEntry(before, target),
          cards: transactionEntry(beforeCards, targetCards),
        },
      });
      if (interruptedAfter >= 1) await putJson(legacyPath, target);
      if (interruptedAfter >= 2) await putJson(cardsPath, targetCards);
      if (deleted) oldDeleteSignature(legacyPath, signature.id);
      else oldEditSignature(legacyPath, signature.id, { text: "old build text" }, 20);
      const recovered = new EmailTemplateStore({ directory: conflictDirectory });
      await Effect.runPromise(recovered.load());
      const firstText = recovered.library().signatures.find((entry) => entry.id === signature.id)?.text;
      const firstCard = recovered.card(signature.id);
      await Effect.runPromise(new EmailTemplateStore({ directory: conflictDirectory }).load());
      const recoveredCards = await json(cardsPath);
      check(
        `template recovery preserves an old signature ${deleted ? "deletion" : "edit"} after ${interruptedAfter} target writes and stays stable on repeat`,
        deleted
          ? firstText === undefined && firstCard === null && !recoveredCards.cards[signature.id]
          : firstText === "old build text" && firstCard === null && Boolean(recoveredCards.cards[signature.id]),
      );
    }
  }
}

function notificationExceptionWithDetails(agentId: string) {
  return {
    ...notificationException("agent", agentId, "custom", ["reply", "workflow"]),
    devices: { computer: true, phone: false },
    mute: { until: 9_999_999_999_999 },
  } as const;
}

async function testNotificationRollback(): Promise<void> {
  const directory = join(root, "notifications");
  await mkdir(directory, { recursive: true });
  const levelsPath = join(directory, "openbot-agent-notification-levels-v1.json");
  const rulesPath = join(directory, "openbot-notification-rules-v1.json");
  const levels = new AgentNotificationLevelStore(levelsPath);
  const rules = new NotificationRulesStore(rulesPath, levels);
  await Effect.runPromise(rules.load());
  await Promise.all([
    Effect.runPromise(rules.setException("member-a", notificationExceptionWithDetails("agent-a"))),
    Effect.runPromise(
      rules.setException("member-b", {
        ...notificationException("agent", "agent-b", "custom", ["reply"]),
        devices: { computer: false, phone: true },
        mute: { until: 9_999_999_999_999 },
      }),
    ),
    Effect.runPromise(
      rules.setException("deleted-member", notificationException("agent", "agent-d", "custom", ["reply"])),
    ),
  ]);
  const baselinePath = join(directory, "openbot-notification-rules-legacy-baseline-v1.json");
  check(
    "rich notification writes establish an external legacy baseline",
    (await json(baselinePath)).members["member-a"]?.present === true,
  );

  oldSetAgentLevel(levelsPath, "member-a", "agent-a", "needs-me");
  oldSetAgentLevel(levelsPath, "member-b", "agent-b", null);
  oldRemoveNotificationMember(levelsPath, "deleted-member");
  const reloadedLevels = new AgentNotificationLevelStore(levelsPath);
  const reloadedRules = new NotificationRulesStore(rulesPath, reloadedLevels);
  await Effect.runPromise(reloadedRules.load());
  const memberA = reloadedRules.savedRules("member-a")?.exceptions.find((entry) => entry.id === "agent-a");
  const memberB = reloadedRules.savedRules("member-b")?.exceptions.find((entry) => entry.id === "agent-b");
  check(
    "changed coarse level is authoritative while finer kinds, device and mute settings survive",
    memberA?.level === "needs-me" &&
      memberA.kinds.join(",") === "reply,workflow" &&
      !memberA.devices.phone &&
      memberA.mute?.until === 9_999_999_999_999,
  );
  check(
    "old null removal remains as a default exception carrying recoverable fine settings",
    memberB?.level === "default" &&
      memberB.kinds.join(",") === "reply" &&
      !memberB.devices.computer &&
      memberB.mute?.until === 9_999_999_999_999,
  );
  const deletedRules = reloadedRules.savedRules("deleted-member");
  check(
    "an absent old member level is not projected back, while its fine settings remain recoverable",
    deletedRules?.exceptions.some(
      (entry) => entry.id === "agent-d" && entry.level === "default" && entry.kinds[0] === "reply",
    ) === true &&
      !(await json(levelsPath)).members["deleted-member"] &&
      (await json(baselinePath)).members["deleted-member"]?.present === false,
  );
  const deletionRestart = new NotificationRulesStore(rulesPath, new AgentNotificationLevelStore(levelsPath));
  await Effect.runPromise(deletionRestart.load());
  check(
    "the next restart does not resurrect an absent notification-level snapshot",
    !(await json(levelsPath)).members["deleted-member"],
  );

  const sameFieldDirectory = join(root, "notifications-same-field-conflict");
  await mkdir(sameFieldDirectory, { recursive: true });
  const sameFieldLevelsPath = join(sameFieldDirectory, "openbot-agent-notification-levels-v1.json");
  const sameFieldRulesPath = join(sameFieldDirectory, "openbot-notification-rules-v1.json");
  const sameFieldBaselinePath = join(sameFieldDirectory, "openbot-notification-rules-legacy-baseline-v1.json");
  const sameFieldJournalPath = join(sameFieldDirectory, "openbot-notification-rules-transaction-v1.json");
  const sameFieldLevels = new AgentNotificationLevelStore(sameFieldLevelsPath);
  const sameFieldRules = new NotificationRulesStore(sameFieldRulesPath, sameFieldLevels);
  await Effect.runPromise(sameFieldRules.load());
  await Effect.runPromise(
    sameFieldRules.setException("same-field-member", notificationException("agent", "same-agent", "all", ["reply"])),
  );
  const sameFieldBefore = {
    rules: await json(sameFieldRulesPath),
    levels: await json(sameFieldLevelsPath),
    baseline: await json(sameFieldBaselinePath),
  };
  await Effect.runPromise(
    sameFieldRules.setException(
      "same-field-member",
      notificationException("agent", "same-agent", "needs-me", ["reply"]),
    ),
  );
  const sameFieldTarget = {
    rules: await json(sameFieldRulesPath),
    levels: await json(sameFieldLevelsPath),
    baseline: await json(sameFieldBaselinePath),
  };
  await putJson(sameFieldRulesPath, sameFieldBefore.rules);
  await putJson(sameFieldLevelsPath, sameFieldBefore.levels);
  await putJson(sameFieldBaselinePath, sameFieldBefore.baseline);
  await putJson(sameFieldJournalPath, {
    version: 2,
    targets: {
      rules: transactionEntry(sameFieldBefore.rules, sameFieldTarget.rules),
      levels: transactionEntry(sameFieldBefore.levels, sameFieldTarget.levels),
      baseline: transactionEntry(sameFieldBefore.baseline, sameFieldTarget.baseline),
    },
  });
  oldSetAgentLevel(sameFieldLevelsPath, "same-field-member", "same-agent", "nothing");
  const sameFieldReload = new NotificationRulesStore(
    sameFieldRulesPath,
    new AgentNotificationLevelStore(sameFieldLevelsPath),
  );
  await Effect.runPromise(sameFieldReload.load());
  check(
    "old notification level stays active while the displaced pending scope is recoverable",
    sameFieldReload.savedRules("same-field-member")?.exceptions.find((entry) => entry.id === "same-agent")?.level ===
      "nothing" &&
      JSON.stringify(await recoveryConflicts(sameFieldJournalPath)).includes("needs-me") &&
      !(await readdir(sameFieldDirectory)).includes("openbot-notification-rules-transaction-v1.json"),
  );
  await putJson(sameFieldJournalPath, {
    version: 2,
    targets: {
      rules: transactionEntry(sameFieldBefore.rules, sameFieldTarget.rules),
      levels: transactionEntry(sameFieldBefore.levels, sameFieldTarget.levels),
      baseline: transactionEntry(sameFieldBefore.baseline, sameFieldTarget.baseline),
    },
  });
  const sameFieldRepeated = new NotificationRulesStore(
    sameFieldRulesPath,
    new AgentNotificationLevelStore(sameFieldLevelsPath),
  );
  await Effect.runPromise(sameFieldRepeated.load());
  await Effect.runPromise(
    sameFieldRepeated.setException(
      "same-field-member",
      notificationException("agent", "later-agent", "all", ["reply"]),
    ),
  );
  check(
    "notification same-scope conflicts repeat once and later rich writes proceed",
    sameFieldRepeated
      .savedRules("same-field-member")
      ?.exceptions.some((entry) => entry.id === "same-agent" && entry.level === "nothing") === true &&
      sameFieldRepeated.savedRules("same-field-member")?.exceptions.some((entry) => entry.id === "later-agent") ===
        true &&
      (await recoveryConflicts(sameFieldJournalPath)).length === 1 &&
      !(await readdir(sameFieldDirectory)).includes("openbot-notification-rules-transaction-v1.json"),
  );

  const invalidDirectory = join(root, "notifications-invalid-member");
  const invalidLevelsPath = join(invalidDirectory, "openbot-agent-notification-levels-v1.json");
  const invalidRulesPath = join(invalidDirectory, "openbot-notification-rules-v1.json");
  await mkdir(invalidDirectory, { recursive: true });
  await putJson(invalidLevelsPath, {
    version: 2,
    members: {
      valid: { server: "needs-me", agents: { "agent-valid": "all" } },
      invalid: { server: "nothing", agents: "damaged" },
    },
  });
  const tolerantLevels = new AgentNotificationLevelStore(invalidLevelsPath);
  const tolerantRules = new NotificationRulesStore(invalidRulesPath, tolerantLevels);
  await Effect.runPromise(tolerantRules.load());
  await Effect.runPromise(
    tolerantRules.setException("valid", notificationException("agent", "agent-new", "custom", ["reply"])),
  );
  const invalidAfterWrite = await json(invalidLevelsPath);
  check(
    "an invalid notification member does not block valid snapshots and survives another member write",
    tolerantLevels.serverLevel("valid") === "needs-me" &&
      tolerantLevels.levels("valid").get("agent-valid") === "all" &&
      invalidAfterWrite.members.invalid.agents === "damaged",
  );

  const partiallyInvalidDirectory = join(root, "notifications-partially-invalid-member");
  const partiallyInvalidLevelsPath = join(partiallyInvalidDirectory, "openbot-agent-notification-levels-v1.json");
  const partiallyInvalidRulesPath = join(partiallyInvalidDirectory, "openbot-notification-rules-v1.json");
  await putJson(partiallyInvalidLevelsPath, {
    version: 2,
    members: {
      partial: { server: "needs-me", agents: { good: "all", bad: "invalid" } },
    },
  });
  const partiallyInvalidLevels = new AgentNotificationLevelStore(partiallyInvalidLevelsPath);
  const partiallyInvalidRules = new NotificationRulesStore(partiallyInvalidRulesPath, partiallyInvalidLevels);
  await Effect.runPromise(partiallyInvalidRules.load());
  await Effect.runPromise(
    partiallyInvalidRules.setException("other", notificationException("agent", "other-agent", "custom", ["reply"])),
  );
  const partiallyInvalidAfterWrite = await json(partiallyInvalidLevelsPath);
  check(
    "valid notification scopes survive a malformed sibling agent and its raw value stays on disk",
    partiallyInvalidLevels.serverLevel("partial") === "needs-me" &&
      partiallyInvalidLevels.levels("partial").get("good") === "all" &&
      partiallyInvalidAfterWrite.members.partial.agents.bad === "invalid",
  );

  const memberMergeDirectory = join(root, "notifications-member-merge");
  const memberMergeLevelsPath = join(memberMergeDirectory, "openbot-agent-notification-levels-v1.json");
  const memberMergeRulesPath = join(memberMergeDirectory, "openbot-notification-rules-v1.json");
  const memberMergeBaselinePath = join(memberMergeDirectory, "openbot-notification-rules-legacy-baseline-v1.json");
  const memberMergeJournalPath = join(memberMergeDirectory, "openbot-notification-rules-transaction-v1.json");
  const memberMergeDefaults = {
    kinds: ["input", "reply"],
    phoneOnlyWhenAway: true,
    awayAfterSeconds: 30,
    updatedAt: 1,
  };
  const memberMergeBeforeRules = {
    version: 1,
    members: {
      merged: {
        defaults: memberMergeDefaults,
        exceptions: [
          notificationException("agent", "a", "needs-me", ["reply"]),
          notificationException("agent", "b", "all", ["reply"]),
        ],
      },
    },
  };
  const memberMergeTargetRules = {
    version: 1,
    members: {
      merged: {
        defaults: memberMergeDefaults,
        exceptions: [
          notificationException("agent", "a", "all", ["reply"]),
          notificationException("agent", "b", "all", ["reply"]),
        ],
      },
    },
  };
  const memberMergeBeforeLevels = {
    version: 2,
    members: { merged: { server: null, agents: { a: "needs-me", b: "all" } } },
  };
  const memberMergeTargetLevels = {
    version: 2,
    members: { merged: { server: null, agents: { a: "all", b: "all" } } },
  };
  const memberMergeBeforeBaseline = {
    version: 1,
    members: { merged: { present: true, server: null, agents: { a: "needs-me", b: "all" } } },
  };
  const memberMergeTargetBaseline = {
    version: 1,
    members: { merged: { present: true, server: null, agents: { a: "all", b: "all" } } },
  };
  await putJson(memberMergeRulesPath, memberMergeBeforeRules);
  await putJson(memberMergeLevelsPath, memberMergeBeforeLevels);
  await putJson(memberMergeBaselinePath, memberMergeBeforeBaseline);
  const memberMergeJournal = {
    version: 2,
    targets: {
      rules: transactionEntry(memberMergeBeforeRules, memberMergeTargetRules),
      levels: transactionEntry(memberMergeBeforeLevels, memberMergeTargetLevels),
      baseline: transactionEntry(memberMergeBeforeBaseline, memberMergeTargetBaseline),
    },
  };
  await putJson(memberMergeJournalPath, memberMergeJournal);
  oldSetAgentLevel(memberMergeLevelsPath, "merged", "b", "needs-me");
  const memberMergeStore = new NotificationRulesStore(
    memberMergeRulesPath,
    new AgentNotificationLevelStore(memberMergeLevelsPath),
  );
  await Effect.runPromise(memberMergeStore.load());
  const firstMergedExceptions = memberMergeStore.savedRules("merged")?.exceptions ?? [];
  const firstMergedLevels = await json(memberMergeLevelsPath);
  check(
    "notification recovery keeps the candidate A edit and the old B edit",
    firstMergedLevels.members.merged.agents.a === "all" &&
      firstMergedLevels.members.merged.agents.b === "needs-me" &&
      firstMergedExceptions.some((entry) => entry.id === "a" && entry.level === "all") &&
      firstMergedExceptions.some((entry) => entry.id === "b" && entry.level === "needs-me"),
  );
  await putJson(memberMergeJournalPath, memberMergeJournal);
  const memberMergeAgain = new NotificationRulesStore(
    memberMergeRulesPath,
    new AgentNotificationLevelStore(memberMergeLevelsPath),
  );
  await Effect.runPromise(memberMergeAgain.load());
  check(
    "a second interrupted notification recovery preserves both independent edits",
    (await json(memberMergeLevelsPath)).members.merged.agents.a === "all" &&
      (await json(memberMergeLevelsPath)).members.merged.agents.b === "needs-me" &&
      memberMergeAgain.savedRules("merged")?.exceptions.some((entry) => entry.id === "b" && entry.level === "needs-me"),
  );

  for (const legacyFirst of [true, false]) {
    const raceDirectory = join(root, `notifications-write-race-${legacyFirst ? "legacy-first" : "rich-first"}`);
    await mkdir(raceDirectory, { recursive: true });
    const raceLevelsPath = join(raceDirectory, "openbot-agent-notification-levels-v1.json");
    const raceRulesPath = join(raceDirectory, "openbot-notification-rules-v1.json");
    const raceLevels = new AgentNotificationLevelStore(raceLevelsPath);
    const raceRules = new NotificationRulesStore(raceRulesPath, raceLevels);
    await Effect.runPromise(raceRules.load());
    const richWrite = () =>
      Effect.runPromise(raceRules.setException("race", notificationException("agent", "rich-a", "custom", ["reply"])));
    const legacyWrite = () => Effect.runPromise(raceLevels.set("race", { agentId: "legacy-b", level: "needs-me" }));
    await Promise.all(legacyFirst ? [legacyWrite(), richWrite()] : [richWrite(), legacyWrite()]);
    const afterRace = new NotificationRulesStore(raceRulesPath, new AgentNotificationLevelStore(raceLevelsPath));
    await Effect.runPromise(afterRace.load());
    const raceExceptions = afterRace.savedRules("race")?.exceptions ?? [];
    check(
      `concurrent rich A and legacy B updates survive ${legacyFirst ? "legacy-first" : "rich-first"} commit order and reload`,
      raceExceptions.some((entry) => entry.id === "rich-a" && entry.level === "custom") &&
        raceExceptions.some((entry) => entry.id === "legacy-b" && entry.level === "needs-me") &&
        (await json(raceLevelsPath)).members.race.agents["legacy-b"] === "needs-me",
    );
  }

  const sameValueDirectory = join(root, "notifications-same-value");
  await mkdir(sameValueDirectory, { recursive: true });
  const sameLevelsPath = join(sameValueDirectory, "openbot-agent-notification-levels-v1.json");
  const sameRulesPath = join(sameValueDirectory, "openbot-notification-rules-v1.json");
  const sameLevels = new AgentNotificationLevelStore(sameLevelsPath);
  const sameRules = new NotificationRulesStore(sameRulesPath, sameLevels);
  await Effect.runPromise(sameRules.load());
  const custom = {
    ...notificationException("agent", "same-agent", "custom", ["reply"]),
    devices: { computer: true, phone: false },
  };
  await Effect.runPromise(sameRules.setException("same-member", custom));
  oldSetAgentLevel(sameLevelsPath, "same-member", "same-agent", "all");
  const sameReload = new NotificationRulesStore(sameRulesPath, new AgentNotificationLevelStore(sameLevelsPath));
  await Effect.runPromise(sameReload.load());
  check(
    "same-value legacy write cannot be distinguished and does not erase finer settings",
    sameReload.savedRules("same-member")?.exceptions[0]?.level === "custom" &&
      sameReload.savedRules("same-member")?.exceptions[0]?.kinds[0] === "reply",
  );

  const ambiguousDirectory = join(root, "notifications-no-baseline");
  const ambiguousLevelsPath = join(ambiguousDirectory, "openbot-agent-notification-levels-v1.json");
  const ambiguousRulesPath = join(ambiguousDirectory, "openbot-notification-rules-v1.json");
  const richRules = {
    version: 1,
    members: {
      ambiguous: {
        defaults: { kinds: ["input", "reply"], phoneOnlyWhenAway: true, awayAfterSeconds: 30, updatedAt: 1 },
        exceptions: [],
      },
    },
  };
  const legacyLevels = { version: 2, members: { ambiguous: { server: "needs-me", agents: {} } } };
  await putJson(ambiguousRulesPath, richRules);
  await putJson(ambiguousLevelsPath, legacyLevels);
  const reconstructed = new NotificationRulesStore(
    ambiguousRulesPath,
    new AgentNotificationLevelStore(ambiguousLevelsPath),
  );
  await Effect.runPromise(reconstructed.load());
  const reconstructedException = reconstructed
    .savedRules("ambiguous")
    ?.exceptions.find((entry) => entry.scope === "server");
  check(
    "first upgrade reconstructs the parent's projected all level and applies the old needs-me edit",
    reconstructedException?.level === "needs-me" &&
      reconstructed.savedRules("ambiguous")?.defaults.kinds.join(",") === "input,reply" &&
      (await json(join(ambiguousDirectory, "openbot-notification-rules-legacy-baseline-v1.json"))).members.ambiguous
        .server === "needs-me",
  );
  const reconstructedAgain = new NotificationRulesStore(
    ambiguousRulesPath,
    new AgentNotificationLevelStore(ambiguousLevelsPath),
  );
  await Effect.runPromise(reconstructedAgain.load());
  check(
    "repeated notification upgrades keep the reconstructed legacy edit and fine defaults",
    reconstructedAgain.savedRules("ambiguous")?.exceptions.find((entry) => entry.scope === "server")?.level ===
      "needs-me" && reconstructedAgain.savedRules("ambiguous")?.defaults.kinds.join(",") === "input,reply",
  );

  const noBaselineDeleteDirectory = join(root, "notifications-no-baseline-delete");
  const noBaselineDeleteLevels = join(noBaselineDeleteDirectory, "openbot-agent-notification-levels-v1.json");
  const noBaselineDeleteRules = join(noBaselineDeleteDirectory, "openbot-notification-rules-v1.json");
  await mkdir(noBaselineDeleteDirectory, { recursive: true });
  await putJson(noBaselineDeleteRules, {
    version: 1,
    members: {
      removed: {
        defaults: { kinds: ["input", "reply"], phoneOnlyWhenAway: true, awayAfterSeconds: 30, updatedAt: 1 },
        exceptions: [notificationExceptionWithDetails("removed-agent")],
      },
    },
  });
  await putJson(noBaselineDeleteLevels, {
    version: 2,
    members: { removed: { server: "all", agents: { "removed-agent": "all" } } },
  });
  oldRemoveNotificationMember(noBaselineDeleteLevels, "removed");
  const noBaselineDelete = new NotificationRulesStore(
    noBaselineDeleteRules,
    new AgentNotificationLevelStore(noBaselineDeleteLevels),
  );
  await Effect.runPromise(noBaselineDelete.load());
  const retainedAfterDelete = noBaselineDelete
    .savedRules("removed")
    ?.exceptions.find((entry) => entry.id === "removed-agent");
  check(
    "first upgrade keeps finer notification data after an old member deletion without resurrecting levels",
    retainedAfterDelete?.level === "default" &&
      retainedAfterDelete.kinds.join(",") === "reply,workflow" &&
      retainedAfterDelete.mute?.until === 9_999_999_999_999 &&
      !(await json(noBaselineDeleteLevels)).members.removed,
  );

  const failureDirectory = join(root, "notifications-recovery");
  await mkdir(failureDirectory, { recursive: true });
  const failureLevelsPath = join(failureDirectory, "openbot-agent-notification-levels-v1.json");
  const failureRulesPath = join(failureDirectory, "openbot-notification-rules-v1.json");
  const failureBaselinePath = join(failureDirectory, "openbot-notification-rules-legacy-baseline-v1.json");
  const failureJournalPath = join(failureDirectory, "openbot-notification-rules-transaction-v1.json");
  const failureLevels = new AgentNotificationLevelStore(failureLevelsPath);
  const failureRules = new NotificationRulesStore(failureRulesPath, failureLevels);
  await Effect.runPromise(failureRules.load());
  await Effect.runPromise(failureRules.setException("m", notificationException("agent", "a", "custom", ["reply"])));
  const before = {
    rules: await json(failureRulesPath),
    levels: await json(failureLevelsPath),
    baseline: await json(failureBaselinePath),
  };
  const newException = {
    ...notificationException("agent", "a", "custom", ["failed"]),
    devices: { computer: false, phone: true },
  };
  await Effect.runPromise(failureRules.setException("m", newException));
  const targets = {
    rules: await json(failureRulesPath),
    levels: await json(failureLevelsPath),
    baseline: await json(failureBaselinePath),
  };
  await putJson(join(failureDirectory, "openbot-notification-rules-v1.json"), before.rules);
  await putJson(join(failureDirectory, "openbot-agent-notification-levels-v1.json"), before.levels);
  await putJson(join(failureDirectory, "openbot-notification-rules-legacy-baseline-v1.json"), before.baseline);
  await putJson(failureJournalPath, {
    version: 2,
    targets: {
      rules: transactionEntry(before.rules, targets.rules),
      levels: transactionEntry(before.levels, targets.levels),
      baseline: transactionEntry(before.baseline, targets.baseline),
    },
  });
  await putJson(failureRulesPath, targets.rules);
  const recoveryRules = new NotificationRulesStore(
    failureRulesPath,
    new AgentNotificationLevelStore(failureLevelsPath),
  );
  await Effect.runPromise(recoveryRules.load());
  check(
    "restart replays an interrupted rich-rules, legacy-levels and baseline commit",
    recoveryRules.savedRules("m")?.exceptions[0]?.kinds[0] === "failed" &&
      (await json(failureLevelsPath)).members.m.agents.a === "all" &&
      !(await readdir(failureDirectory)).includes("openbot-notification-rules-transaction-v1.json"),
  );

  for (let interruptedAfter = 0; interruptedAfter <= 3; interruptedAfter += 1) {
    for (const deleted of [false, true]) {
      const directory = join(root, `notification-conflict-${interruptedAfter}-${deleted ? "delete" : "save"}`);
      const rulesPath = join(directory, "openbot-notification-rules-v1.json");
      const levelsPath = join(directory, "openbot-agent-notification-levels-v1.json");
      const baselinePath = join(directory, "openbot-notification-rules-legacy-baseline-v1.json");
      const journalPath = join(directory, "openbot-notification-rules-transaction-v1.json");
      const defaults = { kinds: ["input", "reply"], phoneOnlyWhenAway: true, awayAfterSeconds: 30, updatedAt: 1 };
      const beforeException = notificationExceptionWithDetails("agent");
      const targetException = { ...beforeException, devices: { computer: false, phone: false } };
      const beforeRules = { version: 1, members: { member: { defaults, exceptions: [beforeException] } } };
      const targetRules = { version: 1, members: { member: { defaults, exceptions: [targetException] } } };
      const beforeLevels = { version: 2, members: { member: { server: null, agents: { agent: "all" } } } };
      const beforeBaseline = {
        version: 1,
        members: { member: { present: true, server: null, agents: { agent: "all" } } },
      };
      await mkdir(directory, { recursive: true });
      await putJson(rulesPath, beforeRules);
      await putJson(levelsPath, beforeLevels);
      await putJson(baselinePath, beforeBaseline);
      await putJson(journalPath, {
        version: 2,
        targets: {
          rules: transactionEntry(beforeRules, targetRules),
          levels: transactionEntry(beforeLevels, beforeLevels),
          baseline: transactionEntry(beforeBaseline, beforeBaseline),
        },
      });
      if (interruptedAfter >= 1) await putJson(rulesPath, targetRules);
      if (interruptedAfter >= 2) await putJson(levelsPath, beforeLevels);
      if (interruptedAfter >= 3) await putJson(baselinePath, beforeBaseline);
      if (deleted) oldRemoveNotificationMember(levelsPath, "member");
      else oldSetAgentLevel(levelsPath, "member", "agent", "needs-me");
      const recovered = new NotificationRulesStore(rulesPath, new AgentNotificationLevelStore(levelsPath));
      await Effect.runPromise(recovered.load());
      await Effect.runPromise(
        new NotificationRulesStore(rulesPath, new AgentNotificationLevelStore(levelsPath)).load(),
      );
      const exception = recovered.savedRules("member")?.exceptions.find((entry) => entry.id === "agent");
      check(
        `notification recovery preserves an old member ${deleted ? "deletion" : "level save"} after ${interruptedAfter} target writes and stays stable on repeat`,
        deleted
          ? exception?.level === "default" &&
              exception.kinds.join(",") === "reply,workflow" &&
              !exception.devices.computer &&
              exception.mute?.until === 9_999_999_999_999 &&
              !(await json(levelsPath)).members.member
          : exception?.level === "needs-me" &&
              exception.kinds.join(",") === "reply,workflow" &&
              !exception.devices.computer &&
              exception.mute?.until === 9_999_999_999_999 &&
              (await json(levelsPath)).members.member.agents.agent === "needs-me",
      );
    }
  }

  const projectionDirectory = join(root, "notifications-rich-removal-projection");
  await mkdir(projectionDirectory, { recursive: true });
  const projectionLevelsPath = join(projectionDirectory, "openbot-agent-notification-levels-v1.json");
  const projectionRulesPath = join(projectionDirectory, "openbot-notification-rules-v1.json");
  const projectionBaselinePath = join(projectionDirectory, "openbot-notification-rules-legacy-baseline-v1.json");
  await putJson(projectionLevelsPath, {
    version: 2,
    members: { projected: { server: null, agents: { malformed: "invalid" }, untouched: "preserved" } },
  });
  const projectionLevels = new AgentNotificationLevelStore(projectionLevelsPath);
  const projectionRules = new NotificationRulesStore(projectionRulesPath, projectionLevels);
  await Effect.runPromise(projectionRules.load());
  await Effect.runPromise(
    projectionRules.setException("projected", notificationException("agent", "removed-a", "all", ["reply"])),
  );
  await Effect.runPromise(
    projectionRules.setException("projected", notificationException("agent", "kept-b", "needs-me", ["reply"])),
  );
  await Effect.runPromise(projectionRules.removeException("projected", { scope: "agent", id: "removed-a" }));
  const afterRichRemovalLevels = await json(projectionLevelsPath);
  const afterRichRemovalBaseline = await json(projectionBaselinePath);
  check(
    "a rich exception deletion removes its old projected legacy level and baseline entry",
    !afterRichRemovalLevels.members.projected.agents["removed-a"] &&
      afterRichRemovalLevels.members.projected.agents["kept-b"] === "needs-me" &&
      afterRichRemovalLevels.members.projected.agents.malformed === "invalid" &&
      afterRichRemovalLevels.members.projected.untouched === "preserved" &&
      !afterRichRemovalBaseline.members.projected.agents["removed-a"] &&
      afterRichRemovalBaseline.members.projected.agents["kept-b"] === "needs-me",
  );

  oldSetAgentLevel(projectionLevelsPath, "projected", "kept-b", "all");
  for (let upgrade = 1; upgrade <= 2; upgrade += 1) {
    const upgraded = new NotificationRulesStore(
      projectionRulesPath,
      new AgentNotificationLevelStore(projectionLevelsPath),
    );
    await Effect.runPromise(upgraded.load());
    const persistedLevels = await json(projectionLevelsPath);
    const persistedBaseline = await json(projectionBaselinePath);
    const projectedRules = upgraded.savedRules("projected");
    check(
      `reupgrade ${upgrade} after the tagged old save keeps rich deletion and B's old level without resurrection`,
      !persistedLevels.members.projected.agents["removed-a"] &&
        persistedLevels.members.projected.agents["kept-b"] === "all" &&
        !persistedBaseline.members.projected.agents["removed-a"] &&
        persistedBaseline.members.projected.agents["kept-b"] === "all" &&
        !projectedRules?.exceptions.some((entry) => entry.id === "removed-a") &&
        projectedRules?.exceptions.some((entry) => entry.id === "kept-b" && entry.level === "all"),
    );
  }
}

try {
  await testEmailPreferenceRollback();
  await testUpdatePreferenceRollback();
  await testTemplateRollback();
  await testNotificationRollback();
  report.passed = report.checks.every((entry) => entry.passed);
  assert.ok(
    report.passed,
    `Failed checks: ${report.checks
      .filter((entry) => !entry.passed)
      .map((entry) => entry.name)
      .join("; ")}`,
  );
} catch (error) {
  report.error =
    error instanceof Error
      ? `${error.stack ?? error.message}${error.cause instanceof Error ? `\n${error.cause.stack ?? error.cause.message}` : ""}`
      : String(error);
  process.exitCode = 1;
} finally {
  await mkdir(OUT, { recursive: true });
  await writeFile(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await rm(root, { recursive: true, force: true });
  process.stdout.write(
    `${report.passed ? "PASS" : "FAIL"} ${join(OUT, "report.json")} (${report.checks.filter((entry) => entry.passed).length}/${report.checks.length})\n`,
  );
  if (report.error) process.stdout.write(`${report.error}\n`);
}
