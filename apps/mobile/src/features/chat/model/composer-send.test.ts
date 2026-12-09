import { describe, expect, it } from "vitest";
import { taskSendPreflight } from "../../servers/model/task-send-preflight";
import { createComposerSendGate, submitComposerDraft } from "./composer-send";

describe("submitComposerDraft", () => {
  it.each(["direct send retry", "finished dictation retry"])(
    "keeps dictated /clear provenance through a rejected %s",
    (path) => {
      const gate = createComposerSendGate();
      let dictatedOrigin = true;
      const attempts: { text: string; dictated: boolean }[] = [];
      const send = (accepted: boolean) =>
        submitComposerDraft(
          gate,
          true,
          () => {
            attempts.push({ text: "/clear", dictated: dictatedOrigin });
            return accepted;
          },
          () => {
            dictatedOrigin = false;
          },
        );

      expect(send(false), path).toBe(false);
      expect(dictatedOrigin, path).toBe(true);
      expect(gate.ignoresFieldText(), path).toBe(false);

      expect(send(true), path).toBe(true);
      expect(dictatedOrigin, path).toBe(false);
      expect(attempts, path).toEqual([
        { text: "/clear", dictated: true },
        { text: "/clear", dictated: true },
      ]);
    },
  );

  it("keeps a rejected task send retryable until its preflight accepts", () => {
    const gate = createComposerSendGate();
    let canSend = false;
    let dictatedOrigin = true;
    const attempts: boolean[] = [];
    const submit = () =>
      submitComposerDraft(
        gate,
        true,
        () => {
          const preflight = taskSendPreflight({
            text: "/clear",
            fileCount: 0,
            canSend,
            sending: false,
            isDraft: false,
            attachmentLimit: 5,
          });
          attempts.push(preflight.accepted);
          return preflight.accepted;
        },
        () => {
          dictatedOrigin = false;
        },
      );

    expect(submit()).toBe(false);
    expect(dictatedOrigin).toBe(true);
    expect(gate.ignoresFieldText()).toBe(false);

    canSend = true;
    expect(submit()).toBe(true);
    expect(dictatedOrigin).toBe(false);
    expect(attempts).toEqual([false, true]);
  });

  it("keeps dictated provenance through a rejected text-field submit and retry", () => {
    const gate = createComposerSendGate();
    let dictatedOrigin = true;
    let accepted = false;
    const attempts: boolean[] = [];
    const submitEditing = () =>
      submitComposerDraft(
        gate,
        true,
        () => {
          attempts.push(dictatedOrigin);
          return accepted;
        },
        () => {
          dictatedOrigin = false;
        },
      );

    expect(submitEditing()).toBe(false);
    expect(dictatedOrigin).toBe(true);
    expect(gate.ignoresFieldText()).toBe(false);

    accepted = true;
    expect(submitEditing()).toBe(true);
    expect(dictatedOrigin).toBe(false);
    expect(attempts).toEqual([true, true]);
  });
});
