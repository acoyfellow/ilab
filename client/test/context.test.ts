import { describe, expect, it } from 'vitest';
import { modifyFields } from 'foldkit/struct';
import { initialModel } from '../src/main';
import { Message } from '../src/message';
import { Connection, type Model, Turn } from '../src/model';
import { parseSlash, slashMatches } from '../src/slash';
import { itemsOf } from '../src/transcript';
import { update } from '../src/update';

const live = (overrides: Partial<Model> = {}): Model => ({
  ...modifyFields(initialModel({ now: 1000, phone: false, chat: null, sidebarWidth: 300, sidebarOpen: true, clientId: 'me', theme: 'system', zoom: 1, systemDark: true }), {
    active: () => 'a',
    connection: () => Connection.Live(),
    epoch: () => 2,
  }),
  ...overrides,
});

const step = (model: Model, ...messages: Message[]): Model => messages.reduce((current, message) => update(current, message).model, model);
const commandsOf = (model: Model, message: Message): readonly string[] => (update(model, message).commands ?? []).map((command) => command.name);

describe('slash parsing', () => {
  it('parses a trigger and its rest', () => {
    expect(parseSlash('/compact keep the file list')).toEqual({ trigger: 'compact', rest: 'keep the file list' });
    expect(parseSlash('/compact')).toEqual({ trigger: 'compact', rest: '' });
    expect(parseSlash('hello /compact')).toBeNull();
  });

  it('opens the menu only while typing the trigger', () => {
    expect(slashMatches('/').map((command) => command.trigger)).toEqual(['compact']);
    expect(slashMatches('/co').map((command) => command.trigger)).toEqual(['compact']);
    expect(slashMatches('/compact ')).toEqual([]);
    expect(slashMatches('/zz')).toEqual([]);
    expect(slashMatches('co')).toEqual([]);
  });
});

describe('/compact', () => {
  it('sends a compact frame, clears the draft and marks compacting', () => {
    const before = live({ draft: '/compact focus on the plan' });
    const after = step(before, Message.SubmittedDraft());

    expect(after.compacting).toBe(true);
    expect(after.draft).toBe('');
    expect(commandsOf(before, Message.SubmittedDraft())).toContain('SendCompact');
  });

  it('Enter on a partial trigger completes it instead of sending text', () => {
    const after = step(live({ draft: '/co' }), Message.SubmittedDraft());

    expect(after.draft).toBe('/compact ');
    expect(after.compacting).toBe(false);
  });

  it('refuses while a turn is running', () => {
    const after = step(live({ draft: '/compact', turn: Turn.Streaming({ since: 1, text: '' }) }), Message.SubmittedDraft());

    expect(after.compacting).toBe(false);
    expect(after.notices.at(-1)?.text).toMatch(/Wait for this turn/);
  });

  it('rejects unknown commands without sending them to the model', () => {
    const before = live({ draft: '/nope' });

    expect(commandsOf(before, Message.SubmittedDraft())).not.toContain('SendInput');
    expect(step(before, Message.SubmittedDraft()).notices.at(-1)?.text).toMatch(/Unknown command/);
  });

  it('clears compacting on compaction_end and on an error reply', () => {
    const busy = live({ compacting: true });

    expect(step(busy, Message.ReceivedFrame({ epoch: 2, frame: { type: 'agent', events: [{ type: 'compaction_end' }] } })).compacting).toBe(false);
    const failed = step(busy, Message.ReceivedFrame({ epoch: 2, frame: { type: 'reply', for: 'compact', error: 'nothing to compact' } }));
    expect(failed.compacting).toBe(false);
    expect(failed.notices.at(-1)?.text).toMatch(/nothing to compact/);
  });

  it('auto-compaction from Pi shows as compacting too', () => {
    expect(step(live(), Message.ReceivedFrame({ epoch: 2, frame: { type: 'agent', events: [{ type: 'compaction_start' }] } })).compacting).toBe(true);
  });
});

describe('context frames', () => {
  it('stores usage and the auto-compact threshold', () => {
    const after = step(live(), Message.ReceivedFrame({ epoch: 2, frame: { type: 'context', tokens: 42000, contextWindow: 200000, percent: 21, compactAt: 50000 } }));

    expect(after.context).toEqual({ tokens: 42000, contextWindow: 200000, compactAt: 50000 });
  });

  it('resets when switching chats', () => {
    const withContext = live({ context: { tokens: 1, contextWindow: 2, compactAt: null } });

    expect(step(withContext, Message.ClickedChat({ name: 'b' })).context).toBeNull();
  });

  it('renders compaction entries as a marker item', () => {
    const items = itemsOf([{ id: 1, kind: 'compaction', model: { role: 'compaction', content: 'Summary text', tokensBefore: 90000 } }]);

    expect(items).toEqual([{ _tag: 'Compaction', key: '1:0', summary: 'Summary text', tokensBefore: 90000 }]);
  });
});

describe('missing chat', () => {
  const chat = (name: string) => ({ name, title: name, modelId: 'm', status: 'idle' as const, updatedAt: 1 });

  it('starts a new chat when the open chat is not in the list', () => {
    const before = live({ active: 'gone' });
    const result = update(before, Message.LoadedChats({ chats: [chat('other')] }));

    expect(result.model.active).toBeNull();
    expect((result.commands ?? []).map((command) => command.name)).toContain('CreateChat');
  });

  it('starts a new chat instead of retrying when the socket closes on a deleted chat', () => {
    const before = live({ active: 'gone', chats: { _tag: 'Ready', value: [chat('other')] } as Model['chats'] });
    const result = update(before, Message.SocketClosed({ epoch: 2 }));

    expect(result.model.connection._tag).toBe('Idle');
    expect((result.commands ?? []).map((command) => command.name)).toEqual(['CreateChat']);
  });

  it('keeps retrying while the chat still exists', () => {
    const before = live({ active: 'a', chats: { _tag: 'Ready', value: [chat('a')] } as Model['chats'] });

    expect(update(before, Message.SocketClosed({ epoch: 2 })).model.connection._tag).toBe('Waiting');
  });
});

describe('one new chat at a time', () => {
  it('does not create twice while a create is in flight', () => {
    const first = update(live({ active: null }), Message.ClickedNewChat());
    const second = update(first.model, Message.ClickedNewChat());

    expect((first.commands ?? []).map((command) => command.name)).toEqual(['CreateChat']);
    expect(second.commands ?? []).toEqual([]);
  });

  it('shared screen does not pull back to the deleted chat while creating', () => {
    const creating = live({ active: null, creatingChat: true, screenV: 1 });
    const after = update(creating, Message.ReceivedScreen({ screen: { v: 2, chat: 'gone', draft: '', sidebarOpen: true, sidebarWidth: 300, search: '', following: true, by: 'other', at: 1 } }));

    expect(after.model.active).toBeNull();
  });
});

describe('late chat list', () => {
  it('does not treat a just-created chat as deleted when an older list arrives', () => {
    const created = step(live({ active: null, creatingChat: true }), Message.CreatedChat({ name: 'new' }));
    const result = update(created, Message.LoadedChats({ chats: [{ name: 'other', title: 'o', modelId: 'm', status: 'idle', updatedAt: 1 }] }));

    expect(result.model.active).toBe('new');
    expect((result.commands ?? []).map((command) => command.name)).not.toContain('CreateChat');
  });
});
