import { Effect, Option } from 'effect';
import { Runtime } from 'foldkit';
import { loadSidebar } from './command';
import { Flags, init } from './main';
import { Model } from './model';
import { isPhone, subscriptions } from './subscriptions';
import { update } from './update';
import { view } from './view';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/700.css';
import './style.css';
import './device.css';
import './responsive.css';
import './context.css';

const report = (body: Record<string, unknown>) => {
  const payload = JSON.stringify({ ...body, agent: navigator.userAgent, path: globalThis.location.href, at: Date.now() });

  navigator.sendBeacon('/api/crash', new Blob([payload], { type: 'application/json' }));
};

globalThis.addEventListener('error', (event) =>
  report({ kind: 'error', error: String(event.message), stack: String(event.error?.stack ?? '').slice(0, 1500) }),
);
globalThis.addEventListener('unhandledrejection', (event) =>
  report({ kind: 'rejection', error: String(event.reason?.message ?? event.reason), stack: String(event.reason?.stack ?? '').slice(0, 1500) }),
);

const themeFrom = (value: string | null): 'system' | 'light' | 'dark' =>
  value === 'light' || value === 'dark' ? value : 'system';

const zoomFrom = (value: string | null): number => {
  const parsed = Number(value);

  return Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 2 ? parsed : 1;
};

const flags = Effect.sync(() => {
  const saved = loadSidebar();

  return {
    now: Date.now(),
    phone: isPhone(),
    chat: new URLSearchParams(globalThis.location.search).get('chat'),
    sidebarWidth: saved.width,
    sidebarOpen: saved.open,
    zoom: zoomFrom(globalThis.localStorage.getItem('lab.zoom')),
    theme: themeFrom(globalThis.localStorage.getItem('lab.theme')),
    systemDark: globalThis.matchMedia('(prefers-color-scheme: dark)').matches,
    clientId: `${navigator.userAgent.includes('luakit') ? 'kiosk' : 'web'}-${Math.random().toString(36).slice(2, 8)}`,
  };
});

const application = Runtime.makeApplication({
  Model,
  Flags,
  init,
  update,
  view,
  subscriptions,
  container: document.getElementById('root'),
  devTools: false,
  crash: {
    report: ({ error, message }) =>
      report({
        kind: 'crash',
        error: error.message,
        stack: (error.stack ?? '').slice(0, 1500),
        message: Option.match(message, { onNone: () => null, onSome: (each) => each._tag }),
      }),
    view: ({ error }, h) => ({
      title: 'ilab · crashed',
      body: h.div([h.Class('crash'), h.Role('alert')], [
        h.pre([h.Class('ascii')], ['segfault (core dumped)']),
        h.h1([], ['The chat stopped.']),
        h.p([], ['The error was sent to the host log. Your chats are safe on disk.']),
        h.pre([h.Class('crash-detail')], [error.message]),
        h.a([h.Href('/'), h.Class('btn primary')], ['reload']),
      ]),
    }),
  },
});

Runtime.run(application, { flags });
