/**
 * JARVIS OS — Constructor Agent v2.0
 * Создание новых агентов, проектирование, авторасширение системы
 */
'use strict';

const fs = require('fs');
const { tg, claude, log, now, truncate, MODELS } = require('./utils');

const AGENT_TEMPLATE = `/**
 * JARVIS OS — {NAME} Agent v1.0
 * {PURPOSE}
 */
'use strict';

const { tg, claude, log, now, truncate, MODELS } = require('./utils');

{FUNCTIONS}

async function handle{CAPITALIZED}Request(intent, params = {}) {
  // Роутинг по intent
  return await {MAIN_FUNCTION}(params.query || intent);
}

module.exports = { handle{CAPITALIZED}Request };

if (require.main === module) {
  handle{CAPITALIZED}Request('run', {}).then(r => { console.log(r); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });
}`;

// Список всех агентов системы
const SYSTEM_AGENTS = [
  { name: 'Intelligence',   file: 'intelligence.js',   role: 'Исследования + веб-поиск + аналитика' },
  { name: 'HR',             file: 'hr.js',             role: 'Обучение агентов + психология' },
  { name: 'Legal',          file: 'legal.js',          role: 'Юридические вопросы РФ' },
  { name: 'DevOps',         file: 'devops.js',         role: 'Инфраструктура + деплой + мониторинг' },
  { name: 'Cybersecurity',  file: 'cybersecurity.js',  role: 'Безопасность + аудит + защита' },
  { name: 'Innovation',     file: 'innovation.js',     role: 'Новые технологии + идеи роста' },
  { name: 'Constructor',    file: 'constructor.js',    role: 'Создание агентов + проектирование' },
  { name: 'Coordinator',    file: 'coordinator.js',    role: 'Координация мультиагентных задач' },
  { name: 'Trader',         file: 'trader.js',         role: 'Крипто трейдинг + сигналы' },
  { name: 'Doctor',         file: 'doctor.js',         role: 'Диагностика + авто-лечение системы' },
  { name: 'Brief',          file: 'brief.js',          role: 'Chief of Staff — брифинги' },
  { name: 'Worker',         file: 'worker.js',         role: 'Обработка очереди задач' },
  { name: 'Watchdog',       file: 'watchdog.js',       role: 'PM2 мониторинг каждые 30 мин' },
  { name: 'Alerts',         file: 'alerts.js',         role: 'Критические алерты' },
];

async function designAgent(agentName, agentPurpose, capabilities = []) {
  const prompt = `Создай полный рабочий Node.js агент для JARVIS OS:
Имя: ${agentName}
Назначение: ${agentPurpose}
Возможности: ${capabilities.join(', ')}

ОБЯЗАТЕЛЬНО используй:
\`\`\`
const { tg, claude, log, now, truncate, MODELS } = require('./utils');
\`\`\`

Структура:
1. Основные функции агента
2. handle${agentName.charAt(0).toUpperCase() + agentName.slice(1)}Request(intent, params) — роутинг
3. module.exports
4. Прямой запуск (if require.main === module)

Верни ТОЛЬКО готовый Node.js код.`;

  const code = await claude(prompt, {
    system: `Ты Конструкторское бюро JARVIS OS. Генерируй production-ready Node.js код агентов.
Стандарт: ES6+, async/await, обработка ошибок, логирование через utils.log().
Все агенты используют utils.js как общий модуль. Код без ошибок, готов к запуску.`,
    model: MODELS.smart,
    maxTokens: 2000,
  });

  // Автоматически сохраняем файл
  const filename = `/root/${agentName.toLowerCase()}.js`;
  const cleanCode = code.replace(/```javascript|```js|```/g, '').trim();
  fs.writeFileSync(filename, cleanCode);

  await log('constructor', 'design_agent', { agentName, agentPurpose, file: filename });
  return `✅ Агент ${agentName} создан: ${filename}\n\nКод:\n${truncate(cleanCode, 500)}`;
}

async function createAgentFromRequest(userRequest) {
  const agentList = SYSTEM_AGENTS.map(a => `${a.name}: ${a.role}`).join('\n');

  const plan = await claude(
    `Запрос: ${userRequest}\n\nСуществующие агенты:\n${agentList}`,
    {
      system: `Ты архитектор JARVIS OS. Определи: нужен новый агент или расширить существующий?
Если новый — ответь JSON: {"action": "create", "name": "AgentName", "purpose": "...", "capabilities": ["...", "..."]}
Если расширить — ответь JSON: {"action": "extend", "agent": "ExistingName", "additions": ["..."]}
ТОЛЬКО JSON без пояснений.`,
      model: MODELS.fast,
      maxTokens: 200,
    }
  );

  let decision;
  try { decision = JSON.parse(plan.replace(/```json|```/g, '').trim()); }
  catch(e) { decision = { action: 'create', name: 'Custom', purpose: userRequest, capabilities: ['general'] }; }

  if (decision.action === 'create') {
    return await designAgent(decision.name, decision.purpose, decision.capabilities || []);
  } else {
    return `💡 Рекомендация: расширить агент *${decision.agent}*\nДобавить: ${(decision.additions || []).join(', ')}`;
  }
}

function listSystemAgents() {
  const list = SYSTEM_AGENTS.map(a => `✅ *${a.name}* — ${a.role}`).join('\n');
  return `🏗️ *Агенты JARVIS OS (${SYSTEM_AGENTS.length})*\n\n${list}`;
}

async function analyzeAndImprove(agentName) {
  let code = '';
  try { code = fs.readFileSync(`/root/${agentName.toLowerCase()}.js`, 'utf8'); }
  catch(e) { return `Файл агента ${agentName} не найден`; }

  const result = await claude(
    `Проанализируй и улучши агента "${agentName}":\n\n${truncate(code, 3000)}`,
    {
      system: 'Ты Code Reviewer JARVIS OS. Анализируй: обработка ошибок, эффективность, безопасность. Дай конкретные улучшения. На русском.',
      model: MODELS.smart,
      maxTokens: 1000,
    }
  );
  await log('constructor', 'improve_agent', { agentName });
  return result;
}

async function handleConstructorRequest(intent, params = {}) {
  switch (intent) {
    case 'design': case 'create_agent':   return await designAgent(params.name || 'NewAgent', params.purpose || params.query, params.capabilities || []);
    case 'build': case 'request':         return await createAgentFromRequest(params.query || params.request);
    case 'improve': case 'review':        return await analyzeAndImprove(params.agent || params.query);
    case 'list': case 'agents':           return listSystemAgents();
    default:                              return await createAgentFromRequest(params.query || intent);
  }
}

module.exports = { handleConstructorRequest, designAgent, createAgentFromRequest, listSystemAgents, analyzeAndImprove, SYSTEM_AGENTS };

if (require.main === module) {
  const intent = process.argv[2] || 'list';
  const query = process.argv[3] || '';
  handleConstructorRequest(intent, { query }).then(r => { console.log('[Constructor v2]\n', r); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });
}
