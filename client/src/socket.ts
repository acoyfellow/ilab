import { Effect, Option, Queue, Stream } from 'effect';
import { Message } from './message';
import { type ClientFrame, decodeFrame } from './protocol';

type Live = { readonly epoch: number; readonly socket: WebSocket };

let current: Live | null = null;

export const socketUrl = (name: string): string => {
  const scheme = globalThis.location.protocol === 'https:' ? 'wss' : 'ws';

  return `${scheme}://${globalThis.location.host}/turn?name=${encodeURIComponent(name)}`;
};

export const sendFrame = (frame: ClientFrame): boolean => {
  if (current === null || current.socket.readyState !== WebSocket.OPEN) return false;
  current.socket.send(JSON.stringify(frame));

  return true;
};

export const turnSocket = (name: string, epoch: number): Stream.Stream<Message> =>
  Stream.callback<Message>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const socket = new WebSocket(socketUrl(name));
        const live = { epoch, socket };

        current = live;
        socket.onopen = () => Queue.offerUnsafe(queue, Message.SocketOpened({ epoch }));
        socket.onmessage = (incoming: MessageEvent) =>
          Option.match(decodeFrame(String(incoming.data)), {
            onNone: () => undefined,
            onSome: (frame) => Queue.offerUnsafe(queue, Message.ReceivedFrame({ epoch, frame })),
          });
        socket.onclose = () => {
          if (current === live) current = null;
          Queue.offerUnsafe(queue, Message.SocketClosed({ epoch }));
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
