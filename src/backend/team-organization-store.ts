import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  applyTeamOrganizationAction,
  decodeTeamOrganizationSnapshot,
  EMPTY_TEAM_SETUP,
  type TeamOrganizationAction,
  type TeamOrganizationSnapshot,
  type TeamSetup,
} from "@openbot/contracts/team-organization";
import { Effect, Schema, Semaphore } from "effect";
import { writeFileAtomically } from "./atomic-json-file";
import { StoredStateFailure, storedIO } from "./stored-state-effects";
import { readVersionedJsonFile, type VersionedJsonFormat } from "./versioned-json-store";

export const TEAM_ORGANIZATION_FILE = "openbot-team-organization-v1.json";

export class TeamOrganizationRevisionConflictCause extends Error {
  readonly _tag = "TeamOrganizationRevisionConflict";

  constructor(message: string) {
    super(message);
  }
}

export class TeamOrganizationActionRejectedCause extends Error {
  readonly _tag = "TeamOrganizationActionRejected";

  constructor(message: string) {
    super(message);
  }
}

interface StoredTeamOrganization extends TeamOrganizationSnapshot {
  version: 1;
}

const EMPTY_SNAPSHOT: TeamOrganizationSnapshot = { revision: 0, setup: structuredClone(EMPTY_TEAM_SETUP) };

const TEAM_ORGANIZATION_FORMAT: VersionedJsonFormat<TeamOrganizationSnapshot> = {
  current: 1,
  keepLastGood: true,
  releases: {
    1: (file) => decodeTeamOrganizationSnapshot(file),
  },
};

export class TeamOrganizationRevisionConflict extends Schema.TaggedError<TeamOrganizationRevisionConflict>()(
  "TeamOrganizationRevisionConflict",
  { message: Schema.String, cause: Schema.Defect() },
) {
  constructor() {
    const message = "The team setup changed in another window. Reload it and retry.";
    super({ message, cause: new TeamOrganizationRevisionConflictCause(message) });
  }
}

export class TeamOrganizationActionRejected extends Schema.TaggedError<TeamOrganizationActionRejected>()(
  "TeamOrganizationActionRejected",
  { message: Schema.String, cause: Schema.Defect() },
) {
  constructor(message: string) {
    super({ message, cause: new TeamOrganizationActionRejectedCause(message) });
  }
}

export class TeamOrganizationStore {
  readonly #path: string;
  #writePath: string;
  #snapshot = structuredClone(EMPTY_SNAPSHOT);
  readonly #operationQueue = Semaphore.makeUnsafe(1);
  readonly #listeners = new Set<(snapshot: TeamOrganizationSnapshot) => void>();

  constructor(path: string) {
    this.#path = path;
    this.#writePath = path;
  }

  initialize() {
    return Effect.gen({ self: this }, function* () {
      yield* storedIO(() => mkdir(dirname(this.#path), { recursive: true, mode: 0o700 }));
      const loaded = yield* readVersionedJsonFile(this.#path, TEAM_ORGANIZATION_FORMAT);
      this.#writePath = loaded.writePath;
      this.#snapshot = loaded.value ?? structuredClone(EMPTY_SNAPSHOT);
    });
  }

  getSnapshot(): TeamOrganizationSnapshot {
    return structuredClone(this.#snapshot);
  }

  onChanged(listener: (snapshot: TeamOrganizationSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  mutate(
    action: TeamOrganizationAction,
    expectedRevision?: number,
  ): Effect.Effect<
    TeamOrganizationSnapshot,
    StoredStateFailure | TeamOrganizationActionRejected | TeamOrganizationRevisionConflict
  > {
    return this.#enqueue(
      Effect.gen({ self: this }, function* () {
        const nextSetup = yield* Effect.try({
          try: () => {
            if (expectedRevision !== undefined && expectedRevision !== this.#snapshot.revision) {
              throw new TeamOrganizationRevisionConflict();
            }
            return applyTeamOrganizationAction(this.#snapshot.setup, action);
          },
          catch: (cause) =>
            cause instanceof TeamOrganizationRevisionConflict
              ? cause
              : new TeamOrganizationActionRejected(
                  cause instanceof Error ? cause.message : "The team organization change was rejected.",
                ),
        });
        if (JSON.stringify(nextSetup) === JSON.stringify(this.#snapshot.setup)) return this.getSnapshot();
        const next = { revision: this.#snapshot.revision + 1, setup: nextSetup };
        yield* this.#commit(next);
        return this.getSnapshot();
      }),
    );
  }

  replace(
    setup: TeamSetup,
    expectedRevision: number,
  ): Effect.Effect<
    TeamOrganizationSnapshot,
    StoredStateFailure | TeamOrganizationActionRejected | TeamOrganizationRevisionConflict
  > {
    return this.mutate({ type: "replace", setup }, expectedRevision);
  }

  #enqueue<T, E>(operation: Effect.Effect<T, E>): Effect.Effect<T, E> {
    return this.#operationQueue.withPermit(operation.pipe(Effect.uninterruptible));
  }

  #commit = Effect.fn("TeamOrganization.commit")(function* (
    this: TeamOrganizationStore,
    next: TeamOrganizationSnapshot,
  ) {
    const stored: StoredTeamOrganization = { version: 1, ...next };
    yield* writeFileAtomically(this.#writePath, `${JSON.stringify(stored)}\n`).pipe(
      Effect.mapError(({ cause }) => new StoredStateFailure({ cause })),
    );
    this.#snapshot = next;
    for (const listener of this.#listeners) {
      try {
        listener(this.getSnapshot());
      } catch {}
    }
  });
}
