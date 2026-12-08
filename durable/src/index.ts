import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import type { Conversation, Cursor } from '@earendil-works/pi-durable';
import { openDurableObjectSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/cloudflare';
import { Agent, getAgentByName } from 'agents';
import type { Connection, WSMessage } from 'agents';
import { DEFAULT_MODEL_ID, findModel, LAB_MODELS, labProviders, providerFor } from './model';
import type { ScreenDO } from './screen';

export { ScreenDO } from './screen';

type Env = {
  readonly PI_AGENT: DurableObjectNamespace<PiAgent>;
  readonly SCREEN: DurableObjectNamespace<ScreenDO>;
  readonly LOCAL_LLM_URL: string;
  readonly RELAY_URL: string;
};

type ChatStatus = 'idle' | 'working' | 'failed';

type ChatMeta = {
  readonly name: string;
  readonly title: string;
  readonly modelId: string;
  readonly status: ChatStatus;
  readonly updatedAt: number;
};

const MAX_INPUT_CHARS = 20000;
const INSTRUCTIONS = 'You are the ilab assistant. Answer in GitHub-flavoured markdown. Be concise and concrete.';

interface Session {
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly context: Context;
  readonly stream: { stop(): Promise<unknown> };
}

export class PiAgent extends Agent<Env> {
  private session: Session | undefined;
  private readonly sockets = new Map<Connection, { cursor: Cursor | undefined }>();

  private meta(): ChatMeta {
    return (
      this.ctx.storage.kv.get<ChatMeta>('meta') ?? { name: this.name, title: 'New chat', modelId: DEFAULT_MODEL_ID, status: 'idle', updatedAt: Date.now() }
    );
  }

  private saveMeta(change: Partial<ChatMeta>): ChatMeta {
    const next = { ...this.meta(), ...change, updatedAt: Date.now() };
    this.ctx.storage.kv.put('meta', next);
    this.broadcast(JSON.stringify({ type: 'meta', meta: next }));
    return next;
  }

  private async openSession(): Promise<Session> {
    if (this.session) return this.session;

    const models = createModels();
    for (const provider of labProviders(this.env)) models.setProvider(provider);

    const harness = await Harness.open(await openDurableObjectSqliteStorage(this.ctx.storage), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    const model = findModel(this.meta().modelId) ?? findModel(DEFAULT_MODEL_ID)!;
    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: providerFor(model), modelId: model.id }, instructions: INSTRUCTIONS },
    });

    harness.resume();

    const stream = await conversation.watch(BACKGROUND_CONTEXT);
    stream.start(async (call) => {
      if (call.kind !== 'value') return;
      for (const [connection, state] of this.sockets) {
        if (connection.readyState !== 1) continue;
        await this.replay(connection, state);
      }
    });

    this.session = { harness, conversation, context: BACKGROUND_CONTEXT, stream };
    return this.session;
  }

  private async replay(connection: Connection, state: { cursor: Cursor | undefined }): Promise<void> {
    const { conversation, context } = await this.openSession();
    const page = await conversation.entries({}, 500, state.cursor, context);
    connection.send(JSON.stringify({ type: 'history', entries: page.items, cursor: page.next ?? null, meta: this.meta() }));
    state.cursor = page.next ?? state.cursor;
  }

  async onConnect(connection: Connection): Promise<void> {
    const state: { cursor: Cursor | undefined } = { cursor: undefined };
    this.sockets.set(connection, state);
    await this.replay(connection, state);
  }

  async onMessage(connection: Connection, message: WSMessage): Promise<void> {
    const data = JSON.parse(message as string) as { type?: string; content?: string; modelId?: string; title?: string };

    if (data.type === 'input') {
      const content = (data.content ?? '').slice(0, MAX_INPUT_CHARS);
      if (content.trim() === '') return;
      const { conversation, context } = await this.openSession();
      const meta = this.meta();
      this.saveMeta({ status: 'working', title: meta.title === 'New chat' ? content.slice(0, 60) : meta.title });
      try {
        const submission = await conversation.submit({ type: 'input', content }, context);
        await submission.wait(context);
        await conversation.waitForIdle(context);
        this.saveMeta({ status: 'idle' });
      } catch (error) {
        this.saveMeta({ status: 'failed' });
        connection.send(JSON.stringify({ type: 'error', message: String((error as Error)?.message ?? error) }));
      }
      const state = this.sockets.get(connection);
      if (state) await this.replay(connection, state);
      return;
    }

    if (data.type === 'model') {
      const model = findModel(data.modelId ?? '');
      if (!model) return;
      const { conversation, context } = await this.openSession();
      await conversation.configure({ model: { provider: providerFor(model), modelId: model.id } }, context);
      this.saveMeta({ modelId: model.id });
      return;
    }

    if (data.type === 'rename' && typeof data.title === 'string') {
      this.saveMeta({ title: data.title.slice(0, 120) });
      return;
    }

    if (data.type === 'abort') {
      const { conversation, context } = await this.openSession();
      await conversation.abort(context, {});
      this.saveMeta({ status: 'idle' });
    }
  }

  async onClose(connection: Connection): Promise<void> {
    this.sockets.delete(connection);
  }

  async describe(): Promise<ChatMeta> {
    return this.meta();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') return Response.json({ durable: true, models: LAB_MODELS.length });

    if (url.pathname === '/models') return Response.json({ models: LAB_MODELS });

    if (url.pathname === '/turn' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const name = url.searchParams.get('name') ?? '';
      if (!/^[\w-]{1,64}$/.test(name)) return new Response('bad name', { status: 400 });
      const agent = await getAgentByName(env.PI_AGENT, name);
      return agent.fetch(request);
    }

    if (url.pathname === '/screen') return env.SCREEN.get(env.SCREEN.idFromName('ilab')).fetch(request);

    if (url.pathname === '/meta') {
      const name = url.searchParams.get('name') ?? '';
      if (!/^[\w-]{1,64}$/.test(name)) return new Response('bad name', { status: 400 });
      const agent = await getAgentByName(env.PI_AGENT, name);
      return Response.json(await agent.describe());
    }

    return new Response('GET /health, /models, /meta?name=, WS /turn?name=', { status: 404 });
  },
};
