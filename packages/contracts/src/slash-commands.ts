export interface SlashCommandContext<TTarget> {
  target: TTarget;
}

export interface SlashCommand<TTarget> {
  name: string;
  run: (context: SlashCommandContext<TTarget>) => void | Promise<void>;
}

export type SlashCommandRegistry<TTarget> = readonly SlashCommand<TTarget>[];

const SLASH_COMMAND_PATTERN = /^\/([a-z0-9_-]+)$/u;

export function slashCommandName(text: string): string | null {
  const match = SLASH_COMMAND_PATTERN.exec(text.trim());
  return match ? (match[1] ?? null) : null;
}

export function matchSlashCommand<TTarget>(
  registry: SlashCommandRegistry<TTarget>,
  text: string,
): SlashCommand<TTarget> | null {
  const name = slashCommandName(text);
  if (!name) return null;
  return registry.find((command) => command.name === name) ?? null;
}
