import type { DraftAttachment } from "@openbot/contracts/ipc";
import { Button } from "@openbot/ui";
import { ComposerNotice } from "@openbot/ui/features/conversation/ComposerNotice";
import { useText } from "@openbot/ui/text";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { type ThreadEditRecovery as Recovery, readThreadEditRecoveries } from "./composer-draft";

export function ThreadEditRecovery(props: { draftKey: string | undefined; onOpen: (file: DraftAttachment) => void }) {
  const { t } = useText();
  const [items, setItems] = createSignal<Recovery[]>([]);
  const refresh = () => {
    setItems(props.draftKey ? readThreadEditRecoveries(props.draftKey) : []);
  };
  createEffect(
    () => props.draftKey,
    () => {
      refresh();
    },
  );
  window.addEventListener("storage", refresh);
  window.addEventListener("openbot:thread-edit-recovery", refresh);
  onCleanup(() => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener("openbot:thread-edit-recovery", refresh);
  });
  return (
    <For each={items()}>
      {(item) => (
        <>
          <ComposerNotice title={t("composer.threadRecovery.title")} body={t("composer.threadRecovery.body")} />
          <details>
            <summary>{t("composer.threadRecovery.details")}</summary>
            <For
              each={[
                { draft: item.backup, title: t("composer.threadRecovery.unsent") },
                { draft: item.edited, title: t("composer.threadRecovery.saved") },
              ]}
            >
              {(section) => (
                <Show when={section.draft.text || section.draft.attachments.length}>
                  <section>
                    <h4>{section.title}</h4>
                    <Show when={section.draft.text}>
                      <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>{section.draft.text}</pre>
                    </Show>
                    <ul>
                      <For each={section.draft.attachments}>
                        {(file) => (
                          <li>
                            <Button variant="ghost" size="sm" type="button" onClick={() => props.onOpen(file)}>
                              {file.name}
                            </Button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                </Show>
              )}
            </For>
          </details>
        </>
      )}
    </For>
  );
}
