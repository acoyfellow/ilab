import { Effect, Option, Queue, Schema, Stream } from 'effect';
import { type ScreenPatch, ScreenOut } from '../../shared/screen';
import { Message } from './message';

const decodeOut = Schema.decodeUnknownOption(Schema.fromJsonString(ScreenOut));

let current: { readonly epoch: number; readonly socket: WebSocket } | null = null;

const url = (): string => `${globalThis.location.protocol === 'https:' ? 'wss' : 'ws'}://${globalThis.location.host}/screen`;

export const sendPatch = (client: string, patch: ScreenPatch): boolean => {
  if (current === null || current.socket.readyState !== WebSocket.OPEN) return false;
  current.socket.send(JSON.stringify({ type: 'set', client, patch }));

  return true;
};

export const screenSocket = (epoch: number): Stream.Stream<Message> =>
  Stream.callback<Message>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const socket = new WebSocket(url());
        const live = { epoch, socket };

        current = live;
        socket.onopen = () => Queue.offerUnsafe(queue, Message.ScreenOpened({ epoch }));
        socket.onmessage = (incoming: MessageEvent) =>
          Option.match(decodeOut(String(incoming.data)), {
            onNone: () => undefined,
            onSome: (out) =>
              Queue.offerUnsafe(
                queue,
                out.type === 'screen' ? Message.ReceivedScreen({ screen: out.screen }) : Message.ReceivedViewers({ count: out.count }),
              ),
          });
        socket.onclose = () => {
          if (current === live) current = null;
          Queue.offerUnsafe(queue, Message.ScreenClosed({ epoch }));
        };

        return live;
      }),
      (live) =>
        Effect.sync(() => {
          if (current === live) current = null;
          live.socket.onclose = null;
          live.socket.close();
        }),
    ).pipe(Effect.andThen(Effect.never)),
  );
