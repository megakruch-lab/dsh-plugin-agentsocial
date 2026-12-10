// Тест инструмента agentsocial_metrics: snapshot/list + автосъём по turn/end.
// Фиктивный ctx/сессия — без реального сервера и харнесса.
// Запуск: node test-metrics.mjs

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.js';

const tools = [];
const sections = [];
const listeners = {};
const scopeDisposers = [];
const fakeScope = {
  effect(cb) {
    const dispose = cb();
    if (typeof dispose === 'function') scopeDisposers.push(dispose);
    return dispose;
  },
  on(name, handler) {
    listeners[name] = handler;
    return () => {
      delete listeners[name];
    };
  },
};
const fakeCtx = {
  tools: { register(tool) { tools.push(tool); return () => {}; } },
  systemPrompt: { section(s) { sections.push(s); return () => {}; } },
  inject(_deps, cb) {
    cb(fakeScope);
    return () => {};
  },
  fiber: { entry: undefined },
  get() {
    return undefined;
  },
  // Харнесс выставляет tokenMeter необязательно — имитируемpresence.
  tokenMeter: {
    measure() {
      return { totalTokens: 4321, surfaceTokens: 1000, baseline: { kind: 'usage', tokens: 3000 } };
    },
    contextPressure() {
      return { pressureTokens: 5000, contextWindow: 200_000 };
    },
  },
};

const cwd = await mkdtemp(path.join(tmpdir(), 'agentsocial-metrics-'));
try {
  const disposers = apply(fakeCtx, {});
  const metricsTool = tools.find((t) => t.name === 'agentsocial_metrics');
  if (!metricsTool) throw new Error('agentsocial_metrics не зарегистрирован');

  const events = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'step/start', time: 1100, data: { turn: 1, step: 1 } },
    { type: 'tool/call', time: 1200, data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' } },
    { type: 'tool/result', time: 1300, data: { turn: 1, step: 1, message: { role: 'tool', isError: true }, error: { name: 'E', code: 'x' } } },
    { type: 'assistant/message', time: 1400, data: { turn: 1, step: 1, message: { role: 'assistant' }, usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140, cacheReadTokens: 10, reasoningTokens: 5 } } },
    { type: 'turn/end', time: 1500, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'step/start', time: 1600, data: { turn: 2, step: 1 } },
    { type: 'assistant/message', time: 1700, data: { turn: 2, step: 1, message: { role: 'assistant' }, usage: { inputTokens: 200, outputTokens: 60, totalTokens: 260 } } },
    { type: 'turn/end', time: 1800, data: { turn: 2, reason: { kind: 'completed' } } },
  ];
  const session = {
    id: 'sess-metrics-test',
    header: {
      id: 'sess-metrics-test',
      cwd,
      createdAt: 1000,
      parentSession: 'parent-1',
      origin: 'subagent',
      agentPreset: 'preset-x',
    },
    ownEvents: () => events,
    snapshotEvents: () => events,
    requestContext: () => ({ provider: 'p1', model: 'm1', contextWindow: 200_000 }),
  };
  const exec = { agent: { session } };

  // --- snapshot ---
  const snap = await metricsTool.execute({ action: 'snapshot', label: 'ab-baseline' }, exec);
  if (!snap.ok) throw new Error(`snapshot не ok: ${snap.reason}`);
  const m = snap.metrics;
  const checks = [
    ['turns', m.turns, 2],
    ['steps', m.steps, 2],
    ['assistant_messages', m.assistant_messages, 2],
    ['tool_calls', m.tool_calls, 1],
    ['tool_errors', m.tool_errors, 1],
    ['usage.inputTokens', m.usage?.inputTokens, 300],
    ['usage.outputTokens', m.usage?.outputTokens, 100],
    ['usage.totalTokens', m.usage?.totalTokens, 400],
    ['usage.cacheReadTokens', m.usage?.cacheReadTokens, 10],
    ['usage.reasoningTokens', m.usage?.reasoningTokens, 5],
    ['context.totalTokens', m.context?.totalTokens, 4321],
    ['context.pressureTokens', m.context?.pressureTokens, 5000],
    ['context.contextWindow', m.context?.contextWindow, 200_000],
    ['duration_s', m.duration_s, 1],
    ['parent_session', m.parent_session, 'parent-1'],
    ['origin', m.origin, 'subagent'],
    ['model.model', m.model?.model, 'm1'],
  ];
  for (const [name, got, want] of checks) {
    if (got !== want) throw new Error(`${name}: получено ${JSON.stringify(got)}, ожидалось ${want}`);
  }
  const doc = JSON.parse(await readFile(path.join(cwd, '.agentsocial', 'metrics', 'sess-metrics-test.json'), 'utf8'));
  if (doc.label !== 'ab-baseline') throw new Error(`label: ${doc.label}`);
  if (doc.session_id !== 'sess-metrics-test') throw new Error('session_id не совпал');

  // --- list ---
  const list = await metricsTool.execute({ action: 'list' }, exec);
  if (!list.ok || list.items.length !== 1) throw new Error(`list: ${JSON.stringify(list).slice(0, 200)}`);
  if (list.items[0].label !== 'ab-baseline' || list.items[0].turns !== 2) {
    throw new Error('list: поля не совпали');
  }

  // --- автосъём по session/event turn/end ---
  const handler = listeners['session/event'];
  if (!handler) throw new Error('слушатель session/event не подписан');
  handler(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await new Promise((r) => setTimeout(r, 2500)); // дебаунс 1.5 с
  const doc2 = JSON.parse(await readFile(path.join(cwd, '.agentsocial', 'metrics', 'sess-metrics-test.json'), 'utf8'));
  if (doc2.label !== 'ab-baseline') throw new Error(`автосъём затёр label: ${doc2.label}`);
  if (doc2.saved_at === doc.saved_at) throw new Error('автосъём не обновил saved_at');

  // guide-секция содержит пункт про метрики
  const guide = sections.find((s) => s.name === 'agentsocial:guide');
  const text = Array.isArray(guide?.text) ? guide.text.join('\n') : String(guide?.text ?? guide?.content ?? '');
  if (!text.includes('agentsocial_metrics')) throw new Error('guide-секция не упоминает agentsocial_metrics');

  console.log('test-metrics: OK (snapshot/list/автосъём/guide)');
} finally {
  await rm(cwd, { recursive: true, force: true });
}
