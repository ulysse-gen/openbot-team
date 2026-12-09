import { mergePreferenceField } from "../preference-file";

export type EmailLegacyCollectionSource = "candidate" | "current";

interface ResolvedEmailLegacyItem<T> {
  identity: string;
  value: T;
  source: EmailLegacyCollectionSource;
}

export function sameEmailLegacyValue(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export function hasDuplicateEmailLegacyIdentity<T>(values: readonly T[], identity: (value: T) => string): boolean {
  const known = new Set<string>();
  for (const value of values) {
    const key = identity(value);
    if (known.has(key)) return true;
    known.add(key);
  }
  return false;
}

export function hasConflictingEmailLegacyOrder<T>(
  before: readonly T[],
  candidate: readonly T[],
  current: readonly T[],
  identity: (value: T) => string,
): boolean {
  const beforeIds = before.map(identity);
  const candidateIds = candidate.map(identity);
  const currentIds = current.map(identity);
  if (
    hasDuplicateEmailLegacyIdentity(before, identity) ||
    hasDuplicateEmailLegacyIdentity(candidate, identity) ||
    hasDuplicateEmailLegacyIdentity(current, identity)
  )
    return true;
  const candidateChanged = hasOrderChange(beforeIds, candidateIds);
  const currentChanged = hasOrderChange(beforeIds, currentIds);
  if (!candidateChanged || !currentChanged) return false;
  const beforeSet = new Set(beforeIds);
  const shared = (ids: readonly string[]) => ids.filter((id) => beforeSet.has(id));
  const candidateShared = shared(candidateIds);
  const currentShared = shared(currentIds);
  const common = new Set(candidateShared.filter((id) => currentShared.includes(id)));
  return (
    candidateShared.filter((id) => common.has(id)).join("\u0000") !==
    currentShared.filter((id) => common.has(id)).join("\u0000")
  );
}

export function hasConflictingEmailLegacyAddition<T>(
  before: readonly T[],
  candidate: readonly T[],
  current: readonly T[],
  identity: (value: T) => string,
): boolean {
  const beforeIds = new Set(before.map(identity));
  const currentById = new Map(current.map((value) => [identity(value), value]));
  return candidate.some((value) => {
    const key = identity(value);
    const oldValue = currentById.get(key);
    return !beforeIds.has(key) && oldValue !== undefined && !sameEmailLegacyValue(value, oldValue);
  });
}

export function hasEmailLegacyEditDeleteConflict<T>(
  before: readonly T[],
  candidate: readonly T[],
  current: readonly T[],
  identity: (value: T) => string,
): boolean {
  const candidateById = new Map(candidate.map((value) => [identity(value), value]));
  const currentById = new Map(current.map((value) => [identity(value), value]));
  return before.some((previous) => {
    const key = identity(previous);
    const intended = candidateById.get(key);
    const actual = currentById.get(key);
    if (intended !== undefined && actual === undefined) return !sameEmailLegacyValue(previous, intended);
    if (intended === undefined && actual !== undefined) return !sameEmailLegacyValue(previous, actual);
    return false;
  });
}

function preserveDistinct<T>(...groups: readonly (readonly T[])[]): T[] {
  const result: T[] = [];
  for (const group of groups)
    for (const value of group) if (!result.some((entry) => sameEmailLegacyValue(entry, value))) result.push(value);
  return result;
}

function hasOrderChange(before: readonly string[], source: readonly string[]): boolean {
  const beforeSet = new Set(before);
  const sourceSet = new Set(source);
  const expected = before.filter((identity) => sourceSet.has(identity));
  const observed = source.filter((identity) => beforeSet.has(identity));
  return expected.some((identity, index) => observed[index] !== identity);
}

function positionInSequence(
  identity: string,
  sequence: readonly string[],
  before: readonly string[],
  orderChanged: boolean,
): number {
  const sequenceIndex = sequence.indexOf(identity);
  if (sequenceIndex < 0) return Number.POSITIVE_INFINITY;
  const beforeIndex = before.indexOf(identity);
  if (beforeIndex >= 0) return orderChanged ? sequenceIndex : beforeIndex;
  const beforeSet = new Set(before);
  let previous: { sequenceIndex: number; beforeIndex: number } | null = null;
  let next: { sequenceIndex: number; beforeIndex: number } | null = null;
  for (let index = sequenceIndex - 1; index >= 0; index -= 1) {
    const previousIdentity = sequence[index];
    if (previousIdentity === undefined) continue;
    const position = before.indexOf(previousIdentity);
    if (beforeSet.has(previousIdentity) && position >= 0) {
      previous = { sequenceIndex: index, beforeIndex: position };
      break;
    }
  }
  for (let index = sequenceIndex + 1; index < sequence.length; index += 1) {
    const nextIdentity = sequence[index];
    if (nextIdentity === undefined) continue;
    const position = before.indexOf(nextIdentity);
    if (beforeSet.has(nextIdentity) && position >= 0) {
      next = { sequenceIndex: index, beforeIndex: position };
      break;
    }
  }
  if (orderChanged) return sequenceIndex;
  if (previous && next && previous.beforeIndex < next.beforeIndex) {
    const fraction = (sequenceIndex - previous.sequenceIndex) / (next.sequenceIndex - previous.sequenceIndex);
    return previous.beforeIndex + (next.beforeIndex - previous.beforeIndex) * fraction;
  }
  if (previous) return previous.beforeIndex + sequenceIndex - previous.sequenceIndex;
  if (next) return next.beforeIndex - (next.sequenceIndex - sequenceIndex);
  return before.length + sequenceIndex;
}

export function mergeEmailLegacyCollection<T>(
  before: readonly T[],
  candidate: readonly T[],
  current: readonly T[],
  identity: (value: T) => string,
  mergeItem: (before: T, candidate: T, current: T) => T,
): T[] {
  if (
    hasDuplicateEmailLegacyIdentity(before, identity) ||
    hasDuplicateEmailLegacyIdentity(candidate, identity) ||
    hasDuplicateEmailLegacyIdentity(current, identity)
  )
    return preserveDistinct(before, current, candidate);

  const beforeById = new Map(before.map((value) => [identity(value), value]));
  const candidateById = new Map(candidate.map((value) => [identity(value), value]));
  const currentById = new Map(current.map((value) => [identity(value), value]));
  const identities = new Set([...beforeById.keys(), ...candidateById.keys(), ...currentById.keys()]);
  const resolved: ResolvedEmailLegacyItem<T>[] = [];
  for (const key of identities) {
    const previous = beforeById.get(key);
    const intended = candidateById.get(key);
    const actual = currentById.get(key);
    if (previous === undefined) {
      if (intended !== undefined && actual !== undefined) {
        if (sameEmailLegacyValue(intended, actual)) resolved.push({ identity: key, value: actual, source: "current" });
        else resolved.push({ identity: key, value: actual, source: "current" });
      } else if (intended !== undefined) resolved.push({ identity: key, value: intended, source: "candidate" });
      else if (actual !== undefined) resolved.push({ identity: key, value: actual, source: "current" });
      continue;
    }
    if (intended === undefined) {
      if (actual !== undefined && !sameEmailLegacyValue(previous, actual))
        resolved.push({ identity: key, value: actual, source: "current" });
      continue;
    }
    if (actual === undefined) continue;
    resolved.push({
      identity: key,
      value: mergeItem(previous, intended, actual),
      source: sameEmailLegacyValue(previous, actual) ? "candidate" : "current",
    });
  }

  const beforeIds = before.map(identity);
  const candidateIds = candidate.map(identity);
  const currentIds = current.map(identity);
  const currentOrderChanged = hasOrderChange(beforeIds, currentIds);
  const candidateOrderChanged = hasOrderChange(beforeIds, candidateIds);
  const primarySource = currentOrderChanged ? "current" : "candidate";
  const primaryIds = primarySource === "current" ? currentIds : candidateIds;
  const ordered = resolved.map((entry) => {
    const sourceIds = entry.source === "current" ? currentIds : candidateIds;
    const sequence = primaryIds.includes(entry.identity) ? primaryIds : sourceIds;
    const orderChanged =
      sequence === currentIds ? currentOrderChanged : sequence === candidateIds ? candidateOrderChanged : false;
    return {
      ...entry,
      position: positionInSequence(entry.identity, sequence, beforeIds, orderChanged),
      sourceIndex: sourceIds.indexOf(entry.identity),
      primaryPriority: sequence === primaryIds ? 0 : 1,
    };
  });
  ordered.sort(
    (left, right) =>
      left.position - right.position ||
      left.primaryPriority - right.primaryPriority ||
      left.sourceIndex - right.sourceIndex ||
      left.identity.localeCompare(right.identity),
  );
  return ordered.map((entry) => entry.value);
}

export function mergeEmailLegacyField<T>(before: T, candidate: T, current: T, onConflict?: () => void): T {
  const merged = mergePreferenceField(before, candidate, current);
  if (merged.conflict) onConflict?.();
  return merged.value;
}
