import { DurableObject } from 'cloudflare:workers';
import { Schema } from 'effect';
import { applyPatch, initialScreen, Screen, ScreenIn, type ScreenOut } from '../../shared/screen';

const decodeIn = Schema.decodeUnknownOption(Schema.fromJsonString(ScreenIn));
const decodeStored = Schema.decodeUnknownOption(Screen);

const PERSIST_IDLE_MS = 1500;
const PERSIST_MAX_WAIT_MS = 15000;

export class ScreenDO extends DurableObject {
  private screen: Screen | undefined;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private unsavedSince: number | undefined;

  private persistNow(): void {
    clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    this.unsavedSince = undefined;
    if (this.screen !== undefined) this.ctx.storage.kv.put('screen', this.screen);
  }

  private persistWhenIdle(): void {
    const now = Date.now();
    this.unsavedSince ??= now;
    if (now - this.unsavedSince >= PERSIST_MAX_WAIT_MS) return this.persistNow();
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.persistNow(), PERSIST_IDLE_MS);
  }

  private current(): Screen {
    if (this.screen !== undefined) return this.screen;

    const stored = decodeStored(this.ctx.storage.kv.get('screen'));

    this.screen = stored._tag === 'Some' ? stored.value : initialScreen();

    return this.screen;
  }

  private send(socket: WebSocket, out: ScreenOut): void {
    try {
      socket.send(JSON.stringify(out));
    } catch {
      socket.close(1011, 'send failed');
    }
  }

  private broadcast(out: ScreenOut): void {
    for (const socket of this.ctx.getWebSockets()) this.send(socket, out);
  }

  private viewers(): void {
    this.broadcast({ type: 'viewers', count: this.ctx.getWebSockets().length });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return Response.json(this.current());

    const { 0: client, 1: server } = new WebSocketPair();

    this.ctx.acceptWebSocket(server);
    this.send(server, { type: 'screen', screen: this.current() });
    this.viewers();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const decoded = decodeIn(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));

    if (decoded._tag === 'None') return;

    const message = decoded.value;

    if (message.type === 'hello') {
      this.send(socket, { type: 'screen', screen: this.current() });
      return;
    }

    const next = applyPatch(this.current(), message.patch, message.client, Date.now());

    this.screen = next;
    this.broadcast({ type: 'screen', screen: next });
    this.persistWhenIdle();
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    socket.close();
    this.viewers();
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    socket.close(1011, 'error');
    this.viewers();
  }
}
