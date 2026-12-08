import { resolvedTheme } from './update';
import { Option } from 'effect';
import { createKeyedLazy, type Document, type Html, type HtmlBuilder } from 'foldkit/html';
import { renderMarkdown } from './markdown';
import { Message } from './message';
import { slashMatches, wrapIndex } from './slash';
import { type Connection, type ContextUsage, type Model, SIDEBAR_MAX, SIDEBAR_MIN, SIDEBAR_STEP, type Turn } from './model';
import type { ChatMeta, LabModel } from './protocol';
import { type Item, itemsOf } from './transcript';
import { isBusy, isLive } from './update';

type H = HtmlBuilder<Message>;

const connectionLabel = (connection: Connection): string => {
  switch (connection._tag) {
    case 'Idle':
      return 'no chat';
    case 'Connecting':
      return connection.attempt > 1 ? `reconnecting · try ${connection.attempt}` : 'connecting';
    case 'Live':
      return 'live';
    case 'Waiting':
      return `reconnecting in ${Math.ceil(connection.retryInMs / 1000)}s`;
    case 'Offline':
      return 'offline';
  }
};

const connectionState = (connection: Connection): string =>
  connection._tag === 'Live'
    ? 'live'
    : connection._tag === 'Offline'
      ? 'offline'
      : connection._tag === 'Waiting' || (connection._tag === 'Connecting' && connection.attempt > 1)
        ? 'reconnecting'
        : 'connecting';

const elapsed = (turn: Turn, now: number): string => {
  if (!('since' in turn)) return '';
  const seconds = Math.max(0, Math.floor((now - turn.since) / 1000));

  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

const ago = (now: number, at: number): string => {
  const seconds = Math.round((now - at) / 1000);

  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;

  return `${Math.round(seconds / 86400)}d`;
};

const modelsOf = (model: Model): readonly LabModel[] => (model.models._tag === 'Ready' ? model.models.value : []);

const modelLabel = (model: Model, id: string): string => modelsOf(model).find((each) => each.id === id)?.label ?? id.split('/').pop() ?? id;

const chatsOf = (model: Model): readonly ChatMeta[] => (model.chats._tag === 'Ready' ? model.chats.value : []);

const visibleChats = (model: Model): readonly ChatMeta[] => {
  const words = model.search.toLowerCase().split(/\s+/).filter(Boolean);

  return chatsOf(model).filter((chat) => words.every((word) => chat.title.toLowerCase().includes(word)));
};

const statusLabel = (status: ChatMeta['status']): string =>
  status === 'working' ? 'Working' : status === 'failed' ? 'Failed' : 'Idle';

const chatRow = (h: H, model: Model, chat: ChatMeta): Html =>
  h.keyed('li')(
    chat.name,
    [h.Class(chat.name === model.active ? 'row active' : 'row'), h.DataAttribute('chat', chat.name)],
    [
      h.button(
        [
          h.Class('row-open'),
          h.Type('button'),
          ...(chat.name === model.active ? [h.AriaCurrent('page')] : []),
          h.OnClick(Message.ClickedChat({ name: chat.name })),
        ],
        [
          h.span([h.Class(`dot ${chat.status}`), h.Role('img'), h.AriaLabel(statusLabel(chat.status))], []),
          h.span([h.Class('row-title')], [chat.title]),
          h.span([h.Class('row-time')], [ago(model.now, chat.updatedAt)]),
        ],
      ),
      h.button(
        [
          h.Class('row-delete'),
          h.Type('button'),
          h.AriaLabel(`Delete ${chat.title}`),
          h.Title('Delete'),
          h.OnClick(Message.ClickedDeleteChat({ name: chat.name })),
        ],
        ['×'],
      ),
    ],
  );

const sidebar = (h: H, model: Model): Html => {
  const chats = visibleChats(model);
  const open = model.sidebar._tag !== 'Hidden';

  return h.nav(
    [
      h.Id('sidebar'),
      h.Class(`sidebar ${model.sidebar._tag.toLowerCase()}`),
      h.AriaLabel('Chats'),
      ...(open ? [] : [h.Attribute('inert', '')]),
    ],
    [
      h.div(
        [h.Class('side-head')],
        [
          h.span([h.Class('prompt')], ['ilab', h.span([h.Class('dim')], [':~$'])]),
          h.div([h.Class('side-actions')], [
            h.button([h.Id('new-chat'), h.Class('btn primary'), h.Type('button'), h.OnClick(Message.ClickedNewChat())], ['+ new']),
            model.sidebar._tag === 'Overlay'
              ? h.button([h.Id('close-sidebar'), h.Class('btn icon'), h.Type('button'), h.AriaLabel('Close chats'), h.OnClick(Message.ClickedScrim())], ['×'])
              : null,
          ]),
        ],
      ),
      h.label(
        [h.Class('search')],
        [
          h.span([h.Class('sr-only')], ['Search chats']),
          h.input([
            h.Id('search'),
            h.Type('search'),
            h.Placeholder('grep chats…'),
            h.Value(model.search),
            h.Autocomplete('off'),
            h.OnInput((value) => Message.UpdatedSearch({ value })),
          ]),
        ],
      ),
      model.chats._tag === 'Loading'
        ? h.div([h.Class('skeleton'), h.AriaHidden(true)], [h.div([], []), h.div([], []), h.div([], [])])
        : model.chats._tag === 'Failed'
          ? h.p([h.Class('side-note error')], [`chats failed: ${model.chats.reason}`])
          : chats.length === 0
            ? h.p([h.Class('side-note')], [model.search === '' ? 'no chats yet' : 'no match'])
            : h.ul([h.Id('chat-list'), h.Class('rows')], chats.map((chat) => chatRow(h, model, chat))),
    ],
  );
};

const resizer = (h: H, model: Model): Html =>
  model.phone || model.sidebar._tag === 'Hidden'
    ? null
    : h.div(
        [
          h.Id('sidebar-resizer'),
          h.Class('resizer'),
          h.Role('separator'),
          h.AriaOrientation('vertical'),
          h.AriaLabel('Resize chat list'),
          h.AriaValuemin(SIDEBAR_MIN),
          h.AriaValuemax(SIDEBAR_MAX),
          h.AriaValuenow(model.sidebar.width),
          h.Tabindex(0),
          h.OnDoubleClick(Message.ResetSidebar()),
          h.OnKeyDownPreventDefault((key) =>
            key === 'ArrowLeft'
              ? Option.some(Message.ResizedSidebar({ width: model.sidebar.width - SIDEBAR_STEP }))
              : key === 'ArrowRight'
                ? Option.some(Message.ResizedSidebar({ width: model.sidebar.width + SIDEBAR_STEP }))
                : key === 'Home'
                  ? Option.some(Message.ResetSidebar())
                  : Option.none(),
          ),
        ],
        [],
      );

const modelPicker = (h: H, model: Model): Html => {
  const models = modelsOf(model);
  const current = model.meta?.modelId ?? '';
  const group = (name: 'local' | 'remote' | 'gateway', label: string) =>
    h.optgroup(
      [h.Attribute('label', label)],
      models
        .filter((each) => each.group === name)
        .map((each) =>
          h.option(
            [h.Value(each.id), h.Selected(each.id === current), ...(name === 'local' && !each.loaded ? [] : [])],
            [name === 'local' && !each.loaded ? `${each.label} (cold)` : each.label],
          ),
        ),
    );

  return h.label(
    [h.Class('picker')],
    [
      h.span([h.Class('sr-only')], ['Model']),
      h.select(
        [
          h.Id('model'),
          h.Disabled(model.active === null || models.length === 0 || isBusy(model)),
          h.OnChange((value) => Message.ChoseModel({ id: value })),
        ],
        [group('gateway', 'Gateway · upstream'), group('local', 'Local · llama.cpp'), group('remote', 'Remote · Workers AI via Mesh')],
      ),
    ],
  );
};

const topbar = (h: H, model: Model): Html =>
  h.header(
    [h.Class('topbar')],
    [
      h.button(
        [
          h.Id('toggle-sidebar'),
          h.Class('btn icon'),
          h.Type('button'),
          h.AriaLabel(model.sidebar._tag === 'Hidden' ? 'Show chats' : 'Hide chats'),
          h.AriaExpanded(model.sidebar._tag !== 'Hidden'),
          h.AriaControls('sidebar'),
          h.Title('Toggle chats (Ctrl+B)'),
          h.OnClick(Message.ClickedToggleSidebar()),
        ],
        ['☰'],
      ),
      h.h1([h.Id('chat-title'), h.Class('title')], [model.meta?.title ?? 'lab']),
      modelPicker(h, model),
      h.a(
        [
          h.Id('open-watch'),
          h.Class('btn'),
          h.Href('/watch'),
          h.Title('Open watch view'),
        ],
        ['watch'],
      ),
      h.button(
        [
          h.Id('toggle-theme'),
          h.Class('btn icon theme'),
          h.Type('button'),
          h.AriaLabel(resolvedTheme(model) === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'),
          h.Title('Toggle light and dark'),
          h.DataAttribute('theme', resolvedTheme(model)),
          h.OnClick(Message.ClickedTheme()),
        ],
        [h.span([h.AriaHidden(true)], [resolvedTheme(model) === 'dark' ? '☀' : '☾'])],
      ),
      h.span(
        [h.Id('conn'), h.Class('conn'), h.DataAttribute('state', connectionState(model.connection)), h.Role('status')],
        [h.span([h.Class('pulse'), h.AriaHidden(true)], []), connectionLabel(model.connection)],
      ),
    ],
  );

const badge = (h: H, group: 'local' | 'remote' | 'gateway', label: string): Html =>
  h.span([h.Class(`badge ${group}`)], [`${group} · ${label}`]);

const itemCache = createKeyedLazy();

const itemView = (h: H, label: string, item: Item): Html => {
  switch (item._tag) {
    case 'User':
      return h.keyed('article')(item.key, [h.Class('msg user'), h.AriaLabel('You')], [
        h.div([h.Class('gutter'), h.AriaHidden(true)], ['›']),
        h.div([h.Class('body plain')], [item.text]),
      ]);
    case 'Assistant':
      return h.keyed('article')(item.key, [h.Class('msg assistant'), h.AriaLabel('Assistant')], [
        h.div([h.Class('meta')], [badge(h, item.group, label)]),
        h.div([h.Class('body md'), h.InnerHTML(renderMarkdown(item.text))], []),
      ]);
    case 'Tool':
      return h.keyed('details')(item.key, [h.Class(`tool ${item.state}`)], [
        h.summary([], [
          h.span([h.Class('tool-state'), h.AriaHidden(true)], [item.state === 'running' ? '◌' : item.state === 'failed' ? '✗' : '✓']),
          h.span([h.Class('tool-name')], [item.name]),
          h.span([h.Class('tool-summary')], [item.summary]),
          h.span([h.Class('sr-only')], [item.state]),
        ]),
        h.pre([h.Class('tool-out')], [item.output === '' ? '(no output yet)' : item.output]),
      ]);
    case 'Failure':
      return h.keyed('article')(item.key, [h.Class('msg error'), h.Role('alert')], [
        h.div([h.Class('gutter'), h.AriaHidden(true)], ['!']),
        h.div([h.Class('body plain')], [item.text]),
      ]);
    case 'Compaction':
      return h.keyed('details')(item.key, [h.Class('compaction')], [
        h.summary([], [
          h.span([h.Class('compaction-rule'), h.AriaHidden(true)], []),
          h.span([h.Class('compaction-label')], [item.tokensBefore > 0 ? `compacted · ${shortTokens(item.tokensBefore)} summarized` : 'compacted']),
          h.span([h.Class('compaction-rule'), h.AriaHidden(true)], []),
        ]),
        h.div([h.Class('body md compaction-summary'), h.InnerHTML(renderMarkdown(item.summary))], []),
      ]);
  }
};

const liveTurn = (h: H, model: Model): Html => {
  if (model.turn._tag === 'Idle') return null;

  const group = modelsOf(model).find((each) => each.id === model.meta?.modelId)?.group ?? 'remote';
  const text = model.turn._tag === 'Streaming' ? model.turn.text : '';

  return h.keyed('article')('live', [h.Class('msg assistant live'), h.AriaBusy(true)], [
    h.div([h.Class('meta')], [
      badge(h, group, modelLabel(model, model.meta?.modelId ?? '')),
      h.span([h.Class('thinking')], [model.turn._tag === 'Stopping' ? 'stopping' : text === '' ? 'thinking' : 'writing', h.span([h.Class('cursor'), h.AriaHidden(true)], [])]),
      h.span([h.Class('timer')], [elapsed(model.turn, model.now)]),
    ]),
    text === '' ? null : h.div([h.Class('body md'), h.InnerHTML(renderMarkdown(text))], []),
  ]);
};

const STARTERS = [
  'What services are running on this host right now?',
  'Explain Durable Objects in three short bullets.',
  'Write a bash one-liner that shows the largest files in ~/.ilab.',
];

const empty = (h: H, model: Model): Html =>
  h.div([h.Class('empty')], [
    h.pre([h.Class('ascii'), h.AriaHidden(true)], ['  _ _       _\n (_) | __ _| |__\n | | |/ _` | \'_ \\\n | | | (_| | |_) |\n |_|_|\\__,_|_.__/']),
    h.h2([], [model.active === null ? 'Start a chat' : 'Ask anything']),
    h.p([h.Class('dim')], ['Local models run on this host via llama.cpp. Remote models route through Mesh to Workers AI.']),
    h.ul([h.Class('starters')], STARTERS.map((text) =>
      h.li([], [h.button([h.Class('starter'), h.Type('button'), h.OnClick(Message.UpdatedDraft({ value: text }))], [text])]),
    )),
  ]);

const log = (h: H, model: Model): Html => {
  const items = itemsOf(model.entries);
  const showEmpty = items.length === 0 && model.turn._tag === 'Idle';

  return h.div(
    [
      h.Id('log'),
      h.Class('log'),
      h.Role('log'),
      h.AriaLive('polite'),
      h.AriaLabel('Conversation'),
      h.Tabindex(0),
      h.OnScroll(() => Message.CompletedEffect()),
    ],
    showEmpty ? [empty(h, model)] : [...items.map((item) => itemCache(item.key, itemView, [h, item._tag === 'Assistant' ? modelLabel(model, item.modelId) : '', item] as const)), liveTurn(h, model)],
  );
};

const shortTokens = (tokens: number): string =>
  tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M` : tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);

const contextLevel = (usage: ContextUsage): 'calm' | 'warm' | 'hot' => {
  if (usage.tokens === null) return 'calm';
  const limit = usage.compactAt ?? usage.contextWindow;
  const ratio = limit === 0 ? 1 : usage.tokens / limit;

  return ratio >= 0.9 ? 'hot' : ratio >= 0.7 ? 'warm' : 'calm';
};

const contextMeter = (h: H, model: Model): Html => {
  const usage = model.context;

  if (usage === null || model.active === null) return null;

  const used = usage.tokens ?? 0;
  const percent = Math.min(100, (used / usage.contextWindow) * 100);
  const mark = usage.compactAt === null ? null : Math.min(100, (usage.compactAt / usage.contextWindow) * 100);
  const label = model.compacting
    ? 'compacting…'
    : usage.tokens === null
      ? `— / ${shortTokens(usage.contextWindow)}`
      : `${shortTokens(used)} / ${shortTokens(usage.contextWindow)} · ${Math.round(percent)}%`;
  const detail =
    usage.tokens === null
      ? 'Context is recalculated after the next reply.'
      : `${used.toLocaleString()} of ${usage.contextWindow.toLocaleString()} tokens in context.` +
        (usage.compactAt === null ? ' Auto-compact is off.' : ` Auto-compacts at ${shortTokens(usage.compactAt)}.`) +
        ' Type /compact to compact now.';

  return h.div(
    [
      h.Id('context'),
      h.Class(`context ${contextLevel(usage)}${model.compacting ? ' busy' : ''}`),
      h.Role('meter'),
      h.AriaLabel('Context window'),
      h.AriaValuemin(0),
      h.AriaValuemax(usage.contextWindow),
      h.AriaValuenow(used),
      h.Attribute('aria-valuetext', detail),
      h.Title(detail),
    ],
    [
      h.span([h.Class('context-bar'), h.AriaHidden(true)], [
        h.span([h.Class('context-fill'), h.Style({ width: `${percent}%` })], []),
        mark === null ? null : h.span([h.Class('context-mark'), h.Style({ left: `${mark}%` })], []),
      ]),
      h.span([h.Class('context-label'), h.AriaHidden(true)], [label]),
    ],
  );
};

const slashMenu = (h: H, model: Model): Html => {
  const matches = slashMatches(model.draft);

  if (matches.length === 0) return null;
  const selected = wrapIndex(model.slashIndex, matches.length);

  return h.ul(
    [h.Id('slash-menu'), h.Class('slash-menu'), h.Role('listbox'), h.AriaLabel('Commands')],
    matches.map((command, index) =>
      h.li(
        [
          h.Id(`slash-${command.trigger}`),
          h.Class('slash-item'),
          h.Role('option'),
          h.AriaSelected(index === selected),
          h.OnClick(Message.ChoseSlash({ trigger: command.trigger })),
        ],
        [
          h.span([h.Class('slash-trigger')], [`/${command.trigger}`]),
          h.span([h.Class('slash-args')], [command.args]),
          h.span([h.Class('slash-desc')], [command.description]),
        ],
      ),
    ),
  );
};

const sendReason = (model: Model): string =>
  model.draft.trim() === '' ? 'Send: message requires text' : !isLive(model) && model.active !== null ? 'Send: waiting for connection' : 'Send';

const composer = (h: H, model: Model): Html => {
  const busy = isBusy(model);
  const menu = slashMatches(model.draft);
  const menuOpen = menu.length > 0;
  const selected = menu[wrapIndex(model.slashIndex, menu.length)];

  return h.form(
    [h.Class('composer'), h.OnSubmit(Message.SubmittedDraft())],
    [
      h.label([h.For('composer'), h.Class('sr-only')], ['Message']),
      h.div([h.Class('field')], [
        slashMenu(h, model),
        h.span([h.Class('caret'), h.AriaHidden(true)], ['$']),
        h.textarea([
          h.Id('composer'),
          h.Rows(1),
          h.Placeholder(model.active === null ? 'type to start a chat…' : 'message…'),
          h.Value(model.draft),
          h.AriaDescribedBy('hint'),
          h.Attribute('aria-autocomplete', 'list'),
          h.AriaExpanded(menuOpen),
          ...(menuOpen ? [h.AriaControls('slash-menu')] : []),
          ...(selected !== undefined ? [h.Attribute('aria-activedescendant', `slash-${selected.trigger}`)] : []),
          h.OnInput((value) => Message.UpdatedDraft({ value })),
          h.OnKeyDownPreventDefault((key, modifiers) =>
            menuOpen && key === 'ArrowDown'
              ? Option.some(Message.MovedSlash({ step: 1 }))
              : menuOpen && key === 'ArrowUp'
                ? Option.some(Message.MovedSlash({ step: -1 }))
                : menuOpen && key === 'Tab' && selected !== undefined
                  ? Option.some(Message.ChoseSlash({ trigger: selected.trigger }))
                  : menuOpen && key === 'Escape'
                    ? Option.some(Message.ClosedSlash())
                    : key === 'Enter' && !modifiers.shiftKey && !model.phone
                      ? Option.some(Message.SubmittedDraft())
                      : Option.none(),
          ),
        ]),
        busy && model.draft.trim() === ''
          ? h.button([h.Id('send'), h.Class('btn stop'), h.Type('button'), h.DataAttribute('mode', 'stop'), h.AriaLabel('Stop'), h.OnClick(Message.ClickedStop())], [h.span([h.AriaHidden(true)], ['■ ']), 'stop'])
          : h.button(
              [
                h.Id('send'),
                h.Class('btn primary'),
                h.Type('submit'),
                h.DataAttribute('mode', 'send'),
                h.AriaLabel(busy ? 'Send: queue after this turn' : sendReason(model)),
                h.Disabled(model.draft.trim() === ''),
              ],
              ['send', h.span([h.AriaHidden(true)], [' ⏎'])],
            ),
      ]),
      h.div([h.Class('composer-foot')], [
        h.p([h.Id('hint'), h.Class('hint')], [model.phone ? 'Return adds a line · tap send · / for commands' : 'Enter to send · Shift+Enter for new line · / for commands']),
        contextMeter(h, model),
      ]),
    ],
  );
};

const jump = (h: H, model: Model): Html =>
  model.following ? null : h.button([h.Id('jump'), h.Class('btn jump'), h.Type('button'), h.OnClick(Message.ClickedJump())], ['↓ latest']);

const notices = (h: H, model: Model): Html =>
  h.div([h.Class('notices'), h.Role('status'), h.AriaLive('polite')], model.notices.map((notice) =>
    h.keyed('div')(notice.id, [h.Class(`notice ${notice.tone}`)], [
      h.span([], [notice.text]),
      h.button([h.Class('btn icon'), h.Type('button'), h.AriaLabel('Dismiss'), h.OnClick(Message.DismissedNotice({ id: notice.id }))], ['×']),
    ]),
  ));

const offline = (h: H, model: Model): Html =>
  model.connection._tag === 'Offline'
    ? h.div([h.Class('banner'), h.Role('alert')], [
        h.span([], [`Lost the connection after ${model.connection.attempts} tries.`]),
        h.button([h.Class('btn'), h.Type('button'), h.OnClick(Message.ClickedReconnect())], ['reconnect']),
      ])
    : null;

export const view = (model: Model, h: H): Document => ({
  title: model.meta === null ? 'lab' : `${model.meta.title} · lab`,
  body: h.div(
    [
      h.Class(`app ${model.phone ? 'phone' : 'desk'} side-${model.sidebar._tag.toLowerCase()}`),
      h.Style({ '--side': `${model.sidebar.width}px` }),
    ],
    [
      sidebar(h, model),
      resizer(h, model),
      model.sidebar._tag === 'Overlay' ? h.div([h.Class('scrim'), h.OnClick(Message.ClickedScrim())], []) : null,
      h.main([h.Class('main')], [topbar(h, model), offline(h, model), log(h, model), jump(h, model), composer(h, model), notices(h, model)]),
    ],
  ),
});
