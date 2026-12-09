export type TaskSendPreflight =
  | { accepted: true }
  | { accepted: false; reason: "empty" | "unavailable" | "busy" | "attachment-limit" };

export function taskSendPreflight(input: {
  text: string;
  fileCount: number;
  canSend: boolean;
  sending: boolean;
  isDraft: boolean;
  attachmentLimit: number;
}): TaskSendPreflight {
  if (!input.text.trim() && input.fileCount === 0) return { accepted: false, reason: "empty" };
  if (!input.canSend) return { accepted: false, reason: "unavailable" };
  if (input.sending && (input.isDraft || input.fileCount > 0)) return { accepted: false, reason: "busy" };
  if (input.fileCount > input.attachmentLimit) return { accepted: false, reason: "attachment-limit" };
  return { accepted: true };
}
