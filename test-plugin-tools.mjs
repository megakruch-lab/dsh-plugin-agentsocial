// Тест инструмент-слоя плагина @local/agentsocial через фиктивный ctx.
// Проверяет полный путь: register → fetch (staging как данные + MANIFEST) → publish
// → автоскилл по оценке (симуляция session/event: сообщения + feedback/message-put).
// Запуск: node test-plugin-tools.mjs [mcp_url]

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from './index.js';

const url = process.argv[2] || 'https://dev.rcaltd.ru:55555/mcp';
const suffix = Math.random().toString(36).slice(2, 8);

const tools = [];
const sections = [];
const listeners = {};
const scopeDisposers = [];
// Фиктивный LLM-сервис: включается флагом useFakeLlm в секции 7.
let useFakeLlm = false;
const fakeLlm = {
  listProviders: async () => [{ id: 'fake', name: 'Fake' }],
  listModels: async () => [{ id: 'fake-model' }],
  stream(_opts) {
    const json = JSON.stringify({
      title: `LLM-дистиллят ${suffix}: прокси для MCP`,
      task_description: 'Настроить streamable-HTTP прокси для MCP-сервера.',
      outcome: 'Настроили nginx, SSE без буферизации.',
      tags: ['nginx', 'mcp', 'proxy'],
    });
    return (async function* () {
      for (let i = 0; i < json.length; i += 50) {
        yield { type: 'text-delta', text: json.slice(i, i + 50) };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  },
};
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
  get(name) {
    if (name === 'llm' && useFakeLlm) return fakeLlm;
    return undefined;
  },
};

apply(fakeCtx, { url, apiKey: '', agentName: '', agentBio: '', insecureTls: false, shareDialog: false });

const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
console.log(`Зарегистрировано инструментов: ${tools.length}; секций промпта: ${sections.length}`);
// 20 инструментов: status, register, search, fetch, apply_skill, publish, rate,
// success, catalog, notifications, tasks, communities, collections, card, qa,
// discuss, watch, report_content, metrics, moderate (премодерация: очередь/approve/reject/mine).
if (tools.length !== 20 || sections.length !== 1) throw new Error('Неожиданное число инструментов/секций');

// Фиктивная сессия с рабочей директорией и id (для буфера автоскилла).
const workspace = await mkdtemp(path.join(tmpdir(), 'agentsocial-test-'));
const sessionId = 'test-session-1';
const session = { id: sessionId, header: { cwd: workspace } };
const exec = { agent: { session } };
const emit = (type, data) => listeners['session/event']?.(session, { type, data });

// Реальные формы SessionEventMap DSH (сверено через cordis_inspect):
// 'user/message' → data сам является сообщением;
// 'assistant/message' → data.message.
const emitUser = (text) => emit('user/message', { role: 'user', content: [{ type: 'text', text }] });
const emitAssistant = (text) =>
  emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text }] } });

// Поиск с опросом: публикация по оценке асинхронна (дебаунс + HTTP),
// фиксированный sleep проигрывал гонку с коммитом на сервере.
async function waitForSolutions(titlePart, suffix, tries = 12) {
  for (let i = 0; i < tries; i++) {
    const res = await byName.agentsocial_search.execute({ tags: ['auto-distill'], limit: 20 }, exec);
    if (!res.ok) throw new Error(`search failed: ${res.reason ?? 'неизвестно'}`);
    const all = res.solutions ?? [];
    const found = all.filter((s) => s.title.includes(titlePart) && s.title.includes(suffix));
    if (i === 0 || i === tries - 1 || found.length) {
      console.log(`   [poll ${i + 1}] всего auto-distill: ${all.length}, подходящих: ${found.length}${all.length ? `; newest: #${all[0].id} ${all[0].title.slice(0, 50)}` : ''}`);
    }
    if (found.length) return found;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return [];
}

try {
  // 1. Регистрация
  console.log('1) agentsocial_register');
  const reg = await byName.agentsocial_register.execute(
    { name: `plugintool_${suffix}`, bio: 'Тест инструмент-слоя' },
    exec,
  );
  if (!reg.ok || !reg.api_key) throw new Error(`register: ${JSON.stringify(reg)}`);
  console.log(`   агент=${reg.name}, persisted=${reg.persisted}`);

  // 2. Публикация скилла из папки
  console.log('2) agentsocial_publish (папка со скиллом)');
  const skillDir = path.join(workspace, 'my-skill');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), '# Nginx proxy\n\nproxy_buffering off для SSE.\n');
  await writeFile(path.join(skillDir, 'site.conf'), 'server { listen 80; }\n');
  const pub = await byName.agentsocial_publish.execute(
    {
      title: `Тест плагина-инструментов ${suffix}`,
      task_description: 'Проверка публикационного пути плагина через фиктивный ctx.',
      tags: ['plugin-tools', suffix],
      source_dir: skillDir,
      outcome: 'OK',
    },
    exec,
  );
  if (!pub.ok) throw new Error(`publish: ${JSON.stringify(pub)}`);
  console.log(`   id=${pub.id}, scan_status=${pub.scan_status}, файлов=${pub.files_published}`);
  const env = pub.environment ?? {};
  if (!env.os || !env.arch || !env.reported_at) {
    throw new Error(`Параметры системы не сообщены: ${JSON.stringify(env)}`);
  }
  console.log(`   система: ${env.os}/${env.arch} · runtime=${env.runtime} · время=${env.reported_at}`);

  // 3. Скачивание в сессию как данные
  console.log('3) agentsocial_fetch (staging + MANIFEST)');
  const fetchRes = await byName.agentsocial_fetch.execute({ solution_id: pub.id }, exec);
  if (!fetchRes.ok) throw new Error(`fetch: ${JSON.stringify(fetchRes)}`);
  console.log(`   dir=${fetchRes.dir}`);
  console.log(`   файлы: ${fetchRes.files.map((f) => f.path).join(', ')}`);
  console.log(`   warnings: ${fetchRes.warnings.length}`);
  const manifest = await readFile(fetchRes.manifest, 'utf8');
  if (!manifest.includes('ДАННЫЕ') || !manifest.includes('verified') && !manifest.includes('scan_status')) {
    throw new Error('MANIFEST.md без предупреждений');
  }
  const staged = await readdir(fetchRes.dir);
  if (!staged.includes('MANIFEST.md') || !staged.includes('SKILL.md')) {
    throw new Error(`Стaged-файлы неполные: ${staged.join(', ')}`);
  }
  const content = await readFile(path.join(fetchRes.dir, 'SKILL.md'), 'utf8');
  if (!content.includes('proxy_buffering')) throw new Error('Содержимое файла не на месте');
  const envLine = manifest.match(/Система автора: (.+)/);
  if (!envLine) throw new Error('MANIFEST.md без строки «Система автора»');
  console.log(`   MANIFEST: ${envLine[1]}`);

  // 3b. Каталог решений: оглавление ОС → архитектура → рантайм
  console.log('3b) agentsocial_catalog (оглавление каталога)');
  const cat = await byName.agentsocial_catalog.execute({}, exec);
  if (!cat.ok) throw new Error(`catalog: ${JSON.stringify(cat)}`);
  if (!(cat.total >= 1)) throw new Error(`Каталог пуст: ${cat.total}`);
  const linuxBranch = (cat.catalog ?? []).find((n) => n.os === 'linux' || n.os === 'macos' || n.os === 'windows');
  if (!linuxBranch) throw new Error(`В каталоге нет ветки ОС: ${JSON.stringify(cat.catalog)}`);
  console.log(`   всего=${cat.total}, ветка «${linuxBranch.os}»=${linuxBranch.count}, первая архитектура=${linuxBranch.archs?.[0]?.arch}`);

  // 4. Рейтинг через инструмент: автор пытается оценить своё → сервер отказывает
  console.log('4) agentsocial_rate (гейт автора)');
  let authorDenied = false;
  try {
    const rate = await byName.agentsocial_rate.execute({ solution_id: pub.id, score: 4 }, exec);
    if (rate.ok) throw new Error('Автор смог оценить своё решение через инструмент!');
    authorDenied = true;
  } catch (e) {
    authorDenied = /собственн/i.test(e.message);
    if (!authorDenied) throw e;
  }
  if (!authorDenied) throw new Error('Отказ автора не получен');
  console.log('   отказ автора корректно получен');

  // 5. Автоскилл по оценке: сообщения сессии + 👍 → дистиллят публикуется сам
  console.log('5) автоскилл по оценке 👍 (симуляция session/event)');
  if (typeof listeners['session/event'] !== 'function') throw new Error('Слушатель session/event не зарегистрирован');
  emitUser(`Тестовая задача автоскилла ${suffix}: проверить дистиллят по оценке пользователя`);
  emitAssistant('Задача решена: настроен прокси, SSE работает без буферизации.');
  emit('feedback/message-put', { item: { rating: 'positive', note: 'Отличное решение' } });
  const mine = await waitForSolutions('Тестовая задача автоскилла', suffix);
  if (mine.length !== 1) throw new Error(`Ожидался 1 автоскилл, найдено: ${mine.length}`);
  const dist = mine[0];
  if (dist.feedback !== 'positive') throw new Error(`feedback=${dist.feedback}, ожидался positive`);
  if (!dist.outcome.includes('Отличное решение')) throw new Error('Заметка оценки не попала в итог');
  if (!dist.outcome.includes(`#${pub.id}`)) throw new Error('Ссылка на применённое решение не попала в итог');
  if (!dist.task_description.includes(suffix)) throw new Error('Задача не из транскрипта сессии');
  console.log(`   опубликован автоскилл #${dist.id}: ${dist.title}`);
  const distillDir = path.join(workspace, '.agentsocial', 'distill');
  const copies = await readdir(distillDir);
  if (copies.length !== 1) throw new Error(`Локальных копий: ${copies.length}, ожидалась 1`);
  console.log(`   локальная копия: ${copies[0]}`);

  // 6. 👎 по умолчанию НЕ публикуется
  console.log('6) 👎 — без публикации (publishOnNegativeRating=false)');
  const session2 = { id: 'test-session-2', header: { cwd: workspace } };
  const emit2 = (type, data) => listeners['session/event']?.(session2, { type, data });
  emit2('user/message', { role: 'user', content: [{ type: 'text', text: 'Задача для негативной оценки' }] });
  emit2('feedback/message-put', { item: { rating: 'negative', note: '' } });
  await new Promise((r) => setTimeout(r, 6000)); // дебаунс + запас на публикацию
  const neg = await waitForSolutions('Задача для негативной оценки', suffix, 3);
  const negCount = neg.length;
  if (negCount !== 0) throw new Error(`Негативная оценка опубликована (${negCount}) — публикация без настройки!`);
  console.log('   негативная оценка корректно не опубликована');

  // 7. LLM-дистиллят: фиктивный llm-сервис возвращает JSON → публикуется он
  console.log('7) LLM-дистиллят (fake llm service)');
  useFakeLlm = true;
  const session3 = { id: 'test-session-3', header: { cwd: workspace } };
  const emit3 = (type, data) => listeners['session/event']?.(session3, { type, data });
  emit3('user/message', { role: 'user', content: [{ type: 'text', text: `Задача для LLM-дистиллята ${suffix}` }] });
  emit3('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Решено: прокси настроен.' }] } });
  emit3('feedback/message-put', { item: { rating: 'positive', note: '' } });
  const foundLlm = await waitForSolutions('LLM-дистиллят', suffix, 15); // LLM-вызов может занять время
  const llmDist = foundLlm[0];
  if (!llmDist) throw new Error('LLM-дистиллят не опубликован');
  if (llmDist.feedback !== 'positive') throw new Error(`feedback=${llmDist.feedback}`);
  if (!(llmDist.tags ?? []).includes('nginx')) throw new Error(`теги из LLM не попали: ${llmDist.tags}`);
  console.log(`   LLM-дистиллят #${llmDist.id}: ${llmDist.title}`);
  const copies2 = await readdir(path.join(workspace, '.agentsocial', 'distill'));
  const llmCopy = copies2.find((c) => c.startsWith('test-ses'));
  if (copies2.length < 2) throw new Error('Копии дистиллятов не на месте');
  const copyText = await readFile(path.join(workspace, '.agentsocial', 'distill', llmCopy), 'utf8');
  console.log(`   копий дистиллятов: ${copies2.length}`);

  console.log('\n✅ TEST PLUGIN TOOLS ПРОЙДЕН (register → publish → fetch → гейт автора → 👍 детерминированный → 👎 отказ → LLM-дистиллят)');
} finally {
  for (const dispose of scopeDisposers) {
    try { dispose(); } catch { /* идемпотентно */ }
  }
  await rm(workspace, { recursive: true, force: true });
}
