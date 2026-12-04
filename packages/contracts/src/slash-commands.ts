export interface SlashCommandContext<TTarget> {
  target: TTarget;
}

export interface SlashCommand<TTarget> {
  name: string;
  run: (context: SlashCommandContext<TTarget>) => boolean | void | Promise<boolean | void>;
}

export type SlashCommandRegistry<TTarget> = readonly SlashCommand<TTarget>[];

const SLASH_COMMAND_PATTERN = /^\/([a-z0-9_-]+)$/u;
const SLASH_QUERY_PATTERN = /^\/([a-z0-9_-]*)$/u;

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

export function isSlashInput(text: string): boolean {
  return text.trimStart().startsWith("/");
}

export function slashCommandQuery(text: string): string | null {
  const match = SLASH_QUERY_PATTERN.exec(text.trim());
  return match ? (match[1] ?? "") : null;
}

export interface SlashSuggestions<TCommand> {
  commands: readonly TCommand[];
  selected: number;
}

export function suggestSlashCommands<TCommand extends { name: string }>(
  registry: readonly TCommand[],
  text: string,
): SlashSuggestions<TCommand> | null {
  const query = slashCommandQuery(text);
  if (query === null) return null;
  if (!query) return { commands: registry, selected: -1 };
  const commands = registry
    .filter((command) => command.name.startsWith(query))
    .sort((left, right) => left.name.length - right.name.length);
  return { commands, selected: commands.length ? 0 : -1 };
}

export function moveSlashSelection(selected: number, delta: 1 | -1, count: number): number {
  if (count === 0) return -1;
  if (selected < 0) return delta === 1 ? 0 : count - 1;
  return (selected + delta + count) % count;
}

export type SlashRefusal = "unsupported" | "spoken" | "choose" | "unknown" | "content";

export type SlashSubmission<TTarget> =
  | { kind: "refused"; reason: SlashRefusal }
  | { kind: "command"; command: SlashCommand<TTarget> };

export function resolveSlashSubmission<TTarget>(
  registry: SlashCommandRegistry<TTarget>,
  text: string,
  context: { supported: boolean; spoken: boolean; hasContent: boolean },
): SlashSubmission<TTarget> {
  if (!context.supported || registry.length === 0) return { kind: "refused", reason: "unsupported" };
  if (context.spoken) return { kind: "refused", reason: "spoken" };
  if (slashCommandQuery(text) === "") return { kind: "refused", reason: "choose" };
  const command = matchSlashCommand(registry, text);
  if (!command) return { kind: "refused", reason: "unknown" };
  if (context.hasContent) return { kind: "refused", reason: "content" };
  return { kind: "command", command };
}
