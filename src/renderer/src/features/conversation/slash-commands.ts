import type { SlashCommandRegistry } from "@openbot/contracts/slash-commands";
import { toast } from "@openbot/ui";
import { currentText } from "@openbot/ui/text";
import type { ConversationTarget } from "./conversation-types";

export type SlashDialogKind = "newChat" | "deleteHistory";

export interface SlashDialogRequest {
  kind: SlashDialogKind;
  target: ConversationTarget;
}

export interface AgentChatSlashCommandDeps {
  activeTarget: () => ConversationTarget | undefined;
  deleteHistory: () => (() => Promise<void>) | undefined;
  startNewChat: () => (() => Promise<void>) | undefined;
  compact: () => (() => Promise<void>) | undefined;
  working: () => boolean;
  compacting: () => boolean;
  compactEligible: () => boolean;
  autoConfirm: () => boolean;
  requestDialog: (kind: SlashDialogKind, target: ConversationTarget) => void;
}

function sameTarget(left: ConversationTarget | undefined, right: ConversationTarget | undefined): boolean {
  return (
    left !== undefined && right !== undefined && left.agentId === right.agentId && left.serverId === right.serverId
  );
}

export function createAgentChatSlashCommands(
  deps: AgentChatSlashCommandDeps,
): SlashCommandRegistry<ConversationTarget> {
  const { t, errorMessage } = currentText();
  let compactInFlight = false;
  let deleteInFlight = false;
  let newChatInFlight = false;
  const unavailable = (): void => {
    toast.info(t("composer.slash.unavailable"));
  };
  const runDirect = (
    action: () => Promise<void>,
    inFlight: () => boolean,
    setInFlight: (value: boolean) => void,
    failureMessage: string,
  ): void => {
    if (inFlight()) {
      unavailable();
      return;
    }
    setInFlight(true);
    void action()
      .catch((error: unknown) => {
        toast.error(errorMessage(error, failureMessage));
      })
      .finally(() => {
        setInFlight(false);
      });
  };
  const offTarget = (target: ConversationTarget): boolean => !sameTarget(deps.activeTarget(), target);
  return [
    {
      name: "clear",
      run: ({ target }) => {
        if (offTarget(target)) {
          unavailable();
          return;
        }
        const action = deps.deleteHistory();
        if (!action || deps.working()) {
          unavailable();
          return;
        }
        if (deps.autoConfirm()) {
          runDirect(
            action,
            () => deleteInFlight,
            (value) => {
              deleteInFlight = value;
            },
            t("agentSettings.deleteHistory.failed"),
          );
          return;
        }
        deps.requestDialog("deleteHistory", target);
      },
    },
    {
      name: "newchat",
      run: ({ target }) => {
        if (offTarget(target)) {
          unavailable();
          return;
        }
        const action = deps.startNewChat();
        if (!action) {
          unavailable();
          return;
        }
        if (deps.working()) {
          toast.info(t("agentSettings.newChat.busy"), { id: "agent-new-chat-busy" });
          return;
        }
        if (deps.compacting()) {
          unavailable();
          return;
        }
        if (deps.autoConfirm()) {
          runDirect(
            action,
            () => newChatInFlight,
            (value) => {
              newChatInFlight = value;
            },
            t("agentSettings.newChat.failed"),
          );
          return;
        }
        deps.requestDialog("newChat", target);
      },
    },
    {
      name: "compact",
      run: ({ target }) => {
        if (offTarget(target)) {
          unavailable();
          return;
        }
        const action = deps.compact();
        if (!action || deps.compacting() || !deps.compactEligible() || compactInFlight) {
          unavailable();
          return;
        }
        compactInFlight = true;
        void action()
          .catch((error: unknown) => {
            toast.error(errorMessage(error, t("composer.context.compactFailed")));
          })
          .finally(() => {
            compactInFlight = false;
          });
      },
    },
  ];
}
