/**
 * JARVIS OS — Doctor Agent v2.0
 * Диагностика + автоматическое исправление проблем.
 * Cron: 07:00 daily
 */
'use strict';

const { execSync } = require('child_process');
const fs = require('fs');
const { tg, claude, log, notify, supabase, now, MODELS, claudeOrGpt, getPeerContext} = require('./utils');
const { autoTask } = require('./auto-tasker');
const { remember, recall, recallAll } = require('./utils');

function run(cmd, timeout = 8000) {
  try { return execSync(cmd, { timeout }).toString().trim(); }
  catch (e) { return ''; }
}

// ─── ДИАГНОСТИКА ─────────────────────────────────────────────────────────────

function checkSyntax() {
  const issues = [], fixed = [];
  const files = fs.readdirSync('/root').filter(f =>
    f.endsWith('.js') && !['node_modules'].includes(f)
  );
  for (const f of files) {
    try { execSync(`node --check /root/${f}`, { timeout: 5000, stdio: 'pipe' }); }
    catch (e) {
      issues.push({ type: 'syntax', file: f, detail: e.stderr?.toString().slice(0, 150) || 'syntax error' });
    }
  }
  return { issues, fixed };
}

function checkPM2() {
  const issues = [], fixed = [];
  try {
    const list = JSON.parse(run('pm2 jlist'));
    for (const p of list) {
      if (p.pm2_env.status !== 'online') {
        // AUTOFIX: перезапускаем
        run(`pm2 restart ${p.name}`);
        fixed.push(`PM2 restart: ${p.name}`);
        issues.push({ type: 'pm2_down', name: p.name, fixed: true });
      } else if (p.pm2_env.restart_time > 20) {
        issues.push({ type: 'pm2_restarts', name: p.name, count: p.pm2_env.restart_time });
      }
    }
    // Проверяем что реально поднялись
    const after = JSON.parse(run('pm2 jlist'));
    const stillDown = after.filter(p => p.pm2_env.status !== 'online');
    if (stillDown.length > 0) {
      run('pm2 resurrect');
      fixed.push('PM2 resurrect called');
    }
  } catch (e) {
    issues.push({ type: 'pm2_unavailable', detail: e.message });
  }
  return { issues, fixed };
}

function checkSystem() {
  const issues = [], fixed = [];

  const disk = parseInt(run("df / | tail -1 | awk '{print $5}'") || '0');
  if (disk > 90) {
    // AUTOFIX: чистим логи
    run('pm2 flush');
    run('journalctl --vacuum-size=50M');
    run('find /root -name "*.log" -size +10M -exec truncate -s 5M {} \\;');
    fixed.push(`Disk cleanup (was ${disk}%)`);
    issues.push({ type: 'disk_critical', value: disk, fixed: true });
  } else if (disk > 80) {
    issues.push({ type: 'disk_warning', value: disk });
  }

  const mem = parseInt(run("free | grep Mem | awk '{print int($3/$2*100)}'") || '0');
  if (mem > 95) {
    // AUTOFIX: перезапускаем самые тяжёлые процессы
    run('sync && echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true');
    fixed.push(`Memory flush (was ${mem}%)`);
    issues.push({ type: 'mem_critical', value: mem, fixed: true });
  } else if (mem > 85) {
    issues.push({ type: 'mem_warning', value: mem });
  }

  return { issues, fixed };
}

function checkFiles() {
  const issues = [], fixed = [];
  const criticalFiles = [
    '/root/.env.jarvis', '/root/ecosystem.config.js',
    '/root/trader.js', '/root/utils.js'
  ];
  for (const f of criticalFiles) {
    if (!fs.existsSync(f)) {
      issues.push({ type: 'missing_file', file: f });
      continue;
    }
    const stat = fs.statSync(f);
    const mode = (stat.mode & 0o777).toString(8);
    if (mode !== '600') {
      // AUTOFIX: исправляем права
      fs.chmodSync(f, 0o600);
      fixed.push(`chmod 600: ${f}`);
      issues.push({ type: 'wrong_perms', file: f, was: mode, fixed: true });
    }
  }
  return { issues, fixed };
}

function checkCron() {
  const issues = [];
  const cron = run('crontab -l');
  const required = ['intelligence.js', 'cybersecurity.js', 'brief.js', 'alerts.js', 'watchdog.js', 'trader.js'];
  for (const script of required) {
    if (!cron.includes(script)) {
      issues.push({ type: 'missing_cron', script });
    }
  }
  return { issues, fixed: [] };
}

function checkNginx() {
  const issues = [], fixed = [];
  const status = run('systemctl is-active nginx');
  if (status !== 'active') {
    run('systemctl start nginx');
    fixed.push('nginx started');
    issues.push({ type: 'nginx_down', fixed: true });
  }
  return { issues, fixed };
}

function checkSuspiciousProcesses() {
  const issues = [];
  const miners = ['xmrig', 'cryptonight', 'stratum+tcp', 'minerd'];
  for (const m of miners) {
    const found = run(`ps aux | grep -i ${m} | grep -v grep`);
    if (found) issues.push({ type: 'suspected_miner', process: m, detail: found.slice(0, 100) });
  }
  return { issues, fixed: [] };
}

// ─── ГЛАВНАЯ ДИАГНОСТИКА ──────────────────────────────────────────────────────

async function diagnose() {
  console.log('[Doctor v2] Диагностика системы...');
  const start = Date.now();

  const checks = {
    syntax:    checkSyntax(),
    pm2:       checkPM2(),
    system:    checkSystem(),
    files:     checkFiles(),
    cron:      checkCron(),
    nginx:     checkNginx(),
    security:  checkSuspiciousProcesses(),
  };

  // Сводка
  const allIssues = Object.values(checks).flatMap(c => c.issues);
  const allFixed  = Object.values(checks).flatMap(c => c.fixed);
  const critical  = allIssues.filter(i => ['pm2_down','disk_critical','mem_critical','nginx_down','suspected_miner','missing_file'].includes(i.type));
  const warnings  = allIssues.filter(i => !['pm2_down','disk_critical','mem_critical','nginx_down','suspected_miner','missing_file'].includes(i.type));
  const autoFixed = allIssues.filter(i => i.fixed);

  // AI рекомендации только если есть нефиксированные критические
  const unfixed = critical.filter(i => !i.fixed);
  let aiAdvice = '';
  if (unfixed.length > 0) {
    const peerCtx = await getPeerContext('doctor').catch(()=>'');
    aiAdvice = await claudeOrGpt(
      `Критические проблемы JARVIS OS (не исправлены автоматически):\n${unfixed.map(i => JSON.stringify(i)).join('\n')}\n\nДай конкретные bash команды для исправления.${peerCtx ? '\n\nКонтекст коллег-агентов:\n'+peerCtx : ''}`,
      { system: 'Ты Doctor Agent — системный администратор. Кратко, конкретные команды, на русском. Показывай только реальные данные — не предполагай и не додумывай.', model: MODELS.fast, maxTokens: 400 }
    );
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  const score = Math.max(0, 100 - unfixed.length * 25 - warnings.length * 5);

  // Формируем отчёт
  const lines = [
    `🏥 *Doctor Report* | Score: ${score}/100 | ${elapsed}s`,
    `📅 ${now()}`,
    '',
  ];

  if (autoFixed.length > 0) lines.push(`🔧 *Авто-исправлено (${autoFixed.length}):*\n${autoFixed.map(i => `  ✅ ${i.fixed === true ? i.type + (i.name ? ' '+i.name : '') : i}`).join('\n')}`);
  if (unfixed.length > 0)   lines.push(`\n🚨 *Требует внимания (${unfixed.length}):*\n${unfixed.map(i => `  ❌ ${i.type}: ${JSON.stringify(i).slice(0, 80)}`).join('\n')}`);
  if (warnings.length > 0)  lines.push(`\n⚠️ *Предупреждения (${warnings.length}):*\n${warnings.slice(0, 5).map(i => `  • ${i.type}: ${i.detail || i.value || i.file || i.script || ''}`).join('\n')}`);
  if (aiAdvice)             lines.push(`\n🤖 *AI совет:*\n${aiAdvice.slice(0, 400)}`);
  if (allIssues.length === 0) lines.push('✅ Система полностью здорова. Проблем не найдено.');

  const report = lines.join('\n');
  console.log(report);

  // Telegram: всегда при критических, при warnings если >3
  if (unfixed.length > 0 || warnings.length > 3 || autoFixed.length > 0) {
    await notify('doctor', '🏥 Диагностика системы', report, {toTg:true});
  }

  await log('doctor', 'diagnose', {
    score, critical: critical.length, warnings: warnings.length,
    auto_fixed: autoFixed.length, elapsed
  }, unfixed.length > 0 ? 'warning' : 'ok');

  // Запоминаем состояние для других агентов
  await remember('doctor', 'last_score', score);
  await remember('doctor', 'last_run', new Date().toISOString());
  await remember('doctor', 'last_issues', allIssues.slice(0,5).map(i=>i.message||i).join('; '));

  // Если score < 80 или есть unfixed — создаём задачу для devops
  if (score < 80 || unfixed.length > 0) {
    try {
      const { autoTask } = require('./auto-tasker');
      await autoTask('doctor', report, {});
    } catch(e) { console.warn('[Doctor] autoTask skip:', e.message); }
  }

  return { score, issues: allIssues, fixed: allFixed, report };
}

async function handleDoctorRequest(intent, params = {}) {
  const result = await diagnose();
  return result.report;
}

module.exports = { diagnose, handleDoctorRequest };

if (require.main === module) {
  diagnose()
    .then(r => { console.log(`\n[Doctor v2] Score: ${r.score}/100 | Fixed: ${r.fixed.length}`); process.exit(0); })
    .catch(e => { console.error(e); process.exit(1); });
}
