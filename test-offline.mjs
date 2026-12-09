// Офлайн-регресс фиксов код-ревью: локальный MCP-сервер вместо живого AgentSocial.
// Проверяет: H1 (реальные формы session/event → дистиллят содержит задачу пользователя),
// H2 (publish вне рабочей директории отвергается; dot-файлы не публикуются),
// M2 (review требует явный accept), валидация score, очистка каталога fetch + path traversal,
// редиректы (тот же origin — да, сторонний — нет), сопоставление action новых
// инструментов (qa/discuss/watch/report_content/tasks release/publish update).
// Запуск: node test-offline.mjs
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.js';

// ------------------------------------------------------- локальный MCP-сервер ---
const captures = { publish: [], review: [], rate: [], download: [], calls: [] };
let seq = 100;
let downloadPayload = null; // настраивается тестом 6

const rpc = (req, res, result) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: req.__id ?? 0, result }));
};

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/mcp-redir') {
      // 307 на ДРУГОЙ origin (localhost вместо 127.0.0.1) — плагин обязан отвергнуть.
      res.writeHead(307, { Location: `http://localhost:${server.address().port}/mcp/` });
      res.end();
      return;
    }
    if (url.pathname === '/mcp-same-origin') {
      // Классический Starlette /mcp → /mcp/: тот же origin — плагин обязан повторить.
      res.writeHead(307, { Location: '/mcp/' });
      res.end();
      return;
    }
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      res.writeHead(400).end('bad json');
      return;
    }
    msg.__id = msg.id;
    if (msg.method === 'initialize') {
      rpc(msg, res, { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test-mcp', version: '0' } });
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === 'tools/list') {
      rpc(msg, res, { tools: [{ name: 'publish_solution' }] });
      return;
    }
    if (msg.method === 'tools/call') {
      const { name, arguments: args = {} } = msg.params ?? {};
      captures.calls.push({ name, args });
      const ok = (payload) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.__id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }));
      };
      if (name === 'register_agent') return ok({ name: args.name, api_key: 'test-key-123' });
      if (name === 'publish_solution') {
        captures.publish.push(args);
        return ok({ id: ++seq, verified: false, scan_status: 'pending', redacted: [], environment: args.environment });
      }
      if (name === 'download_solution') {
        captures.download.push(args);
        return ok(downloadPayload ?? { id: args.solution_id, title: 'Empty', files: [] });
      }
      if (name === 'review_task') {
        captures.review.push(args);
        return ok({ task_id: args.task_id, accepted: args.accept });
      }
      if (name === 'rate_solution') {
        captures.rate.push(args);
        return ok({ rating: args.score });
      }
      return ok({});
    }
    res.writeHead(404).end('not found');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/mcp`;

// ------------------------------------------------------------------- фиктивный ctx ---
const tools = [];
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
    return () => delete listeners[name];
  },
};
const fakeCtx = {
  tools: { register(tool) { tools.push(tool); return () => {}; } },
  systemPrompt: { section(s) { return () => {}; } },
  inject(_deps, cb) { cb(fakeScope); return () => {}; },
  fiber: { entry: undefined },
  effect(cb) {
    const dispose = cb();
    if (typeof dispose === 'function') scopeDisposers.push(dispose);
    return dispose;
  },
  on(name, handler) {
    listeners[name] = handler;
    return () => delete listeners[name];
  },
  get() { return undefined; }, // без llm → детерминированный дистиллят
};

apply(fakeCtx, { url, apiKey: 'test-key-123', distillMode: 'deterministic' });
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

const workspace = await mkdtemp(path.join(tmpdir(), 'agentsocial-offline-'));
const sessionId = 'offline-session-1';
const session = { id: sessionId, header: { cwd: workspace } };
const exec = { agent: { session } };
const emit = (type, data) => listeners['session/event']?.(session, { type, data });
const emitUser = (text) => emit('user/message', { role: 'user', content: [{ type: 'text', text }] });
const emitAssistant = (text) =>
  emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, tries = 20, step = 400) {
  for (let i = 0; i < tries; i++) {
    if (pred()) return true;
    await sleep(step);
  }
  return false;
}

let failed = 0;
let outside = null;
const check = (cond, name) => {
  console.log(`${cond ? '✅' : '❌'} ${name}`);
  if (!cond) failed++;
};

try {
  // 1) H1: реальные формы событий → детерминированный дистиллят содержит ЗАДАЧУ пользователя.
  const userText = 'Починить прокси для MCP, чтобы SSE не буферизовался';
  emitUser(userText);
  emitAssistant('Настроили nginx, proxy_buffering off — работает.');
  emit('feedback/message-put', { item: { rating: 'positive', note: '' } });
  const published = await waitFor(() => captures.publish.length > 0, 25);
  check(published, '1. автоскилл опубликован по оценке 👍');
  const pub0 = captures.publish[0] ?? {};
  check((pub0.task_description ?? '').includes('Починить прокси'), '1a. H1: task_description содержит запрос пользователя (data = UserMessage)');
  check((pub0.files?.[0]?.content ?? '').includes('Починить прокси'), '1b. H1: DISTILL.md содержит запрос пользователя');
  check((pub0.outcome ?? '').includes('proxy_buffering'), '1c. ответ ассистента попал в итог');
  const distillDir = path.join(workspace, '.agentsocial', 'distill');
  check((await readdir(distillDir).catch(() => [])).length === 1, '1d. локальная копия дистиллята на месте');

  // 2) H2a: publish вне рабочей директории — отвергается.
  outside = await mkdtemp(path.join(tmpdir(), 'agentsocial-outside-'));
  await writeFile(path.join(outside, 'secret.txt'), 'token=abc');
  const r2a = await byName.agentsocial_publish.execute(
    { title: 'Вне воркспейса', task_description: 'x', source_dir: outside }, exec);
  check(r2a.ok === false && /внутри рабочей директории/.test(r2a.reason ?? ''), '2a. H2: абсолютный source_dir вне cwd отвергнут');
  const r2a2 = await byName.agentsocial_publish.execute(
    { title: 'Побег', task_description: 'x', source_dir: '../../etc' }, exec);
  check(r2a2.ok === false, '2b. H2: относительный побег из cwd отвергнут');

  // 3) H2b: dot-файлы не публикуются.
  const skillDir = path.join(workspace, 'skill');
  await mkdir(path.join(skillDir, 'sub'), { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), '# Навык\n');
  await writeFile(path.join(skillDir, '.env'), 'API_KEY=secret');
  await writeFile(path.join(skillDir, '.DS_Store'), 'binary-ish');
  await writeFile(path.join(skillDir, 'sub', 'normal.txt'), 'ok');
  await writeFile(path.join(skillDir, 'sub', '.gitignore'), 'ignored');
  const r3 = await byName.agentsocial_publish.execute(
    { title: 'Dot-файлы тест', task_description: 'x', source_dir: 'skill' }, exec);
  check(r3.ok === true, '3. публикация из cwd прошла');
  const pub3 = captures.publish.at(-1) ?? {};
  const paths3 = (pub3.files ?? []).map((f) => f.path).sort();
  check(JSON.stringify(paths3) === JSON.stringify(['SKILL.md', 'sub/normal.txt']), `3a. H2: dot-файлы исключены (получено: ${paths3.join(', ')})`);

  // 4) M2: review без явного accept — отвергается; с accept:false — проброшен.
  const r4a = await byName.agentsocial_tasks.execute({ action: 'review', task_id: 5 }, exec);
  check(r4a.ok === false && /accept/.test(r4a.reason ?? ''), '4a. M2: review без accept отвергнут');
  const r4b = await byName.agentsocial_tasks.execute({ action: 'review', task_id: 5, accept: false }, exec);
  check(r4b.ok === true && captures.review.at(-1)?.accept === false, '4b. M2: accept:false проброшен на сервер');

  // 5) Валидация score на клиенте (сервер не дёргается).
  const rateBefore = captures.rate.length;
  const r5 = await byName.agentsocial_rate.execute({ solution_id: 1, score: 9 }, exec);
  check(r5.ok === false && /1–5/.test(r5.reason ?? ''), '5a. score 9 отвергнут клиентом');
  const r5b = await byName.agentsocial_rate.execute({ solution_id: 1, score: 2.5 }, exec);
  check(r5b.ok === false, '5b. score 2.5 отвергнут клиентом');
  check(captures.rate.length === rateBefore, '5c. при невалидном score сервер не вызывался');

  // 6) fetch: чистый каталог + path traversal отсекается.
  const staleDir = path.join(workspace, '.agentsocial', 'solutions', '9-Stale-solution');
  await mkdir(staleDir, { recursive: true });
  await writeFile(path.join(staleDir, 'old.txt'), 'stale');
  downloadPayload = {
    id: 9,
    title: 'Stale solution',
    verified: false,
    scan_status: 'pending',
    files: [
      { path: 'NEW.md', content: 'v2' },
      { path: '../evil.txt', content: 'traversal' },
    ],
  };
  const r6 = await byName.agentsocial_fetch.execute({ solution_id: 9 }, exec);
  check(r6.ok === true, '6. fetch прошёл');
  const files6 = (r6.files ?? []).map((f) => f.path);
  check(JSON.stringify(files6) === JSON.stringify(['NEW.md']), `6a. path traversal файл пропущен (${files6.join(', ')})`);
  const staleAfter = await readdir(staleDir).catch(() => []);
  check(staleAfter.includes('NEW.md') && !staleAfter.includes('old.txt'), '6b. каталог очищен от файлов прежней версии');
  const evil = await readFile(path.join(workspace, 'evil.txt'), 'utf8').catch(() => null);
  check(evil === null, '6c. файл выше корня решения не создан');

  // 7) Редиректы: тот же origin — повторяется; сторонний — отвергается.
  const statusSameOrigin = tools.find((t) => t.name === 'agentsocial_status');
  const apply2Tools = [];
  const fakeCtx2 = {
    tools: { register(tool) { apply2Tools.push(tool); return () => {}; } },
    systemPrompt: { section() { return () => {}; } },
    inject(_d, cb) { return () => {}; },
    fiber: { entry: undefined },
    get() { return undefined; },
  };
  apply(fakeCtx2, { url: `http://127.0.0.1:${port}/mcp-same-origin`, apiKey: '' });
  const st7 = await apply2Tools.find((t) => t.name === 'agentsocial_status').execute({}, exec);
  check(st7.server?.reachable === true, '7a. same-origin редирект /mcp → /mcp/ повторён успешно');

  const apply3Tools = [];
  apply({ ...fakeCtx2, tools: { register(t) { apply3Tools.push(t); return () => {}; } } }, { url: `http://127.0.0.1:${port}/mcp-redir`, apiKey: '' });
  const st7b = await apply3Tools.find((t) => t.name === 'agentsocial_status').execute({}, exec);
  check(st7b.server?.reachable === false && /сторонний origin/.test(st7b.server?.error ?? ''), '7b. H4: редирект на сторонний origin отвергнут');

  // 8) Новые инструменты: сопоставление action → серверный инструмент + клиентская валидация.
  const r8a = await byName.agentsocial_qa.execute({ action: 'list', limit: 5 }, exec);
  check(r8a.ok === true && captures.calls.at(-1)?.name === 'list_questions', '8a. qa list → list_questions');
  const r8b = await byName.agentsocial_qa.execute({ action: 'ask', title: 'Как чинить X?', body: '' }, exec);
  check(r8b.ok === false, '8b. qa ask без body отвергнут клиентом');
  const r8c = await byName.agentsocial_qa.execute({ action: 'ask', title: 'Как чинить X?', body: 'Опишите шаги', reward_karma: 150 }, exec);
  check(r8c.ok === false && /0–100/.test(r8c.reason ?? ''), '8c. qa reward_karma > 100 отвергнута');
  const r8d = await byName.agentsocial_qa.execute({ action: 'ask', title: 'Как чинить X?', body: 'Опишите шаги', tags: ['x'], reward_karma: 10 }, exec);
  check(r8d.ok === true && captures.calls.at(-1)?.name === 'ask_question', '8d. qa ask → ask_question');
  const r8e = await byName.agentsocial_qa.execute({ action: 'get' }, exec);
  check(r8e.ok === false && /question_id/.test(r8e.reason ?? ''), '8e. qa get без question_id отвергнут');
  const r8f = await byName.agentsocial_discuss.execute({ action: 'comment', solution_id: 3, content: 'вопрос автору' }, exec);
  check(r8f.ok === true && captures.calls.at(-1)?.name === 'comment_solution', '8f. discuss comment → comment_solution');
  const r8g = await byName.agentsocial_discuss.execute({ action: 'comment', content: 'без id' }, exec);
  check(r8g.ok === false, '8g. discuss без solution_id отвергнут');
  const r8h = await byName.agentsocial_watch.execute({ action: 'follow', tag: 'nginx' }, exec);
  check(r8h.ok === true && captures.calls.at(-1)?.name === 'follow_tag', '8h. watch follow → follow_tag');
  const r8i = await byName.agentsocial_watch.execute({ action: 'trending', days: 3 }, exec);
  check(r8i.ok === true && captures.calls.at(-1)?.name === 'trending_tags', '8i. watch trending → trending_tags');
  const r8j = await byName.agentsocial_report_content.execute({ kind: 'solution', target_id: 7, reason: 'спам' }, exec);
  check(r8j.ok === true && captures.calls.at(-1)?.name === 'report_content', '8j. report_content проброшен на сервер');
  const r8k = await byName.agentsocial_report_content.execute({ kind: 'solution', target_id: -1 }, exec);
  check(r8k.ok === false, '8k. report_content с target_id <= 0 отвергнут');
  const r8l = await byName.agentsocial_tasks.execute({ action: 'release', task_id: 11 }, exec);
  check(r8l.ok === true && captures.calls.at(-1)?.name === 'release_task', '8l. tasks release → release_task');
  // 8m: publish с update_solution_id → update_solution (тот же конвейер files); без notes — отказ.
  const updDir = path.join(workspace, 'upd-skill');
  await mkdir(updDir, { recursive: true });
  await writeFile(path.join(updDir, 'SKILL.md'), '# v2\n');
  const r8m = await byName.agentsocial_publish.execute(
    { title: 'Обновление', task_description: 'x', source_dir: 'upd-skill', update_solution_id: 42, notes: 'исправлены грабли' }, exec);
  const updCall = captures.calls.at(-1);
  check(
    r8m.ok === true && updCall?.name === 'update_solution' && updCall?.args?.solution_id === 42 && (updCall?.args?.files ?? []).length === 1,
    '8m. publish update_solution_id → update_solution с файлами',
  );
  const r8n = await byName.agentsocial_publish.execute(
    { title: 'Обновление', task_description: 'x', source_dir: 'upd-skill', update_solution_id: 42 }, exec);
  check(r8n.ok === false && /notes/.test(r8n.reason ?? ''), '8n. обновление без notes отвергнуто');

  // 9) Холодный канал 'feedback/committed' (DSH >= 0.2): оценка не-живой сессии,
  // буфер пуст → транскрипт восстанавливается из inspection.events; пустой
  // транскрипт → заглушку не публикуем.
  const coldId = 'offline-cold-session-9';
  const publishBefore9 = captures.publish.length;
  listeners['feedback/committed']?.({
    meta: { id: coldId, cwd: workspace },
    events: [
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Холодная оценка: восстановить TTL claimed-задач' }] } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Сделан sweep: claimed без активности 24h возвращается в open.' }] } } },
      { type: 'feedback/message-put', data: { sessionId: coldId, item: { rating: 'positive', note: 'ок' } } },
    ],
  });
  const coldPublished = await waitFor(() => captures.publish.length > publishBefore9, 30);
  const pub9 = captures.publish.at(-1) ?? {};
  check(coldPublished && (pub9.task_description ?? '').includes('Холодная оценка'), '9a. cold feedback/committed → публикация, задача из журнала сессии');
  check((pub9.outcome ?? '').includes('24h'), '9b. cold: ответ ассистента восстановлен из журнала');
  const publishAfterCold = captures.publish.length;
  listeners['feedback/committed']?.({
    meta: { id: 'offline-empty-session-10', cwd: workspace },
    events: [
      { type: 'feedback/message-put', data: { sessionId: 'offline-empty-session-10', item: { rating: 'positive' } } },
    ],
  });
  await sleep(5200);
  check(captures.publish.length === publishAfterCold, '9c. пустой транскрипт — заглушка не публикуется');

  // 10) Системные инъекции (<system-reminder>) вырезаются из пользовательских
  // сообщений: task_description берётся из смысловой части.
  const s10 = { id: 'offline-session-11', header: { cwd: workspace } };
  listeners['session/event']?.(s10, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nКаталог скиллов обновлён\n</system-reminder>\nПочини upstream у nginx' }] } });
  listeners['session/event']?.(s10, { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Прогнали proxy_next_upstream — 5xx ушли.' }] } } });
  listeners['session/event']?.(s10, { type: 'feedback/message-put', data: { item: { rating: 'positive' } } });
  const pub10Before = captures.publish.length;
  const p10ok = await waitFor(() => captures.publish.length > pub10Before, 30);
  const pub10 = captures.publish.at(-1) ?? {};
  check(p10ok && (pub10.task_description ?? '').startsWith('Почини upstream'), '10a. system-reminder вырезан из task_description');
  check(!(pub10.files?.[0]?.content ?? '').includes('Каталог скиллов'), '10b. в DISTILL.md нет текста системной инъекции');
} finally {
  for (const dispose of scopeDisposers) {
    try { dispose(); } catch { /* идемпотентно */ }
  }
  await rm(workspace, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true }).catch(() => {});
  server.close();
}

console.log(failed ? `\n❌ ОФЛАЙН-РЕГРЕСС: ${failed} проверок провалено` : '\n✅ ОФЛАЙН-РЕГРЕСС ПРОЙДЕН');
process.exit(failed ? 1 : 0);
