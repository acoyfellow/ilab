import { Duration, Effect, Schema } from 'effect';
import { Command } from 'foldkit';
import { Message } from './message';
import { ChatList, CreatedChat, ModelList } from './protocol';
import { ScreenPatch } from '../../shared/screen';
import { sendPatch } from './screen-socket';
import { sendFrame } from './socket';

export const SendPatch = Command.define('SendPatch', {
  args: { client: Schema.String, patch: ScreenPatch },
  messages: [Message.CompletedEffect],
  execute: ({ client, patch }) =>
    Effect.sync(() => {
      sendPatch(client, patch);

      return Message.CompletedEffect();
    }),
});

export const WaitToRetryScreen = Command.define('WaitToRetryScreen', {
  args: { epoch: Schema.Number, ms: Schema.Number },
  messages: [Message.ScreenRetryElapsed],
  execute: ({ epoch, ms }) => Effect.sleep(Duration.millis(ms)).pipe(Effect.as(Message.ScreenRetryElapsed({ epoch }))),
});

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : 'unexpected error';

const getJson = <S extends Schema.Top>(path: string, schema: S, init?: RequestInit) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(path, init);

      if (!response.ok) throw new Error(`${path} answered ${response.status}`);

      return (await response.json()) as unknown;
    },
    catch: reasonOf,
  }).pipe(Effect.flatMap((body) => Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError(reasonOf))));

export const LoadChats = Command.define('LoadChats', {
  messages: [Message.LoadedChats, Message.FailedChats],
  execute:
    getJson('/api/chats', ChatList).pipe(
      Effect.map(({ chats }) => Message.LoadedChats({ chats })),
      Effect.catch((reason) => Effect.succeed(Message.FailedChats({ reason: String(reason) }))),
    ),
});

export const LoadModels = Command.define('LoadModels', {
  messages: [Message.LoadedModels, Message.FailedModels],
  execute:
    getJson('/api/models', ModelList).pipe(
      Effect.map(({ models }) => Message.LoadedModels({ models })),
      Effect.catch((reason) => Effect.succeed(Message.FailedModels({ reason: String(reason) }))),
    ),
});

export const CreateChat = Command.define('CreateChat', {
  messages: [Message.CreatedChat, Message.FailedCreate],
  execute:
    getJson('/api/chats', CreatedChat, { method: 'POST' }).pipe(
      Effect.map(({ name }) => Message.CreatedChat({ name })),
      Effect.catch((reason) => Effect.succeed(Message.FailedCreate({ reason: String(reason) }))),
    ),
});

export const DeleteChat = Command.define('DeleteChat', {
  args: { name: Schema.String },
  messages: [Message.DeletedChat, Message.FailedChats],
  execute: ({ name }) =>
    Effect.tryPromise({
      try: async () => {
        const reply = await fetch(`/api/chats/${encodeURIComponent(name)}`, { method: 'DELETE' });
        if (!reply.ok) throw new Error(((await reply.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${reply.status}`);
      },
      catch: reasonOf,
    }).pipe(
      Effect.map(() => Message.DeletedChat({ name })),
      Effect.catch((reason) => Effect.succeed(Message.FailedChats({ reason: String(reason) }))),
    ),
});

export const ConfirmDelete = Command.define('ConfirmDelete', {
  args: { name: Schema.String, title: Schema.String },
  messages: [Message.ConfirmedDelete, Message.CompletedEffect],
  execute: ({ name, title }) =>
    Effect.sync(() =>
      globalThis.confirm(`Delete “${title}”? This cannot be undone.`)
        ? Message.ConfirmedDelete({ name })
        : Message.CompletedEffect(),
    ),
});

export const SendInput = Command.define('SendInput', {
  args: { content: Schema.String },
  messages: [Message.SentFrame],
  execute: ({ content }) => Effect.sync(() => Message.SentFrame({ ok: sendFrame({ type: 'input', content }) })),
});

export const SendAbort = Command.define('SendAbort', {
  messages: [Message.SentFrame],
  execute: Effect.sync(() => Message.SentFrame({ ok: sendFrame({ type: 'abort' }) })),
});

export const SendModel = Command.define('SendModel', {
  args: { modelId: Schema.String },
  messages: [Message.SentFrame],
  execute: ({ modelId }) => Effect.sync(() => Message.SentFrame({ ok: sendFrame({ type: 'model', modelId }) })),
});

export const SendCompact = Command.define('SendCompact', {
  args: { instructions: Schema.String },
  messages: [Message.SentFrame],
  execute: ({ instructions }) => Effect.sync(() => Message.SentFrame({ ok: sendFrame({ type: 'compact', instructions }) })),
});

export const WaitToRetry = Command.define('WaitToRetry', {
  args: { epoch: Schema.Number, ms: Schema.Number },
  messages: [Message.RetryElapsed],
  execute: ({ epoch, ms }) => Effect.sleep(Duration.millis(ms)).pipe(Effect.as(Message.RetryElapsed({ epoch }))),
});

export const SaveDraft = Command.define('SaveDraft', {
  args: { chat: Schema.String, draft: Schema.String },
  messages: [Message.CompletedEffect],
  execute: ({ chat, draft }) =>
    Effect.sync(() => {
      const key = `lab.draft.${chat}`;

      if (draft === '') globalThis.localStorage.removeItem(key);
      else globalThis.localStorage.setItem(key, JSON.stringify({ draft, at: Date.now() }));

      return Message.CompletedEffect();
    }),
});

export const SaveSidebar = Command.define('SaveSidebar', {
  args: { width: Schema.Number, open: Schema.Boolean },
  messages: [Message.CompletedEffect],
  execute: ({ width, open }) =>
    Effect.sync(() => {
      globalThis.localStorage.setItem('lab.sidebar', JSON.stringify({ width, open }));

      return Message.CompletedEffect();
    }),
});

export const FocusComposer = Command.define('FocusComposer', {
  messages: [Message.CompletedEffect],
  execute:
    Effect.sync(() => {
      globalThis.requestAnimationFrame(() => document.getElementById('composer')?.focus());

      return Message.CompletedEffect();
    }),
});

export const ScrollToEnd = Command.define('ScrollToEnd', {
  messages: [Message.CompletedEffect],
  execute:
    Effect.sync(() => {
      globalThis.requestAnimationFrame(() => {
        const log = document.getElementById('log');

        if (log !== null) log.scrollTop = log.scrollHeight;
      });

      return Message.CompletedEffect();
    }),
});

export const ApplyTheme = Command.define('ApplyTheme', {
  args: { theme: Schema.Literals(['system', 'light', 'dark']) },
  messages: [Message.CompletedEffect],
  execute: ({ theme }) =>
    Effect.sync(() => {
      globalThis.document.documentElement.dataset.theme = theme;
      globalThis.localStorage.setItem('lab.theme', theme);

      return Message.CompletedEffect();
    }),
});

export const ApplyZoom = Command.define('ApplyZoom', {
  args: { zoom: Schema.Number },
  messages: [Message.CompletedEffect],
  execute: ({ zoom }) =>
    Effect.sync(() => {
      globalThis.document.documentElement.style.setProperty('--zoom', String(zoom));
      globalThis.localStorage.setItem('lab.zoom', String(zoom));

      return Message.CompletedEffect();
    }),
});

export const DismissLater = Command.define('DismissLater', {
  args: { id: Schema.Number },
  messages: [Message.DismissedNotice],
  execute: ({ id }) => Effect.sleep(Duration.millis(1400)).pipe(Effect.as(Message.DismissedNotice({ id }))),
});

export const SetUrl = Command.define('SetUrl', {
  args: { chat: Schema.String },
  messages: [Message.CompletedEffect],
  execute: ({ chat }) =>
    Effect.sync(() => {
      globalThis.history.replaceState(null, '', `/?chat=${encodeURIComponent(chat)}`);

      return Message.CompletedEffect();
    }),
});

export const loadDraft = (chat: string): string => {
  const raw = globalThis.localStorage.getItem(`lab.draft.${chat}`);

  if (raw === null) return '';

  const parsed = Effect.runSync(
    Effect.try(() => JSON.parse(raw) as { draft?: unknown; at?: unknown }).pipe(Effect.orElseSucceed((): { draft?: unknown; at?: unknown; width?: unknown; open?: unknown } => ({}))),
  );

  return typeof parsed.draft === 'string' && typeof parsed.at === 'number' && Date.now() - parsed.at < 3_600_000
    ? parsed.draft
    : '';
};

export const loadSidebar = (): { width: number; open: boolean } => {
  const raw = globalThis.localStorage.getItem('lab.sidebar');
  const parsed = Effect.runSync(
    Effect.try(() => JSON.parse(raw ?? '{}') as { width?: unknown; open?: unknown }).pipe(Effect.orElseSucceed((): { draft?: unknown; at?: unknown; width?: unknown; open?: unknown } => ({}))),
  );

  return {
    width: typeof parsed.width === 'number' ? parsed.width : 300,
    open: typeof parsed.open === 'boolean' ? parsed.open : true,
  };
};
