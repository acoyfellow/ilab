import { Schema } from 'effect';

export const ModelGroup = Schema.Literals(['local', 'remote', 'gateway']);
export type ModelGroup = typeof ModelGroup.Type;

export const LabModel = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  group: ModelGroup,
  tools: Schema.Boolean,
  images: Schema.Boolean,
  contextWindow: Schema.Number,
  loaded: Schema.Boolean,
});
export type LabModel = typeof LabModel.Type;

export const ModelList = Schema.Struct({ models: Schema.Array(LabModel) });

export const ChatStatus = Schema.Literals(['idle', 'working', 'failed']);
export type ChatStatus = typeof ChatStatus.Type;

export const ChatMeta = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  modelId: Schema.String,
  status: ChatStatus,
  updatedAt: Schema.Number,
});
export type ChatMeta = typeof ChatMeta.Type;

export const ChatList = Schema.Struct({ chats: Schema.Array(ChatMeta) });
export const CreatedChat = Schema.Struct({ name: Schema.String });

const TextBlock = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String });
const ThinkingBlock = Schema.Struct({ type: Schema.Literal('thinking'), thinking: Schema.String });
const ToolCallBlock = Schema.Struct({
  type: Schema.Literal('toolCall'),
  id: Schema.String,
  name: Schema.String,
  arguments: Schema.Unknown,
});
const OtherBlock = Schema.Struct({ type: Schema.String });

export const ContentBlock = Schema.Union([TextBlock, ThinkingBlock, ToolCallBlock, OtherBlock]);
export type ContentBlock = typeof ContentBlock.Type;

export const PiMessage = Schema.Struct({
  role: Schema.String,
  content: Schema.optional(Schema.Union([Schema.String, Schema.Array(ContentBlock)])),
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  stopReason: Schema.optional(Schema.String),
  errorMessage: Schema.optional(Schema.String),
  toolCallId: Schema.optional(Schema.String),
  toolName: Schema.optional(Schema.String),
  isError: Schema.optional(Schema.Boolean),
  tokensBefore: Schema.optional(Schema.Number),
});
export type PiMessage = typeof PiMessage.Type;

export const Entry = Schema.Struct({
  id: Schema.Union([Schema.Number, Schema.String]),
  kind: Schema.String,
  model: Schema.optional(Schema.Union([PiMessage, Schema.Array(PiMessage)])),
});
export type Entry = typeof Entry.Type;

export const AgentEvent = Schema.Struct({
  type: Schema.String,
  assistantMessageEvent: Schema.optional(
    Schema.Struct({ type: Schema.String, delta: Schema.optional(Schema.String) }),
  ),
});
export type AgentEvent = typeof AgentEvent.Type;

export const ServerFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('history'),
    entries: Schema.Array(Entry),
    meta: Schema.optional(ChatMeta),
  }),
  Schema.Struct({ type: Schema.Literal('agent'), events: Schema.Array(AgentEvent) }),
  Schema.Struct({ type: Schema.Literal('meta'), meta: ChatMeta }),
  Schema.Struct({ type: Schema.Literal('error'), message: Schema.String }),
  Schema.Struct({
    type: Schema.Literal('context'),
    tokens: Schema.NullOr(Schema.Number),
    contextWindow: Schema.Number,
    percent: Schema.NullOr(Schema.Number),
    compactAt: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
  Schema.Struct({ type: Schema.Literal('reply'), for: Schema.String, error: Schema.optional(Schema.String) }),
  Schema.Struct({ type: Schema.String }),
]);
export type ServerFrame = typeof ServerFrame.Type;

export const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(ServerFrame));

export type ClientFrame =
  | { readonly type: 'input'; readonly content: string }
  | { readonly type: 'abort' }
  | { readonly type: 'model'; readonly modelId: string }
  | { readonly type: 'rename'; readonly title: string }
  | { readonly type: 'compact'; readonly instructions: string };
