/**
 * JARVIS OS — Coordinator Agent v2.0
 * Мультиагентная координация — знает ВСЕ агенты системы
 * Cron: Monday 06:00 (еженедельный анализ)
 */
'use strict';

const { tg, claude, log, now, truncate, MODELS, remember, recall, recallAll, claudeOrGpt, getPeerContext} = require('./utils');

// ─── ПОЛНЫЙ РЕЕСТР АГЕНТОВ ────────────────────────────────────────────────────

const AGENT_REGISTRY = {
  intelligence: {
    load: () => require('./intelligence'),
    call: (m, q) => m.handleIntelligenceRequest('research', { query: q }),
    description: 'исследования, веб-поиск, тренды, аналитика рынков',
  },
  hr: {
    load: () => require('./hr'),
    call: (m, q) => m.handleHRRequest('motivate', { query: q, context: q }),
    description: 'HR, обучение агентов, психология, мотивация',
  },
  legal: {
    load: () => require('./legal'),
    call: (m, q) => m.handleLegalRequest('analyze', { query: q }),
    description: 'юридические вопросы РФ, договоры, налоги',
  },
  devops: {
    load: () => require('./devops'),
    call: (m, q) => m.handleDevOpsRequest('status', { query: q }),
    description: 'сервер, инфраструктура, деплой, мониторинг',
  },
  cybersecurity: {
    load: () => require('./cybersecurity'),
    call: (m, q) => m.handleCyberRequest('analyze', { query: q }),
    description: 'безопасность, аудит, защита от атак',
  },
  innovation: {
    load: () => require('./innovation'),
    call: (m, q) => m.handleInnovationRequest('scan', { query: q }),
    description: 'новые технологии, автоматизация, идеи роста',
  },
  constructor: {
    load: () => require('./constructor'),
    call: (m, q) => m.handleConstructorRequest('request', { query: q }),
    description: 'создание новых агентов, проектирование системы',
  },
  trader: {
    load: () => require('./trader'),
    call: (m, q) => m.handleTraderRequest('analysis', { query: q }),
    description: 'крипто трейдинг, сигналы, анализ рынков',
  },
  content: {
    load: () => require('./content'),
    call: (m, q) => m.handleContentRequest('article', { query: q }),
    description: 'создание контента, SEO статьи, контент-план',
  },
  finance: {
    load: () => require('./finance'),
    call: (m, q) => m.handleFinanceRequest('report', { query: q }),
    description: 'финансы, P&L, расходы API, доходы',
  },
  doctor: {
    load: () => require('./doctor'),
    call: (m, q) => m.handleDoctorRequest('diagnose', { query: q }),
    description: 'диагностика системы, авто-лечение, health check',
  },
};

// ─── ВЫЗОВ АГЕНТА ─────────────────────────────────────────────────────────────

async function callAgent(agentName, query) {
  console.log(`[Coordinator] → ${agentName}: "${truncate(query, 50)}"`);
  const entry = AGENT_REGISTRY[agentName];
  if (!entry) return `Агент ${agentName} не найден в реестре`;
  try {
    const module = entry.load();
    const result = await entry.call(module, query);
    return typeof result === 'object' ? JSON.stringify(result).slice(0, 1000) : String(result).slice(0, 1000);
  } catch (e) {
    return `[${agentName}] ошибка: ${e.message}`;
  }
}

// ─── УМНОЕ ПЛАНИРОВАНИЕ ───────────────────────────────────────────────────────

async function planAgents(task) {
  const agentList = Object.entries(AGENT_REGISTRY)
    .map(([name, info]) => `${name}: ${info.description}`)
    .join('\n');

  const response = await claudeOrGpt(
    `Задача: "${task}"\n\nДоступные агенты:\n${agentList}`,
    {
      system: `Ты координатор мультиагентной системы JARVIS OS.
Выбери 2-4 агента которые лучше всего решат задачу вместе.
Отвечай ТОЛЬКО JSON: {"agents": ["agent1", "agent2"], "reason": "почему эти агенты"}
Максимум 4 агента за раз.`,
      model: MODELS.fast,
      maxTokens: 150,
    }
  );

  try {
    return JSON.parse(response.replace(/```json|```/g, '').trim());
  } catch(e) {
    return { agents: ['intelligence'], reason: 'default fallback' };
  }
}

// ─── КООРДИНАЦИЯ ──────────────────────────────────────────────────────────────

async function coordinate(task) {
  console.log(`[Coordinator v2] Задача: "${truncate(task, 80)}"`);
  const start = Date.now();

  // Читаем свежую память всех агентов
  const agentMemory = {};
  const agentNames = ['doctor','devops','cybersecurity','intelligence','finance','trader','hr','innovation'];
  await Promise.all(agentNames.map(async name => {
    const mem = await recallAll(name);
    if(Object.keys(mem).length) agentMemory[name] = mem;
  }));
  const memContext = Object.entries(agentMemory)
    .map(([k,v]) => `${k}: ${JSON.stringify(v).slice(0,200)}`)
    .join('\n');
  if(memContext) console.log(`[Coordinator] Память агентов загружена: ${agentNames.filter(n=>agentMemory[n]).join(', ')}`);

  // Планирование
  const plan = await planAgents(task);
  console.log(`[Coordinator v2] План: ${plan.agents.join(' + ')} (${plan.reason})`);

  // Параллельный вызов всех выбранных агентов
  const results = {};
  await Promise.all(
    plan.agents.map(async (agentName) => {
      results[agentName] = await callAgent(agentName, task);
    })
  );

  // Синтез финального ответа
  const resultsContext = Object.entries(results)
    .map(([k, v]) => `=== ${k.toUpperCase()} ===\n${v}`)
    .join('\n\n');

  const peerCtx = await getPeerContext('coordinator').catch(()=>'');
  const synthesis = await claudeOrGpt(
    `Задача: ${task}\n\nОтветы агентов:\n${resultsContext}${memContext ? '\n\nПамять системы:\n'+memContext : ''}${peerCtx ? '\n\nКонтекст коллег-агентов:\n'+peerCtx : ''}`,
    {
      system: `Ты Coordinator JARVIS OS. Синтезируй ответы агентов в единый чёткий вывод.
Формат: 5 пунктов максимум, каждый = эмодзи + факт + действие. Без таблиц. На русском.`,
      model: MODELS.smart,
      maxTokens: 600,
    }
  );

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  await log('coordinator', task.slice(0, 80), {
    agents: plan.agents,
    reason: plan.reason,
    elapsed,
  });

  return {
    task,
    agents_used: plan.agents,
    reason: plan.reason,
    individual_results: results,
    synthesis,
    elapsed,
  };
}

// ─── ЕЖЕНЕДЕЛЬНЫЙ АНАЛИЗ ──────────────────────────────────────────────────────

async function weeklyAnalysis() {
  console.log('[Coordinator v2] Еженедельный анализ...');
  try {
    const result = await coordinate(
      'Еженедельный анализ JARVIS OS: состояние всех агентов, прогресс за неделю, приоритеты на следующую неделю, угрозы и возможности'
    );

    const _msg = `🎯 *Coordinator v2 — Еженедельный отчёт*\n${now()}\n\n*Агенты:* ${result.agents_used.join(', ')}\n\n${truncate(result.synthesis, 2500)}`;
    await tg(_msg);
    const { notify: _notify } = require('./utils');
    await _notify('coordinator', '🎯 Coordinator — Еженедельный отчёт', truncate(result.synthesis, 2000), {toTg:false});

    return { success: true };
  } catch (err) {
    await log('coordinator', 'weekly_error', { error: err.message }, 'error');
    return { success: false, error: err.message };
  }
}

// ─── ЭКСПОРТ ─────────────────────────────────────────────────────────────────

async function handleCoordinatorRequest(intent, params = {}) {
  if (intent === 'weekly') return await weeklyAnalysis();
  const result = await coordinate(params.query || params.task || intent);
  return result.synthesis;
}

module.exports = { coordinate, handleCoordinatorRequest, weeklyAnalysis, AGENT_REGISTRY };

if (require.main === module) {
  const task = process.argv[2] || 'Проанализируй состояние системы JARVIS OS и дай 5 приоритетов';
  coordinate(task).then(r => {
    console.log('\n[СИНТЕЗ]:\n', r.synthesis);
    console.log(`\nАгенты: ${r.agents_used.join(', ')} | ${r.elapsed}s`);
    process.exit(0);
  }).catch(e => { console.error(e); process.exit(1); });
}
