import { Schema } from 'effect';
import { Theme } from '../../shared/screen';
import type { Runtime } from 'foldkit';
import { LoadChats, LoadModels } from './command';
import type { Message } from './message';
import { ChatsState, Connection, type Model, ModelsState, Sidebar, Turn } from './model';

export const Flags = Schema.Struct({
  now: Schema.Number,
  phone: Schema.Boolean,
  chat: Schema.NullOr(Schema.String),
  sidebarWidth: Schema.Number,
  sidebarOpen: Schema.Boolean,
  clientId: Schema.String,
  theme: Theme,
  zoom: Schema.Number,
  systemDark: Schema.Boolean,
});
export type Flags = typeof Flags.Type;

export const initialModel = (flags: Flags): Model => ({
  now: flags.now,
  phone: flags.phone,
  chats: ChatsState.Loading(),
  models: ModelsState.Loading(),
  active: null,
  meta: null,
  entries: [],
  connection: Connection.Idle(),
  epoch: 1,
  turn: Turn.Idle(),
  draft: '',
  search: '',
  sidebar: flags.phone
    ? Sidebar.Hidden({ width: flags.sidebarWidth })
    : flags.sidebarOpen
      ? Sidebar.Docked({ width: flags.sidebarWidth })
      : Sidebar.Hidden({ width: flags.sidebarWidth }),
  following: true,
  notices: [],
  noticeSeq: 0,
  clientId: flags.clientId,
  theme: flags.theme,
  zoom: flags.zoom,
  systemDark: flags.systemDark,
  screenEpoch: 1,
  screenLive: false,
  screenV: -1,
  viewers: 0,
  pendingChat: flags.chat,
  context: null,
  compacting: false,
  slashIndex: 0,
  creatingChat: false,
  createdChat: null,
});

export const init: Runtime.ApplicationInit<Model, Message, Flags> = (flags) => ({
  model: initialModel(flags),
  commands: [LoadChats(), LoadModels()],
});
