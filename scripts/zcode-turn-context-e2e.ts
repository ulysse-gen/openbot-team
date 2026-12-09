import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { COMPACTION_LANGUAGE_REMINDER, NATURAL_TURN_REMINDER } from "../src/backend/agent/openbot-personality";
import { TurnContext } from "../src/backend/agent/turn-context";

const output = resolve(import.meta.dirname, "../.openbot-build/zcode-turn-context-e2e");
const threadId = "zcode-thread";
const agentContext = "The agent context that must survive a failed send.";
const context = new TurnContext();
const checks: Record<string, boolean> = {};

try {
  context.set(threadId, { agentContext, turnStyleReminder: true }, false);
  const firstPrompt = context.take(threadId);
  checks.initialAgentContext = firstPrompt.some((block) => block.includes(agentContext));
  checks.initialStyleReminder = firstPrompt.includes(NATURAL_TURN_REMINDER);

  context.noteCompaction(threadId);
  const beforeSend = context.snapshot(threadId);
  checks.snapshotKeepsCompacted = beforeSend.compacted;
  checks.snapshotKeepsUnreminded = !beforeSend.reminded;
  checks.snapshotKeepsAgentContext = beforeSend.agentContext?.current === agentContext;

  const sent = context.take(threadId);
  checks.nextPromptHasCompactionReminder = sent.includes(COMPACTION_LANGUAGE_REMINDER);
  checks.nextPromptRefreshesAgentContext = sent.some((block) => block.includes(agentContext));

  const afterSend = context.snapshot(threadId);
  checks.sentSnapshotHasReminded = afterSend.reminded && !afterSend.compacted;
  context.restore(threadId, afterSend);
  const afterRestoreOfDelivered = context.take(threadId);
  checks.remindedIsNotRepeated = !afterRestoreOfDelivered.includes(COMPACTION_LANGUAGE_REMINDER);

  context.restore(threadId, beforeSend);
  const retry = context.take(threadId);
  checks.failedSendRetryHasCompactionReminder = retry.includes(COMPACTION_LANGUAGE_REMINDER);
  checks.failedSendRetryRefreshesAgentContext = retry.some((block) => block.includes(agentContext));

  const afterRetry = context.snapshot(threadId);
  checks.retryConsumesCompaction = !afterRetry.compacted && afterRetry.reminded;
  const nextPrompt = context.take(threadId);
  checks.retryReminderIsNotRepeated = !nextPrompt.includes(COMPACTION_LANGUAGE_REMINDER);

  assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
} finally {
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, "report.json"),
    `${JSON.stringify({ passed: Object.values(checks).every(Boolean), checks }, null, 2)}\n`,
  );
}
