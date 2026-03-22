/**
 * JARVIS OS — Chief of Staff (Brief) v2.0
 * Реальный брифинг на основе данных системы за последние 24ч.
 * Cron: 20:00 (вечерний отчёт) + 21:00 (итоговый)
 */
'use strict';

const { execSync } = require('child_process');
const { tg, claude, log, notify, getRecentLogs, getTasks, supabase, now, truncate, MODELS, claudeOrGpt, getPeerContext} = require("./utils");
const { remember, recall, recallAll } = require('./utils');

// ─── СБОР ДАННЫХ О СИСТЕМЕ ────────────────────────────────────────────────────

function getSystemStats() {
  const run = cmd => { try { return execSync(cmd, { timeout: 5000 }).toString().trim(); } catch(e) { return 'n/a'; } };
  const disk  = run("df / | tail -1 | awk '{print $5}'");
  const ram   = run("free -m | awk 'NR==2{printf \"%d/%d MB (%.0f%%)\", $3,$2,$3/$2*100}'");
  const load  = run("uptime | awk -F'load average:' '{print $2}'").trim();
  const uptime = run('uptime -p');
  let pm2 = [];
  try { pm2 = JSON.parse(run('pm2 jlist')).map(p => ({ name: p.name, status: p.pm2_env.status, restarts: p.pm2_env.restart_time })); } catch(e) {}
  return { disk, ram, load, uptime, pm2 };
}

async function getAgentActivity(hours = 24) {
  const logs = await getRecentLogs(hours);
  // Группируем по агентам
  const byAgent = {};
  for (const l of logs) {
    if (!byAgent[l.agent]) byAgent[l.agent] = { count: 0, errors: 0, actions: [] };
    byAgent[l.agent].count++;
    if (l.status === 'error') byAgent[l.agent].errors++;
    if (byAgent[l.agent].actions.length < 3) byAgent[l.agent].actions.push(l.action);
  }
  return { byAgent, total: logs.length };
}

async function getPendingTasks() {
  return await getTasks('pending', null, 10);
}

async function getTraderSummary() {
  const logs = await getRecentLogs(24, 'trader');
  if (!logs.length) return null;
  const signals = logs.filter(l => l.action === 'full_analysis');
  const trades  = logs.filter(l => l.action === 'paper_trade');
  const lastSignal = signals[0];
  let score = null;
  if (lastSignal) {
    try { score = JSON.parse(lastSignal.data); } catch(e) {}
  }
  return { signalCount: signals.length, tradeCount: trades.length, lastScore: score };
}

async function getSecurityStatus() {
  const logs = await getRecentLogs(24, 'cybersecurity');
  const lastAudit = logs.find(l => l.action === 'full_audit');
  if (!lastAudit) return null;
  try { return JSON.parse(lastAudit.data); } catch(e) { return null; }
}

// ─── ФОРМИРОВАНИЕ БРИФИНГА ────────────────────────────────────────────────────

async function buildBriefing(isEvening = false) {
  // Читаем память агентов
  const doctorScore = await recall('doctor', 'last_score');
  const doctorIssues = await recall('doctor', 'last_issues');
  const devopsStatus = await recall('devops', 'last_status');
  const cyberAlerts = await recall('cybersecurity', 'last_alerts');

  const [sys, activity, tasks, trader, security] = await Promise.all([
    Promise.resolve(getSystemStats()),
    getAgentActivity(24),
    getPendingTasks(),
    getTraderSummary(),
    getSecurityStatus(),
  ]);

  // Форматируем PM2
  const pm2Status = sys.pm2.length
    ? sys.pm2.map(p => `${p.status === 'online' ? '🟢' : '🔴'} ${p.name} (↺${p.restarts})`).join(', ')
    : 'нет данных';

  // Активность агентов
  const agentLines = Object.entries(activity.byAgent)
    .sort((a,b) => b[1].count - a[1].count)
    .slice(0, 8)
    .map(([agent, data]) =>
      `  • ${agent}: ${data.count} действий${data.errors > 0 ? ` ⚠️ ${data.errors} ошибок` : ''}`
    ).join('\n');

  // Задачи
  const taskLines = tasks.length
    ? tasks.slice(0, 5).map(t => `  • [${t.agent}] ${truncate(t.title, 60)}`).join('\n')
    : '  нет задач в очереди';

  // Трейдер
  const traderLines = trader
    ? `Сигналов: ${trader.signalCount}, Сделок: ${trader.tradeCount}${trader.lastScore ? `, Score: ${JSON.stringify(trader.lastScore).slice(0,80)}` : ''}`
    : 'нет данных за 24ч';

  // Безопасность
  const secLines = security
    ? `Score: ${security.score}/100 | Критично: ${security.criticals} | Предупреждений: ${security.warnings}`
    : 'аудит ещё не запускался';

  // Контекст для Claude
  const context = `
ДАННЫЕ СИСТЕМЫ JARVIS OS за последние 24 часа (${now()}):

СЕРВЕР:
- Диск: ${sys.disk} | RAM: ${sys.ram} | Load: ${sys.load}
- Uptime: ${sys.uptime}
- PM2: ${pm2Status}

АКТИВНОСТЬ АГЕНТОВ (${activity.total} действий):
${agentLines || '  нет активности'}

ОЧЕРЕДЬ ЗАДАЧ (${tasks.length} pending):
${taskLines}

TRADER AGENT:
${traderLines}

БЕЗОПАСНОСТЬ:
${secLines}
`;

  const isEveningPrompt = isEvening
    ? 'Составь ВЕЧЕРНИЙ ОТЧЁТ дня. Подведи итоги: что агенты сделали за день, статус системы, проблемы, что сделано хорошо.'
    : 'Составь УТРЕННИЙ БРИФИНГ и план дня. Приоритеты на сегодня, статус системы, на что обратить внимание.';

  const peerCtx = await getPeerContext('brief').catch(()=>'');
  const text = await claudeOrGpt(
    `${isEveningPrompt}\n\n${context}${peerCtx ? '\n\nКонтекст коллег-агентов:\n'+peerCtx : ''}`,
    {
      system: `Ты Chief of Staff JARVIS OS — автономной AI бизнес-системы.
Твоя задача: краткий, конкретный, информативный брифинг владельца системы.
Формат:
• Первая строка: одно ключевое сообщение дня (самое важное)
• Блок статуса системы (2-3 строки)
• Блок активности агентов (топ-3 события)
• Блок задач / приоритетов (3-5 пунктов)
• Финальная строка: общая оценка (1-5 звёзд + комментарий)
Стиль: деловой, конкретные числа, без воды. На русском.
ВАЖНО: Пиши только то что есть в данных. Нет данных — пиши "нет данных". Не придумывай.`,
      model: MODELS.smart,
      maxTokens: 800,
    }
  );

  return { text, context, sys, activity };
}

// ─── ОТПРАВКА ─────────────────────────────────────────────────────────────────

async function run() {
  const hour = new Date().getHours();
  const isEvening = hour >= 20;
  const prefix = isEvening ? '🌙 JARVIS — Вечерний отчёт' : '☀️ JARVIS — Утренний брифинг';

  console.log(`[Brief v2] Запуск... (${isEvening ? 'вечерний' : 'утренний'})`);

  try {
    const { text, sys, activity } = await buildBriefing(isEvening);

    const message = `${prefix}\n${now()}\n\n${text}`;
    await notify('brief', '📰 JARVIS Брифинг', message, {toTg:true});
    await log('brief', 'sent', {
      type: isEvening ? 'evening' : 'morning',
      agents_active: Object.keys(activity.byAgent).length,
      total_actions: activity.total,
      disk: sys.disk
    });

    console.log('[Brief v2] ✅ Отправлено');
    return { success: true };
  } catch (err) {
    console.error('[Brief v2] Error:', err.message);
    await tg(`⚠️ Brief Agent ошибка: ${err.message}`);
    return { success: false, error: err.message };
  }
}

module.exports = { run, buildBriefing };

if (require.main === module) {
  run().then(r => process.exit(r.success ? 0 : 1)).catch(e => { console.error(e); process.exit(1); });
}
