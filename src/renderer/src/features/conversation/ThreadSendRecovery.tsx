import { Button, ConfirmDialog } from "@openbot/ui";
import { ComposerNotice } from "@openbot/ui/features/conversation/ComposerNotice";
import { useText } from "@openbot/ui/text";
import { createSignal, For, Show } from "solid-js";
import type { createThreadComposerActions } from "./stores/thread-composer-actions";

export function ThreadSendRecovery(props: {
  composer: ReturnType<typeof createThreadComposerActions>;
  draftKey: string | undefined;
}) {
  const { t } = useText();
  const [choice, setChoice] = createSignal<"restore" | "sent" | null>(null);
  const pending = () => props.composer.pendingSend(props.draftKey);
  return (
    <Show when={pending()}>
      {(saved) => (
        <>
          <ComposerNotice
            title={t("composer.threadSend.title")}
            body={t("composer.error.threadSendUnknown")}
            action={
              <>
                <Button variant="ghost" size="sm" type="button" onClick={() => setChoice("restore")}>
                  {t("composer.threadSend.restore")}
                </Button>
                <Button variant="ghost" size="sm" type="button" onClick={() => setChoice("sent")}>
                  {t("composer.threadSend.sent")}
                </Button>
              </>
            }
          />
          <details>
            <summary>{t("composer.threadSend.details")}</summary>
            <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>{saved().text}</pre>
            <ul>
              <For each={saved().attachments}>{(file) => <li>{file.name}</li>}</For>
            </ul>
          </details>
          <ConfirmDialog
            open={choice() !== null}
            title={t("composer.threadSend.title")}
            description={t(
              choice() === "restore" ? "composer.threadSend.confirmRestore" : "composer.threadSend.confirmSent",
            )}
            confirmLabel={t(choice() === "restore" ? "composer.threadSend.restore" : "composer.threadSend.sent")}
            initialFocus="cancel"
            onCancel={() => setChoice(null)}
            onConfirm={() => {
              if (props.composer.resolvePendingSend(props.draftKey, choice() === "restore")) setChoice(null);
            }}
          />
        </>
      )}
    </Show>
  );
}
