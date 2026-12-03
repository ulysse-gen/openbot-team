import type { SlashCommandRegistry } from "@openbot/contracts/slash-commands";

export type ChatSlashCommandTarget = { serverId: string; agentId: string };

export interface ChatSlashCommandDeps {
  target: ChatSlashCommandTarget;
  canDeleteHistory: () => boolean;
  canNewChat: () => boolean;
  canCompact: () => boolean;
  autoConfirm: () => boolean;
  deleteHistory: () => Promise<void>;
  newChat: () => Promise<void>;
  confirmDeleteHistory: () => void;
  confirmNewChat: () => void;
  requestCompact: () => void;
  unavailable: () => void;
}

export function createChatSlashCommands(deps: ChatSlashCommandDeps): SlashCommandRegistry<ChatSlashCommandTarget> {
  const onTarget = (commandTarget: ChatSlashCommandTarget): boolean =>
    commandTarget.agentId === deps.target.agentId && commandTarget.serverId === deps.target.serverId;
  return [
    {
      name: "clear",
      run: ({ target }) => {
        if (!onTarget(target) || !deps.canDeleteHistory()) {
          deps.unavailable();
          return;
        }
        if (deps.autoConfirm()) {
          void deps.deleteHistory();
          return;
        }
        deps.confirmDeleteHistory();
      },
    },
    {
      name: "newchat",
      run: ({ target }) => {
        if (!onTarget(target) || !deps.canNewChat()) {
          deps.unavailable();
          return;
        }
        if (deps.autoConfirm()) {
          void deps.newChat();
          return;
        }
        deps.confirmNewChat();
      },
    },
    {
      name: "compact",
      run: ({ target }) => {
        if (!onTarget(target) || !deps.canCompact()) {
          deps.unavailable();
          return;
        }
        deps.requestCompact();
      },
    },
  ];
}
