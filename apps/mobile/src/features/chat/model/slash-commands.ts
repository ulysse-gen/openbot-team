import type { SlashCommandRegistry } from "@openbot/contracts/slash-commands";

export type ChatSlashCommandTarget = { serverId: string; agentId: string };

export const slashCommands: SlashCommandRegistry<ChatSlashCommandTarget> = [];
