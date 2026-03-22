/**
 * JARVIS Trust Layer v1.0
 * 
 * Внутренняя подотчётность мультиагентных систем.
 * 
 * Три модуля:
 * ① Consent Engine  — политики: что агент имеет право делать
 * ② Audit Chain     — цепочка решений на человеческом языке
 * ③ Arbitration     — разрешение конфликтов между агентами
 * 
 * Использование:
 *   const tl = require('./trust-layer');
 *   await tl.consent.check('finance', 'send_payment', { amount: 600 });
 *   await tl.audit.log('hr', 'reject_candidate', 'Падение выручки по данным Intelligence');
 *   await tl.arbitrate('devops', 'claude', 'Перезапустить PM2?');
 */

'use strict';

const { createClient } = require('@supabase/supabase-js');

function getSB() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
}

// ═══════════════════════════════════════════════════════════════
// ① CONSENT ENGINE — политики на человеческом языке
// ═══════════════════════════════════════════════════════════════

/**
 * Политики по умолчанию.
 * Формат: { agent: { action: { limit, require_approval, reason } } }
 * 
 * Владелец системы задаёт эти политики один раз.
 * Агент сверяется с ними перед каждым действием.
 */
const DEFAULT_POLICIES = {
  finance: {
    send_payment:   { limit: 500,  require_approval: true,  reason: 'Платежи выше $500 требуют подтверждения владельца' },
    add_expense:    { limit: 200,  require_approval: false, reason: 'Расходы до $200 — автоматически' },
    add_income:     { limit: null, require_approval: false, reason: 'Доходы записываются без ограничений' },
  },
  devops: {
    restart_process: { limit: null, require_approval: false, reason: 'DevOps может рестартовать процессы' },
    delete_file:     { limit: null, require_approval: true,  reason: 'Удаление файлов — только с явного разрешения' },
    deploy:          { limit: null, require_approval: false, reason: 'Деплой разрешён после проверки синтаксиса' },
  },
  intelligence: {
    external_request: { limit: 50,  require_approval: false, reason: 'До 50 внешних запросов в сессию' },
  },
  coordinator: {
    run_agent:       { limit: 5,   require_approval: false, reason: 'Координатор может запускать до 5 агентов за раз' },
  },
  // Дефолтная политика для любого агента
  _default: {
    _any: { limit: null, require_approval: false, reason: 'Действие разрешено по умолчанию' },
  }
};

const consent = {
  /**
   * Проверить: имеет ли агент право выполнить действие?
   * @returns { allowed: bool, reason: string, requires_approval: bool }
   */
  check(agent, action, params = {}) {
    const agentPolicies = DEFAULT_POLICIES[agent] || DEFAULT_POLICIES._default;
    const policy = agentPolicies[action] || DEFAULT_POLICIES._default._any;

    // Проверка лимита
    if (policy.limit !== null && params.amount && params.amount > policy.limit) {
      return {
        allowed: false,
        requires_approval: true,
        reason: `[${agent}→${action}] Превышен лимит ${policy.limit}. ${policy.reason}`
      };
    }

    // Требует явного подтверждения
    if (policy.require_approval && !params.approved) {
      return {
        allowed: false,
        requires_approval: true,
        reason: `[${agent}→${action}] Требует подтверждения владельца. ${policy.reason}`
      };
    }

    return {
      allowed: true,
      requires_approval: false,
      reason: `[${agent}→${action}] Разрешено. ${policy.reason}`
    };
  },

  /**
   * Обновить политику для агента
   */
  setPolicy(agent, action, policy) {
    if (!DEFAULT_POLICIES[agent]) DEFAULT_POLICIES[agent] = {};
    DEFAULT_POLICIES[agent][action] = policy;
  },

  /**
   * Получить все политики агента
   */
  getPolicies(agent) {
    return DEFAULT_POLICIES[agent] || DEFAULT_POLICIES._default;
  }
};

// ═══════════════════════════════════════════════════════════════
// ② AUDIT CHAIN — цепочка решений на человеческом языке
// ═══════════════════════════════════════════════════════════════

const audit = {
  /**
   * Записать решение агента в Audit Chain
   * @param agent   — кто принял решение
   * @param action  — что сделал
   * @param reason  — почему (на человеческом языке)
   * @param meta    — дополнительные данные { source, files, result }
   */
  async log(agent, action, reason, meta = {}) {
    try {
      const entry = {
        agent,
        key: `audit_${Date.now()}`,
        value: JSON.stringify({
          action,
          reason,
          source: meta.source || null,      // откуда получил данные для решения
          files:  meta.files  || [],         // какие файлы затронул
          result: meta.result || null,       // что получилось
          ts: new Date().toISOString(),
        }),
        updated_at: new Date().toISOString(),
      };

      const sb = getSB();
      await sb.from('memory').upsert(entry, { onConflict: 'agent,key' });
      return true;
    } catch(e) {
      console.error('[TrustLayer/Audit] log error:', e.message);
      return false;
    }
  },

  /**
   * Прочитать историю решений агента
   * @returns массив записей в хронологическом порядке
   */
  async history(agent, limit = 20) {
    try {
      const sb = getSB();
      const { data } = await sb
        .from('memory')
        .select('key,value,updated_at')
        .eq('agent', agent)
        .like('key', 'audit_%')
        .order('updated_at', { ascending: false })
        .limit(limit);

      return (data || []).map(r => {
        try { return JSON.parse(r.value); } catch(e) { return { action: r.value }; }
      });
    } catch(e) { return []; }
  },

  /**
   * Получить читаемый отчёт по агенту
   */
  async report(agent, limit = 10) {
    const history = await audit.history(agent, limit);
    if (!history.length) return `[${agent}] Нет записей в Audit Chain.`;

    const lines = history.map(h =>
      `• ${h.ts ? new Date(h.ts).toLocaleTimeString('ru') : '—'} [${h.action}]: ${h.reason}` +
      (h.source ? ` (источник: ${h.source})` : '') +
      (h.files?.length ? ` [файлы: ${h.files.join(', ')}]` : '')
    );

    return `Audit Chain [${agent}] — последние ${history.length} решений:\n${lines.join('\n')}`;
  },

  /**
   * Получить читаемый отчёт по ВСЕЙ системе
   */
  async systemReport(limit = 5) {
    const agents = ['doctor','intelligence','devops','coordinator','brief','hr','innovation','finance','cybersecurity','market_research'];
    const parts = [];

    for (const agent of agents) {
      const history = await audit.history(agent, limit);
      if (history.length) {
        parts.push(`\n[${agent.toUpperCase()}]`);
        history.slice(0, 3).forEach(h =>
          parts.push(`  • [${h.action}]: ${h.reason}`)
        );
      }
    }

    return parts.length
      ? `JARVIS Audit Chain — системный отчёт:\n${parts.join('\n')}`
      : 'Audit Chain пуст — агенты ещё не записывали решения.';
  }
};

// ═══════════════════════════════════════════════════════════════
// ③ ARBITRATION — разрешение конфликтов между агентами
// ═══════════════════════════════════════════════════════════════

// Иерархия приоритетов (выше = важнее)
const PRIORITY = {
  doctor:         10, // здоровье системы — критично
  cybersecurity:  9,
  devops:         8,
  coordinator:    7,
  brief:          6,
  finance:        5,
  intelligence:   4,
  hr:             3,
  innovation:     2,
  market_research:1,
};

const arbitration = {
  /**
   * Разрешить конфликт между двумя агентами
   * @returns { winner, loser, decision, reason }
   */
  resolve(agentA, agentB, context = '') {
    const prioA = PRIORITY[agentA] || 0;
    const prioB = PRIORITY[agentB] || 0;

    const winner = prioA >= prioB ? agentA : agentB;
    const loser  = prioA >= prioB ? agentB : agentA;

    const decision = {
      winner,
      loser,
      decision: `Принято решение агента [${winner}]`,
      reason: `Приоритет: ${winner}(${PRIORITY[winner]||0}) > ${loser}(${PRIORITY[loser]||0})`,
      context,
      ts: new Date().toISOString(),
    };

    // Записываем в Audit Chain
    audit.log('arbitration', `conflict:${agentA}vs${agentB}`,
      `Принято: ${winner}. Отклонено: ${loser}. ${decision.reason}`,
      { source: context }
    );

    return decision;
  },

  /**
   * Эскалация к человеку — когда система не может решить сама
   * Отправляет уведомление с готовым контекстом для решения за 10 секунд
   */
  async escalate(agents, question, context = '') {
    try {
      const { tg } = require('./utils');
      const agentList = Array.isArray(agents) ? agents.join(' vs ') : agents;

      const message =
        `⚖️ *Trust Layer — Эскалация*\n\n` +
        `*Конфликт:* ${agentList}\n` +
        `*Вопрос:* ${question}\n` +
        (context ? `*Контекст:* ${context}\n` : '') +
        `\nТребуется решение владельца.`;

      await tg(message);

      await audit.log('arbitration', 'escalation',
        `Эскалировано к владельцу: ${agentList} — "${question}"`,
        { source: context }
      );

      return { escalated: true, message };
    } catch(e) {
      console.error('[TrustLayer/Arbitration] escalate error:', e.message);
      return { escalated: false, error: e.message };
    }
  },

  /**
   * Получить иерархию приоритетов
   */
  getPriority(agent) {
    return PRIORITY[agent] || 0;
  }
};

// ═══════════════════════════════════════════════════════════════
// ПУБЛИЧНЫЙ API
// ═══════════════════════════════════════════════════════════════

/**
 * Быстрая проверка перед действием.
 * Агент вызывает это в начале любого значимого действия.
 * 
 * Пример:
 *   const ok = await tl.guard('finance', 'send_payment', { amount: 1000 });
 *   if (!ok.allowed) return ok.reason;
 */
async function guard(agent, action, params = {}) {
  const result = consent.check(agent, action, params);

  // Логируем попытку действия
  await audit.log(agent, action,
    result.allowed ? `Разрешено: ${result.reason}` : `Заблокировано: ${result.reason}`,
    { result: result.allowed ? 'allowed' : 'blocked' }
  );

  return result;
}

/**
 * Полный отчёт о состоянии Trust Layer
 */
async function status() {
  const { mutex } = require('./jarvis-doctrine');
  const locks = mutex.status();

  return {
    consent:     { policies: Object.keys(DEFAULT_POLICIES).filter(k => k !== '_default').length + ' агентов' },
    audit:       { note: 'см. audit.systemReport()' },
    arbitration: { priority_agents: Object.keys(PRIORITY).length },
    mutex:       locks ? `${locks.length} активных блокировок` : 'нет блокировок',
  };
}

module.exports = {
  consent,
  audit,
  arbitration,
  guard,
  status,
};
