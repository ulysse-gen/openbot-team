import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { signatureCardText } from "@openbot/brand/email-designs";
import {
  EMAIL_LIMITS,
  EMAIL_PICTURE_TYPES,
  EMAIL_TEMPLATE_LIMITS,
  type EmailPictureType,
  type EmailPictureUpload,
  type EmailSignature,
  type EmailSignatureCard,
  type EmailSignatureCardEntry,
  type EmailSignatureCardInput,
  type EmailSignatureDefault,
  type EmailSignatureInput,
  type EmailTemplate,
  type EmailTemplateInput,
  type EmailTemplateLibrary,
  type EmailTemplatePicture,
  isEmailPictureId,
  isEmailSignature,
  isEmailSignatureCardEntry,
  isEmailSignatureDefault,
  isEmailTemplate,
} from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect, Result, Semaphore } from "effect";
import { type VersionedJsonFile, writeFileAtomically } from "../../backend/atomic-json-file";
import { isMissingFileError } from "../../backend/file-errors";
import {
  commitPreferenceTransaction,
  PreferenceFileFailure,
  type PreferenceTransactionRecoveryDecision,
  type PreferenceTransactionSnapshot,
  type PreferenceTransactionWriteContext,
  preferenceRecoveryConflictDirectory,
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

const PICTURE_EXTENSIONS: Record<EmailPictureType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
};

const UNUSED_PICTURE_AGE_MS = 24 * 60 * 60 * 1000;

interface LegacyLibrary extends EmailTemplateLibrary {
  keptPictures: string[];
}

interface SignatureBaseline {
  name: string;
  text: string;
}

interface SignatureCardsFile {
  version: 1;
  cards: Record<string, EmailSignatureCard>;
  baseline?: Record<string, SignatureBaseline>;
  stale?: string[];
}

interface DecodedLegacyLibrary {
  library: LegacyLibrary;
  inlineCards: EmailSignatureCardEntry[];
  inlineCardsPresent: boolean;
  signaturesAuthoritative: boolean;
}

interface StoredLibrary extends LegacyLibrary {
  cards: EmailSignatureCardEntry[];
  baseline: Record<string, SignatureBaseline>;
  staleCards: string[];
  baselineMissing: boolean;
  signaturesAuthoritative: boolean;
}

const TEMPLATE_FILE = "email-templates.json";
const CARDS_FILE = "email-signature-cards-v1.json";
const TRANSACTION_FILE = "email-template-transaction-v1.json";

/**
 * Protects active template and card pictures before publishing cards. During
 * recovery conflicts, candidate template logos, embedded pictures, and card
 * logos are copied into `assets/<pictureId>.<extension>` before journal removal.
 */
function protectCardPictures(
  legacyPath: string,
  value: VersionedJsonFile,
  context: PreferenceTransactionWriteContext,
): Effect.Effect<void, PreferenceFileFailure> {
  return Effect.gen(function* () {
    const cards = decodeCardsFile(value);
    if (!cards) return yield* new PreferenceFileFailure({ cause: new Error("Invalid email signature cards target") });
    const candidateLegacy = context.targets.legacy ? decodeLegacyTarget(context.targets.legacy) : null;
    const candidateCards = context.targets.cards ? decodeCardsFile(context.targets.cards) : null;
    const candidatePictureIds = new Set([
      ...(candidateLegacy?.keptPictures ?? []),
      ...templatePictureIds(candidateLegacy?.templates ?? []),
      ...cardPictureIds(
        candidateCards
          ? Object.entries(candidateCards.cards).map(([signatureId, card]) => ({ signatureId, card }))
          : [],
      ),
    ]);
    const required = new Set([
      ...cardPictureIds(Object.entries(cards.cards).map(([signatureId, card]) => ({ signatureId, card }))),
      ...candidatePictureIds,
    ]);
    const archivePictures = (ids: Iterable<string>) =>
      Effect.gen(function* () {
        const sourceDirectory = join(dirname(legacyPath), "email-template-pictures");
        const conflictAssets = join(
          preferenceRecoveryConflictDirectory(join(dirname(legacyPath), TRANSACTION_FILE)),
          "assets",
        );
        for (const id of ids) {
          for (const extension of Object.values(PICTURE_EXTENSIONS)) {
            const sourcePath = join(sourceDirectory, `${id}.${extension}`);
            const picture = yield* Effect.result(
              Effect.tryPromise({
                try: () => readFile(sourcePath),
                catch: (cause) => new PreferenceFileFailure({ cause }),
              }),
            );
            if (Result.isFailure(picture)) {
              if (isMissingFileError(picture.failure.cause)) continue;
              return yield* picture.failure;
            }
            yield* writeFileAtomically(join(conflictAssets, `${id}.${extension}`), picture.success, {
              createDirectory: true,
            }).pipe(Effect.mapError(({ cause }) => new PreferenceFileFailure({ cause })));
            break;
          }
        }
      });
    if (context.archiveCandidateAssets) yield* archivePictures(candidatePictureIds);
    const loadedLegacy = yield* Effect.result(readPreferenceFile(legacyPath, decodeLegacyTarget));
    if (Result.isFailure(loadedLegacy)) {
      if (!isMissingFileError(loadedLegacy.failure.cause)) return yield* loadedLegacy.failure;
      yield* archivePictures(required);
      return;
    }
    const legacy = loadedLegacy.success;
    if (!legacy) return yield* new PreferenceFileFailure({ cause: new Error("Invalid email template target") });
    const activePictures = [
      ...legacy.keptPictures,
      ...templatePictureIds(legacy.templates),
      ...(context.archiveCandidateAssets
        ? []
        : cardPictureIds(Object.entries(cards.cards).map(([signatureId, card]) => ({ signatureId, card })))),
    ];
    const keptPictures = [...new Set(activePictures)];
    if (keptPictures.length === legacy.keptPictures.length) return;
    yield* writePreferenceFile(legacyPath, legacyFile({ ...legacy, keptPictures }));
  });
}

function emailTemplateTransactionSpecs(directory: string) {
  const legacyPath = join(directory, TEMPLATE_FILE);
  const cardsPath = join(directory, CARDS_FILE);
  return {
    legacy: {
      path: legacyPath,
      decode: decodeLegacyTarget,
      recoveryOrder: 0,
      reconcile: reconcileLegacyTemplate,
    },
    cards: {
      path: cardsPath,
      decode: decodeCardsFile,
      recoveryOrder: 1,
      reconcile: reconcileSignatureCards,
      beforeWrite: (value: VersionedJsonFile, context: PreferenceTransactionWriteContext) =>
        protectCardPictures(legacyPath, value, context),
    },
  };
}

function recoverableLibrary(value: unknown): LegacyLibrary | null {
  if (
    !isDynamicRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.templates) ||
    value.templates.length > EMAIL_TEMPLATE_LIMITS.templates ||
    !value.templates.every(isEmailTemplate) ||
    !Array.isArray(value.signatures) ||
    value.signatures.length > EMAIL_TEMPLATE_LIMITS.signatures ||
    !value.signatures.every(isEmailSignature) ||
    !Array.isArray(value.defaults) ||
    value.defaults.length > EMAIL_LIMITS.accounts ||
    !Array.isArray(value.keptPictures) ||
    value.keptPictures.some((id) => !isEmailPictureId(id))
  )
    return null;
  const templates = value.templates.filter(isEmailTemplate);
  const signatures = value.signatures.filter(isEmailSignature);
  const pictures = value.keptPictures.filter(isEmailPictureId);
  const signatureIds = new Set(signatures.map((signature) => signature.id));
  if (signatureIds.size !== signatures.length) return null;
  const defaults = value.defaults.filter(isEmailSignatureDefault).filter((entry) => entry.signatureId !== null);
  if (
    templates.length !== value.templates.length ||
    pictures.length !== value.keptPictures.length ||
    defaults.length !== value.defaults.length ||
    defaults.some((entry) => !signatureIds.has(entry.signatureId ?? "")) ||
    new Set(defaults.map((entry) => entry.accountId)).size !== defaults.length
  )
    return null;
  if (new Set(pictures).size !== pictures.length) return null;
  return {
    templates,
    signatures,
    defaults,
    keptPictures: pictures,
  };
}

function reconcileLegacyTemplate(
  before: PreferenceTransactionSnapshot,
  intendedValue: unknown,
  current: PreferenceTransactionSnapshot,
  _recovered: Readonly<Record<string, VersionedJsonFile>>,
): PreferenceTransactionRecoveryDecision {
  if (!current.present && !before.present) {
    const intended = recoverableLibrary(intendedValue);
    if (intended) return { kind: "write", value: legacyFile(intended) };
    return {
      kind: "preserve",
      conflict: { reason: "new-legacy-template-file-is-ambiguous", withholdTargets: ["cards"] },
    };
  }
  if (!current.present)
    return { kind: "preserve", conflict: { reason: "legacy-template-file-deleted", withholdTargets: ["cards"] } };
  if (typeof current.raw === "string")
    return { kind: "preserve", conflict: { reason: "legacy-template-file-malformed", withholdTargets: ["cards"] } };
  const intended = recoverableLibrary(intendedValue);
  const actual = recoverableLibrary(current.value);
  if (!intended || !actual)
    return {
      kind: "preserve",
      conflict: { reason: "legacy-template-records-are-ambiguous", withholdTargets: ["cards"] },
    };
  let previous: LegacyLibrary;
  if (!before.present) previous = { templates: [], signatures: [], defaults: [], keptPictures: [] };
  else {
    if (typeof before.raw === "string")
      return {
        kind: "preserve",
        conflict: { reason: "legacy-template-before-image-malformed", withholdTargets: ["cards"] },
      };
    const decoded = recoverableLibrary(before.value);
    if (!decoded)
      return {
        kind: "preserve",
        conflict: { reason: "legacy-template-before-image-ambiguous", withholdTargets: ["cards"] },
      };
    previous = decoded;
  }
  const conflictReasons: string[] = [];
  const mergeField = <T>(name: string, previous: T, candidate: T, actual: T) =>
    mergeEmailLegacyField(previous, candidate, actual, () => conflictReasons.push(`${name}-same-field-conflict`));
  const checkCollection = <T>(
    name: string,
    oldItems: readonly T[],
    candidateItems: readonly T[],
    currentItems: readonly T[],
    identity: (item: T) => string,
  ) => {
    if (
      hasDuplicateEmailLegacyIdentity(oldItems, identity) ||
      hasDuplicateEmailLegacyIdentity(candidateItems, identity) ||
      hasDuplicateEmailLegacyIdentity(currentItems, identity)
    )
      conflictReasons.push(`${name}-duplicate-identity`);
    if (hasConflictingEmailLegacyOrder(oldItems, candidateItems, currentItems, identity))
      conflictReasons.push(`${name}-order-conflict`);
    if (hasConflictingEmailLegacyAddition(oldItems, candidateItems, currentItems, identity))
      conflictReasons.push(`${name}-same-key-addition`);
    if (hasEmailLegacyEditDeleteConflict(oldItems, candidateItems, currentItems, identity))
      conflictReasons.push(`${name}-edit-delete-conflict`);
  };
  checkCollection("templates", previous.templates, intended.templates, actual.templates, (template) => template.id);
  checkCollection(
    "signatures",
    previous.signatures,
    intended.signatures,
    actual.signatures,
    (signature) => signature.id,
  );
  checkCollection("defaults", previous.defaults, intended.defaults, actual.defaults, (entry) => entry.accountId);
  checkCollection("kept-pictures", previous.keptPictures, intended.keptPictures, actual.keptPictures, (id) => id);
  const duplicateTemplates =
    hasDuplicateEmailLegacyIdentity(previous.templates, (entry) => entry.id) ||
    hasDuplicateEmailLegacyIdentity(intended.templates, (entry) => entry.id) ||
    hasDuplicateEmailLegacyIdentity(actual.templates, (entry) => entry.id);
  const duplicateSignatures =
    hasDuplicateEmailLegacyIdentity(previous.signatures, (entry) => entry.id) ||
    hasDuplicateEmailLegacyIdentity(intended.signatures, (entry) => entry.id) ||
    hasDuplicateEmailLegacyIdentity(actual.signatures, (entry) => entry.id);
  const duplicateDefaults =
    hasDuplicateEmailLegacyIdentity(previous.defaults, (entry) => entry.accountId) ||
    hasDuplicateEmailLegacyIdentity(intended.defaults, (entry) => entry.accountId) ||
    hasDuplicateEmailLegacyIdentity(actual.defaults, (entry) => entry.accountId);
  const merged: LegacyLibrary = {
    templates: duplicateTemplates
      ? actual.templates
      : mergeEmailLegacyCollection(
          previous.templates,
          intended.templates,
          actual.templates,
          (template) => template.id,
          (beforeTemplate, candidateTemplate, currentTemplate) => ({
            id: beforeTemplate.id,
            name: mergeField("templates.name", beforeTemplate.name, candidateTemplate.name, currentTemplate.name),
            subject: mergeField(
              "templates.subject",
              beforeTemplate.subject,
              candidateTemplate.subject,
              currentTemplate.subject,
            ),
            text: mergeField("templates.text", beforeTemplate.text, candidateTemplate.text, currentTemplate.text),
            design: mergeField(
              "templates.design",
              beforeTemplate.design,
              candidateTemplate.design,
              currentTemplate.design,
            ),
            color: mergeField("templates.color", beforeTemplate.color, candidateTemplate.color, currentTemplate.color),
            logo: mergeField("templates.logo", beforeTemplate.logo, candidateTemplate.logo, currentTemplate.logo),
            picture: mergeField(
              "templates.picture",
              beforeTemplate.picture,
              candidateTemplate.picture,
              currentTemplate.picture,
            ),
            updatedAt: mergeEmailLegacyField(
              beforeTemplate.updatedAt,
              candidateTemplate.updatedAt,
              currentTemplate.updatedAt,
            ),
          }),
        ),
    signatures: duplicateSignatures
      ? actual.signatures
      : mergeEmailLegacyCollection(
          previous.signatures,
          intended.signatures,
          actual.signatures,
          (signature) => signature.id,
          (beforeSignature, candidateSignature, currentSignature) => ({
            id: beforeSignature.id,
            name: mergeField("signatures.name", beforeSignature.name, candidateSignature.name, currentSignature.name),
            text: mergeField("signatures.text", beforeSignature.text, candidateSignature.text, currentSignature.text),
            updatedAt: mergeEmailLegacyField(
              beforeSignature.updatedAt,
              candidateSignature.updatedAt,
              currentSignature.updatedAt,
            ),
          }),
        ),
    defaults: duplicateDefaults
      ? actual.defaults
      : mergeEmailLegacyCollection(
          previous.defaults,
          intended.defaults,
          actual.defaults,
          (entry) => entry.accountId,
          (beforeDefault, candidateDefault, currentDefault) => ({
            accountId: beforeDefault.accountId,
            signatureId: mergeField(
              "defaults.signatureId",
              beforeDefault.signatureId,
              candidateDefault.signatureId,
              currentDefault.signatureId,
            ),
          }),
        ),
    keptPictures: mergeEmailLegacyCollection(
      previous.keptPictures,
      intended.keptPictures,
      actual.keptPictures,
      (id) => id,
      (beforeId, candidateId, currentId) => mergeEmailLegacyField(beforeId, candidateId, currentId),
    ),
  };
  for (const candidateDefault of intended.defaults) {
    const previousDefault = previous.defaults.find((entry) => entry.accountId === candidateDefault.accountId);
    const currentDefault = actual.defaults.find((entry) => entry.accountId === candidateDefault.accountId);
    const oldSignatureWasDeleted =
      previousDefault?.signatureId !== null &&
      previousDefault?.signatureId !== undefined &&
      !actual.signatures.some((signature) => signature.id === previousDefault.signatureId);
    if (
      previousDefault &&
      !currentDefault &&
      oldSignatureWasDeleted &&
      !sameEmailLegacyValue(previousDefault, candidateDefault) &&
      merged.signatures.some((signature) => signature.id === candidateDefault.signatureId) &&
      !merged.defaults.some((entry) => entry.accountId === candidateDefault.accountId)
    )
      merged.defaults.push(candidateDefault);
  }
  if (
    merged.templates.length > EMAIL_TEMPLATE_LIMITS.templates ||
    merged.signatures.length > EMAIL_TEMPLATE_LIMITS.signatures ||
    merged.defaults.length > EMAIL_LIMITS.accounts
  ) {
    conflictReasons.push("template-library-limit");
    if (merged.templates.length > EMAIL_TEMPLATE_LIMITS.templates) merged.templates = actual.templates;
    if (merged.signatures.length > EMAIL_TEMPLATE_LIMITS.signatures) merged.signatures = actual.signatures;
    if (merged.defaults.length > EMAIL_LIMITS.accounts) merged.defaults = actual.defaults;
    const activeSignatureIds = new Set(merged.signatures.map((signature) => signature.id));
    merged.defaults = merged.defaults.filter((entry) => activeSignatureIds.has(entry.signatureId ?? ""));
  }
  const deletedSignatures = previous.signatures.some(
    (signature) =>
      intended.signatures.some((entry) => entry.id === signature.id) &&
      !actual.signatures.some((entry) => entry.id === signature.id),
  );
  if (deletedSignatures) conflictReasons.push("old-signature-deletion");
  const conflict = conflictReasons.length > 0 ? { reason: [...new Set(conflictReasons)].join(",") } : undefined;
  if (sameEmailLegacyValue(merged, actual)) return { kind: "preserve", ...(conflict ? { conflict } : {}) };
  return { kind: "write", value: legacyFile(merged), ...(conflict ? { conflict } : {}) };
}

function reconcileSignatureCards(
  before: PreferenceTransactionSnapshot,
  intendedValue: unknown,
  current: PreferenceTransactionSnapshot,
  recovered: Readonly<Record<string, VersionedJsonFile>>,
): PreferenceTransactionRecoveryDecision {
  const activeLegacy = recoverableLibrary(recovered.legacy);
  if (!activeLegacy)
    return {
      kind: "preserve",
      conflict: { reason: "active-signature-list-unavailable", withholdTargets: ["cards"] },
    };
  if (typeof current.raw === "string")
    return { kind: "preserve", conflict: { reason: "signature-card-file-malformed" } };
  const candidate = decodeCardsFile(intendedValue);
  const actual = current.present
    ? decodeCardsFile(current.value)
    : ({ version: 1, cards: {}, baseline: {}, stale: [] } satisfies SignatureCardsFile);
  const previous = before.present
    ? typeof before.raw === "string"
      ? null
      : decodeCardsFile(before.value)
    : ({ version: 1, cards: {}, baseline: {}, stale: [] } satisfies SignatureCardsFile);
  if (!candidate || !actual || !previous)
    return { kind: "preserve", conflict: { reason: "signature-card-records-are-ambiguous" } };
  const activeIds = new Set(activeLegacy.signatures.map((signature) => signature.id));
  const previousEntries = Object.entries(previous.cards).map(([signatureId, card]) => ({ signatureId, card }));
  const candidateEntries = Object.entries(candidate.cards).map(([signatureId, card]) => ({ signatureId, card }));
  const actualEntries = Object.entries(actual.cards).map(([signatureId, card]) => ({ signatureId, card }));
  const conflictReasons: string[] = [];
  if (hasConflictingEmailLegacyAddition(previousEntries, candidateEntries, actualEntries, (entry) => entry.signatureId))
    conflictReasons.push("signature-card-same-key-addition");
  if (hasEmailLegacyEditDeleteConflict(previousEntries, candidateEntries, actualEntries, (entry) => entry.signatureId))
    conflictReasons.push("signature-card-edit-delete-conflict");
  const mergeField = <T>(name: string, beforeValue: T, candidateValue: T, actualValue: T) =>
    mergeEmailLegacyField(beforeValue, candidateValue, actualValue, () =>
      conflictReasons.push(`${name}-same-field-conflict`),
    );
  const mergedEntries = mergeEmailLegacyCollection(
    previousEntries,
    candidateEntries,
    actualEntries,
    (entry) => entry.signatureId,
    (beforeEntry, candidateEntry, actualEntry) => ({
      signatureId: beforeEntry.signatureId,
      card: {
        color: mergeField(
          "signature-card.color",
          beforeEntry.card.color,
          candidateEntry.card.color,
          actualEntry.card.color,
        ),
        logo: mergeField("signature-card.logo", beforeEntry.card.logo, candidateEntry.card.logo, actualEntry.card.logo),
        fullName: mergeField(
          "signature-card.fullName",
          beforeEntry.card.fullName,
          candidateEntry.card.fullName,
          actualEntry.card.fullName,
        ),
        jobTitle: mergeField(
          "signature-card.jobTitle",
          beforeEntry.card.jobTitle,
          candidateEntry.card.jobTitle,
          actualEntry.card.jobTitle,
        ),
        lines: mergeField(
          "signature-card.lines",
          beforeEntry.card.lines,
          candidateEntry.card.lines,
          actualEntry.card.lines,
        ),
        links: mergeField(
          "signature-card.links",
          beforeEntry.card.links,
          candidateEntry.card.links,
          actualEntry.card.links,
        ),
      },
    }),
  );
  const orphanedCandidateIds = candidateEntries.map((entry) => entry.signatureId).filter((id) => !activeIds.has(id));
  const cards = Object.fromEntries(
    mergedEntries.filter((entry) => activeIds.has(entry.signatureId)).map((entry) => [entry.signatureId, entry.card]),
  );
  const previousBaseline = Object.entries(previous.baseline ?? {}).map(([signatureId, baseline]) => ({
    signatureId,
    ...baseline,
  }));
  const candidateBaseline = Object.entries(candidate.baseline ?? {}).map(([signatureId, baseline]) => ({
    signatureId,
    ...baseline,
  }));
  const actualBaseline = Object.entries(actual.baseline ?? {}).map(([signatureId, baseline]) => ({
    signatureId,
    ...baseline,
  }));
  const baselineEntries = mergeEmailLegacyCollection(
    previousBaseline,
    candidateBaseline,
    actualBaseline,
    (entry) => entry.signatureId,
    (beforeEntry, candidateEntry, actualEntry) => ({
      signatureId: beforeEntry.signatureId,
      name: mergeField("signature-card-baseline.name", beforeEntry.name, candidateEntry.name, actualEntry.name),
      text: mergeField("signature-card-baseline.text", beforeEntry.text, candidateEntry.text, actualEntry.text),
    }),
  ).filter((entry) => Object.hasOwn(cards, entry.signatureId));
  const baseline = Object.fromEntries(
    baselineEntries.map(({ signatureId, name, text }) => [signatureId, { name, text }]),
  );
  const previousStale = new Set(previous.stale ?? []);
  const candidateStale = new Set(candidate.stale ?? []);
  const actualStale = new Set(actual.stale ?? []);
  const stale = [...new Set([...previousStale, ...candidateStale, ...actualStale])].filter(
    (id) =>
      Object.hasOwn(cards, id) &&
      mergeField("signature-card.stale", previousStale.has(id), candidateStale.has(id), actualStale.has(id)),
  );
  const safeTarget: SignatureCardsFile = { version: 1, cards, baseline, stale };
  if (orphanedCandidateIds.length > 0)
    conflictReasons.push(`cards-for-inactive-signatures:${orphanedCandidateIds.join(",")}`);
  const conflict = conflictReasons.length > 0 ? { reason: [...new Set(conflictReasons)].join(",") } : undefined;
  if (sameEmailLegacyValue(safeTarget, actual)) return { kind: "preserve", ...(conflict ? { conflict } : {}) };
  return { kind: "write", value: safeTarget, ...(conflict ? { conflict } : {}) };
}

interface PictureSize {
  width: number;
  height: number;
}

export interface StoredPicture {
  type: EmailPictureType;
  bytes: Buffer;
}

function decodeLibrary(parsed: unknown): DecodedLegacyLibrary | null {
  if (!isDynamicRecord(parsed) || parsed.version !== 1) return null;
  const templates = Array.isArray(parsed.templates)
    ? parsed.templates.filter(isEmailTemplate).slice(0, EMAIL_TEMPLATE_LIMITS.templates)
    : [];
  const rawSignatures = parsed.signatures;
  const signatures = Array.isArray(rawSignatures)
    ? rawSignatures.filter(isEmailSignature).slice(0, EMAIL_TEMPLATE_LIMITS.signatures)
    : [];
  const signatureIds = new Set(signatures.map((signature) => signature.id));
  const signaturesAuthoritative =
    Array.isArray(rawSignatures) &&
    rawSignatures.length <= EMAIL_TEMPLATE_LIMITS.signatures &&
    rawSignatures.every(isEmailSignature) &&
    signatureIds.size === signatures.length;
  const known = new Set(signatures.map((signature) => signature.id));
  const defaults = Array.isArray(parsed.defaults)
    ? parsed.defaults
        .filter(isEmailSignatureDefault)
        .filter((entry) => entry.signatureId !== null && known.has(entry.signatureId))
        .slice(0, EMAIL_LIMITS.accounts)
    : [];
  const inlineCards = Array.isArray(parsed.cards)
    ? parsed.cards.filter(isEmailSignatureCardEntry).slice(0, EMAIL_TEMPLATE_LIMITS.signatures)
    : [];
  const keptPictures = Array.isArray(parsed.keptPictures) ? parsed.keptPictures.filter(isEmailPictureId) : [];
  return {
    library: { templates, signatures, defaults, keptPictures },
    inlineCards: inlineCards.filter((entry) => known.has(entry.signatureId)),
    inlineCardsPresent: Object.hasOwn(parsed, "cards"),
    signaturesAuthoritative,
  };
}

function libraryBytes(library: StoredLibrary): number {
  const { templates, signatures, defaults, cards } = library;
  return Buffer.byteLength(JSON.stringify({ templates, signatures, defaults, cards }));
}

function growsPastBudget(before: StoredLibrary, after: StoredLibrary): boolean {
  const size = libraryBytes(after);
  return size > EMAIL_TEMPLATE_LIMITS.libraryBytes && size > libraryBytes(before);
}

function pngSize(bytes: Buffer): PictureSize | null {
  const signature = "89504e470d0a1a0a";
  if (bytes.length < 24 || bytes.subarray(0, 8).toString("hex") !== signature) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function gifSize(bytes: Buffer): PictureSize | null {
  const header = bytes.subarray(0, 6).toString("latin1");
  if (bytes.length < 10 || (header !== "GIF87a" && header !== "GIF89a")) return null;
  return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
}

function isFrameMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegSize(bytes: Buffer): PictureSize | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (isFrameMarker(marker)) return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return null;
}

const PICTURE_SIZE: Record<EmailPictureType, (bytes: Buffer) => PictureSize | null> = {
  "image/png": pngSize,
  "image/jpeg": jpegSize,
  "image/gif": gifSize,
};

function pictureSize(type: EmailPictureType, bytes: Buffer): PictureSize | null {
  const size = PICTURE_SIZE[type](bytes);
  if (!size) return null;
  const fits = (side: number) => side >= 1 && side <= EMAIL_TEMPLATE_LIMITS.pictureSide;
  return fits(size.width) && fits(size.height) ? size : null;
}

function templatePictureIds(templates: readonly EmailTemplate[]): string[] {
  return templates.flatMap((template) => [template.logo?.id, template.picture?.id].filter((id) => id !== undefined));
}

function cardPictureIds(cards: readonly EmailSignatureCardEntry[]): string[] {
  return cards.flatMap((entry) => (entry.card.logo ? [entry.card.logo.id] : []));
}

function keptPictureIds(library: LegacyLibrary, cards: readonly EmailSignatureCardEntry[]): Set<string> {
  return new Set([...library.keptPictures, ...templatePictureIds(library.templates), ...cardPictureIds(cards)]);
}

function withoutCard(cards: readonly EmailSignatureCardEntry[], signatureId: string): EmailSignatureCardEntry[] {
  return cards.filter((entry) => entry.signatureId !== signatureId);
}

function signatureBaseline(signature: EmailSignature): SignatureBaseline {
  return { name: signature.name, text: signature.text };
}

function sameSignature(left: SignatureBaseline, right: SignatureBaseline): boolean {
  return left.name === right.name && left.text === right.text;
}

function legacyFile(library: LegacyLibrary): { version: 1 } & LegacyLibrary {
  return {
    version: 1,
    templates: library.templates,
    signatures: library.signatures,
    defaults: library.defaults,
    keptPictures: library.keptPictures,
  };
}

function decodeLegacyTarget(parsed: unknown): ({ version: 1 } & LegacyLibrary) | null {
  const decoded = decodeLibrary(parsed);
  return decoded ? legacyFile(decoded.library) : null;
}

function decodeBaseline(value: unknown): SignatureBaseline | null {
  if (!isDynamicRecord(value) || typeof value.name !== "string" || typeof value.text !== "string") return null;
  const signature = { id: "baseline", name: value.name, text: value.text, updatedAt: 0 };
  return isEmailSignature(signature) ? { name: signature.name, text: signature.text } : null;
}

function decodeCardsFile(parsed: unknown): SignatureCardsFile | null {
  if (!isDynamicRecord(parsed) || parsed.version !== 1 || !isDynamicRecord(parsed.cards)) return null;
  const entries = Object.entries(parsed.cards);
  if (entries.length > EMAIL_TEMPLATE_LIMITS.signatures) return null;
  const cards: Record<string, EmailSignatureCard> = {};
  for (const [signatureId, card] of entries) {
    const entry = { signatureId, card };
    if (!isEmailSignatureCardEntry(entry)) return null;
    cards[signatureId] = entry.card;
  }
  let baseline: Record<string, SignatureBaseline> | undefined;
  if (parsed.baseline !== undefined) {
    if (!isDynamicRecord(parsed.baseline)) return null;
    baseline = {};
    for (const [signatureId, value] of Object.entries(parsed.baseline)) {
      const decoded = decodeBaseline(value);
      if (!decoded) return null;
      baseline[signatureId] = decoded;
    }
  }
  let stale: string[] | undefined;
  if (parsed.stale !== undefined) {
    if (!Array.isArray(parsed.stale) || !parsed.stale.every((id) => typeof id === "string")) return null;
    stale = [...new Set(parsed.stale)];
  }
  return { version: 1, cards, ...(baseline === undefined ? {} : { baseline }), ...(stale ? { stale } : {}) };
}

function cardsFile(library: StoredLibrary): SignatureCardsFile {
  return {
    version: 1,
    cards: Object.fromEntries(library.cards.map((entry) => [entry.signatureId, entry.card])),
    baseline: library.baseline,
    stale: library.staleCards,
  };
}

function emptyLibrary(legacy: LegacyLibrary, signaturesAuthoritative: boolean): StoredLibrary {
  return {
    ...legacy,
    cards: [],
    baseline: {},
    staleCards: [],
    baselineMissing: false,
    signaturesAuthoritative,
  };
}

export class EmailTemplateStore {
  readonly #path: string;
  readonly #cardsPath: string;
  readonly #transactionPath: string;
  readonly #pictures: string;
  #library: StoredLibrary = emptyLibrary({ templates: [], signatures: [], defaults: [], keptPictures: [] }, false);
  #writes = Semaphore.makeUnsafe(1);

  constructor(options: { directory: string }) {
    this.#path = join(options.directory, TEMPLATE_FILE);
    this.#cardsPath = join(options.directory, CARDS_FILE);
    this.#transactionPath = join(options.directory, TRANSACTION_FILE);
    this.#pictures = join(options.directory, "email-template-pictures");
  }

  load(): Effect.Effect<void, EmailError> {
    return this.#writes
      .withPermit(Effect.uninterruptible(this.#loadUnlocked()))
      .pipe(Effect.mapError(() => saveFailedError()));
  }

  library(): EmailTemplateLibrary {
    const { templates, signatures, defaults } = this.#library;
    return { templates: [...templates], signatures: [...signatures], defaults: [...defaults] };
  }

  cards(): EmailSignatureCardEntry[] {
    const signatures = new Set(this.#library.signatures.map((signature) => signature.id));
    return this.#library.cards.filter(
      (entry) => signatures.has(entry.signatureId) && !this.#library.staleCards.includes(entry.signatureId),
    );
  }

  card(signatureId: string): EmailSignatureCard | null {
    return this.cards().find((entry) => entry.signatureId === signatureId)?.card ?? null;
  }

  save(input: EmailTemplateInput, now: number): Effect.Effect<EmailTemplate | null, EmailError> {
    return Effect.gen({ self: this }, function* () {
      const { id, ...fields } = input;
      const current = this.#library.templates;
      if (id !== null && !current.some((template) => template.id === id)) return null;
      if (id === null && current.length >= EMAIL_TEMPLATE_LIMITS.templates) return yield* saveFailedError();
      for (const picture of [fields.logo, fields.picture]) {
        if (picture && !(yield* this.readPicture(picture.id))) return null;
      }
      const saved: EmailTemplate = { ...fields, id: id ?? randomUUID(), updatedAt: now };
      yield* this.#update((library) => ({
        ...library,
        keptPictures: [...keptPictureIds({ ...library, templates: [...library.templates, saved] }, library.cards)],
        templates:
          id === null
            ? [...library.templates, saved]
            : library.templates.map((template) => (template.id === id ? saved : template)),
      }));
      yield* this.#dropUnusedPictures(now);
      return saved;
    });
  }

  remove(id: string, now: number): Effect.Effect<boolean, EmailError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#library.templates.some((template) => template.id === id)) return false;
      yield* this.#update((library) => ({
        ...library,
        keptPictures: [...keptPictureIds(library, library.cards)],
        templates: library.templates.filter((template) => template.id !== id),
      }));
      yield* this.#dropUnusedPictures(now);
      return true;
    });
  }

  saveSignature(input: EmailSignatureInput, now: number): Effect.Effect<EmailSignature | null, EmailError> {
    return Effect.gen({ self: this }, function* () {
      const { id, ...fields } = input;
      const current = this.#library.signatures;
      if (id !== null && !current.some((signature) => signature.id === id)) return null;
      if (id === null && current.length >= EMAIL_TEMPLATE_LIMITS.signatures) return yield* saveFailedError();
      const saved: EmailSignature = { ...fields, id: id ?? randomUUID(), updatedAt: now };
      yield* this.#update((library) => {
        const existing = id === null ? null : (library.signatures.find((signature) => signature.id === id) ?? null);
        const unchanged = existing?.name === fields.name && existing.text === fields.text;
        return {
          ...library,
          keptPictures: [...keptPictureIds(library, library.cards)],
          signatures:
            id === null
              ? [...library.signatures, saved]
              : library.signatures.map((signature) => (signature.id === id ? saved : signature)),
          cards: unchanged ? library.cards : withoutCard(library.cards, saved.id),
          baseline: unchanged
            ? library.baseline
            : Object.fromEntries(Object.entries(library.baseline).filter(([signatureId]) => signatureId !== saved.id)),
          staleCards: unchanged
            ? library.staleCards
            : library.staleCards.filter((signatureId) => signatureId !== saved.id),
        };
      });
      yield* this.#dropUnusedPictures(now);
      return saved;
    });
  }

  saveSignatureCard(input: EmailSignatureCardInput, now: number): Effect.Effect<EmailSignature | null, EmailError> {
    return Effect.gen({ self: this }, function* () {
      const { id, name, card } = input;
      const current = this.#library.signatures;
      if (id !== null && !current.some((signature) => signature.id === id)) return null;
      if (id === null && current.length >= EMAIL_TEMPLATE_LIMITS.signatures) return yield* saveFailedError();
      if (card.logo && !(yield* this.readPicture(card.logo.id))) return null;
      const text = signatureCardText(card);
      if (text.length > EMAIL_TEMPLATE_LIMITS.signature) return yield* saveFailedError();
      const saved: EmailSignature = { id: id ?? randomUUID(), name, text, updatedAt: now };
      const entry: EmailSignatureCardEntry = { signatureId: saved.id, card };
      yield* this.#update((library) => ({
        ...library,
        keptPictures: [...keptPictureIds(library, [...library.cards, entry])],
        signatures:
          id === null
            ? [...library.signatures, saved]
            : library.signatures.map((signature) => (signature.id === id ? saved : signature)),
        cards: [...withoutCard(library.cards, saved.id), entry],
        baseline: { ...library.baseline, [saved.id]: signatureBaseline(saved) },
        staleCards: library.staleCards.filter((signatureId) => signatureId !== saved.id),
      }));
      yield* this.#dropUnusedPictures(now);
      return saved;
    });
  }

  removeSignature(id: string, now: number): Effect.Effect<boolean, EmailError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#library.signatures.some((signature) => signature.id === id)) return false;
      yield* this.#update((library) => ({
        ...library,
        keptPictures: [...keptPictureIds(library, library.cards)],
        signatures: library.signatures.filter((signature) => signature.id !== id),
        defaults: library.defaults.filter((entry) => entry.signatureId !== id),
        cards: withoutCard(library.cards, id),
        baseline: Object.fromEntries(Object.entries(library.baseline).filter(([signatureId]) => signatureId !== id)),
        staleCards: library.staleCards.filter((signatureId) => signatureId !== id),
      }));
      yield* this.#dropUnusedPictures(now);
      return true;
    });
  }

  setDefaultSignature(input: EmailSignatureDefault): Effect.Effect<boolean, EmailError> {
    const { signatureId } = input;
    if (signatureId !== null && !this.#library.signatures.some((signature) => signature.id === signatureId))
      return Effect.succeed(false);
    return this.#update((library) => {
      const others = library.defaults.filter((entry) => entry.accountId !== input.accountId);
      return { ...library, defaults: signatureId === null ? others : [...others, { ...input }] };
    }).pipe(Effect.as(true));
  }

  forgetAccount(accountId: string): Effect.Effect<void, EmailError> {
    if (!this.#library.defaults.some((entry) => entry.accountId === accountId)) return Effect.void;
    return this.#update((library) => ({
      ...library,
      defaults: library.defaults.filter((entry) => entry.accountId !== accountId),
    }));
  }

  addPicture(upload: EmailPictureUpload, now: number): Effect.Effect<EmailTemplatePicture | null, EmailError> {
    return Effect.gen({ self: this }, function* () {
      const bytes = Buffer.from(upload.data, "base64");
      if (bytes.length > EMAIL_TEMPLATE_LIMITS.pictureBytes) return null;
      const size = pictureSize(upload.type, bytes);
      if (!size) return null;
      const unused = yield* this.#dropUnusedPictures(now);
      if (unused >= EMAIL_TEMPLATE_LIMITS.unusedPictures) return null;
      const id = randomBytes(16).toString("hex");
      const path = join(this.#pictures, `${id}.${PICTURE_EXTENSIONS[upload.type]}`);
      yield* writeFileAtomically(path, bytes, { createDirectory: true }).pipe(Effect.mapError(() => saveFailedError()));
      return { id, ...size };
    });
  }

  readPicture(id: string): Effect.Effect<StoredPicture | null, EmailError> {
    return Effect.gen({ self: this }, function* () {
      if (!isEmailPictureId(id)) return null;
      for (const type of EMAIL_PICTURE_TYPES) {
        const extension = PICTURE_EXTENSIONS[type];
        const bytes = yield* Effect.tryPromise({
          try: () => readFile(join(this.#pictures, `${id}.${extension}`)),
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) => (isMissingFileError(cause) ? Effect.succeed(null) : Effect.fail(saveFailedError()))),
        );
        if (bytes) return { type, bytes };
      }
      return null;
    });
  }

  #update(change: (library: StoredLibrary) => StoredLibrary): Effect.Effect<void, EmailError> {
    return this.#writes
      .withPermit(
        Effect.uninterruptible(
          Effect.gen({ self: this }, function* () {
            yield* this.#loadUnlocked();
            const next = change(this.#library);
            if (growsPastBudget(this.#library, next)) return yield* saveFailedError();
            const normalized = {
              ...next,
              baseline: Object.fromEntries(
                Object.entries(next.baseline).filter(([id]) => next.cards.some((entry) => entry.signatureId === id)),
              ),
              staleCards: next.staleCards.filter((id) => next.cards.some((entry) => entry.signatureId === id)),
            };
            yield* commitPreferenceTransaction(this.#transactionPath, {
              legacy: { path: this.#path, value: legacyFile(normalized) },
              cards: {
                path: this.#cardsPath,
                value: cardsFile(normalized),
                beforeWrite: (value, context) => protectCardPictures(this.#path, value, context),
              },
            });
            this.#library = normalized;
          }),
        ),
      )
      .pipe(Effect.mapError(() => saveFailedError()));
  }

  #dropUnusedPictures(now: number): Effect.Effect<number> {
    const kept = keptPictureIds(this.#library, this.#library.cards);
    const directory = this.#pictures;
    return Effect.tryPromise(async () => {
      const files = await readdir(directory).catch(() => []);
      let unused = 0;
      for (const file of files) {
        const id = file.split(".", 1)[0] ?? "";
        if (kept.has(id)) continue;
        const path = join(directory, file);
        const { mtimeMs } = await stat(path);
        if (now - mtimeMs > UNUSED_PICTURE_AGE_MS) await rm(path, { force: true });
        else unused += 1;
      }
      return unused;
    }).pipe(Effect.orElseSucceed(() => 0));
  }

  #recoverTransaction(): Effect.Effect<void, PreferenceFileFailure> {
    return recoverEmailTemplateTransaction(dirname(this.#path));
  }

  #loadUnlocked(): Effect.Effect<void, PreferenceFileFailure> {
    return Effect.gen({ self: this }, function* () {
      yield* this.#recoverTransaction();
      const readLegacy = yield* Effect.result(readPreferenceFile(this.#path, decodeLibrary));
      let legacy: DecodedLegacyLibrary;
      let legacyExists = true;
      if (Result.isFailure(readLegacy)) {
        if (!isMissingFileError(readLegacy.failure.cause)) return yield* readLegacy.failure;
        legacyExists = false;
        legacy = {
          library: { templates: [], signatures: [], defaults: [], keptPictures: [] },
          inlineCards: [],
          inlineCardsPresent: false,
          signaturesAuthoritative: false,
        };
      } else {
        if (!readLegacy.success)
          return yield* new PreferenceFileFailure({ cause: new Error("Invalid email template library") });
        legacy = readLegacy.success;
      }

      const readSidecar = yield* Effect.result(readPreferenceFile(this.#cardsPath, decodeCardsFile));
      let sidecar: SignatureCardsFile | null;
      let sidecarExists = true;
      if (Result.isFailure(readSidecar)) {
        if (!isMissingFileError(readSidecar.failure.cause)) return yield* readSidecar.failure;
        sidecarExists = false;
        sidecar = null;
      } else {
        if (!readSidecar.success)
          return yield* new PreferenceFileFailure({ cause: new Error("Invalid email signature cards sidecar") });
        sidecar = readSidecar.success;
      }

      let cardsState: SignatureCardsFile;
      if (!sidecar) {
        const signatures = new Map(legacy.library.signatures.map((signature) => [signature.id, signature]));
        const cards = Object.fromEntries(legacy.inlineCards.map((entry) => [entry.signatureId, entry.card]));
        cardsState = {
          version: 1,
          cards,
          baseline: Object.fromEntries(
            [...Object.keys(cards)].flatMap((id) => {
              const signature = signatures.get(id);
              return signature ? [[id, signatureBaseline(signature)]] : [];
            }),
          ),
          stale: [],
        };
      } else {
        cardsState = sidecar;
      }

      const next = this.#reconcile(legacy, cardsState, sidecar === null);
      const legacyNeedsWrite =
        legacyExists &&
        (legacy.inlineCardsPresent ||
          next.keptPictures.length !== legacy.library.keptPictures.length ||
          next.keptPictures.some((id) => !legacy.library.keptPictures.includes(id)));
      const sidecarNeedsWrite =
        legacyExists && (!sidecarExists || JSON.stringify(cardsFile(next)) !== JSON.stringify(cardsState));
      if (legacyNeedsWrite || sidecarNeedsWrite) {
        const legacyValue = legacyFile(next);
        const sidecarValue = cardsFile(next);
        yield* commitPreferenceTransaction(this.#transactionPath, {
          ...(legacyNeedsWrite ? { legacy: { path: this.#path, value: legacyValue } } : {}),
          ...(sidecarNeedsWrite
            ? {
                cards: {
                  path: this.#cardsPath,
                  value: sidecarValue,
                  beforeWrite: (value: VersionedJsonFile, context: PreferenceTransactionWriteContext) =>
                    protectCardPictures(this.#path, value, context),
                },
              }
            : {}),
        });
      }
      this.#library = next;
    });
  }

  #reconcile(legacy: DecodedLegacyLibrary, cards: SignatureCardsFile, importing: boolean): StoredLibrary {
    const known = new Map(legacy.library.signatures.map((signature) => [signature.id, signature]));
    const currentCards = Object.entries(cards.cards).map(([signatureId, card]) => ({ signatureId, card }));
    let reconciledCards = currentCards;
    let baseline = { ...(cards.baseline ?? {}) };
    const stale = new Set(cards.stale ?? []);
    for (const entry of currentCards) {
      const signature = known.get(entry.signatureId);
      if (!signature) continue;
      if (!baseline[entry.signatureId] && !importing) {
        stale.add(entry.signatureId);
        baseline[entry.signatureId] = signatureBaseline(signature);
      }
    }
    if (legacy.signaturesAuthoritative) {
      reconciledCards = currentCards.filter((entry) => known.has(entry.signatureId));
      const activeIds = new Set(reconciledCards.map((entry) => entry.signatureId));
      baseline = Object.fromEntries(Object.entries(baseline).filter(([id]) => activeIds.has(id)));
      for (const entry of reconciledCards) {
        const signature = known.get(entry.signatureId);
        if (!signature) continue;
        const savedBaseline = baseline[entry.signatureId];
        if (!savedBaseline) {
          if (!importing) stale.add(entry.signatureId);
        } else if (!sameSignature(savedBaseline, signatureBaseline(signature))) {
          stale.add(entry.signatureId);
          baseline[entry.signatureId] = signatureBaseline(signature);
        }
      }
      for (const id of [...stale]) if (!activeIds.has(id)) stale.delete(id);
    }
    const cardEntries = reconciledCards;
    const base: StoredLibrary = {
      ...legacy.library,
      cards: cardEntries,
      baseline,
      staleCards: [...stale],
      baselineMissing: cards.baseline === undefined,
      signaturesAuthoritative: legacy.signaturesAuthoritative,
    };
    const protectedIds = keptPictureIds(base, base.cards);
    return { ...base, keptPictures: [...protectedIds] };
  }
}

export function recoverEmailTemplateTransaction(directory: string): Effect.Effect<void, PreferenceFileFailure> {
  return recoverPreferenceTransaction(join(directory, TRANSACTION_FILE), emailTemplateTransactionSpecs(directory));
}
