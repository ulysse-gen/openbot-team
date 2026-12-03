import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { teamHttpCodec } from "@openbot/contracts/team-protocol/http-codecs";
import {
  decodeTeamProtocolV10WebRtcHttpRequest,
  decodeTeamProtocolV10WebRtcHttpResponse,
  encodeTeamProtocolV10WebRtcHttpRequest,
  encodeTeamProtocolV10WebRtcHttpResponse,
} from "@openbot/contracts/team-protocol/v10-webrtc-adapter";
import { QueueControls } from "../src/backend/agent/queue-controls";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { MailboxStore } from "../src/backend/mailbox-store";
import { OpenBotDatabase } from "../src/backend/openbot-database";

const output = resolve(import.meta.dirname, "../.openbot-build/queue-save-reconcile-e2e");
const root = await mkdtemp(join(tmpdir(), "openbot-queue-reconcile-"));
const checks: Record<string, boolean> = {};
const database = new OpenBotDatabase(join(root, "profile"));
try {
  let mailbox = new MailboxStore(join(root, "profile"), join(root, "shared"), database);
  await runCauseEffect(mailbox.initialize());
  const receipt = await runCauseEffect(
    mailbox.enqueue({ sender: { kind: "user" }, recipientAgentIds: ["agent"], text: "original" }),
  );
  const deliveryId = receipt.deliveries[0]?.id;
  assert.ok(deliveryId);
  const [file] = await runCauseEffect(
    mailbox.prepareImportedAttachments([], [{ name: "file.txt", mimeType: "text/plain", bytes: Buffer.from("file") }]),
  );
  assert.ok(file);
  mailbox.beginQueueEdit("agent", deliveryId, "old");
  mailbox.retainQueueEditAttachments("agent", deliveryId, "old", [file.id]);
  const save = {
    action: "save" as const,
    deliveryId,
    editId: "old",
    text: "/legacy",
    keepAttachmentIds: [],
    attachmentDraftIds: [file.id],
  };
  const request = { ...save, replacementEditId: "new" };
  const path = "/v1/agents/agent/queue/reconcile";
  const encoded = teamHttpCodec(10).encodeRequest("POST", path, request, {});
  checks.httpRequest =
    teamHttpCodec(10).decodeRequest("POST", path, JSON.parse(encoded), {}).replacementEditId === "new";
  checks.httpResponse =
    JSON.stringify(teamHttpCodec(10).decodeResponse("POST", path, 200, { outcome: "reopened" })) ===
    JSON.stringify({ outcome: "reopened" });
  const frame = encodeTeamProtocolV10WebRtcHttpRequest("POST", path, request);
  checks.rtcRequest =
    JSON.stringify(decodeTeamProtocolV10WebRtcHttpRequest("POST", path, frame)) === JSON.stringify(request);
  const response = encodeTeamProtocolV10WebRtcHttpResponse("POST", path, 200, { outcome: "reopened" });
  checks.rtcResponse =
    JSON.stringify(decodeTeamProtocolV10WebRtcHttpResponse("POST", path, 200, response)) ===
    JSON.stringify({ outcome: "reopened" });
  checks.reopened = mailbox.reconcileQueueSave("agent", request) === "reopened";
  checks.retryReopened = mailbox.reconcileQueueSave("agent", request) === "reopened";
  mailbox = new MailboxStore(join(root, "profile"), join(root, "shared"), database);
  await runCauseEffect(mailbox.initialize());
  checks.reopenedAfterRestart = mailbox.reconcileQueueSave("agent", request) === "reopened";
  const controls = Reflect.construct(QueueControls, [
    {
      mailbox,
      hooks: { channelAssignment: () => null },
      drain: { scheduleDrain: () => {} },
      mailboxSync: { emitQueue: () => {}, queueSnapshot: () => mailbox.listQueue("agent") },
    },
  ]);
  await assert.rejects(runCauseEffect(controls.edit("agent", save)));
  checks.delayedSaveRejected = true;
  await runCauseEffect(mailbox.updateQueuedMessage("agent", deliveryId, "corrected", [], [file.id], "new"));
  checks.attachmentPreserved = mailbox
    .listQueue("agent")
    .deliveries.some((item) => item.id === deliveryId && item.text === "corrected" && item.attachments.length === 1);
  checks.applied =
    mailbox.reconcileQueueSave("agent", {
      ...request,
      editId: "new",
      replacementEditId: "later",
      text: "corrected",
    }) === "applied";
  checks.mismatchUnavailable =
    mailbox.reconcileQueueSave("agent", { ...request, editId: "new", replacementEditId: "later", text: "other" }) ===
    "unavailable";
  checks.missingUnavailable =
    mailbox.reconcileQueueSave("agent", { ...request, deliveryId: "missing" }) === "unavailable";
  const raceReceipt = await runCauseEffect(
    mailbox.enqueue({ sender: { kind: "user" }, recipientAgentIds: ["agent"], text: "race" }),
  );
  const raceId = raceReceipt.deliveries[0]?.id;
  assert.ok(raceId);
  const [raceFile] = await runCauseEffect(
    mailbox.prepareImportedAttachments([], [{ name: "race.txt", mimeType: "text/plain", bytes: Buffer.from("race") }]),
  );
  assert.ok(raceFile);
  mailbox.beginQueueEdit("agent", raceId, "race-old");
  mailbox.retainQueueEditAttachments("agent", raceId, "race-old", [raceFile.id]);
  const raceSave = {
    action: "save" as const,
    deliveryId: raceId,
    editId: "race-old",
    text: "/old",
    keepAttachmentIds: [],
    attachmentDraftIds: [raceFile.id],
  };
  const raceRequest = { ...raceSave, replacementEditId: "race-new" };
  const oldSave = runCauseEffect(controls.edit("agent", raceSave)).then(
    () => true,
    () => false,
  );
  let raceOutcome: string;
  try {
    raceOutcome = mailbox.reconcileQueueSave("agent", raceRequest);
  } catch {
    raceOutcome = "busy";
  }
  const oldApplied = await oldSave;
  const finalOutcome = mailbox.reconcileQueueSave("agent", raceRequest);
  checks.concurrentSaveFenced =
    raceOutcome === "reopened" ? !oldApplied && finalOutcome === "reopened" : finalOutcome === "applied";
  checks.lostAcknowledgement = raceOutcome === "busy" && !oldApplied && finalOutcome === "applied";
  const retainedReceipt = await runCauseEffect(
    mailbox.enqueue({ sender: { kind: "user" }, recipientAgentIds: ["agent"], text: "retention" }),
  );
  const retainedId = retainedReceipt.deliveries[0]?.id;
  assert.ok(retainedId);
  const [backup, sent] = await runCauseEffect(
    mailbox.prepareImportedAttachments(
      [],
      [
        { name: "backup.txt", mimeType: "text/plain", bytes: Buffer.from("backup bytes") },
        { name: "sent.txt", mimeType: "text/plain", bytes: Buffer.from("sent bytes") },
      ],
    ),
  );
  assert.ok(backup && sent);
  mailbox.beginQueueEdit("agent", retainedId, "retention-edit");
  mailbox.retainQueueEditAttachments("agent", retainedId, "retention-edit", [backup.id, sent.id]);
  await runCauseEffect(mailbox.updateQueuedMessage("agent", retainedId, "saved", [], [sent.id], "retention-edit"));
  const sentMessageAttachment = mailbox.listQueue("agent").deliveries.find((item) => item.id === retainedId)
    ?.attachments[0];
  assert.ok(sentMessageAttachment);
  mailbox = new MailboxStore(join(root, "profile"), join(root, "shared"), database);
  await runCauseEffect(mailbox.initialize());
  const restoredBackup = await runCauseEffect(mailbox.resolveAttachment(backup.id));
  const restoredSent = await runCauseEffect(mailbox.resolveAttachment(sentMessageAttachment.id));
  checks.unsentBackupSurvivesAppliedSaveAndRestart = Boolean(
    restoredBackup && (await readFile(restoredBackup.path, "utf8")) === "backup bytes",
  );
  checks.sentAttachmentSurvivesAsMessage = Boolean(
    restoredSent &&
      (await readFile(restoredSent.path, "utf8")) === "sent bytes" &&
      (await runCauseEffect(mailbox.resolveAttachment(sent.id))) === null,
  );
  controls.dispose();
  assert.ok(Object.values(checks).every(Boolean));
} finally {
  database.close();
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, "report.json"),
    `${JSON.stringify({ checks, passed: Object.values(checks).every(Boolean) }, null, 2)}\n`,
  );
  await rm(root, { recursive: true, force: true });
}
