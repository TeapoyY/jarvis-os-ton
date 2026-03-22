/**
 * JARVIS OS — DevOps Agent v2.0
 * Мониторинг инфраструктуры, деплой, оптимизация сервера
 * Cron: 06:00, 12:00, 18:00 daily
 */
'use strict';

const { execSync } = require('child_process');
const { tg, claude, log, now, truncate, MODELS, notify } = require('./utils');
const { remember, recall, recallAll } = require('./utils');

function run(cmd) {
  try { return execSync(cmd, { timeout: 8000 }).toString().trim(); }
  catch (e) { return ''; }
}

async function getSystemStatus() {
  const disk   = run("df / | tail -1 | awk '{print $5}'");
  const ram    = run("free -m | awk 'NR==2{printf \"%d/%d MB (%d%%)\", $3,$2,int($3/$2*100)}'");
  const load   = run("uptime | awk -F'load average:' '{print $2}'").trim();
  const uptime = run('uptime -p');
  const nginx  = run('systemctl is-active nginx');
  const swap   = run("free -m | awk 'NR==3{printf \"%d/%d MB\", $3,$2}'");

  let pm2 = [];
  try { pm2 = JSON.parse(run('pm2 jlist')).map(p => ({ name: p.name, status: p.pm2_env.status, mem: Math.round(p.monit?.memory / 1024 / 1024) + 'MB', restarts: p.pm2_env.restart_time })); }
  catch(e) {}

  return { disk, ram, load, uptime, nginx, swap, pm2 };
}

async function analyzeSystem(query = null) {
  const sys = await getSystemStatus();

  const pm2Lines = sys.pm2.map(p =>
    `${p.status === 'online' ? '🟢' : '🔴'} ${p.name}: ${p.mem}, ↺${p.restarts}`
  ).join('\n');

  const statusBlock = [
    `💾 Диск: ${sys.disk} | 🧠 RAM: ${sys.ram}`,
    `🔄 Swap: ${sys.swap} | ⚡ Load: ${sys.load}`,
    `🌐 Nginx: ${sys.nginx} | ⏱ ${sys.uptime}`,
    `\n*PM2:*\n${pm2Lines}`
  ].join('\n');

  if (query) {
    const result = await claude(
      `Состояние сервера:\n${statusBlock}\n\nВопрос: ${query}`,
      { system: 'Ты DevOps Agent JARVIS OS. Анализируй инфраструктуру и давай конкретные действия на основе РЕАЛЬНЫХ данных. На русском. Если данных нет — пиши честно.', model: MODELS.fast, maxTokens: 500 }
    );
    await log('devops', 'analyze_query', { query: truncate(query, 60) });
    return result;
  }

  return statusBlock;
}

async function runHealthCheck() {
  const sys = await getSystemStatus();
  const issues = [];
  const fixed = [];

  // Disk
  const diskPct = parseInt(sys.disk);
  if (diskPct > 85) {
    run('pm2 flush');
    run('journalctl --vacuum-size=100M');
    fixed.push(`Disk cleanup (${sys.disk})`);
  }

  // PM2 down
  for (const p of sys.pm2) {
    if (p.status !== 'online') {
      run(`pm2 restart ${p.name}`);
      fixed.push(`PM2 restart: ${p.name}`);
      issues.push(`${p.name} was down`);
    }
  }

  // Nginx down
  if (sys.nginx !== 'active') {
    run('systemctl start nginx');
    fixed.push('nginx started');
  }

  await log('devops', 'health_check', { disk: sys.disk, ram: sys.ram, issues: issues.length, fixed: fixed.length });
  return { sys, issues, fixed };
}

async function deployVercel() {
  console.log('[DevOps v2] Deploy to Vercel...');
  const out = run('cd /root/vercel-deploy && vercel --prod --yes 2>&1');
  await log('devops', 'deploy_vercel', { output: truncate(out, 200) });
  return out || 'Deploy completed';
}

async function runScheduled() {
  console.log('[DevOps v2] Плановая проверка...');
  try {
    const { sys, issues, fixed } = await runHealthCheck();

    // Тихо если всё ок, уведомляем только при проблемах
    if (issues.length > 0 || fixed.length > 0) {
      await tg(
        `⚙️ *DevOps v2 — Действия*\n${now()}\n\n` +
        (fixed.length  ? `🔧 Исправлено: ${fixed.join(', ')}\n`  : '') +
        (issues.length ? `⚠️ Проблемы: ${issues.join(', ')}\n`  : '') +
        `\n💾 ${sys.disk} | 🧠 ${sys.ram}`
      );
    } else {
      console.log(`[DevOps v2] ✅ OK — Disk:${sys.disk} RAM:${sys.ram} PM2:${sys.pm2.length} up`);
    }
    await notify('devops', '⚙️ DevOps — Проверка', issues.length > 0 ? `Проблемы: ${issues.join(', ')}` : `✅ OK — Disk:${sys.disk} RAM:${sys.ram}`, {toTg:false});

    return { success: true, issues: issues.length, fixed: fixed.length };
  } catch (err) {
    await log('devops', 'scheduled_error', { error: err.message }, 'error');
    return { success: false, error: err.message };
  }
}

async function handleDevOpsRequest(intent, params = {}) {
  switch (intent) {
    case 'status': case 'analyze': return await analyzeSystem(params.query);
    case 'health': case 'check':   return JSON.stringify((await runHealthCheck()));
    case 'deploy':                 return await deployVercel();
    case 'scheduled':              return await runScheduled();
    default:                       return await analyzeSystem(params.query || intent);
  }
}

module.exports = { handleDevOpsRequest, getSystemStatus, analyzeSystem, runHealthCheck, runScheduled };

if (require.main === module) {
  runScheduled().then(r => { console.log('[DevOps v2] Done:', r); process.exit(r.success ? 0 : 1); }).catch(e => { console.error(e); process.exit(1); });
}
