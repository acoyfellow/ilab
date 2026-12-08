import { Duration, Effect, Queue, Schema, Stream } from 'effect';
import { Subscription } from 'foldkit';
import { Message } from './message';
import { type Model, SIDEBAR_MAX, SIDEBAR_MIN } from './model';
import { screenSocket } from './screen-socket';
import { turnSocket } from './socket';

const PHONE_QUERY = '(max-width: 760px)';
const FOLLOW_SLACK = 48;

const listen = <A>(
  target: EventTarget,
  type: string,
  toMessage: (event: Event) => A | null,
  options?: AddEventListenerOptions,
): Stream.Stream<A> =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (event: Event) => {
          const message = toMessage(event);

          if (message !== null) Queue.offerUnsafe(queue, message);
        };

        target.addEventListener(type, listener, options);

        return listener;
      }),
      (listener) => Effect.sync(() => target.removeEventListener(type, listener, options)),
    ).pipe(Effect.andThen(Effect.never)),
  );

const atBottom = (element: HTMLElement): boolean =>
  element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK;

const scrolls = listen(
  document,
  'scroll',
  (event) => {
    const target = event.target;

    return target instanceof HTMLElement && target.id === 'log' ? Message.ScrolledLog({ atBottom: atBottom(target) }) : null;
  },
  { capture: true, passive: true },
);

const zoomNow = (): number => Number(getComputedStyle(document.documentElement).getPropertyValue('--zoom')) || 1;

const clampSide = (x: number): number => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, x / zoomNow())));

const drags: Stream.Stream<Message> = Stream.callback<Message>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let dragging = false;
      let width = 0;
      let frame = 0;
      const app = () => document.querySelector<HTMLElement>('.app');
      const paint = () => {
        frame = 0;
        app()?.style.setProperty('--side', `${width}px`);
      };
      const down = (event: PointerEvent) => {
        if (!(event.target instanceof HTMLElement) || event.target.id !== 'sidebar-resizer') return;
        dragging = true;
        width = clampSide(event.clientX);
        event.target.setPointerCapture(event.pointerId);
        document.body.classList.add('resizing');
      };
      const move = (event: PointerEvent) => {
        if (!dragging) return;
        width = clampSide(event.clientX);
        if (frame === 0) frame = requestAnimationFrame(paint);
      };
      const up = () => {
        if (!dragging) return;
        dragging = false;
        if (frame !== 0) cancelAnimationFrame(frame);
        paint();
        document.body.classList.remove('resizing');
        Queue.offerUnsafe(queue, Message.ResizedSidebar({ width }));
      };

      document.addEventListener('pointerdown', down);
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);

      return { down, move, up };
    }),
    ({ down, move, up }) =>
      Effect.sync(() => {
        document.removeEventListener('pointerdown', down);
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
      }),
  ).pipe(Effect.andThen(Effect.never)),
);

const viewport: Stream.Stream<Message> = Stream.callback<Message>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const query = globalThis.matchMedia(PHONE_QUERY);
      const change = () => Queue.offerUnsafe(queue, Message.ChangedViewport({ phone: query.matches }));

      query.addEventListener('change', change);

      return { query, change };
    }),
    ({ query, change }) => Effect.sync(() => query.removeEventListener('change', change)),
  ).pipe(Effect.andThen(Effect.never)),
);

const shortcuts = listen(globalThis, 'keydown', (event) => {
  const key = event as KeyboardEvent;

  if ((key.ctrlKey || key.metaKey) && key.key.toLowerCase() === 'b') {
    key.preventDefault();

    return Message.ClickedToggleSidebar();
  }

  if ((key.ctrlKey || key.metaKey) && !key.altKey && ['=', '+', '-', '_', '0'].includes(key.key)) {
    key.preventDefault();

    return Message.PressedZoom({ step: key.key === '0' ? 0 : key.key === '-' || key.key === '_' ? -1 : 1 });
  }

  if (key.key === 'Escape' && document.querySelector('.sidebar.overlay') !== null) return Message.ClickedScrim();

  return null;
});

export const isPhone = (): boolean => globalThis.matchMedia(PHONE_QUERY).matches;

export const subscriptions = Subscription.make<Model, Message>()((entry) => ({
  socket: entry(
    { name: Schema.NullOr(Schema.String), epoch: Schema.Number },
    {
      modelToDependencies: (model) => ({
        name: model.connection._tag === 'Connecting' || model.connection._tag === 'Live' ? model.active : null,
        epoch: model.epoch,
      }),
      dependenciesToStream: ({ name, epoch }) => (name === null ? Stream.empty : turnSocket(name, epoch)),
    },
  ),
  screen: entry(
    { epoch: Schema.Number },
    { modelToDependencies: (model) => ({ epoch: model.screenEpoch }), dependenciesToStream: ({ epoch }) => screenSocket(epoch) },
  ),
  scroll: entry({ on: Schema.Boolean }, { modelToDependencies: () => ({ on: true }), dependenciesToStream: () => scrolls }),
  drag: entry({ on: Schema.Boolean }, { modelToDependencies: (model) => ({ on: !model.phone }), dependenciesToStream: ({ on }) => (on ? drags : Stream.empty) }),
  viewport: entry({ on: Schema.Boolean }, { modelToDependencies: () => ({ on: true }), dependenciesToStream: () => viewport }),
  keys: entry({ on: Schema.Boolean }, { modelToDependencies: () => ({ on: true }), dependenciesToStream: () => shortcuts }),
  clock: entry(
    { fast: Schema.Boolean },
    {
      modelToDependencies: (model) => ({ fast: model.turn._tag !== 'Idle' }),
      dependenciesToStream: ({ fast }) =>
        Stream.tick(fast ? Duration.seconds(1) : Duration.seconds(30)).pipe(Stream.map(() => Message.Ticked({ now: Date.now() }))),
    },
  ),
}));
