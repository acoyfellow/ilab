import type { Command } from 'foldkit';
import { modifyFields } from 'foldkit/struct';
import {
  ApplyTheme,
  ApplyZoom,
  DismissLater,
  ConfirmDelete,
  CreateChat,
  DeleteChat,
  FocusComposer,
  LoadChats,
  SaveDraft,
  SaveSidebar,
  ScrollToEnd,
  SendAbort,
  SendCompact,
  SendInput,
  SendModel,
  SendPatch,
  SetUrl,
  WaitToRetry,
  WaitToRetryScreen,
} from './command';
import type { Screen } from '../../shared/screen';
import { Message } from './message';
import {
  ChatsState,
  Connection,
  MAX_ATTEMPTS,
  type Model,
  ModelsState,
  retryDelay,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  Sidebar,
  Turn,
} from './model';
import type { ServerFrame } from './protocol';
import { completeSlash, findSlash, parseSlash, slashMatches, wrapIndex } from './slash';
import { appendDeltas, compactingAfter, mergeEntries, turnEnded, turnStarted } from './transcript';

type Cmd = Command.Command<Message>;
export type UpdateReturn = { readonly model: Model; readonly commands?: readonly Cmd[] };

const clampWidth = (width: number): number => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)));

const widthOf = (sidebar: Sidebar): number => sidebar.width;

const sidebarOpen = (sidebar: Sidebar): boolean => sidebar._tag !== 'Hidden';

const notify = (model: Model, text: string, tone: 'info' | 'error'): Model =>
  modifyFields(model, {
    notices: (list) => [...list.slice(-2), { id: model.noticeSeq + 1, text, tone }],
    noticeSeq: (seq) => seq + 1,
  });

export const isLive = (model: Model): boolean => model.connection._tag === 'Live';

export const isBusy = (model: Model): boolean => model.turn._tag !== 'Idle';

const switchTo = (model: Model, name: string | null): Model =>
  name === model.active
    ? model
    : modifyFields(model, {
        active: () => name,
        meta: () => (name !== null && model.chats._tag === 'Ready' ? (model.chats.value.find((chat) => chat.name === name) ?? null) : null),
        entries: () => [],
        turn: () => Turn.Idle(),
        context: () => null,
        compacting: () => false,
        connection: () => (name === null ? Connection.Idle() : Connection.Connecting({ attempt: 1 })),
        epoch: (epoch) => epoch + 1,
        following: () => true,
      });

const chatGone = (model: Model, chats: readonly { name: string }[]): boolean =>
  model.active !== null && model.active !== model.createdChat && !chats.some((chat) => chat.name === model.active);

const startChat = (model: Model): UpdateReturn =>
  model.creatingChat ? { model } : { model: modifyFields(model, { creatingChat: () => true }), commands: [CreateChat()] };

const replaceMissingChat = (model: Model): UpdateReturn =>
  startChat(notify(modifyFields(switchTo(model, null), { pendingChat: () => null }), 'That chat no longer exists. Started a new one.', 'info'));

const openChat = (model: Model, name: string): UpdateReturn => {
  const switched = switchTo(model, name);

  return {
    model: modifyFields(switched, {
      draft: () => (name === model.active ? model.draft : ''),
      sidebar: (sidebar) => (sidebar._tag === 'Overlay' ? Sidebar.Hidden({ width: sidebar.width }) : sidebar),
    }),
    commands: [SetUrl({ chat: name }), FocusComposer(), SendPatch({ client: model.clientId, patch: { chat: name } })],
  };
};

const sidebarFrom = (model: Model, screen: Screen): Sidebar => {
  if (model.phone) return model.sidebar._tag === 'Overlay' ? Sidebar.Overlay({ width: screen.sidebarWidth }) : Sidebar.Hidden({ width: screen.sidebarWidth });

  return screen.sidebarOpen ? Sidebar.Docked({ width: screen.sidebarWidth }) : Sidebar.Hidden({ width: screen.sidebarWidth });
};

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

export const nextZoom = (zoom: number, step: number): number => {
  if (step === 0) return 1;
  const index = ZOOM_STEPS.findIndex((each) => each >= zoom - 0.001);
  const here = index < 0 ? ZOOM_STEPS.length - 1 : index;

  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, here + step))] ?? 1;
};

export const resolvedTheme = (model: Model): 'light' | 'dark' =>
  model.theme === 'system' ? (model.systemDark ? 'dark' : 'light') : model.theme;

const adoptScreen = (model: Model, screen: Screen): UpdateReturn => {
  if (screen.v <= model.screenV) return { model };

  const fresh = model.screenV < 0;
  const wanted = model.creatingChat ? model.active : fresh && model.pendingChat !== null && model.pendingChat !== screen.chat ? model.pendingChat : screen.chat;
  const mine = screen.by === model.clientId;
  const switched = switchTo(model, wanted);
  const next = modifyFields(switched, {
    screenV: () => screen.v,
    pendingChat: () => null,
    draft: (draft) => (mine && wanted === model.active ? draft : wanted !== screen.chat ? '' : screen.draft),
    search: (search) => (mine ? search : screen.search),
    sidebar: () => sidebarFrom(switched, screen),
    theme: () => screen.theme ?? model.theme,
  });
  const commands = [
    ...(wanted !== screen.chat ? [SendPatch({ client: model.clientId, patch: { chat: wanted } })] : []),
    ...(wanted !== model.active && wanted !== null ? [SetUrl({ chat: wanted })] : []),
    ...(screen.theme !== undefined && screen.theme !== model.theme ? [ApplyTheme({ theme: screen.theme })] : []),
  ];

  return { model: next, commands };
};

const applyFrame = (model: Model, frame: ServerFrame): UpdateReturn => {
  if (frame.type === 'history' && 'entries' in frame) {
    const meta = 'meta' in frame && frame.meta !== undefined ? frame.meta : model.meta;
    const settled = model.turn._tag === 'Streaming' && meta?.status !== 'working' ? Turn.Idle() : model.turn;

    return {
      model: modifyFields(model, {
        entries: (known) => mergeEntries(known, frame.entries),
        meta: () => meta,
        turn: () => settled,
      }),
      commands: model.following ? [ScrollToEnd()] : [],
    };
  }

  if (frame.type === 'meta' && 'meta' in frame && frame.meta !== undefined)
    return {
      model: modifyFields(model, {
        meta: () => frame.meta,
        chats: (chats) =>
          chats._tag === 'Ready'
            ? ChatsState.Ready({
                value: chats.value.map((chat) => (chat.name === frame.meta.name ? frame.meta : chat)),
              })
            : chats,
      }),
    };

  if (frame.type === 'context' && 'contextWindow' in frame)
    return {
      model: modifyFields(model, {
        context: () => ({ tokens: frame.tokens, contextWindow: frame.contextWindow, compactAt: frame.compactAt ?? null }),
      }),
    };

  if (frame.type === 'reply' && 'for' in frame && frame.for === 'compact')
    return {
      model:
        'error' in frame && frame.error !== undefined
          ? notify(modifyFields(model, { compacting: () => false }), `Compact failed: ${frame.error}`, 'error')
          : modifyFields(model, { compacting: () => false }),
    };

  if (frame.type === 'agent' && 'events' in frame) {
    const events = frame.events;
    const compacting = compactingAfter(events, model.compacting);
    const since = 'since' in model.turn ? model.turn.since : model.now;
    const text = model.turn._tag === 'Streaming' ? model.turn.text : '';
    const next = turnEnded(events)
      ? Turn.Idle()
      : turnStarted(events) || model.turn._tag !== 'Idle'
        ? model.turn._tag === 'Stopping'
          ? model.turn
          : Turn.Streaming({ since, text: appendDeltas(turnStarted(events) ? '' : text, events) })
        : model.turn;

    return {
      model: modifyFields(model, { turn: () => next, compacting: () => compacting }),
      commands: [...(model.following ? [ScrollToEnd()] : []), ...(turnEnded(events) ? [LoadChats()] : [])],
    };
  }

  if (frame.type === 'error' && 'message' in frame)
    return { model: notify(modifyFields(model, { turn: () => Turn.Idle() }), frame.message, 'error') };

  return { model };
};

const clearDraft = (model: Model): readonly Cmd[] =>
  model.active === null
    ? [SendPatch({ client: model.clientId, patch: { draft: '' } })]
    : [SaveDraft({ chat: model.active, draft: '' }), SendPatch({ client: model.clientId, patch: { draft: '' } })];

const runSlash = (model: Model, trigger: string, rest: string): UpdateReturn => {
  if (trigger !== 'compact') return { model: notify(model, `Unknown command /${trigger}. Try /compact.`, 'error') };
  if (model.active === null) return { model: notify(model, 'Open a chat first, then /compact.', 'error') };
  if (!isLive(model)) return { model: notify(model, 'Not connected. Try /compact again once live.', 'error') };
  if (isBusy(model) || model.compacting) return { model: notify(model, 'Wait for this turn to finish, then /compact.', 'error') };

  return {
    model: modifyFields(model, { draft: () => '', compacting: () => true, slashIndex: () => 0 }),
    commands: [SendCompact({ instructions: rest }), ...clearDraft(model)],
  };
};

export const update = (model: Model, message: Message): UpdateReturn =>
  Message.match<UpdateReturn>(message, {
    LoadedChats: ({ chats }) => {
      const loaded = modifyFields(model, { chats: () => ChatsState.Ready({ value: chats }) });

      if (chatGone(loaded, chats)) return replaceMissingChat(loaded);

      if (model.active !== null)
        return { model: modifyFields(loaded, { meta: (meta) => chats.find((chat) => chat.name === model.active) ?? meta }) };

      const first = chats[0];

      if (model.creatingChat) return { model: loaded };

      return first === undefined || model.screenV < 0 ? { model: loaded, commands: [FocusComposer()] } : openChat(loaded, first.name);
    },
    FailedChats: ({ reason }) => ({
      model: notify(modifyFields(model, { chats: () => ChatsState.Failed({ reason }) }), `Chats did not load: ${reason}`, 'error'),
    }),
    LoadedModels: ({ models }) => ({ model: modifyFields(model, { models: () => ModelsState.Ready({ value: models }) }) }),
    FailedModels: ({ reason }) => ({ model: modifyFields(model, { models: () => ModelsState.Failed({ reason }) }) }),
    ClickedNewChat: () => startChat(model),
    CreatedChat: ({ name }) => {
      const opened = openChat(modifyFields(model, { creatingChat: () => false, createdChat: () => name }), name);

      return { model: opened.model, commands: [...(opened.commands ?? []), LoadChats()] };
    },
    FailedCreate: ({ reason }) => ({ model: notify(modifyFields(model, { creatingChat: () => false }), `Could not start a chat: ${reason}`, 'error') }),
    ClickedChat: ({ name }) => (name === model.active ? { model } : openChat(model, name)),
    ClickedDeleteChat: ({ name }) => {
      const chat = model.chats._tag === 'Ready' ? model.chats.value.find((each) => each.name === name) : undefined;

      return { model, commands: [ConfirmDelete({ name, title: chat?.title ?? name })] };
    },
    ConfirmedDelete: ({ name }) => ({ model, commands: [DeleteChat({ name })] }),
    DeletedChat: ({ name }) => {
      const cleared =
        name === model.active
          ? modifyFields(model, {
              active: () => null,
              meta: () => null,
              entries: () => [],
              connection: () => Connection.Idle(),
              epoch: (epoch) => epoch + 1,
            })
          : model;

      return { model: notify(cleared, 'Chat deleted.', 'info'), commands: [LoadChats()] };
    },
    UpdatedSearch: ({ value }) => ({
      model: modifyFields(model, { search: () => value }),
      commands: [SendPatch({ client: model.clientId, patch: { search: value } })],
    }),
    UpdatedDraft: ({ value }) => ({
      model: modifyFields(model, { draft: () => value, slashIndex: () => 0 }),
      commands: [
        SendPatch({ client: model.clientId, patch: { draft: value } }),
        ...(model.active === null ? [] : [SaveDraft({ chat: model.active, draft: value })]),
      ],
    }),
    SubmittedDraft: () => {
      const content = model.draft.trim();

      if (content === '') return { model };
      const menu = slashMatches(model.draft);
      const highlighted = menu[wrapIndex(model.slashIndex, menu.length)];
      if (highlighted !== undefined && parseSlash(model.draft)?.trigger !== highlighted.trigger) return update(model, Message.ChoseSlash({ trigger: highlighted.trigger }));
      const slash = parseSlash(content);
      if (slash !== null) return runSlash(model, slash.trigger, slash.rest);
      if (model.active === null) return startChat(model);
      if (!isLive(model))
        return { model: notify(model, 'Message not sent: reconnecting. Your draft is still in the composer.', 'error') };

      if (isBusy(model))
        return {
          model: notify(modifyFields(model, { draft: () => '', following: () => true }), 'Queued: it goes in when this turn finishes.', 'info'),
          commands: [SendInput({ content }), SaveDraft({ chat: model.active, draft: '' }), SendPatch({ client: model.clientId, patch: { draft: '' } })],
        };

      return {
        model: modifyFields(model, { turn: () => Turn.Sending({ since: model.now }), draft: () => '', following: () => true }),
        commands: [
          SendInput({ content }),
          SaveDraft({ chat: model.active, draft: '' }),
          SendPatch({ client: model.clientId, patch: { draft: '' } }),
          ScrollToEnd(),
        ],
      };
    },
    SentFrame: ({ ok }) =>
      ok ? { model } : { model: notify(modifyFields(model, { turn: () => Turn.Idle() }), 'The connection dropped before that went out.', 'error') },
    ClickedStop: () =>
      model.turn._tag === 'Idle'
        ? { model }
        : { model: modifyFields(model, { turn: () => Turn.Stopping({ since: 'since' in model.turn ? model.turn.since : model.now }) }), commands: [SendAbort()] },
    ChoseModel: ({ id }) => ({
      model: modifyFields(model, { meta: (meta) => (meta === null ? meta : { ...meta, modelId: id }) }),
      commands: [SendModel({ modelId: id })],
    }),
    PressedZoom: ({ step }) => {
      const zoom = nextZoom(model.zoom, step);

      const shown = notify(modifyFields(model, { zoom: () => zoom, notices: (list) => list.filter((notice) => !notice.text.startsWith('zoom ')) }), `zoom ${Math.round(zoom * 100)}%`, 'info');

      return { model: shown, commands: [ApplyZoom({ zoom }), DismissLater({ id: shown.noticeSeq })] };
    },
    ClickedTheme: () => {
      const theme = resolvedTheme(model) === 'dark' ? 'light' : 'dark';

      return {
        model: modifyFields(model, { theme: () => theme }),
        commands: [ApplyTheme({ theme }), SendPatch({ client: model.clientId, patch: { theme } })],
      };
    },
    ClickedToggleSidebar: () => {
      const width = widthOf(model.sidebar);
      const next = sidebarOpen(model.sidebar)
        ? Sidebar.Hidden({ width })
        : model.phone
          ? Sidebar.Overlay({ width })
          : Sidebar.Docked({ width });

      return {
        model: modifyFields(model, { sidebar: () => next }),
        commands: model.phone
          ? []
          : [SaveSidebar({ width, open: sidebarOpen(next) }), SendPatch({ client: model.clientId, patch: { sidebarOpen: sidebarOpen(next) } })],
      };
    },
    ClickedScrim: () => ({ model: modifyFields(model, { sidebar: () => Sidebar.Hidden({ width: widthOf(model.sidebar) }) }) }),
    ResizedSidebar: ({ width }) => {
      const clamped = clampWidth(width);

      return {
        model: modifyFields(model, { sidebar: () => Sidebar.Docked({ width: clamped }) }),
        commands: [SaveSidebar({ width: clamped, open: true }), SendPatch({ client: model.clientId, patch: { sidebarWidth: clamped, sidebarOpen: true } })],
      };
    },
    ResetSidebar: () => ({
      model: modifyFields(model, { sidebar: () => Sidebar.Docked({ width: SIDEBAR_DEFAULT }) }),
      commands: [
        SaveSidebar({ width: SIDEBAR_DEFAULT, open: true }),
        SendPatch({ client: model.clientId, patch: { sidebarWidth: SIDEBAR_DEFAULT, sidebarOpen: true } }),
      ],
    }),
    ChangedViewport: ({ phone }) => {
      const width = widthOf(model.sidebar);

      return {
        model: modifyFields(model, { phone: () => phone, sidebar: () => (phone ? Sidebar.Hidden({ width }) : Sidebar.Docked({ width })) }),
      };
    },
    SocketOpened: ({ epoch }) =>
      epoch !== model.epoch
        ? { model }
        : { model: modifyFields(model, { connection: () => Connection.Live() }), commands: model.phone ? [] : [FocusComposer()] },
    SocketClosed: ({ epoch }) => {
      if (epoch !== model.epoch || model.active === null) return { model };
      if (model.connection._tag !== 'Connecting' && model.connection._tag !== 'Live') return { model };
      if (model.chats._tag === 'Ready' && chatGone(model, model.chats.value)) return replaceMissingChat(model);

      const attempt = 'attempt' in model.connection ? model.connection.attempt + 1 : 1;

      if (attempt > MAX_ATTEMPTS)
        return { model: modifyFields(model, { connection: () => Connection.Offline({ attempts: attempt - 1 }), turn: () => Turn.Idle() }) };

      const ms = retryDelay(attempt);

      return {
        model: modifyFields(model, { connection: () => Connection.Waiting({ attempt, retryInMs: ms }) }),
        commands: [WaitToRetry({ epoch, ms }), LoadChats()],
      };
    },
    RetryElapsed: ({ epoch }) =>
      epoch !== model.epoch || model.connection._tag !== 'Waiting'
        ? { model }
        : {
            model: modifyFields(model, {
              connection: () => Connection.Connecting({ attempt: 'attempt' in model.connection ? model.connection.attempt : 1 }),
              epoch: (value) => value + 1,
            }),
          },
    ClickedReconnect: () =>
      model.active === null
        ? { model }
        : { model: modifyFields(model, { connection: () => Connection.Connecting({ attempt: 1 }), epoch: (value) => value + 1 }) },
    ReceivedFrame: ({ epoch, frame }) => (epoch === model.epoch ? applyFrame(model, frame) : { model }),
    ScrolledLog: ({ atBottom }) => (atBottom === model.following ? { model } : { model: modifyFields(model, { following: () => atBottom }) }),
    ClickedJump: () => ({ model: modifyFields(model, { following: () => true }), commands: [ScrollToEnd()] }),
    Ticked: ({ now }) => ({ model: modifyFields(model, { now: () => now }) }),
    DismissedNotice: ({ id }) => ({ model: modifyFields(model, { notices: (list) => list.filter((notice) => notice.id !== id) }) }),
    CopiedText: ({ ok }) => ({ model: notify(model, ok ? 'Copied.' : 'Copy failed.', ok ? 'info' : 'error') }),
    ScreenOpened: ({ epoch }) => (epoch === model.screenEpoch ? { model: modifyFields(model, { screenLive: () => true }) } : { model }),
    ScreenClosed: ({ epoch }) =>
      epoch !== model.screenEpoch
        ? { model }
        : { model: modifyFields(model, { screenLive: () => false }), commands: [WaitToRetryScreen({ epoch, ms: 1000 })] },
    ScreenRetryElapsed: ({ epoch }) =>
      epoch === model.screenEpoch ? { model: modifyFields(model, { screenEpoch: (value) => value + 1 }) } : { model },
    ReceivedScreen: ({ screen }) => adoptScreen(model, screen),
    ReceivedViewers: ({ count }) => ({ model: modifyFields(model, { viewers: () => count }) }),
    MovedSlash: ({ step }) => ({ model: modifyFields(model, { slashIndex: (index) => wrapIndex(index + step, slashMatches(model.draft).length) }) }),
    ChoseSlash: ({ trigger }) => {
      const command = findSlash(trigger);

      if (command === undefined) return { model };
      const draft = completeSlash(command);

      return {
        model: modifyFields(model, { draft: () => draft, slashIndex: () => 0 }),
        commands: [FocusComposer(), SendPatch({ client: model.clientId, patch: { draft } })],
      };
    },
    ClosedSlash: () => {
      const draft = '';

      return {
        model: modifyFields(model, { draft: () => draft, slashIndex: () => 0 }),
        commands: [SendPatch({ client: model.clientId, patch: { draft } })],
      };
    },
    CompletedEffect: () => ({ model }),
  });
