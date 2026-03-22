/**
 * JARVIS OS — Innovation Agent v2.0
 * Новые технологии, автоматизация, идеи роста
 * Cron: 05:00 daily
 */
'use strict';

const { tg, claude, log, httpGet, sleep, now, truncate, MODELS, notify } = require('./utils');
const { remember, recall, recallAll } = require('./utils');

async function scanNewTechnologies(area = 'AI automation') {
  // Реальные данные из HN
  let hnData = [];
  try {
    const encoded = encodeURIComponent(area);
    const data = await httpGet(`https://hn.algolia.com/api/v1/search?query=${encoded}&tags=story&hitsPerPage=8`);
    hnData = (data.hits || []).map(h => `• ${h.title} (${h.points}pts)`);
  } catch(e) {}

  const context = hnData.length
    ? `Реальные обсуждения в tech-сообществе про "${area}":\n${hnData.join('\n')}`
    : `Область: ${area}`;

  const result = await claude(context, {
    system: `Ты Innovation Scout JARVIS OS. Анализируй новые технологии и их применимость.
Формат: технология | потенциал (🔥высокий/⚡средний/💧низкий) | как применить в JARVIS OS.
Конкретно, без воды. На русском.`,
    model: MODELS.smart,
    maxTokens: 800,
  });

  await log('innovation', 'scan_technologies', { area, hn_results: hnData.length });
  return result;
}

async function proposeAutomation(process) {
  const result = await claude(
    `Автоматизируй этот бизнес-процесс максимально: ${process}`,
    {
      system: 'Ты Automation Expert JARVIS OS. Предлагай конкретные способы автоматизации с реальными инструментами (n8n, cron, API, AI). Каждая идея = время сэкономлено + инструмент. На русском.',
      model: MODELS.smart,
      maxTokens: 700,
    }
  );
  await log('innovation', 'propose_automation', { process: truncate(process, 60) });
  return result;
}

async function generateGrowthIdeas(site, metrics = {}) {
  const result = await claude(
    `Сайт: ${site}\nМетрики: ${JSON.stringify(metrics)}\n\nПредложи 5 неочевидных идей роста.`,
    {
      system: 'Ты Growth Hacker JARVIS OS. Генерируй конкретные, быстрые, масштабируемые идеи роста для нишевых сайтов. На русском.',
      model: MODELS.smart,
      maxTokens: 700,
    }
  );
  await log('innovation', 'growth_ideas', { site });
  return result;
}

async function optimizeSystem() {
  const result = await claude(
    `Архитектура JARVIS OS: 16 агентов (Intelligence, HR, Legal, DevOps, Cybersecurity, Innovation, Constructor, Coordinator, Trader, Doctor, Brief, Worker, Watchdog, Alerts, QA + Bot).
Стек: Node.js, PM2, Supabase, Anthropic API, Telegram, nginx, Ubuntu.
Предложи 3-5 конкретных оптимизаций.`,
    {
      system: 'Ты System Architect JARVIS OS. Оптимизируй архитектуру: снижение затрат API, скорость, качество, надёжность. Конкретные изменения с оценкой эффекта. На русском.',
      model: MODELS.smart,
      maxTokens: 800,
    }
  );
  await log('innovation', 'optimize_system', {});
  return result;
}

async function runScheduled() {
  console.log('[Innovation v2] Плановый запуск 05:00...');
  try {
    const [tech, optimization] = await Promise.all([
      scanNewTechnologies('AI agents no-code automation monetization 2025'),
      optimizeSystem(),
    ]);

    await tg(
      `💡 *Innovation v2 — Отчёт*\n${now()}\n\n` +
      `*🔬 Новые технологии:*\n${truncate(tech, 1000)}\n\n` +
      `*⚙️ Оптимизация:*\n${truncate(optimization, 800)}`
    );

    await notify('innovation', '💡 Innovation — Отчёт', truncate(tech + '\n\n' + optimization, 2000), {toTg:false});
    console.log('[Innovation v2] ✅ Готово');
    return { success: true };
  } catch (err) {
    await log('innovation', 'scheduled_error', { error: err.message }, 'error');
    return { success: false, error: err.message };
  }
}

async function handleInnovationRequest(intent, params = {}) {
  switch (intent) {
    case 'scan': case 'technology':       return await scanNewTechnologies(params.area || params.query || 'AI automation');
    case 'automate': case 'automation':   return await proposeAutomation(params.process || params.query);
    case 'growth': case 'ideas':          return await generateGrowthIdeas(params.site || 'JARVIS', params.metrics);
    case 'optimize': case 'system':       return await optimizeSystem();
    case 'weekly': case 'scheduled':      return await runScheduled();
    default:                              return await scanNewTechnologies(params.query || intent);
  }
}

module.exports = { handleInnovationRequest, scanNewTechnologies, proposeAutomation, generateGrowthIdeas, optimizeSystem, runScheduled };

if (require.main === module) {
  runScheduled().then(r => { console.log('[Innovation v2] Done:', r); process.exit(r.success ? 0 : 1); }).catch(e => { console.error(e); process.exit(1); });
}
