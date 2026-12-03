import type { SlashCommandRegistry, SlashRefusal } from "@openbot/contracts/slash-commands";
import type { AppTextKey } from "@openbot/i18n";
import { toast } from "@openbot/ui";
import { currentText } from "@openbot/ui/text";
import type { ConversationTarget } from "./conversation-types";

export type SlashDialogKind = "newChat" | "deleteHistory";

const COMMAND_DESCRIPTIONS: Readonly<Record<string, AppTextKey>> = {
  clear: "composer.slash.command.clear",
  newchat: "composer.slash.command.newchat",
  compact: "composer.slash.command.compact",
};

export const SLASH_REFUSAL_TEXT = {
  unsupported: "composer.slash.unsupported",
  spoken: "composer.slash.spoken",
  choose: "composer.slash.choose",
  unknown: "composer.slash.unknown",
  content: "composer.slash.blockedContent",
} as const satisfies Record<SlashRefusal, AppTextKey>;

export function slashCommandDescription(name: string): AppTextKey | undefined {
  return COMMAND_DESCRIPTIONS[name];
}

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
  const unavailable = (): false => {
    toast.info(t("composer.slash.unavailable"));
    return false;
  };
  const runDirect = (
    action: () => Promise<void>,
    inFlight: () => boolean,
    setInFlight: (value: boolean) => void,
    failureMessage: string,
  ): boolean => {
    if (inFlight()) return unavailable();
    setInFlight(true);
    void action()
      .catch((error: unknown) => {
        toast.error(errorMessage(error, failureMessage));
      })
      .finally(() => {
        setInFlight(false);
      });
    return true;
  };
  const offTarget = (target: ConversationTarget): boolean => !sameTarget(deps.activeTarget(), target);
  return [
    {
      name: "clear",
      run: ({ target }) => {
        if (offTarget(target)) return unavailable();
        const action = deps.deleteHistory();
        if (!action || deps.working()) return unavailable();
        if (deps.autoConfirm()) {
          return runDirect(
            action,
            () => deleteInFlight,
            (value) => {
              deleteInFlight = value;
            },
            t("agentSettings.deleteHistory.failed"),
          );
        }
        deps.requestDialog("deleteHistory", target);
        return true;
      },
    },
    {
      name: "newchat",
      run: ({ target }) => {
        if (offTarget(target)) return unavailable();
        const action = deps.startNewChat();
        if (!action) return unavailable();
        if (deps.working()) {
          toast.info(t("agentSettings.newChat.busy"), { id: "agent-new-chat-busy" });
          return false;
        }
        if (deps.compacting()) return unavailable();
        if (deps.autoConfirm()) {
          return runDirect(
            action,
            () => newChatInFlight,
            (value) => {
              newChatInFlight = value;
            },
            t("agentSettings.newChat.failed"),
          );
        }
        deps.requestDialog("newChat", target);
        return true;
      },
    },
    {
      name: "compact",
      run: ({ target }) => {
        if (offTarget(target)) return unavailable();
        const action = deps.compact();
        if (!action || deps.compacting() || !deps.compactEligible() || compactInFlight) return unavailable();
        compactInFlight = true;
        void action()
          .catch((error: unknown) => {
            toast.error(errorMessage(error, t("composer.context.compactFailed")));
          })
          .finally(() => {
            compactInFlight = false;
          });
        return true;
      },
    },
  ];
}
