import { dirname, join } from "node:path";
import type {
  EmailDomainRule,
  EmailFolderIcon,
  EmailFolderPlace,
  EmailOrder,
  EmailRule,
  EmailTag,
} from "@openbot/contracts/ipc";
import {
  EMAIL_LIMITS,
  isEmailDomainRule,
  isEmailFolderIcon,
  isEmailFolderPlace,
  isEmailRule,
  isEmailTag,
} from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect, Result, Semaphore } from "effect";
import { isMissingFileError } from "../../backend/file-errors";
import {
  commitPreferenceTransaction,
  PreferenceFileFailure,
  type PreferenceTransactionRecoveryDecision,
  type PreferenceTransactionSnapshot,
  readPreferenceFile,
  recoverPreferenceTransaction,
  writePreferenceFile,
} from "../preference-file";
import { saveFailedError } from "./email-errors";
import {
  hasConflictingEmailLegacyAddition,
  hasConflictingEmailLegacyOrder,
  hasDuplicateEmailLegacyIdentity,
  hasEmailLegacyEditDeleteConflict,
  mergeEmailLegacyCollection,
  mergeEmailLegacyField,
  sameEmailLegacyValue,
} from "./email-legacy-collection-merge";
import type { EmailError } from "./email-operations";

export interface EmailPreferences {
  enabled: boolean;
  defaultAccountId: string | null;
  tags: EmailTag[];
  rules: EmailRule[];
  domainRules: EmailDomainRule[];
  icons: EmailFolderIcon[];
  order: EmailOrder;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

type LegacyEmailPreferences = Omit<EmailPreferences, "domainRules">;
type ValidLegacyEmailPreferences = { version: 1 } & Partial<LegacyEmailPreferences>;

interface DecodedLegacyEmailPreferences {
  preferences: LegacyEmailPreferences;
  inlineDomainRules: EmailDomainRule[];
}

interface DomainRulesFile {
  version: 1;
  domainRules: EmailDomainRule[];
  defaultAccountId?: string | null;
}

function defaults(): EmailPreferences {
  return {
    enabled: false,
    defaultAccountId: null,
    tags: [],
    rules: [],
    domainRules: [],
    icons: [],
    order: { tags: [], folders: [] },
  };
}

function legacyDefaults(): LegacyEmailPreferences {
  const { domainRules: _domainRules, ...legacy } = defaults();
  return legacy;
}

function decodeOrder(value: unknown, known: readonly EmailTag[]): EmailOrder {
  if (!isDynamicRecord(value)) return { tags: [], folders: [] };
  const tagIds = new Set(known.map((tag) => tag.id));
  const tags = Array.isArray(value.tags) ? [...new Set(value.tags)].filter((id) => tagIds.has(id)) : [];
  const folders = Array.isArray(value.folders)
    ? value.folders.filter(isEmailFolderPlace).slice(0, EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts)
    : [];
  return { tags, folders };
}

function decodeLegacyPreferences(parsed: unknown): DecodedLegacyEmailPreferences | null {
  if (!isDynamicRecord(parsed) || parsed.version !== 1) return null;
  const tags = Array.isArray(parsed.tags) ? parsed.tags.filter(isEmailTag).slice(0, EMAIL_LIMITS.tags) : [];
  const rules = Array.isArray(parsed.rules) ? parsed.rules.filter(isEmailRule).slice(0, EMAIL_LIMITS.rules) : [];
  const icons = Array.isArray(parsed.icons)
    ? parsed.icons.filter(isEmailFolderIcon).slice(0, EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts)
    : [];
  const inlineDomainRules = Array.isArray(parsed.domainRules)
    ? parsed.domainRules
        .filter(isEmailDomainRule)
        .slice(0, EMAIL_LIMITS.rules)
        .map((rule) => ({ ...rule, domain: rule.domain.toLowerCase() }))
    : [];
  return {
    preferences: {
      enabled: parsed.enabled === true,
      defaultAccountId: isIdentifier(parsed.defaultAccountId) ? parsed.defaultAccountId : null,
      tags,
      rules,
      icons,
      order: decodeOrder(parsed.order, tags),
    },
    inlineDomainRules,
  };
}

function decodeLegacyFile(parsed: unknown): LegacyEmailPreferences | null {
  return decodeLegacyPreferences(parsed)?.preferences ?? null;
}

function decodeLegacyTarget(parsed: unknown): ({ version: 1 } & LegacyEmailPreferences) | null {
  const legacy = decodeLegacyFile(parsed);
  return legacy ? legacyFile(legacy) : null;
}

function isValidLegacyEmailForRecovery(value: unknown): value is ValidLegacyEmailPreferences {
  if (!isDynamicRecord(value) || value.version !== 1) return false;
  if (Object.hasOwn(value, "enabled") && typeof value.enabled !== "boolean") return false;
  if (
    Object.hasOwn(value, "defaultAccountId") &&
    value.defaultAccountId !== null &&
    !isIdentifier(value.defaultAccountId)
  )
    return false;
  if (
    Object.hasOwn(value, "tags") &&
    (!Array.isArray(value.tags) || value.tags.length > EMAIL_LIMITS.tags || !value.tags.every(isEmailTag))
  )
    return false;
  if (
    Object.hasOwn(value, "rules") &&
    (!Array.isArray(value.rules) || value.rules.length > EMAIL_LIMITS.rules || !value.rules.every(isEmailRule))
  )
    return false;
  if (
    Object.hasOwn(value, "icons") &&
    (!Array.isArray(value.icons) ||
      value.icons.length > EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts ||
      !value.icons.every(isEmailFolderIcon))
  )
    return false;
  if (!Object.hasOwn(value, "order")) return true;
  if (!isDynamicRecord(value.order)) return false;
  return (
    (!Object.hasOwn(value.order, "tags") ||
      (Array.isArray(value.order.tags) && value.order.tags.every((id) => typeof id === "string"))) &&
    (!Object.hasOwn(value.order, "folders") ||
      (Array.isArray(value.order.folders) &&
        value.order.folders.length <= EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts &&
        value.order.folders.every(isEmailFolderPlace)))
  );
}

function reconcileLegacyEmailPreferences(
  before: PreferenceTransactionSnapshot,
  intendedValue: unknown,
  current: PreferenceTransactionSnapshot,
): PreferenceTransactionRecoveryDecision {
  if (!before.present && !current.present) {
    const intended = decodeLegacyTarget(intendedValue);
    if (intended) return { kind: "write", value: intended };
    return { kind: "preserve", conflict: { reason: "new-email-preference-file-is-ambiguous" } };
  }
  if (!before.present || typeof before.raw === "string" || !isDynamicRecord(before.value) || before.value.version !== 1)
    return { kind: "preserve", conflict: { reason: "before-image-cannot-be-decoded" } };
  if (!isValidLegacyEmailForRecovery(intendedValue))
    return { kind: "preserve", conflict: { reason: "candidate-contains-invalid-email-preferences" } };
  if (!current.present || typeof current.raw === "string" || !isValidLegacyEmailForRecovery(current.value))
    return { kind: "preserve", conflict: { reason: "current-email-preferences-cannot-be-merged" } };
  const previous = decodeLegacyPreferences(before.value);
  const intended = decodeLegacyPreferences(intendedValue);
  const actual = decodeLegacyPreferences(current.value);
  if (!previous || !intended || !actual)
    return { kind: "preserve", conflict: { reason: "email-preferences-cannot-be-decoded" } };
  const beforeValue = before.value;
  const beforeEnabledValid = !Object.hasOwn(beforeValue, "enabled") || typeof beforeValue.enabled === "boolean";
  const beforeDefaultAccountIdValid =
    !Object.hasOwn(beforeValue, "defaultAccountId") ||
    beforeValue.defaultAccountId === null ||
    isIdentifier(beforeValue.defaultAccountId);
  const beforeTagsValid =
    !Object.hasOwn(beforeValue, "tags") ||
    (Array.isArray(beforeValue.tags) &&
      beforeValue.tags.length <= EMAIL_LIMITS.tags &&
      beforeValue.tags.every(isEmailTag));
  const beforeRulesValid =
    !Object.hasOwn(beforeValue, "rules") ||
    (Array.isArray(beforeValue.rules) &&
      beforeValue.rules.length <= EMAIL_LIMITS.rules &&
      beforeValue.rules.every(isEmailRule));
  const beforeIconsValid =
    !Object.hasOwn(beforeValue, "icons") ||
    (Array.isArray(beforeValue.icons) &&
      beforeValue.icons.length <= EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts &&
      beforeValue.icons.every(isEmailFolderIcon));
  const beforeOrder = isDynamicRecord(beforeValue.order) ? beforeValue.order : null;
  const beforeOrderTagsValid =
    !Object.hasOwn(beforeValue, "order") ||
    (beforeOrder !== null &&
      (!Object.hasOwn(beforeOrder, "tags") ||
        (Array.isArray(beforeOrder.tags) && beforeOrder.tags.every((id) => typeof id === "string"))));
  const beforeOrderFoldersValid =
    !Object.hasOwn(beforeValue, "order") ||
    (beforeOrder !== null &&
      (!Object.hasOwn(beforeOrder, "folders") ||
        (Array.isArray(beforeOrder.folders) &&
          beforeOrder.folders.length <= EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts &&
          beforeOrder.folders.every(isEmailFolderPlace))));
  const conflictReasons: string[] = [];
  const mergeField = <T>(name: string, previous: T, candidate: T, actual: T) =>
    mergeEmailLegacyField(previous, candidate, actual, () => conflictReasons.push(`${name}-same-field-conflict`));
  if (!isValidLegacyEmailForRecovery(beforeValue)) conflictReasons.push("malformed-before-image");
  const identityConflict = <T>(
    beforeItems: readonly T[],
    candidateItems: readonly T[],
    currentItems: readonly T[],
    identity: (item: T) => string,
  ) =>
    hasDuplicateEmailLegacyIdentity(beforeItems, identity) ||
    hasDuplicateEmailLegacyIdentity(candidateItems, identity) ||
    hasDuplicateEmailLegacyIdentity(currentItems, identity);
  const mergeCollection = <T>(
    beforeItems: readonly T[],
    candidateItems: readonly T[],
    currentItems: readonly T[],
    identity: (item: T) => string,
    mergeItem: (previous: T, intended: T, actual: T) => T,
  ) =>
    identityConflict(beforeItems, candidateItems, currentItems, identity)
      ? [...currentItems]
      : mergeEmailLegacyCollection(beforeItems, candidateItems, currentItems, identity, mergeItem);
  const checkCollectionConflict = <T>(
    name: string,
    beforeItems: readonly T[],
    candidateItems: readonly T[],
    currentItems: readonly T[],
    identity: (item: T) => string,
    checkOrder: boolean,
  ) => {
    if (
      identityConflict(beforeItems, candidateItems, currentItems, identity) ||
      (checkOrder && hasConflictingEmailLegacyOrder(beforeItems, candidateItems, currentItems, identity))
    )
      conflictReasons.push(`${name}-identity-or-order-conflict`);
    if (hasConflictingEmailLegacyAddition(beforeItems, candidateItems, currentItems, identity))
      conflictReasons.push(`${name}-same-key-addition`);
    if (hasEmailLegacyEditDeleteConflict(beforeItems, candidateItems, currentItems, identity))
      conflictReasons.push(`${name}-edit-delete-conflict`);
  };
  checkCollectionConflict(
    "tags",
    previous.preferences.tags,
    intended.preferences.tags,
    actual.preferences.tags,
    (tag) => tag.id,
    false,
  );
  checkCollectionConflict(
    "rules",
    previous.preferences.rules,
    intended.preferences.rules,
    actual.preferences.rules,
    (rule) => JSON.stringify([rule.accountId, rule.address.toLowerCase()]),
    false,
  );
  checkCollectionConflict(
    "icons",
    previous.preferences.icons,
    intended.preferences.icons,
    actual.preferences.icons,
    (icon) => JSON.stringify([icon.accountId, icon.path]),
    false,
  );
  checkCollectionConflict(
    "tag-order",
    previous.preferences.order.tags,
    intended.preferences.order.tags,
    actual.preferences.order.tags,
    (id) => id,
    true,
  );
  checkCollectionConflict(
    "folder-order",
    previous.preferences.order.folders,
    intended.preferences.order.folders,
    actual.preferences.order.folders,
    (folder) => JSON.stringify([folder.accountId, folder.path]),
    true,
  );
  if (!beforeEnabledValid) conflictReasons.push("invalid-enabled-before-image");
  if (!beforeDefaultAccountIdValid) conflictReasons.push("invalid-default-account-before-image");
  if (!beforeTagsValid) conflictReasons.push("invalid-tags-before-image");
  if (!beforeRulesValid) conflictReasons.push("invalid-rules-before-image");
  if (!beforeIconsValid) conflictReasons.push("invalid-icons-before-image");
  if (!beforeOrderTagsValid) conflictReasons.push("invalid-tag-order-before-image");
  if (!beforeOrderFoldersValid) conflictReasons.push("invalid-folder-order-before-image");
  const merged: LegacyEmailPreferences = {
    enabled: beforeEnabledValid
      ? mergeField("enabled", previous.preferences.enabled, intended.preferences.enabled, actual.preferences.enabled)
      : actual.preferences.enabled,
    defaultAccountId: beforeDefaultAccountIdValid
      ? mergeField(
          "defaultAccountId",
          previous.preferences.defaultAccountId,
          intended.preferences.defaultAccountId,
          actual.preferences.defaultAccountId,
        )
      : actual.preferences.defaultAccountId,
    tags: beforeTagsValid
      ? mergeCollection(
          previous.preferences.tags,
          intended.preferences.tags,
          actual.preferences.tags,
          (tag) => tag.id,
          (beforeTag, candidateTag, currentTag) => ({
            id: beforeTag.id,
            name: mergeField("tags.name", beforeTag.name, candidateTag.name, currentTag.name),
            hue: mergeField("tags.hue", beforeTag.hue, candidateTag.hue, currentTag.hue),
          }),
        )
      : actual.preferences.tags,
    rules: beforeRulesValid
      ? mergeCollection(
          previous.preferences.rules,
          intended.preferences.rules,
          actual.preferences.rules,
          (rule) => JSON.stringify([rule.accountId, rule.address.toLowerCase()]),
          (beforeRule, candidateRule, currentRule) => ({
            ...beforeRule,
            folderPath: mergeField(
              "rules.folderPath",
              beforeRule.folderPath,
              candidateRule.folderPath,
              currentRule.folderPath,
            ),
          }),
        )
      : actual.preferences.rules,
    icons: beforeIconsValid
      ? mergeCollection(
          previous.preferences.icons,
          intended.preferences.icons,
          actual.preferences.icons,
          (icon) => JSON.stringify([icon.accountId, icon.path]),
          (beforeIcon, candidateIcon, currentIcon) => ({
            ...beforeIcon,
            icon: mergeField("icons.icon", beforeIcon.icon, candidateIcon.icon, currentIcon.icon),
          }),
        )
      : actual.preferences.icons,
    order: {
      tags: beforeOrderTagsValid
        ? mergeCollection(
            previous.preferences.order.tags,
            intended.preferences.order.tags,
            actual.preferences.order.tags,
            (id) => id,
            (beforeId, candidateId, currentId) => mergeField("order.tags", beforeId, candidateId, currentId),
          )
        : actual.preferences.order.tags,
      folders: beforeOrderFoldersValid
        ? mergeCollection<EmailFolderPlace>(
            previous.preferences.order.folders,
            intended.preferences.order.folders,
            actual.preferences.order.folders,
            (folder) => JSON.stringify([folder.accountId, folder.path]),
            (beforeFolder, candidateFolder, currentFolder) =>
              mergeField("order.folders", beforeFolder, candidateFolder, currentFolder),
          )
        : actual.preferences.order.folders,
    },
  };
  if (
    merged.tags.length > EMAIL_LIMITS.tags ||
    merged.rules.length > EMAIL_LIMITS.rules ||
    merged.icons.length > EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts ||
    merged.order.tags.length > EMAIL_LIMITS.tags ||
    merged.order.folders.length > EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts
  ) {
    conflictReasons.push("email-collection-limit");
    if (merged.tags.length > EMAIL_LIMITS.tags) merged.tags = actual.preferences.tags;
    if (merged.rules.length > EMAIL_LIMITS.rules) merged.rules = actual.preferences.rules;
    if (merged.icons.length > EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts) merged.icons = actual.preferences.icons;
    if (merged.order.tags.length > EMAIL_LIMITS.tags) merged.order.tags = actual.preferences.order.tags;
    if (merged.order.folders.length > EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts)
      merged.order.folders = actual.preferences.order.folders;
  }
  const conflict = conflictReasons.length > 0 ? { reason: [...new Set(conflictReasons)].join(",") } : undefined;
  if (sameValue(merged, actual.preferences)) return { kind: "preserve", ...(conflict ? { conflict } : {}) };
  return { kind: "write", value: legacyFile(merged), ...(conflict ? { conflict } : {}) };
}

function decodeDomainRules(parsed: unknown): DomainRulesFile | null {
  if (
    !isDynamicRecord(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.domainRules) ||
    parsed.domainRules.length > EMAIL_LIMITS.rules ||
    !parsed.domainRules.every(isEmailDomainRule)
  )
    return null;
  const hasDefaultAccountId = Object.hasOwn(parsed, "defaultAccountId");
  const file: DomainRulesFile = {
    version: 1,
    domainRules: parsed.domainRules.map((rule) => ({ ...rule, domain: rule.domain.toLowerCase() })),
  };
  if (!hasDefaultAccountId) return file;
  const defaultAccountId = parsed.defaultAccountId;
  if (defaultAccountId !== null && !isIdentifier(defaultAccountId)) return null;
  return { ...file, defaultAccountId };
}

function clonePreferences(value: EmailPreferences): EmailPreferences {
  return {
    enabled: value.enabled,
    defaultAccountId: value.defaultAccountId,
    tags: [...value.tags],
    rules: [...value.rules],
    domainRules: [...value.domainRules],
    icons: [...value.icons],
    order: { tags: [...value.order.tags], folders: [...value.order.folders] },
  };
}

function legacyFile(value: LegacyEmailPreferences): { version: 1 } & LegacyEmailPreferences {
  return { version: 1, ...value };
}

function sameValue(left: unknown, right: unknown): boolean {
  return sameEmailLegacyValue(left, right);
}

export class EmailPreferenceStore {
  readonly #path: string;
  readonly #domainPath: string;
  readonly #transactionPath: string;
  readonly #writes = Semaphore.makeUnsafe(1);
  #legacy: LegacyEmailPreferences = legacyDefaults();
  #domainRules: EmailDomainRule[] = [];
  #defaultAccountId: string | null = null;
  #loaded = false;

  constructor(path: string) {
    this.#path = path;
    this.#domainPath = join(dirname(path), "email-preferences-domain-rules-v1.json");
    this.#transactionPath = join(dirname(path), "email-preferences-transaction-v1.json");
  }

  load(): Effect.Effect<void, EmailError> {
    return this.#writes
      .withPermit(Effect.uninterruptible(this.#loadUnlocked()))
      .pipe(Effect.mapError(() => saveFailedError()));
  }

  get(): EmailPreferences {
    return clonePreferences({
      ...this.#legacy,
      defaultAccountId: this.#defaultAccountId,
      domainRules: this.#domainRules,
    });
  }

  update(change: (current: EmailPreferences) => EmailPreferences): Effect.Effect<EmailPreferences, EmailError> {
    return this.#writes
      .withPermit(
        Effect.uninterruptible(
          Effect.gen({ self: this }, function* () {
            if (!this.#loaded) yield* this.#loadUnlocked();
            yield* this.#recoverPending();
            if (!this.#loaded) yield* this.#loadUnlocked();
            const current = this.get();
            const requested = change(current);
            const tags = requested.tags.filter(isEmailTag).slice(0, EMAIL_LIMITS.tags);
            const next: EmailPreferences = {
              enabled: requested.enabled,
              defaultAccountId: requested.defaultAccountId,
              tags,
              rules: requested.rules.filter(isEmailRule).slice(0, EMAIL_LIMITS.rules),
              domainRules: requested.domainRules
                .filter(isEmailDomainRule)
                .slice(0, EMAIL_LIMITS.rules)
                .map((rule) => ({ ...rule, domain: rule.domain.toLowerCase() })),
              icons: requested.icons.filter(isEmailFolderIcon).slice(0, EMAIL_LIMITS.folders * EMAIL_LIMITS.accounts),
              order: decodeOrder(requested.order, tags),
            };
            const nextLegacy: LegacyEmailPreferences = {
              enabled: next.enabled,
              defaultAccountId: next.defaultAccountId,
              tags: next.tags,
              rules: next.rules,
              icons: next.icons,
              order: next.order,
            };
            const legacyChanged = !sameValue(this.#legacy, nextLegacy);
            const domainsChanged =
              !sameValue(this.#domainRules, next.domainRules) || this.#defaultAccountId !== next.defaultAccountId;
            if (legacyChanged && domainsChanged) {
              const domainsFile: DomainRulesFile = {
                version: 1,
                domainRules: next.domainRules,
                defaultAccountId: next.defaultAccountId,
              };
              yield* commitPreferenceTransaction(this.#transactionPath, {
                legacy: { path: this.#path, value: legacyFile(nextLegacy) },
                domains: { path: this.#domainPath, value: domainsFile },
              });
            } else if (legacyChanged) {
              yield* writePreferenceFile(this.#path, legacyFile(nextLegacy));
            } else if (domainsChanged) {
              yield* writePreferenceFile(this.#domainPath, {
                version: 1,
                domainRules: next.domainRules,
                defaultAccountId: next.defaultAccountId,
              });
            }
            this.#legacy = nextLegacy;
            this.#domainRules = next.domainRules;
            this.#defaultAccountId = next.defaultAccountId;
            return this.get();
          }),
        ),
      )
      .pipe(Effect.mapError(() => saveFailedError()));
  }

  #loadUnlocked(): Effect.Effect<void, PreferenceFileFailure> {
    return Effect.gen({ self: this }, function* () {
      yield* this.#recoverPending();
      const loadedLegacy = yield* Effect.result(readPreferenceFile(this.#path, decodeLegacyPreferences));
      let legacy: LegacyEmailPreferences;
      let inlineDomainRules: EmailDomainRule[] = [];
      if (Result.isSuccess(loadedLegacy)) {
        if (!loadedLegacy.success)
          return yield* new PreferenceFileFailure({ cause: new Error("Invalid legacy email preference file") });
        legacy = loadedLegacy.success.preferences;
        inlineDomainRules = loadedLegacy.success.inlineDomainRules;
      } else if (isMissingFileError(loadedLegacy.failure.cause) || loadedLegacy.failure.cause instanceof SyntaxError)
        legacy = legacyDefaults();
      else return yield* loadedLegacy.failure;

      const loadedDomainRules = yield* Effect.result(readPreferenceFile(this.#domainPath, decodeDomainRules));
      let domainRules: EmailDomainRule[];
      let defaultAccountId = legacy.defaultAccountId;
      if (Result.isSuccess(loadedDomainRules)) {
        if (!loadedDomainRules.success)
          return yield* new PreferenceFileFailure({ cause: new Error("Invalid email domain-rule sidecar") });
        domainRules = loadedDomainRules.success.domainRules;
        if (Object.hasOwn(loadedDomainRules.success, "defaultAccountId")) {
          defaultAccountId = loadedDomainRules.success.defaultAccountId ?? null;
        } else {
          yield* writePreferenceFile(this.#domainPath, {
            version: 1,
            domainRules,
            defaultAccountId,
          });
        }
      } else if (isMissingFileError(loadedDomainRules.failure.cause)) {
        domainRules = inlineDomainRules;
        yield* writePreferenceFile(this.#domainPath, { version: 1, domainRules, defaultAccountId });
      } else return yield* loadedDomainRules.failure;

      this.#legacy = { ...legacy, defaultAccountId };
      this.#domainRules = domainRules;
      this.#defaultAccountId = defaultAccountId;
      this.#loaded = true;
    });
  }

  #recoverPending(): Effect.Effect<void, PreferenceFileFailure> {
    return recoverPreferenceTransaction(this.#transactionPath, {
      legacy: { path: this.#path, decode: decodeLegacyTarget, reconcile: reconcileLegacyEmailPreferences },
      domains: { path: this.#domainPath, decode: (parsed) => decodeDomainRules(parsed) },
    }).pipe(Effect.tap(() => Effect.sync(() => (this.#loaded = false))));
  }
}
