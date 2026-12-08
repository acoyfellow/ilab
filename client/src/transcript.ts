import type { AgentEvent, ContentBlock, Entry, ModelGroup, PiMessage } from './protocol';

export type Item =
  | { readonly _tag: 'User'; readonly key: string; readonly text: string }
  | {
      readonly _tag: 'Assistant';
      readonly key: string;
      readonly text: string;
      readonly group: ModelGroup;
      readonly modelId: string;
    }
  | {
      readonly _tag: 'Tool';
      readonly key: string;
      readonly name: string;
      readonly summary: string;
      readonly output: string;
      readonly state: 'running' | 'done' | 'failed';
      readonly group: ModelGroup;
    }
  | { readonly _tag: 'Failure'; readonly key: string; readonly text: string }
  | { readonly _tag: 'Compaction'; readonly key: string; readonly summary: string; readonly tokensBefore: number };

const messagesOf = (entry: Entry): readonly PiMessage[] =>
  entry.model === undefined ? [] : Array.isArray(entry.model) ? entry.model : [entry.model as PiMessage];

const textOf = (content: PiMessage['content']): string =>
  typeof content === 'string'
    ? content
    : (content ?? [])
        .flatMap((block: ContentBlock) => ('text' in block && block.type === 'text' ? [block.text] : []))
        .join('');

const groupOf = (message: PiMessage): ModelGroup =>
  message.provider === 'local' || message.provider === 'local-llm' || message.provider === 'imac-local' || message.provider === 'imac' ? 'local' : message.provider?.startsWith('gateway') ? 'gateway' : 'remote';

const summaryOf = (args: unknown): string => {
  if (typeof args !== 'object' || args === null) return '';
  const record = args as Record<string, unknown>;
  const value = record.command ?? record.path ?? record.url;

  return typeof value === 'string' ? value : JSON.stringify(args).slice(0, 80);
};

const order = (left: Entry, right: Entry): number => {
  const a = Number(left.id);
  const b = Number(right.id);

  return Number.isFinite(a) && Number.isFinite(b) ? a - b : String(left.id).localeCompare(String(right.id));
};

const itemMemo = new WeakMap<readonly Entry[], readonly Item[]>();
const stableItems = new Map<string, Item>();

const sameItem = (left: Item, right: Item): boolean => {
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);

  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};

export const itemsOf = (entries: readonly Entry[]): readonly Item[] => {
  const known = itemMemo.get(entries);

  if (known !== undefined) return known;

  const built = buildItems(entries).map((item) => {
    const previous = stableItems.get(item.key);

    return previous !== undefined && sameItem(previous, item) ? previous : item;
  });

  stableItems.clear();
  for (const item of built) stableItems.set(item.key, item);
  itemMemo.set(entries, built);

  return built;
};

const buildItems = (entries: readonly Entry[]): readonly Item[] => {
  const sorted = [...entries].sort(order);
  const results = new Map<string, PiMessage>();

  for (const entry of sorted)
    for (const message of messagesOf(entry))
      if (message.role === 'toolResult' && message.toolCallId !== undefined) results.set(message.toolCallId, message);

  return sorted.flatMap((entry) =>
    messagesOf(entry).flatMap((message, index): readonly Item[] => {
      const key = `${entry.id}:${index}`;

      if (message.role === 'user') return [{ _tag: 'User', key, text: textOf(message.content) }];
      if (message.role === 'compaction')
        return [{ _tag: 'Compaction', key, summary: textOf(message.content), tokensBefore: message.tokensBefore ?? 0 }];
      if (message.role !== 'assistant') return [];
      if (message.stopReason === 'error')
        return [{ _tag: 'Failure', key, text: message.errorMessage ?? 'The model returned an error.' }];
      if (message.stopReason === 'aborted') return [];

      const group = groupOf(message);
      const blocks = Array.isArray(message.content) ? message.content : [];

      return blocks.flatMap((block, blockIndex): readonly Item[] => {
        const blockKey = `${key}:${blockIndex}`;

        if (block.type === 'text' && 'text' in block && block.text.trim() !== '')
          return [{ _tag: 'Assistant', key: blockKey, text: block.text, group, modelId: message.model ?? '' }];
        if (block.type === 'toolCall' && 'id' in block) {
          const result = results.get(block.id);

          return [
            {
              _tag: 'Tool',
              key: blockKey,
              name: block.name,
              summary: summaryOf(block.arguments),
              output: result === undefined ? '' : textOf(result.content),
              state: result === undefined ? 'running' : result.isError === true ? 'failed' : 'done',
              group,
            },
          ];
        }

        return [];
      });
    }),
  );
};

export const mergeEntries = (known: readonly Entry[], incoming: readonly Entry[]): readonly Entry[] => {
  const byId = new Map(known.map((entry) => [String(entry.id), entry]));

  for (const entry of incoming) byId.set(String(entry.id), entry);

  return [...byId.values()].sort(order);
};

export const appendDeltas = (stream: string, events: readonly AgentEvent[]): string =>
  events.reduce(
    (text, event) =>
      event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta'
        ? text + (event.assistantMessageEvent.delta ?? '')
        : text,
    stream,
  );

export const turnStarted = (events: readonly AgentEvent[]): boolean =>
  events.some((event) => event.type === 'agent_start' || event.type === 'turn_start');

export const compactingAfter = (events: readonly AgentEvent[], before: boolean): boolean => {
  const last = events.findLast((event) => event.type === 'compaction_start' || event.type === 'compaction_end');
  if (last !== undefined) return last.type === 'compaction_start';
  return turnEnded(events) ? false : before;
};

export const turnEnded = (events: readonly AgentEvent[]): boolean =>
  events.some((event) => event.type === 'agent_end' || event.type === 'agent_settled');
