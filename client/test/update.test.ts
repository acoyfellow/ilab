import { describe, expect, it } from 'vitest';
import { initialModel } from '../src/main';
import { Message } from '../src/message';
import { modifyFields } from 'foldkit/struct';
import { Connection, MAX_ATTEMPTS, type Model, Turn } from '../src/model';
import type { ChatMeta } from '../src/protocol';
import { itemsOf } from '../src/transcript';
import { update } from '../src/update';
import { applyPatch, initialScreen, type Screen } from '../../shared/screen';

const meta = (name: string): ChatMeta => ({ name, title: `chat ${name}`, modelId: '@cf/x/remote', status: 'idle', updatedAt: 1 });

const screen = (overrides: Partial<Screen> = {}): Screen => ({
  v: 1,
  chat: 'a',
  draft: '',
  sidebarOpen: true,
  sidebarWidth: 300,
  search: '',
  following: true,
  by: 'other',
  at: 1,
  ...overrides,
});

const fresh = (chat: string | null = null): Model =>
  initialModel({ now: 1000, phone: false, chat, sidebarWidth: 300, sidebarOpen: true, clientId: 'me', theme: 'system', zoom: 1, systemDark: true });

const start = (overrides: Partial<Model> = {}): Model => ({
  ...step(fresh(), Message.ReceivedScreen({ screen: screen() })),
  ...overrides,
});

const step = (model: Model, ...messages: Message[]): Model =>
  messages.reduce((current, message) => update(current, message).model, model);

const E = 2;

describe('connection machine', () => {
  it('goes Connecting → Live on open', () => {
    const model = step(start(), Message.SocketOpened({ epoch: E }));

    expect(model.connection._tag).toBe('Live');
  });

  it('ignores events from an old socket', () => {
    const model = step(start(), Message.SocketClosed({ epoch: 0 }));

    expect(model.connection._tag).toBe('Connecting');
  });

  it('waits with backoff, then reconnects with a new epoch', () => {
    const live = step(start(), Message.SocketOpened({ epoch: E }));
    const waiting = step(live, Message.SocketClosed({ epoch: E }));

    expect(waiting.connection._tag).toBe('Waiting');

    const retry = step(waiting, Message.RetryElapsed({ epoch: E }));

    expect(retry.connection._tag).toBe('Connecting');
    expect(retry.epoch).toBe(E + 1);
  });

  it('goes Offline after the last attempt and Reconnect starts over', () => {
    let model = start();

    for (let attempt = 0; attempt <= MAX_ATTEMPTS; attempt += 1)
      model = step(model, Message.SocketClosed({ epoch: model.epoch }), Message.RetryElapsed({ epoch: model.epoch }));

    expect(model.connection._tag).toBe('Offline');
    expect(step(model, Message.ClickedReconnect()).connection._tag).toBe('Connecting');
  });
});

describe('turn machine', () => {
  const live = () => step(start(), Message.SocketOpened({ epoch: E }), Message.UpdatedDraft({ value: 'hi' }));

  it('keeps the draft and says why when the socket is down', () => {
    const model = step(start(), Message.UpdatedDraft({ value: 'hi' }), Message.SubmittedDraft());

    expect(model.draft).toBe('hi');
    expect(model.turn._tag).toBe('Idle');
    expect(model.notices.at(-1)?.text).toMatch(/Your draft is still in the composer/);
  });

  it('does not send empty text', () => {
    const model = step(start(), Message.SocketOpened({ epoch: E }), Message.SubmittedDraft());

    expect(model.turn._tag).toBe('Idle');
  });

  it('Sending → Streaming with deltas → Idle at the end', () => {
    const sending = step(live(), Message.SubmittedDraft());

    expect(sending.turn._tag).toBe('Sending');
    expect(sending.draft).toBe('');

    const streaming = step(
      sending,
      Message.ReceivedFrame({ epoch: E, frame: { type: 'agent', events: [{ type: 'agent_start' }] } }),
      Message.ReceivedFrame({
        epoch: E,
        frame: { type: 'agent', events: [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'he' } }] },
      }),
      Message.ReceivedFrame({
        epoch: E,
        frame: { type: 'agent', events: [{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'llo' } }] },
      }),
    );

    expect(streaming.turn).toMatchObject({ _tag: 'Streaming', text: 'hello' });

    const done = step(streaming, Message.ReceivedFrame({ epoch: E, frame: { type: 'agent', events: [{ type: 'agent_end' }] } }));

    expect(done.turn._tag).toBe('Idle');
  });

  it('Stop moves to Stopping and stays there until the turn ends', () => {
    const stopping = step(live(), Message.SubmittedDraft(), Message.ClickedStop());

    expect(stopping.turn._tag).toBe('Stopping');

    const after = step(stopping, Message.ReceivedFrame({ epoch: E, frame: { type: 'agent', events: [{ type: 'message_update' }] } }));

    expect(after.turn._tag).toBe('Stopping');
    expect(step(after, Message.ReceivedFrame({ epoch: E, frame: { type: 'agent', events: [{ type: 'agent_end' }] } })).turn._tag).toBe('Idle');
  });

  it('queues a second send while busy and keeps the turn running', () => {
    const sending = step(live(), Message.SubmittedDraft(), Message.UpdatedDraft({ value: 'again' }), Message.SubmittedDraft());

    expect(sending.draft).toBe('');
    expect(sending.turn._tag).toBe('Sending');
    expect(sending.notices.at(-1)?.text).toContain('Queued');
  });
});

describe('sidebar machine', () => {
  it('toggles Docked ↔ Hidden on desktop and keeps the width', () => {
    const hidden = step(start(), Message.ClickedToggleSidebar());

    expect(hidden.sidebar).toEqual({ _tag: 'Hidden', width: 300 });
    expect(step(hidden, Message.ClickedToggleSidebar()).sidebar).toEqual({ _tag: 'Docked', width: 300 });
  });

  it('opens as an Overlay on a phone and closes when a chat is chosen', () => {
    const phone = step(start(), Message.ChangedViewport({ phone: true }));

    expect(phone.sidebar._tag).toBe('Hidden');

    const open = step(phone, Message.ClickedToggleSidebar());

    expect(open.sidebar._tag).toBe('Overlay');
    expect(step(open, Message.ClickedChat({ name: 'b' })).sidebar._tag).toBe('Hidden');
  });

  it('clamps the width', () => {
    expect(step(start(), Message.ResizedSidebar({ width: 5 })).sidebar.width).toBe(220);
    expect(step(start(), Message.ResizedSidebar({ width: 9000 })).sidebar.width).toBe(520);
  });
});

describe('chats', () => {
  it('opens the first chat when the shared screen has none', () => {
    const model = step(fresh(), Message.ReceivedScreen({ screen: screen({ chat: null }) }), Message.LoadedChats({ chats: [meta('x'), meta('y')] }));

    expect(model.active).toBe('x');
    expect(model.connection._tag).toBe('Connecting');
  });

  it('deleting the open chat closes it', () => {
    const model = step(start(), Message.DeletedChat({ name: 'a' }));

    expect(model.active).toBeNull();
    expect(model.connection._tag).toBe('Idle');
  });

  it('a load failure shows a notice, never throws', () => {
    const model = step(start(), Message.FailedChats({ reason: 'boom' }));

    expect(model.chats._tag).toBe('Failed');
    expect(model.notices.at(-1)?.tone).toBe('error');
  });
});

describe('transcript', () => {
  it('turns pi entries into user, assistant, tool and failure items with badges', () => {
    const items = itemsOf([
      { id: 1, kind: 'message', model: { role: 'user', content: 'hi' } },
      {
        id: 2,
        kind: 'message',
        model: {
          role: 'assistant',
          provider: 'imac-local',
          model: 'qwen',
          content: [
            { type: 'text', text: 'hello' },
            { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls' } },
          ],
        },
      },
      { id: 3, kind: 'message', model: { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'a b' }] } },
      { id: 4, kind: 'message', model: { role: 'assistant', stopReason: 'error', errorMessage: 'nope', content: [] } },
    ]);

    expect(items.map((item) => item._tag)).toEqual(['User', 'Assistant', 'Tool', 'Failure']);
    expect(items[1]).toMatchObject({ group: 'local' });
    expect(items[2]).toMatchObject({ state: 'done', summary: 'ls', output: 'a b' });
  });
});

describe('shared screen', () => {
  it('waits for the shared screen before opening anything', () => {
    expect(fresh().active).toBeNull();
    expect(step(fresh(), Message.ReceivedScreen({ screen: screen({ chat: 'b' }) })).active).toBe('b');
  });

  it('follows another viewer: chat, draft, sidebar', () => {
    const model = step(start(), Message.ReceivedScreen({ screen: screen({ v: 2, chat: 'b', draft: 'hey', sidebarOpen: false }) }));

    expect(model.active).toBe('b');
    expect(model.draft).toBe('hey');
    expect(model.sidebar._tag).toBe('Hidden');
  });

  it('ignores an older version', () => {
    const model = step(start(), Message.ReceivedScreen({ screen: screen({ v: 5, draft: 'new' }) }), Message.ReceivedScreen({ screen: screen({ v: 4, draft: 'old' }) }));

    expect(model.draft).toBe('new');
  });

  it('keeps my own typing when my echo arrives late', () => {
    const typed = step(start(), Message.UpdatedDraft({ value: 'hello wor' }));
    const echoed = step(typed, Message.ReceivedScreen({ screen: screen({ v: 2, draft: 'hello', by: 'me' }) }));

    expect(echoed.draft).toBe('hello wor');
  });

  it('a URL chat wins on first load and is pushed to everyone', () => {
    const result = update(fresh('z'), Message.ReceivedScreen({ screen: screen({ chat: 'a' }) }));

    expect(result.model.active).toBe('z');
    expect(result.commands?.length).toBeGreaterThan(0);
  });

  it('a phone keeps its own sidebar', () => {
    const phone = step(start(), Message.ChangedViewport({ phone: true }));
    const after = step(phone, Message.ReceivedScreen({ screen: screen({ v: 3, sidebarOpen: true }) }));

    expect(after.sidebar._tag).toBe('Hidden');
  });
});

describe('theme', () => {
  it('flips from the resolved system theme and tells everyone', () => {
    const result = update(start(), Message.ClickedTheme());

    expect(result.model.theme).toBe('light');
    expect(result.commands?.length).toBe(2);
  });

  it('follows a theme set on another screen', () => {
    expect(step(start(), Message.ReceivedScreen({ screen: screen({ v: 9, theme: 'dark' }) })).theme).toBe('dark');
  });
});

describe('queue while busy', () => {
  it('sends a follow-up instead of dropping it', () => {
    const live = step(start(), Message.UpdatedDraft({ value: 'first' }));
    const busy = modifyFields(live, { turn: () => Turn.Streaming({ since: 0, text: 'x' }), connection: () => Connection.Live(), active: () => 'a' });
    const typed = update(busy, Message.UpdatedDraft({ value: 'next' })).model;
    const sent = update(typed, Message.SubmittedDraft());

    expect(sent.model.draft).toBe('');
    expect(sent.model.turn._tag).toBe('Streaming');
    expect(sent.commands?.length).toBe(3);
  });
});

describe('zoom', () => {
  it('steps like a browser and resets on 0', () => {
    const up = step(start(), Message.PressedZoom({ step: 1 }), Message.PressedZoom({ step: 1 }));
    const down = step(up, Message.PressedZoom({ step: -1 }));

    expect(up.zoom).toBe(1.25);
    expect(down.zoom).toBe(1.1);
    expect(step(down, Message.PressedZoom({ step: 0 })).zoom).toBe(1);
    expect(up.notices.filter((notice) => notice.text.startsWith('zoom ')).length).toBe(1);
  });
});

describe('applyPatch', () => {
  it('bumps the version, clamps width, clears the draft on chat switch, rejects bad names', () => {
    const base = { ...initialScreen(), chat: 'a', draft: 'x' };

    expect(applyPatch(base, { sidebarWidth: 9999 }, 'c', 1)).toMatchObject({ v: 1, sidebarWidth: 520, draft: 'x' });
    expect(applyPatch(base, { chat: 'b' }, 'c', 1)).toMatchObject({ chat: 'b', draft: '' });
    expect(applyPatch(base, { chat: '../etc' }, 'c', 1).chat).toBe('a');
  });
});

describe('compacting flag', () => {
  it('clears when one batch holds a failed start and end', async () => {
    const { compactingAfter } = await import('../src/transcript');
    const events = [{ type: 'compaction_start' }, { type: 'compaction_end' }, { type: 'compaction_start' }, { type: 'compaction_end' }] as never;
    expect(compactingAfter(events, false)).toBe(false);
    expect(compactingAfter(events, true)).toBe(false);
  });
  it('stays on while only a start arrived', async () => {
    const { compactingAfter } = await import('../src/transcript');
    expect(compactingAfter([{ type: 'compaction_start' }] as never, false)).toBe(true);
    expect(compactingAfter([{ type: 'message_update' }] as never, true)).toBe(true);
  });
  it('clears when the turn settles without an end event', async () => {
    const { compactingAfter } = await import('../src/transcript');
    expect(compactingAfter([{ type: 'agent_settled' }] as never, true)).toBe(false);
  });
});
