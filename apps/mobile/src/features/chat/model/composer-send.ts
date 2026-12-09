export function createComposerSendGate() {
  let submitted = false;
  let closing = false;
  return {
    focus() {
      submitted = false;
      closing = false;
    },
    edit() {
      submitted = false;
    },
    allowRetry() {
      submitted = false;
    },
    reject() {
      submitted = false;
      closing = false;
    },
    submit(fieldFocused: boolean): boolean {
      if (submitted) return false;
      submitted = true;
      closing = fieldFocused;
      return true;
    },
    ignoresFieldText(): boolean {
      return closing;
    },
    endEditing(): boolean {
      const sentDraft = closing;
      closing = false;
      return sentDraft;
    },
  };
}

export function submitComposerDraft(
  gate: ReturnType<typeof createComposerSendGate>,
  fieldFocused: boolean,
  send: () => boolean,
  afterAccepted: () => void,
): boolean {
  if (!gate.submit(fieldFocused)) return false;
  let accepted: boolean;
  try {
    accepted = send() !== false;
  } catch (error) {
    gate.reject();
    throw error;
  }
  if (!accepted) {
    gate.reject();
    return false;
  }
  afterAccepted();
  return true;
}
