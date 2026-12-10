export const SUPPORTED_SLASH_COMMANDS = [
  '/compact',
  '/context',
  '/debug',
  '/goal',
  '/insights',
  '/security-review',
] as const;

export type SupportedSlashCommand = (typeof SUPPORTED_SLASH_COMMANDS)[number];

export interface ComposerSlashCommand {
  command: SupportedSlashCommand;
  /** One short line, shown beside the command in the composer menu. */
  description: string;
  /** What selecting it puts in the composer. */
  insertText: string;
  /** Shown after the command while nothing follows it (`/goal ` → "describe the task to finish"). */
  argumentHint?: string;
}

/** The commands the composer's "/" menu offers on runtime threads. */
export const COMPOSER_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [
  { command: '/goal', description: 'Work until a task is done', insertText: '/goal ', argumentHint: 'describe the task to finish' },
];

/** Match the whole leading token, but filter suggestions only up to the caret. */
export function composerSlashQuery(value: string, caretPos: number, commandsEnabled: boolean): { query: string; end: number } | null {
  const token = /^\/[a-z0-9-]*(?=\s|$)/i.exec(value)?.[0].toLowerCase();
  if (!token || caretPos < 1 || caretPos > token.length) return null;
  // Let Enter submit built-ins that this composer doesn't offer for completion.
  if (isSupportedSlashCommand(token) && !(commandsEnabled && COMPOSER_SLASH_COMMANDS.some(({ command }) => command === token))) {
    return null;
  }
  return { query: value.slice(1, caretPos).toLowerCase(), end: token.length };
}

/**
 * The composer command that still waits for its argument: the text is exactly
 * the command plus whitespace (`/goal `). Sending it would only get an error,
 * so the composer shows the command's hint and holds the send.
 */
export function composerCommandAwaitingArgument(value: string, commandsEnabled: boolean): ComposerSlashCommand | null {
  if (!commandsEnabled) return null;
  return COMPOSER_SLASH_COMMANDS.find(({ command, argumentHint }) =>
    argumentHint && value.startsWith(command) && /^\s+$/.test(value.slice(command.length))) ?? null;
}

export function matchComposerSlashCommands(query: string): ComposerSlashCommand[] {
  const prefix = '/' + query.toLowerCase();
  return COMPOSER_SLASH_COMMANDS.filter(({ command }) => command.startsWith(prefix));
}

const SUPPORTED_SLASH_COMMANDS_SET = new Set<string>(SUPPORTED_SLASH_COMMANDS);

export function isSupportedSlashCommand(value: string): value is SupportedSlashCommand {
  return SUPPORTED_SLASH_COMMANDS_SET.has(value);
}

export const MANUAL_COMPACT_COMMAND: SupportedSlashCommand = '/compact';

export function isManualCompactCommand(value: string): boolean {
  return value.trim() === MANUAL_COMPACT_COMMAND;
}
