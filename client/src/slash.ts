export type SlashCommand = {
  readonly trigger: string;
  readonly args: string;
  readonly description: string;
};

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { trigger: 'compact', args: '[focus]', description: 'Summarize older turns to free context' },
];

export type ParsedSlash = { readonly trigger: string; readonly rest: string };

export const parseSlash = (draft: string): ParsedSlash | null => {
  const match = /^\/([a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(draft.trim());

  return match === null ? null : { trigger: (match[1] ?? '').toLowerCase(), rest: (match[2] ?? '').trim() };
};

export const slashQuery = (draft: string): string | null => {
  const match = /^\/([a-z0-9-]*)$/i.exec(draft);

  return match === null ? null : (match[1] ?? '').toLowerCase();
};

export const slashMatches = (draft: string): readonly SlashCommand[] => {
  const query = slashQuery(draft);

  return query === null ? [] : SLASH_COMMANDS.filter((command) => command.trigger.startsWith(query));
};

export const findSlash = (trigger: string): SlashCommand | undefined => SLASH_COMMANDS.find((command) => command.trigger === trigger);

export const completeSlash = (command: SlashCommand): string => `/${command.trigger} `;

export const wrapIndex = (index: number, count: number): number => (count === 0 ? 0 : (index + count) % count);
