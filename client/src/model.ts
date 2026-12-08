import { Theme } from '../../shared/screen';
import { Schema } from 'effect';
import { defineTaggedUnion } from 'foldkit/schema';
import { ChatMeta, Entry, LabModel } from './protocol';

export const Remote = <A extends Schema.Top>(value: A) =>
  defineTaggedUnion({
    Loading: {},
    Failed: { reason: Schema.String },
    Ready: { value },
  });

export const ChatsState = Remote(Schema.Array(ChatMeta));
export type ChatsState = typeof ChatsState.Type;

export const ModelsState = Remote(Schema.Array(LabModel));
export type ModelsState = typeof ModelsState.Type;

export const Connection = defineTaggedUnion({
  Idle: {},
  Connecting: { attempt: Schema.Number },
  Live: {},
  Waiting: { attempt: Schema.Number, retryInMs: Schema.Number },
  Offline: { attempts: Schema.Number },
});
export type Connection = typeof Connection.Type;

export const Turn = defineTaggedUnion({
  Idle: {},
  Sending: { since: Schema.Number },
  Streaming: { since: Schema.Number, text: Schema.String },
  Stopping: { since: Schema.Number },
});
export type Turn = typeof Turn.Type;

export const Sidebar = defineTaggedUnion({
  Docked: { width: Schema.Number },
  Hidden: { width: Schema.Number },
  Overlay: { width: Schema.Number },
});
export type Sidebar = typeof Sidebar.Type;

export const ContextUsage = Schema.Struct({
  tokens: Schema.NullOr(Schema.Number),
  contextWindow: Schema.Number,
  compactAt: Schema.NullOr(Schema.Number),
});
export type ContextUsage = typeof ContextUsage.Type;

export const Notice = Schema.Struct({ id: Schema.Number, text: Schema.String, tone: Schema.Literals(['info', 'error']) });
export type Notice = typeof Notice.Type;

export const Model = Schema.Struct({
  now: Schema.Number,
  phone: Schema.Boolean,
  chats: ChatsState,
  models: ModelsState,
  active: Schema.NullOr(Schema.String),
  meta: Schema.NullOr(ChatMeta),
  entries: Schema.Array(Entry),
  connection: Connection,
  epoch: Schema.Number,
  turn: Turn,
  draft: Schema.String,
  search: Schema.String,
  sidebar: Sidebar,
  following: Schema.Boolean,
  notices: Schema.Array(Notice),
  noticeSeq: Schema.Number,
  clientId: Schema.String,
  theme: Theme,
  zoom: Schema.Number,
  systemDark: Schema.Boolean,
  screenEpoch: Schema.Number,
  screenLive: Schema.Boolean,
  screenV: Schema.Number,
  viewers: Schema.Number,
  pendingChat: Schema.NullOr(Schema.String),
  context: Schema.NullOr(ContextUsage),
  compacting: Schema.Boolean,
  slashIndex: Schema.Number,
  creatingChat: Schema.Boolean,
  createdChat: Schema.NullOr(Schema.String),
});
export type Model = typeof Model.Type;

export const SIDEBAR_DEFAULT = 300;
export const SIDEBAR_MIN = 220;
export const SIDEBAR_MAX = 520;
export const SIDEBAR_STEP = 16;
export const MAX_ATTEMPTS = 6;

export const retryDelay = (attempt: number): number => Math.min(15000, 500 * 2 ** Math.max(0, attempt - 1));
