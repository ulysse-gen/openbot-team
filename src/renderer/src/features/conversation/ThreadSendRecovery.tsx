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
  const [choice, setChoice] = createSignal<{ action: "restore" | "sent"; key: string; identity: string } | null>(null);
  const choose = (action: "restore" | "sent") => {
    const key = props.draftKey;
    const identity = props.composer.pendingIdentity(key);
    if (key && identity && !props.composer.activeSend(key)) setChoice({ action, key, identity });
  };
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
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  disabled={props.composer.activeSend(props.draftKey)}
                  onClick={() => choose("restore")}
                >
                  {t("composer.threadSend.restore")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  disabled={props.composer.activeSend(props.draftKey)}
                  onClick={() => choose("sent")}
                >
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
              choice()?.action === "restore" ? "composer.threadSend.confirmRestore" : "composer.threadSend.confirmSent",
            )}
            confirmLabel={t(
              choice()?.action === "restore" ? "composer.threadSend.restore" : "composer.threadSend.sent",
            )}
            initialFocus="cancel"
            onCancel={() => setChoice(null)}
            onConfirm={() => {
              const selected = choice();
              if (!selected || props.draftKey !== selected.key) {
                setChoice(null);
                return;
              }
              if (props.composer.resolvePendingSend(selected.key, selected.action === "restore", selected.identity))
                setChoice(null);
            }}
          />
        </>
      )}
    </Show>
  );
}
