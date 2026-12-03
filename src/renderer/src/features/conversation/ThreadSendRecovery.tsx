import { ComposerNotice } from "@openbot/ui/features/conversation/ComposerNotice";
import { useText } from "@openbot/ui/text";
import { For, Show } from "solid-js";
import type { createThreadComposerActions } from "./stores/thread-composer-actions";

export function ThreadSendRecovery(props: {
  composer: ReturnType<typeof createThreadComposerActions>;
  draftKey: string | undefined;
}) {
  const { t } = useText();
  return (
    <Show when={props.composer.pendingSend(props.draftKey)}>
      {(saved) => (
        <>
          <ComposerNotice title={t("composer.threadSend.title")} body={t("composer.error.threadSendUnknown")} />
          <details>
            <summary>{t("composer.threadSend.details")}</summary>
            <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>{saved().text}</pre>
            <ul>
              <For each={saved().attachments}>{(file) => <li>{file.name}</li>}</For>
            </ul>
          </details>
        </>
      )}
    </Show>
  );
}
