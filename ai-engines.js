/**
 * AI Engines — единый модуль всех AI движков JARVIS OS
 * v2.0 — исправлено:
 *   - env через env-loader (один раз, не 4x)
 *   - require на уровне модуля, не внутри роутов
 *   - таймауты по движкам: JARVIS 60s, остальные 20s
 *   - fallback реализован по доктрине: jarvis→claude, gpt→claude, deepseek→claude
 *   - убран claudeMode/CLAUDE_ANALYTIC_MODE (мёртвая фича)
 *   - логирование решений роутера буферизировано (не пишет в Supabase на каждый чат)
 */

'use strict';

require('./env-loader');

const https   = require('https');
const { smartRoute, recordResult } = require('./jarvis-router');
const { mutex, getFallback, isAlive, getSystemPrompt } = require('./jarvis-doctrine');
const { jarvisChat } = require('./jarvis-tools');

// ─── HTTP helper с настраиваемым таймаутом ────────────────────────────────────
function httpsPost(hostname, path, headers, body, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = https.request({
      hostname, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch(e) { reject(new Error('Parse error: ' + d.substring(0, 200))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error(`Timeout after ${timeoutMs}ms`)); });
    req.write(data);
    req.end();
  });
}

// ─── ДВИЖОК: JARVIS (Claude Sonnet + tools) — таймаут 60s ────────────────────
async function engineJarvis(message, history = []) {
  const lock = mutex.acquire('server', 'JARVIS', message.substring(0, 50));
  if (!lock.ok) {
    return { response: `⏳ ${lock.reason}. Подожди немного и повтори запрос.` };
  }
  try {
    return await jarvisChat(message, history);
  } finally {
    mutex.release('server');
  }
}

// ─── ДВИЖОК: Claude (аналитик, без tools) — таймаут 20s ─────────────────────
async function engineClaude(message, history = [], asFallbackFor = null) {
  const roleLabel = asFallbackFor
    ? `[Замена ${asFallbackFor.toUpperCase()} — основной AI недоступен]\n`
    : '';

  const system = getSystemPrompt('claude', 'Ты Claude — аналитический движок JARVIS OS. ');

  const messages = [
    ...history.slice(-20),
    { role: 'user', content: roleLabel + message }
  ];

  const result = await httpsPost('api.anthropic.com', '/v1/messages', {
    'x-api-key': process.env.ANTHROPIC_API_KEY,
    'anthropic-version': '2023-06-01'
  }, {
    model: 'claude-sonnet-4-20250514',
    max_tokens: 1024,
    system,
    messages
  }, 20000);

  const response = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  if (!response) throw new Error(result.error?.message || 'Пустой ответ Claude');
  return { response };
}

// ─── ДВИЖОК: GPT-4o — таймаут 20s ────────────────────────────────────────────
async function engineGPT(message, history = [], asFallbackFor = null) {
  if (!process.env.OPENAI_API_KEY) throw new Error('No OPENAI_API_KEY');

  const roleLabel = asFallbackFor
    ? `[Замена ${asFallbackFor.toUpperCase()} — основной AI недоступен]\n`
    : '';

  const system = getSystemPrompt('gpt', 'Ты GPT — стратегический советник JARVIS OS. ');

  const messages = [
    { role: 'system', content: system },
    ...history.slice(-20),
    { role: 'user', content: roleLabel + message }
  ];

  const result = await httpsPost('api.openai.com', '/v1/chat/completions', {
    'Authorization': 'Bearer ' + process.env.OPENAI_API_KEY
  }, { model: 'gpt-4o', max_tokens: 1024, messages }, 20000);

  const response = result.choices?.[0]?.message?.content;
  if (!response || !isAlive(response)) throw new Error(result.error?.message || 'GPT недоступен');
  return { response };
}

// ─── ДВИЖОК: DeepSeek — таймаут 20s ──────────────────────────────────────────
async function engineDeepSeek(message, history = [], asFallbackFor = null) {
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('No DEEPSEEK_API_KEY');

  const roleLabel = asFallbackFor
    ? `[Замена ${asFallbackFor.toUpperCase()} — основной AI недоступен]\n`
    : '';

  const system = getSystemPrompt('deepseek', 'Ты DeepSeek — аналитический и технический движок JARVIS OS. ');

  const messages = [
    { role: 'system', content: system },
    ...history.slice(-20),
    { role: 'user', content: roleLabel + message }
  ];

  const result = await httpsPost('api.deepseek.com', '/chat/completions', {
    'Authorization': 'Bearer ' + process.env.DEEPSEEK_API_KEY
  }, { model: 'deepseek-chat', max_tokens: 1024, messages }, 20000);

  const response = result.choices?.[0]?.message?.content;
  if (!response || !isAlive(response)) throw new Error(result.error?.message || 'DeepSeek недоступен');
  return { response };
}

// ─── FALLBACK RUNNER — по доктрине: jarvis→claude, gpt→claude, deepseek→claude
async function withFallback(engine, message, history) {
  const runners = {
    jarvis:   () => engineJarvis(message, history),
    claude:   () => engineClaude(message, history),
    gpt:      () => engineGPT(message, history),
    deepseek: () => engineDeepSeek(message, history),
    qwen:     () => engineQwen(message, history),
    gemini:   () => engineGemini(message, history),
  };

  if (!runners[engine]) {
    return { response: `⚠️ Неизвестный движок: ${engine}`, _usedEngine: null, _fallback: true };
  }

  // Пробуем основной
  try {
    const result = await runners[engine]();
    if (result?.response && isAlive(result.response)) {
      return { ...result, _usedEngine: engine, _fallback: false };
    }
    throw new Error('Пустой или мёртвый ответ');
  } catch(e) {
    // Основной упал — fallback по доктрине (все→claude, кроме claude→jarvis)
    const fallbackEngine = getFallback(engine); // из jarvis-doctrine.js
    if (!fallbackEngine || fallbackEngine === engine || !runners[fallbackEngine]) {
      return { response: `⚠️ ${engine} недоступен, резервный не назначен.`, _usedEngine: null, _fallback: true };
    }
    try {
      const fbRunner = fallbackEngine === 'claude'
        ? () => engineClaude(message, history, engine)
        : fallbackEngine === 'jarvis'
          ? () => engineJarvis(message, history)
          : () => engineClaude(message, history, engine);

      const result = await fbRunner();
      const notice = `⚠️ *${engine.toUpperCase()} недоступен — отвечает ${fallbackEngine.toUpperCase()} в роли замены.*\n\n`;
      return { response: notice + result.response, _usedEngine: fallbackEngine, _fallback: true };
    } catch(e2) {
      return { response: `⚠️ ${engine} и резервный ${fallbackEngine} оба недоступны.`, _usedEngine: null, _fallback: true };
    }
  }
}

// ─── ДВИЖОК: Симбиоз (GPT + Claude + DeepSeek, арбитраж Claude) ─────────────
// v3.0 — DeepSeek возвращён в симбиоз как технический аналитик
async function engineSymbiosis(message, history = []) {
  const [gptRes, claudeRes, deepseekRes] = await Promise.allSettled([
    engineGPT(message, history),
    engineClaude(message, history),
    engineDeepSeek(message, history)
  ]);

  const parts = [];
  const alive = {};

  const extract = (res, key, label) => {
    const text = res.status === 'fulfilled' ? res.value?.response : null;
    const ok = isAlive(text);
    alive[key] = ok;
    if (ok) parts.push({ key, label, text });
  };

  extract(gptRes,      'gpt',      '🟢 GPT (Стратег)');
  extract(claudeRes,   'claude',   '⚡ Claude (Аналитик)');
  extract(deepseekRes, 'deepseek', '🔵 DeepSeek (Технолог)');

  if (parts.length === 0) {
    return { response: '⚠️ Все AI-движки недоступны. Проверь подключение и баланс.' };
  }

  // Если только один ответил — возвращаем без арбитража
  if (parts.length === 1) {
    const dead = Object.entries(alive).filter(([,ok])=>!ok).map(([k])=>k.toUpperCase()).join(', ');
    return { response: `${parts[0].label}:\n${parts[0].text}\n\n_ℹ️ ${dead} недоступен — арбитраж пропущен_` };
  }

  const deadNotice = Object.entries(alive)
    .filter(([,ok]) => !ok)
    .map(([k]) => `${k.toUpperCase()} недоступен`)
    .join('; ');

  const arbitrationPrompt = getSystemPrompt('symbiosis', '') +
    `\n\nВопрос пользователя: "${message}"\n\n` +
    parts.map(p => `${p.label}:\n${p.text}`).join('\n\n---\n\n') +
    `\n\nКак Арбитр:\n` +
    `1. Найди общее — это наиболее достоверно\n` +
    `2. При противоречиях: "Принято: X. Отклонено: Y. Причина: Z"\n` +
    `3. Дай цельный итоговый ответ`;

  let arbitration = '';
  try {
    const arbResult = await httpsPost('api.anthropic.com', '/v1/messages', {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    }, {
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: 'Ты арбитр системы JARVIS OS. Синтезируй и разреши противоречия. Русский язык.',
      messages: [{ role: 'user', content: arbitrationPrompt }]
    }, 20000);
    arbitration = (arbResult.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('');
  } catch(e) {
    arbitration = '(арбитраж недоступен — см. ответы выше)';
  }

  const blocks = parts.map(p => `${p.label}:\n${p.text}`);
  blocks.push(`\n🧠 **JARVIS Арбитраж:**\n${arbitration}`);
  if (deadNotice) blocks.push(`\n_ℹ️ ${deadNotice}_`);

  return { response: blocks.join('\n\n---\n\n') };
}

// ─── Универсальный роутер ─────────────────────────────────────────────────────
async function aiRoute(mode, message, history = []) {
  let engine = mode || 'auto';
  let routeInfo = null;

  if (engine === 'auto') {
    routeInfo = await smartRoute(message, null);
    engine = routeInfo.engine;
  } else {
    routeInfo = await smartRoute(message, engine);
  }

  if (engine === 'symbiosis') {
    const result = await engineSymbiosis(message, history);
    return { ...result, _route: { engine, type: routeInfo.type, reason: routeInfo.reason } };
  }

  const result = await withFallback(engine, message, history);
  return {
    ...result,
    _route: {
      engine: result._usedEngine || engine,
      originalEngine: engine,
      fallback: result._fallback,
      type: routeInfo.type,
      reason: routeInfo.reason
    }
  };
}


// ─── QWEN (OpenRouter — бесплатный fallback) ──────────────────────────────────
async function engineQwen(message, history = []) {
  const https = require('https');
  const MODELS = ['qwen/qwen3.5-flash-02-23', 'qwen/qwen3-coder:free', 'qwen/qwen3-4b:free'];
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY не задан');

  const system = getSystemPrompt('claude', 'Ты Qwen — AI ассистент JARVIS OS. ');
  const messages = [
    { role: 'system', content: system },
    ...history.slice(-6).map(m => ({ role: m.role === 'agent' ? 'assistant' : m.role, content: m.content || m.text || '' })),
    { role: 'user', content: message }
  ];

  for (const model of MODELS) {
    try {
      const body = JSON.stringify({ model, messages, max_tokens: 1000, stream: false });
      const response = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: 'openrouter.ai',
          path: '/api/v1/chat/completions',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + key,
            'HTTP-Referer': 'https://jarvis-os.com',
            'X-Title': 'JARVIS OS'
          },
          timeout: 30000
        }, res => {
          let d = '';
          res.on('data', c => d += c);
          res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(e); } });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.write(body);
        req.end();
      });
      if (response.error) throw new Error(response.error.message);
      const text = response.choices?.[0]?.message?.content;
      if (!text) throw new Error('empty response');
      return { response: text, _usedEngine: 'qwen', _model: model, _fallback: false };
    } catch(e) {
      console.error('[Qwen] model', model, 'failed:', e.message);
      continue;
    }
  }
  throw new Error('Все Qwen модели недоступны');
}


async function engineGemini(message, history = []) {
  const https = require('https');
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error('OPENROUTER_API_KEY не задан');

  const system = getSystemPrompt('claude', 'Ты Gemini — AI ассистент JARVIS OS. Отвечай кратко, по делу, на русском.');
  const model = 'google/gemini-2.5-flash-lite';

  const messages = [
    { role: 'system', content: system },
    ...history.slice(-6).map(m => ({ role: m.role === 'agent' ? 'assistant' : m.role, content: m.content || m.text || '' })),
    { role: 'user', content: message }
  ];

  const body = JSON.stringify({ model, messages, max_tokens: 1000, stream: false });

  const response = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'openrouter.ai',
      path: '/api/v1/chat/completions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
        'HTTP-Referer': 'https://jarvis-os.com',
        'X-Title': 'JARVIS OS'
      },
      timeout: 20000
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch(e) { reject(e); } });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body);
    req.end();
  });

  if (response.error) throw new Error(response.error.message);
  const text = response.choices?.[0]?.message?.content;
  if (!text) throw new Error('empty response');
  return { response: text, _usedEngine: 'gemini', _model: model, _fallback: false };
}
module.exports = { aiRoute, engineClaude, engineGPT, engineDeepSeek, engineJarvis, engineSymbiosis, engineQwen, engineGemini };
