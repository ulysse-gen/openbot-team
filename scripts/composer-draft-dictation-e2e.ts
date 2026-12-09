import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type ComposerDraftFile,
  type ComposerDraftStorage,
  composerDraftNeedsConfirmation,
  createComposerDraftStore,
} from "../apps/mobile/src/features/chat/model/composer-draft-store";
import { createComposerSendGate, submitComposerDraft } from "../apps/mobile/src/features/chat/model/composer-send";
import { outboxChatKey } from "../apps/mobile/src/features/chat/model/outbox";

const output = resolve(import.meta.dirname, "../.openbot-build/composer-draft-dictation-e2e");
const root = await mkdtemp(join(tmpdir(), "openbot-composer-draft-"));
const checks: Record<string, boolean> = {};
const attempts: { text: string; needsConfirmation: boolean }[] = [];
const limitations = [
  "The test drives the draft service and send gate; it does not launch a native mobile UI or speech engine.",
];

class LocalDraftStorage implements ComposerDraftStorage {
  constructor(private readonly folder: string) {}

  open(account: string): ComposerDraftFile {
    const path = join(this.folder, `${encodeURIComponent(account)}.json`);
    return {
      uri: path,
      get exists() {
        return existsSync(path);
      },
      readText: () => readFileSync(path, "utf8"),
      writeText: (text) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      },
      delete: () => rmSync(path, { force: true }),
    };
  }

  ensureFolder(): void {
    mkdirSync(this.folder, { recursive: true });
  }

  deleteAll(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}

const dictatedChat = { kind: "agent" as const, serverId: "server", id: "dictated-agent" };
const typedChat = { kind: "agent" as const, serverId: "server", id: "typed-agent" };
const storage = new LocalDraftStorage(join(root, "documents", "composer-drafts"));

try {
  const firstRun = createComposerDraftStore(storage);
  firstRun.openAccountComposerDrafts("account");
  firstRun.setComposerDraft(dictatedChat, "/clear", "dictated");
  firstRun.setComposerDraft(typedChat, "/clear", "typed");
  firstRun.flush();

  const afterRestart = createComposerDraftStore(storage);
  afterRestart.openAccountComposerDrafts("account");
  checks.dictatedDraftRestored =
    afterRestart.getComposerDraft(dictatedChat) === "/clear" &&
    afterRestart.getComposerDraftOrigin(dictatedChat) === "dictated";
  checks.typedDraftRestoredWithoutConfirmation =
    afterRestart.getComposerDraftOrigin(typedChat) === "typed" &&
    !composerDraftNeedsConfirmation(afterRestart.getComposerDraftOrigin(typedChat));

  const gate = createComposerSendGate();
  let accepted = false;
  const submit = () =>
    submitComposerDraft(
      gate,
      true,
      () => {
        const text = afterRestart.getComposerDraft(dictatedChat);
        const needsConfirmation = composerDraftNeedsConfirmation(afterRestart.getComposerDraftOrigin(dictatedChat));
        attempts.push({ text, needsConfirmation });
        if (accepted) afterRestart.setComposerDraft(dictatedChat, "");
        return accepted;
      },
      () => afterRestart.setComposerDraftOrigin(dictatedChat, "typed"),
    );

  checks.rejectedSendRetainsDraft = !submit() && afterRestart.getComposerDraft(dictatedChat) === "/clear";
  checks.rejectedSendRetainsDictatedOrigin = afterRestart.getComposerDraftOrigin(dictatedChat) === "dictated";
  accepted = true;
  checks.acceptedRetryConsumesDraft = submit() && afterRestart.getComposerDraft(dictatedChat) === "";
  checks.acceptedRetryClearsOrigin = afterRestart.getComposerDraftOrigin(dictatedChat) === "typed";
  checks.originSurvivesRejectedRetry =
    attempts.length === 2 && attempts.every((attempt) => attempt.text === "/clear" && attempt.needsConfirmation);

  const legacyChat = { kind: "agent" as const, serverId: "server", id: "legacy-agent" };
  const legacyFile = storage.open("legacy");
  legacyFile.writeText(
    JSON.stringify({
      version: 1,
      drafts: { [outboxChatKey(legacyChat)]: { serverId: "server", text: "/clear" } },
    }),
  );
  const legacyRun = createComposerDraftStore(storage);
  legacyRun.openAccountComposerDrafts("legacy");
  checks.legacyOriginIsUnknownAndGuarded =
    legacyRun.getComposerDraftOrigin(legacyChat) === "unknown" &&
    composerDraftNeedsConfirmation(legacyRun.getComposerDraftOrigin(legacyChat));
  legacyRun.setComposerDraft(legacyChat, "/clear", "typed");
  legacyRun.flush();
  const legacyAfterEdit = createComposerDraftStore(storage);
  legacyAfterEdit.openAccountComposerDrafts("legacy");
  checks.typedWriteResolvesLegacyOrigin =
    legacyAfterEdit.getComposerDraftOrigin(legacyChat) === "typed" &&
    !composerDraftNeedsConfirmation(legacyAfterEdit.getComposerDraftOrigin(legacyChat));

  assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
} finally {
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, "report.json"),
    `${JSON.stringify({ checks, attempts, limitations, passed: Object.values(checks).every(Boolean) }, null, 2)}\n`,
  );
  rmSync(root, { recursive: true, force: true });
}
