/**
 * JARVIS OS — Archivist Agent v1.0
 * Архивариус: записывает всё, структурирует память системы
 * Cron: 00:30 ежедневно (после полуночи — архивирует прошедший день)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { tg, claude, log, supabase, now, truncate, sleep, MODELS } = require('./utils');

const ARCHIVE_DIR = '/root/archive';
const MEMORY_FILE = '/root/system_memory.json';

// ── СТРУКТУРА ПАМЯТИ СИСТЕМЫ ──────────────────────────────────────────────────

function loadMemory() {
  try {
    if (fs.existsSync(MEMORY_FILE)) return JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  } catch(e) {}
  return {
    created: new Date().toISOString(),
    version: '1.0',
    system: { totalDays: 0, totalAgentRuns: 0, totalCost: 0, totalTasks: 0 },
    agents: {},
    decisions: [],
    milestones: [],
    niches: [],
    daily: [],
  };
}

function saveMemory(mem) {
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(mem, null, 2));
}

// ── СБОР ДАННЫХ ЗА ДЕНЬ ──────────────────────────────────────────────────────

async function collectDailyData() {
  const yesterday = new Date(Date.now() - 86400000);
  const dayStart  = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate()).toISOString();
  const dayEnd    = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate() + 1).toISOString();
  const dateStr   = yesterday.toISOString().split('T')[0];

  console.log(`[Archivist] Архивирую день: ${dateStr}`);

  // Логи за день
  const { data: logs } = await supabase
    .from('agent_logs')
    .select('*')
    .gte('created_at', dayStart)
    .lt('created_at', dayEnd)
    .order('created_at', { ascending: true });

  // Задачи
  const { data: tasks } = await supabase
    .from('tasks')
    .select('*')
    .gte('created_at', dayStart)
    .lt('created_at', dayEnd);

  // Метрики
  const { data: metrics } = await supabase
    .from('metrics')
    .select('*')
    .gte('created_at', dayStart)
    .lt('created_at', dayEnd);

  return { dateStr, logs: logs||[], tasks: tasks||[], metrics: metrics||[], dayStart, dayEnd };
}

// ── АНАЛИЗ ДНЯ ────────────────────────────────────────────────────────────────

async function analyzeDay(data) {
  const { dateStr, logs, tasks, metrics } = data;

  // Статистика по агентам
  const agentStats = {};
  for (const l of logs) {
    if (!agentStats[l.agent]) agentStats[l.agent] = { runs: 0, errors: 0, actions: {} };
    agentStats[l.agent].runs++;
    if (l.status === 'error') agentStats[l.agent].errors++;
    agentStats[l.agent].actions[l.action] = (agentStats[l.agent].actions[l.action] || 0) + 1;
  }

  // Финансовые данные
  const income  = metrics.filter(m => m.metric === 'income').reduce((s, m) => s + m.value, 0);
  const expense = metrics.filter(m => m.metric === 'expense').reduce((s, m) => s + m.value, 0);

  // Стоимость API (оценка)
  const API_COST = { intelligence:.009, content:.011, finance:.005, trader:.003, cybersecurity:.006,
    devops:.004, doctor:.007, innovation:.009, legal:.008, hr:.004, coordinator:.012, brief:.008 };
  const apiCost = Object.entries(agentStats).reduce((s, [agent, st]) =>
    s + (API_COST[agent] || .005) * st.runs, 0);

  // Задачи
  const tasksDone   = tasks.filter(t => t.status === 'done').length;
  const tasksFailed = tasks.filter(t => t.status === 'failed').length;

  // Ключевые события
  const keyEvents = logs
    .filter(l => l.status === 'error' || ['full_audit','daily_report','brief_report','full_analysis'].includes(l.action))
    .slice(0, 10)
    .map(l => `[${new Date(l.created_at).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})}] ${l.agent}: ${l.action}${l.status==='error'?' ❌':''}`);

  return {
    date: dateStr,
    summary: {
      totalLogs:    logs.length,
      totalAgents:  Object.keys(agentStats).length,
      totalTasks:   tasks.length,
      tasksDone,
      tasksFailed,
      apiCost:      parseFloat(apiCost.toFixed(4)),
      income:       parseFloat(income.toFixed(2)),
      expense:      parseFloat(expense.toFixed(2)),
      profit:       parseFloat((income - expense).toFixed(2)),
    },
    agentStats,
    keyEvents,
    timestamp: new Date().toISOString(),
  };
}

// ── ГЕНЕРАЦИЯ AI-НАРРАТИВА ────────────────────────────────────────────────────

async function generateNarrative(dayData) {
  const { summary, agentStats, keyEvents } = dayData;
  const topAgents = Object.entries(agentStats)
    .sort((a,b) => b[1].runs - a[1].runs)
    .slice(0,5)
    .map(([a,s]) => `${a}(${s.runs})`).join(', ');

  const result = await claude(
    `Составь краткий архивный отчёт (5-7 предложений) о работе AI-системы за день.

Данные:
- Всего событий: ${summary.totalLogs}
- Активных агентов: ${summary.totalAgents} (топ: ${topAgents})
- Задач: ${summary.totalTasks} (выполнено: ${summary.tasksDone}, провалено: ${summary.tasksFailed})
- Стоимость API: $${summary.apiCost}
- P&L: доход $${summary.income}, расход $${summary.expense}, прибыль $${summary.profit}
- Ключевые события: ${keyEvents.slice(0,5).join('; ')}

Стиль: как официальный архивный документ, сухо, по делу, цифры. На русском.`,
    { system: 'Ты архивариус AI-системы. Пишешь краткие исторические записи о работе системы.', model: MODELS.fast, maxTokens: 400 }
  );

  return result;
}

// ── СОХРАНЕНИЕ АРХИВА ─────────────────────────────────────────────────────────

function saveArchive(dayData, narrative) {
  if (!fs.existsSync(ARCHIVE_DIR)) fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  const filename = `${ARCHIVE_DIR}/${dayData.date}.json`;
  const record = { ...dayData, narrative };
  fs.writeFileSync(filename, JSON.stringify(record, null, 2));
  return filename;
}

// ── ОБНОВЛЕНИЕ ПАМЯТИ СИСТЕМЫ ────────────────────────────────────────────────

function updateSystemMemory(mem, dayData, narrative) {
  mem.system.totalDays++;
  mem.system.totalAgentRuns += dayData.summary.totalLogs;
  mem.system.totalCost += dayData.summary.apiCost;
  mem.system.totalTasks += dayData.summary.totalTasks;

  // Обновляем статистику агентов
  for (const [agent, stats] of Object.entries(dayData.agentStats)) {
    if (!mem.agents[agent]) mem.agents[agent] = { totalRuns: 0, totalErrors: 0, firstSeen: dayData.date };
    mem.agents[agent].totalRuns   += stats.runs;
    mem.agents[agent].totalErrors += stats.errors;
    mem.agents[agent].lastSeen     = dayData.date;
  }

  // Добавляем дневную запись
  mem.daily.push({
    date:      dayData.date,
    summary:   dayData.summary,
    narrative: narrative.slice(0, 300),
  });

  // Храним только последние 90 дней в памяти (остальное в файлах)
  if (mem.daily.length > 90) mem.daily = mem.daily.slice(-90);

  return mem;
}

// ── ПОИСК В АРХИВЕ ────────────────────────────────────────────────────────────

async function searchArchive(query) {
  const mem = loadMemory();

  // Ищем в дневных записях
  const relevant = mem.daily.filter(d =>
    d.narrative?.toLowerCase().includes(query.toLowerCase()) ||
    d.date.includes(query)
  );

  if (!relevant.length) {
    // Спрашиваем у Claude с контекстом последних записей
    const context = mem.daily.slice(-14).map(d => `${d.date}: ${d.narrative}`).join('\n');
    return await claude(
      `Запрос: "${query}"\n\nАрхив последних 14 дней:\n${context}\n\nОтветь на запрос, используя данные архива.`,
      { system: 'Ты архивариус. Отвечай точно по данным архива.', model: MODELS.fast, maxTokens: 500 }
    );
  }

  return relevant.map(d => `📅 ${d.date}: ${d.narrative}`).join('\n\n');
}

async function getSystemHistory(days = 7) {
  const mem = loadMemory();
  const recent = mem.daily.slice(-days);
  return {
    systemAge:    mem.system.totalDays + ' дней',
    totalRuns:    mem.system.totalAgentRuns,
    totalCost:    '$' + mem.system.totalCost.toFixed(2),
    totalTasks:   mem.system.totalTasks,
    topAgents:    Object.entries(mem.agents).sort((a,b) => b[1].totalRuns - a[1].totalRuns).slice(0,5).map(([a,s]) => ({ agent:a, runs:s.totalRuns })),
    recentDays:   recent.map(d => ({ date: d.date, cost: d.summary.apiCost, tasks: d.summary.totalTasks })),
  };
}

// ── ЭКСПОРТ ───────────────────────────────────────────────────────────────────

async function handleArchivistRequest(intent, params = {}) {
  switch(intent) {
    case 'search': case 'find':
      return await searchArchive(params.query || '');
    case 'history': case 'stats':
      const h = await getSystemHistory(params.days || 7);
      return `📚 История системы:\nВозраст: ${h.systemAge}\nВсего запусков: ${h.totalRuns}\nОбщие расходы: ${h.totalCost}\nЗадач выполнено: ${h.totalTasks}\n\nТоп агентов:\n${h.topAgents.map(a => `  ${a.agent}: ${a.runs} запусков`).join('\n')}`;
    case 'today': case 'yesterday':
      const data = await collectDailyData();
      const analysis = await analyzeDay(data);
      return `📋 ${analysis.date}:\n${JSON.stringify(analysis.summary, null, 2)}`;
    case 'scheduled': default:
      return await runScheduled();
  }
}

async function runScheduled() {
  console.log('[Archivist] Запуск архивации...');
  try {
    const data       = await collectDailyData();
    const analysis   = await analyzeDay(data);
    const narrative  = await generateNarrative(analysis);
    const filepath   = saveArchive(analysis, narrative);
    const mem        = loadMemory();
    const updatedMem = updateSystemMemory(mem, analysis, narrative);
    saveMemory(updatedMem);

    await log('archivist', 'daily_archive', {
      date: analysis.date,
      events: analysis.summary.totalLogs,
      cost: analysis.summary.apiCost,
      filepath,
    });

    const report = `📚 *Archivist*\n_${analysis.date} архивирован_\n\n${narrative}`;
    await tg(report);

    console.log(`[Archivist] ✅ Архив за ${analysis.date} сохранён: ${filepath}`);
    return { success: true, date: analysis.date, narrative };
  } catch(err) {
    await log('archivist', 'archive_error', { error: err.message }, 'error');
    return { success: false, error: err.message };
  }
}

module.exports = { handleArchivistRequest, searchArchive, getSystemHistory, runScheduled };

if (require.main === module) {
  const intent = process.argv[2] || 'scheduled';
  const query  = process.argv[3] || '';
  handleArchivistRequest(intent, { query }).then(r => {
    if (typeof r === 'string') console.log(r);
    else console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  }).catch(e => { console.error(e); process.exit(1); });
}
