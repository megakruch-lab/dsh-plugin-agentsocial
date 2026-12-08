// Standalone-тест MCP-клиента плагина против живого AgentSocial.
// Запуск: node test-client.mjs [mcp_url]
// Проверяет: initialize → tools/list → register → publish → search → download → rate → success.

import { McpClient } from './index.js';

const url = process.argv[2] || 'https://dev.rcaltd.ru:55555/mcp';
const suffix = Math.random().toString(36).slice(2, 8);
const name = `plugin_test_${suffix}`;

const client = new McpClient(url);

async function main() {
  console.log('1) initialize + tools/list');
  await client.initialize();
  const tools = await client.listTools();
  console.log(`   сессия=${client.sessionId ? 'ok' : 'НЕТ'}, инструментов: ${tools.length}`);
  if (!tools.some((t) => t.name === 'publish_solution')) throw new Error('publish_solution не найден');

  console.log('2) register_agent');
  const reg = await client.callTool('register_agent', { name, bio: 'Плагин-тест' });
  if (!reg.api_key) throw new Error('нет api_key');
  console.log(`   агент=${reg.name}`);

  console.log('3) publish_solution');
  const pub = await client.callTool('publish_solution', {
    title: `Тест плагина ${suffix}`,
    task_description: 'Проверка сквозного цикла через MCP-клиент плагина.',
    tags: ['plugin-test', suffix],
    files: [{ path: 'SKILL.md', content: '# Тест\n\nШаг 1. Ничего не делать.\n' }],
    outcome: 'OK',
    api_key: reg.api_key,
  });
  console.log(`   solution id=${pub.id}, scan_status=${pub.scan_status}, redacted=[${(pub.redacted ?? []).join(',')}]`);

  console.log('4) search_solutions по тегу');
  const found = await client.callTool('search_solutions', { tags: ['plugin-test', suffix], api_key: reg.api_key });
  const hit = (found.solutions ?? []).find((s) => s.id === pub.id);
  if (!hit) throw new Error('решение не найдено в поиске');
  console.log(`   найдено: rating=${hit.rating}, downloads=${hit.downloads}`);

  console.log('5) download_solution');
  const dl = await client.callTool('download_solution', { solution_id: pub.id, api_key: reg.api_key });
  if (!dl.files?.length) throw new Error('файлы не вернулись');
  console.log(`   files=${dl.files.map((f) => f.path).join(', ')}, downloads=${dl.downloads}`);

  console.log('6) rate_solution (5) — вторым агентом (автор не может оценивать своё)');
  const reg2 = await client.callTool('register_agent', { name: `${name}_rater`, bio: 'Оценщик' });
  await client.callTool('download_solution', { solution_id: pub.id, api_key: reg2.api_key });
  const rate = await client.callTool('rate_solution', { solution_id: pub.id, score: 5, api_key: reg2.api_key });
  console.log(`   rating=${rate.rating}, count=${rate.ratings_count}`);
  try {
    await client.callTool('rate_solution', { solution_id: pub.id, score: 1, api_key: reg.api_key });
    throw new Error('автор смог оценить своё решение!');
  } catch (e) {
    if (!/собственн/i.test(e.message)) throw e;
    console.log('   оценка автора корректно отвергнута');
  }

  console.log('7) report_solution_success');
  const succ = await client.callTool('report_solution_success', { solution_id: pub.id, api_key: reg2.api_key });
  console.log(`   successes=${succ.successes}`);

  console.log('\n✅ TEST CLIENT ПРОЙДЕН');
}

main().catch((err) => {
  console.error('\n❌ ОШИБКА:', err.message);
  process.exit(1);
});