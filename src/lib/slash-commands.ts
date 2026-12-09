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
}

/** The commands the composer's "/" menu offers on runtime threads. */
export const COMPOSER_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [
  { command: '/goal', description: 'Work until a task is done', insertText: '/goal ' },
];

export function composerSlashQuery(value: string, caretPos: number): { query: string; end: number } | null {
  if (/^\/[a-z-]*$/i.test(value) && caretPos >= 1 && caretPos <= value.length) {
    return { query: value.slice(1).toLowerCase(), end: value.length };
  }
  return null;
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
