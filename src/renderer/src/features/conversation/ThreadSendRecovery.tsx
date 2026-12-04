import type { DraftAttachment } from "@openbot/contracts/ipc";
import { Button, ConfirmDialog } from "@openbot/ui";
import { ComposerNotice } from "@openbot/ui/features/conversation/ComposerNotice";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { createThreadComposerActions } from "./stores/thread-composer-actions";

export function ThreadSendRecovery(props: {
  composer: ReturnType<typeof createThreadComposerActions>;
  draftKey: string | undefined;
  onOpen: (file: DraftAttachment) => void;
}) {
  const { t } = useText();
  const [active, setActive] = createSignal(true);
  const [choice, setChoice] = createSignal<{ key: string; identity: string } | null>(null);
  const pending = () => props.composer.pendingSend(props.draftKey);
  const identity = createMemo(() => props.composer.pendingIdentity(props.draftKey));
  createEffect(
    () => {
      const key = props.draftKey;
      const target = identity();
      let cancelled = false;
      onCleanup(() => {
        cancelled = true;
      });
      return { key, target, cancelled: () => cancelled };
    },
    ({ key, target, cancelled }) => {
      setActive(true);
      if (!navigator.locks) setActive(false);
      if (key && target && navigator.locks) {
        void navigator.locks.request(`openbot:thread-send:${key}`, { ifAvailable: true }, (lock) => {
          if (cancelled()) return;
          if (lock) setActive(false);
          else
            void navigator.locks.request(`openbot:thread-send:${key}`, () => {
              if (!cancelled()) setActive(false);
            });
        });
      }
    },
  );
  return (
    <>
      <Show when={!active() ? pending() : undefined}>
        {(saved) => (
          <>
            <ComposerNotice
              title={t("composer.threadSend.title")}
              body={t("composer.error.threadSendUnknown")}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => {
                    const key = props.draftKey;
                    const identity = props.composer.pendingIdentity(key);
                    if (key && identity) setChoice({ key, identity });
                  }}
                >
                  {t("composer.threadSend.resolve")}
                </Button>
              }
            />
            <details>
              <summary>{t("composer.threadSend.details")}</summary>
              <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>{saved().text}</pre>
              <ul>
                <For each={saved().attachments}>
                  {(file) => (
                    <li>
                      <Button variant="ghost" size="sm" type="button" onClick={() => props.onOpen(file)}>
                        {file.name}
                      </Button>
                    </li>
                  )}
                </For>
              </ul>
            </details>
          </>
        )}
      </Show>
      <For each={props.composer.archivedPendingSends(props.draftKey)}>
        {(saved) => (
          <details>
            <summary>{t("composer.threadSend.archived")}</summary>
            <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>{saved.text}</pre>
            <ul>
              <For each={saved.attachments}>
                {(file) => (
                  <li>
                    <Button variant="ghost" size="sm" type="button" onClick={() => props.onOpen(file)}>
                      {file.name}
                    </Button>
                  </li>
                )}
              </For>
            </ul>
          </details>
        )}
      </For>
      <ConfirmDialog
        open={choice() !== null}
        title={t("composer.threadSend.resolve")}
        description={t("composer.threadSend.confirmResolve")}
        confirmLabel={t("composer.threadSend.resolve")}
        initialFocus="cancel"
        onCancel={() => setChoice(null)}
        onConfirm={() => {
          const selected = choice();
          setChoice(null);
          if (selected && props.draftKey === selected.key)
            void props.composer.resolvePendingSend(selected.key, selected.identity);
        }}
      />
    </>
  );
}
