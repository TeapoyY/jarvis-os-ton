/**
 * JARVIS OS — Worker v2.0
 * Умный обработчик очереди задач с маршрутизацией по агентам.
 * Cron: каждые 30 минут
 */
'use strict';

const { tg, claude, log, getTasks, completeTask, failTask, truncate, now, MODELS, claudeOrGpt} = require('./utils');

// ─── РЕЕСТР АГЕНТОВ ──────────────────────────────────────────────────────────

const AGENT_REGISTRY = {
  intelligence: {
    load: () => require('./intelligence'),
    call: (agent, query) => agent.handleIntelligenceRequest('research', { query }),
    description: 'исследование, аналитика, тренды, конкуренты',
  },
  hr: {
    load: () => require('./hr'),
    call: (agent, query) => agent.handleHRRequest('motivate', { query, context: query }),
    description: 'HR, обучение, психология, мотивация',
  },
  legal: {
    load: () => require('./legal'),
    call: (agent, query) => agent.handleLegalRequest('analyze', { query }),
    description: 'юридические вопросы, договоры, законы',
  },
  devops: {
    load: () => require('./devops'),
    call: (agent, query) => agent.handleDevOpsRequest ? agent.handleDevOpsRequest('analyze', { query }) : null,
    description: 'сервер, деплой, инфраструктура, PM2',
  },
  cybersecurity: {
    load: () => require('./cybersecurity'),
    call: (agent, query) => agent.handleCyberRequest('analyze', { query }),
    description: 'безопасность, аудит, защита',
  },
  innovation: {
    load: () => require('./innovation'),
    call: (agent, query) => agent.handleInnovationRequest('scan', { query }),
    description: 'инновации, автоматизация, идеи роста',
  },
  constructor: {
    load: () => require('./constructor'),
    call: (agent, query) => agent.handleConstructorRequest('request', { query }),
    description: 'создание агентов, проектирование',
  },
  coordinator: {
    load: () => require('./coordinator'),
    call: (agent, query) => agent.handleCoordinatorRequest('coordinate', { query }),
    description: 'координация нескольких агентов',
  },
  trader: {
    load: () => require('./trader'),
    call: (agent, query) => agent.handleTraderRequest('analysis', { query }),
    description: 'трейдинг, крипто, анализ рынков',
  },
};

// ─── МАРШРУТИЗАЦИЯ ────────────────────────────────────────────────────────────

// Ключевые слова для быстрой маршрутизации (без AI вызова)
const KEYWORD_ROUTES = {
  intelligence: ['исследу','анализ','тренд','конкурент','рынок','research','метрик','данные'],
  hr:           ['hr','обучен','мотивац','психолог','сотрудник','тренинг','выгоран'],
  legal:        ['закон','юрид','договор','суд','лицензи','gdpr','права','штраф'],
  devops:       ['сервер','деплой','nginx','pm2','docker','баг','ошибк','инфраструктур'],
  cybersecurity:['безопасност','взлом','атак','уязвимост','security','защит','пароль'],
  innovation:   ['инновац','автоматизир','оптимизир','идеи','новый инструм','рост'],
  constructor:  ['создай агент','новый агент','конструктор','построй'],
  coordinator:  ['скоординируй','все агенты','мультиагент','общий анализ'],
  trader:       ['трейд','торговл','биткоин','btc','eth','крипт','сигнал','rsi','биржа'],
};

function routeByKeywords(task) {
  const lower = task.toLowerCase();
  for (const [agent, keywords] of Object.entries(KEYWORD_ROUTES)) {
    if (keywords.some(kw => lower.includes(kw))) return agent;
  }
  return null;
}

async function routeWithAI(task) {
  const agents = Object.entries(AGENT_REGISTRY)
    .map(([name, info]) => `${name}: ${info.description}`)
    .join('\n');

  const result = await claudeOrGpt(
    `Определи агента для задачи: "${truncate(task, 200)}"\n\nАгенты:\n${agents}`,
    {
      system: 'Ты роутер задач. Отвечай ТОЛЬКО одним словом — именем агента из списка. Если ни один не подходит — ответь "general".',
      model: MODELS.fast,
      maxTokens: 10,
    }
  );

  const name = result.trim().toLowerCase().replace(/[^a-z]/g, '');
  return AGENT_REGISTRY[name] ? name : 'general';
}

// ─── ВЫПОЛНЕНИЕ ЗАДАЧИ ────────────────────────────────────────────────────────

async function executeWithAgent(agentName, task) {
  const registry = AGENT_REGISTRY[agentName];
  if (!registry) throw new Error(`Агент "${agentName}" не найден в реестре`);

  const agentModule = registry.load();
  // Таймаут 45 сек на агента
  const result = await Promise.race([
    registry.call(agentModule, task.title),
    new Promise((_,rej) => setTimeout(() => rej(new Error('Agent timeout 45s')), 45000))
  ]);
  return typeof result === 'object' ? JSON.stringify(result).slice(0, 800) : String(result).slice(0, 800);
}

async function executeGeneral(task) {
  return await claudeOrGpt(
    `Выполни задачу: ${task.title}`,
    {
      system: 'Ты роутер задач JARVIS OS. Выполняй задачи конкретно и по делу на основе реальных данных. Если задача не по твоей специализации — передай нужному агенту. На русском.',
      model: MODELS.smart,
      maxTokens: 800,
    }
  );
}

// ─── ГЛАВНЫЙ ОБРАБОТЧИК ───────────────────────────────────────────────────────

async function processTask(task) {
  console.log(`[Worker] Обработка: "${truncate(task.title, 60)}" → агент: ${task.agent}`);

  // Определяем агента
  let targetAgent = task.agent;

  // Если агент = 'worker', 'general' или не в реестре — маршрутизируем
  if (!targetAgent || targetAgent === 'worker' || targetAgent === 'general' || !AGENT_REGISTRY[targetAgent]) {
    targetAgent = routeByKeywords(task.title) || await routeWithAI(task.title);
  }

  console.log(`[Worker] → Роутинг: ${task.agent} → ${targetAgent}`);

  // Выполняем
  let result;
  try {
    if (targetAgent === 'general' || !AGENT_REGISTRY[targetAgent]) {
      result = await executeGeneral(task);
    } else {
      result = await executeWithAgent(targetAgent, task);
    }
  } catch (err) {
    // Фоллбэк на general если агент упал
    console.warn(`[Worker] Агент ${targetAgent} упал, fallback на general: ${err.message}`);
    result = await executeGeneral(task);
  }

  await completeTask(task.id);
  await log('worker', 'task_done', { taskId: task.id, agent: targetAgent, title: truncate(task.title, 80) });

  // Уведомление в Telegram
  await tg(
    `✅ *Задача выполнена*\n` +
    `Агент: ${targetAgent}\n` +
    `Задача: ${truncate(task.title, 80)}\n\n` +
    `${truncate(result, 500)}`
  );

  return { agent: targetAgent, result };
}

// ─── ЗАПУСК ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('[Worker v2] Проверка очереди...');

  const tasks = await getTasks('pending', null, 5);

  if (!tasks.length) {
    console.log('[Worker v2] Очередь пуста');
    return { processed: 0 };
  }

  console.log(`[Worker v2] Найдено ${tasks.length} задач`);
  let processed = 0;
  let errors = 0;

  for (const task of tasks) {
    try {
      await processTask(task);
      processed++;
    } catch (err) {
      console.error(`[Worker v2] Ошибка задачи ${task.id}:`, err.message);
      await failTask(task.id, err.message);
      await log('worker', 'task_failed', { taskId: task.id, error: err.message }, 'error');
      errors++;
    }
  }

  if (processed > 0) {
    console.log(`[Worker v2] ✅ Обработано: ${processed}, ошибок: ${errors}`);
  }

  return { processed, errors };
}

module.exports = { run, processTask, routeByKeywords, routeWithAI };

if (require.main === module) {
  run()
    .then(r => { console.log('[Worker v2] Done:', r); process.exit(0); })
    .catch(e => { console.error(e); process.exit(1); });
}
