import { Schema } from 'effect';

export const SIDEBAR_MIN = 220;
export const SIDEBAR_MAX = 520;
export const SIDEBAR_DEFAULT = 300;
export const DRAFT_MAX = 20000;
export const SEARCH_MAX = 200;

export const Theme = Schema.Literals(['system', 'light', 'dark']);
export type Theme = typeof Theme.Type;

export const Screen = Schema.Struct({
  v: Schema.Number,
  chat: Schema.NullOr(Schema.String),
  draft: Schema.String,
  sidebarOpen: Schema.Boolean,
  sidebarWidth: Schema.Number,
  search: Schema.String,
  following: Schema.Boolean,
  theme: Schema.optional(Theme),
  by: Schema.String,
  at: Schema.Number,
});
export type Screen = typeof Screen.Type;

export const ScreenPatch = Schema.Struct({
  chat: Schema.optional(Schema.NullOr(Schema.String)),
  draft: Schema.optional(Schema.String),
  sidebarOpen: Schema.optional(Schema.Boolean),
  sidebarWidth: Schema.optional(Schema.Number),
  search: Schema.optional(Schema.String),
  following: Schema.optional(Schema.Boolean),
  theme: Schema.optional(Theme),
});
export type ScreenPatch = typeof ScreenPatch.Type;

export const ScreenIn = Schema.Union([
  Schema.Struct({ type: Schema.Literal('set'), patch: ScreenPatch, client: Schema.String }),
  Schema.Struct({ type: Schema.Literal('hello'), client: Schema.String }),
]);
export type ScreenIn = typeof ScreenIn.Type;

export const ScreenOut = Schema.Union([
  Schema.Struct({ type: Schema.Literal('screen'), screen: Screen }),
  Schema.Struct({ type: Schema.Literal('viewers'), count: Schema.Number }),
]);
export type ScreenOut = typeof ScreenOut.Type;

export const initialScreen = (): Screen => ({
  v: 0,
  chat: null,
  draft: '',
  sidebarOpen: true,
  sidebarWidth: SIDEBAR_DEFAULT,
  search: '',
  following: true,
  theme: 'system',
  by: 'server',
  at: 0,
});

const CHAT_NAME = /^[\w-]{1,64}$/;

const clamp = (value: number, low: number, high: number): number => Math.round(Math.min(high, Math.max(low, value)));

export const applyPatch = (screen: Screen, patch: ScreenPatch, by: string, at: number): Screen => {
  const chat = patch.chat === undefined ? screen.chat : patch.chat !== null && !CHAT_NAME.test(patch.chat) ? screen.chat : patch.chat;
  const switched = chat !== screen.chat;

  return {
    v: screen.v + 1,
    chat,
    draft: patch.draft !== undefined ? patch.draft.slice(0, DRAFT_MAX) : switched ? '' : screen.draft,
    sidebarOpen: patch.sidebarOpen ?? screen.sidebarOpen,
    sidebarWidth: patch.sidebarWidth === undefined ? screen.sidebarWidth : clamp(patch.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX),
    search: patch.search === undefined ? screen.search : patch.search.slice(0, SEARCH_MAX),
    following: patch.following ?? (switched ? true : screen.following),
    theme: patch.theme ?? screen.theme ?? 'system',
    by,
    at,
  };
};
