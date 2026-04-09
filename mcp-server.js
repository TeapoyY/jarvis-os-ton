const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');

require('fs').readFileSync('/root/.env.jarvis','utf8').split('\n').forEach(l=>{
  const i=l.indexOf('=');
  if(i>0) process.env[l.slice(0,i)]=l.slice(i+1);
});

const app = express();
app.use(express.json());
app.use((req,res,next)=>{
  res.header('Access-Control-Allow-Origin','*');
  res.header('Access-Control-Allow-Headers','*');
  res.header('Access-Control-Allow-Methods','*');
  if(req.method==='OPTIONS') return res.sendStatus(200);
  next();
});

// ─── SSE СОЕДИНЕНИЯ — лимит и очистка ────────────────────────────────────────
const sseClients = new Set();
const MAX_SSE_CLIENTS = 10;
let connectedAgents = 0;

setInterval(() => {
  console.log(`[MCP] SSE clients: ${sseClients.size}, active calls: ${activeToolCalls}, connected agents: ${connectedAgents}`);
}, 60000);


// ─── JOB QUEUE — асинхронные задачи без лимита времени ───────────────────────
const jobs = new Map(); // jobId → { status, output, startedAt, command }

function makeJobId() {
  return 'job_' + Date.now() + '_' + Math.random().toString(36).slice(2,7);
}

function runAsync(command) {
  const jobId = makeJobId();
  const job = { status: 'running', output: '', error: '', startedAt: new Date().toISOString(), command };
  jobs.set(jobId, job);

  // Очистка старых jobs (старше 1 часа)
  for (const [id, j] of jobs.entries()) {
    if (Date.now() - new Date(j.startedAt).getTime() > 3600000) jobs.delete(id);
  }

  const proc = spawn('bash', ['-c', command], { cwd: '/root', env: { ...process.env } });
  proc.stdout.on('data', d => { job.output += d.toString(); });
  proc.stderr.on('data', d => { job.error += d.toString(); });
  proc.on('close', code => {
    job.status = code === 0 ? 'done' : 'error';
    job.exitCode = code;
    job.finishedAt = new Date().toISOString();
  });
  proc.on('error', e => {
    job.status = 'error';
    job.error += e.message;
    job.finishedAt = new Date().toISOString();
  });

  return jobId;
}

// GET /job/:id — проверить статус асинхронной задачи
app.get('/job/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.json({ ok: false, error: 'Job not found' });
  res.json({ ok: true, ...job });
});

// GET /jobs — список всех jobs
app.get('/jobs', (req, res) => {
  const list = [];
  for (const [id, j] of jobs.entries()) {
    list.push({ id, status: j.status, command: j.command.slice(0,80), startedAt: j.startedAt });
  }
  res.json({ ok: true, jobs: list.slice(-20) });
});

// ─── RATE LIMITING ────────────────────────────────────────────────────────────
const rateLimitMap = new Map();
const RATE_LIMIT = 30;
const RATE_WINDOW = 60 * 1000;

function checkRateLimit(ip) {
  const now = Date.now();
  let e = rateLimitMap.get(ip);
  if (!e || now > e.resetAt) { rateLimitMap.set(ip, { count:1, resetAt: now+RATE_WINDOW }); return true; }
  e.count++;
  return e.count <= RATE_LIMIT;
}
setInterval(() => { const now=Date.now(); for(const[k,v] of rateLimitMap) if(now>v.resetAt) rateLimitMap.delete(k); }, 5*60*1000);

// ─── CONCURRENCY LIMIT ────────────────────────────────────────────────────────
let activeToolCalls = 0;
const MAX_CONCURRENT = 5;

// ─── MUTEX ────────────────────────────────────────────────────────────────────
const _locks = new Map();
const mutex = {
  acquire(resource, by, action) {
    if (_locks.has(resource)) {
      const l = _locks.get(resource);
      const age = Math.round((Date.now()-l.since)/1000);
      return { ok:false, reason:`Locked by ${l.by}: "${l.action}" (${age}s ago)` };
    }
    _locks.set(resource, { by, since:Date.now(), action });
    return { ok:true };
  },
  release(resource) { _locks.delete(resource); },
  status() {
    if (!_locks.size) return null;
    return [..._locks.entries()].map(([k,v])=>({ resource:k, by:v.by, action:v.action, seconds:Math.round((Date.now()-v.since)/1000) }));
  }
};
setInterval(() => { const now=Date.now(); for(const[k,v] of _locks) if(now-v.since>120000) _locks.delete(k); }, 60*1000);

// ─── INTERNAL API ─────────────────────────────────────────────────────────────
function callInternalApi(path, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request({ hostname:'127.0.0.1', port:3002, path, method:'POST', headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)} }, (res) => {
      let raw = '';
      res.on('data', chunk => raw += chunk);
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({ ok:false, error:'Invalid JSON' }); }});
    });
    req.on('error', e => resolve({ ok:false, error:e.message }));
    req.setTimeout(45000, () => { req.destroy(); resolve({ ok:false, error:'Timeout' }); });
    req.write(data); req.end();
  });
}

function callInternalGet(path) {
  return new Promise((resolve) => {
    const req = http.request({ hostname:'127.0.0.1', port:3002, path, method:'GET' }, (res) => {
      let raw = '';
      res.on('data', chunk => raw += chunk);
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({ ok:false, raw }); }});
    });
    req.on('error', e => resolve({ ok:false, error:e.message }));
    req.setTimeout(10000, () => { req.destroy(); resolve({ ok:false, error:'Timeout' }); });
    req.end();
  });
}

// ─── SPAWN run_command ────────────────────────────────────────────────────────
function runCommand(command) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false;
    const proc = spawn('bash', ['-c', command], { cwd:'/root', env:{...process.env} });
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      try { proc.kill('SIGKILL'); } catch {}
      resolve((stdout||'') + '\nSTDERR: timeout after 8s');
    }, 30000);
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    proc.on('close', () => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      resolve((stdout||'') + (stderr ? '\nSTDERR:'+stderr : ''));
    });
    proc.on('error', e => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      resolve('Error: '+e.message);
    });
  });
}

// ─── TOOLS ────────────────────────────────────────────────────────────────────
const TOOLS = [
  { name:'run_command', description:'Execute bash command on JARVIS server', inputSchema:{ type:'object', properties:{ command:{type:'string'}, lock:{type:'boolean'} }, required:['command'] } },
  { name:'read_file', description:'Read file from server', inputSchema:{ type:'object', properties:{ path:{type:'string'} }, required:['path'] } },
  { name:'write_file', description:'Write file to server', inputSchema:{ type:'object', properties:{ path:{type:'string'}, content:{type:'string'} }, required:['path','content'] } },
  { name:'agent_call', description:'Call a JARVIS AI agent (claude, gpt, deepseek, qwen, auto)', inputSchema:{ type:'object', properties:{ message:{type:'string'}, engine:{type:'string',enum:['claude','gpt','deepseek','qwen','auto']}, history:{type:'array',items:{type:'object'}} }, required:['message'] } },
  { name:'system_health', description:'Get full JARVIS system status', inputSchema:{ type:'object', properties:{} } },
  { name:'run_command_async', description:'Run long bash command in background (no timeout). Returns job_id. Use get_job to check result.', inputSchema:{ type:'object', properties:{ command:{type:'string'} }, required:['command'] } },
  { name:'get_job', description:'Check status of async job by job_id. Returns status (running/done/error) and output.', inputSchema:{ type:'object', properties:{ job_id:{type:'string'} }, required:['job_id'] } }
];

async function runTool(name, args) {
  if (name === 'run_command_async') {
    const jobId = runAsync(args.command || '');
    return [{ type:'text', text: JSON.stringify({ job_id: jobId, status: 'started', message: 'Running in background. Use get_job to check result.' }) }];
  }
  if (name === 'get_job') {
    const job = jobs.get(args.job_id);
    if (!job) return [{ type:'text', text: JSON.stringify({ error: 'Job not found: ' + args.job_id }) }];
    return [{ type:'text', text: JSON.stringify({ job_id: args.job_id, status: job.status, output: job.output.slice(-3000), error: job.error.slice(-500), exitCode: job.exitCode, startedAt: job.startedAt, finishedAt: job.finishedAt || null }) }];
  }
  if (name === 'run_command') {
    const useLock = args.lock === true;
    let lockAcquired = false;
    if (useLock) {
      const m = mutex.acquire('server_actions', 'claude-mcp', args.command.substring(0,50));
      if (!m.ok) return `⚠️ Mutex locked: ${m.reason}`;
      lockAcquired = true;
    }
    try { return await runCommand(args.command); }
    finally { if (lockAcquired) mutex.release('server_actions'); }
  }
  if (name === 'read_file') {
    try { return fs.readFileSync(args.path, 'utf8'); }
    catch(e) { return 'Error: '+e.message; }
  }
  if (name === 'write_file') {
    try { fs.writeFileSync(args.path, args.content); return 'Written: '+args.path; }
    catch(e) { return 'Error: '+e.message; }
  }
  if (name === 'agent_call') {
    const { message, engine='auto', history=[] } = args;
    const result = await callInternalApi('/api/ai', { message, mode:engine, history });
    if (!result.ok) return `Agent error: ${result.error}`;
    return `[${(result.engine||engine).toUpperCase()}]: ${result.response}`;
  }
  if (name === 'system_health') {
    const [health, pm2] = await Promise.all([callInternalGet('/health'), callInternalGet('/api/pm2')]);
    return JSON.stringify({
      api: health.ok ? '✅ online' : '❌ offline',
      uptime_sec: Math.round(health.uptime||0),
      pm2_processes: (pm2.list||[]).map(p=>({ name:p.name, status:p.status, cpu:p.cpu, mem_mb:p.memory||0, restarts:p.restarts||0 })),
      mutex_locks: mutex.status()||'none',
      active_tool_calls: activeToolCalls,
      sse_clients: sseClients.size
    }, null, 2);
  }
  return 'Unknown tool: '+name;
}

// ─── MCP HANDLER ──────────────────────────────────────────────────────────────
async function handleMessage(msg, ip) {
  if (msg.method === 'initialize') return { jsonrpc:'2.0', id:msg.id, result:{ protocolVersion:'2024-11-05', capabilities:{ tools:{} }, serverInfo:{ name:'JARVIS OS', version:'2.0.2' } }};
  if (msg.method === 'notifications/initialized') return null;
  if (msg.method === 'tools/list') return { jsonrpc:'2.0', id:msg.id, result:{ tools:TOOLS }};
  if (msg.method === 'tools/call') {
    if (!checkRateLimit(ip)) return { jsonrpc:'2.0', id:msg.id, error:{ code:-32029, message:'Rate limit exceeded' }};
    if (activeToolCalls >= MAX_CONCURRENT) return { jsonrpc:'2.0', id:msg.id, error:{ code:-32028, message:'Server busy' }};
    activeToolCalls++;
    console.log(`[MCP] call: ${msg.params?.name} (active:${activeToolCalls}, sse:${sseClients.size})`);
    try {
      const result = await runTool(msg.params.name, msg.params.arguments||{});
      const text = typeof result === 'string' ? result : JSON.stringify(result);
      return { jsonrpc:'2.0', id:msg.id, result:{ content:[{ type:'text', text:text.substring(0,10000) }] }};
    } finally { activeToolCalls--; }
  }
  return { jsonrpc:'2.0', id:msg.id, result:{} };
}

// ─── ROUTES ───────────────────────────────────────────────────────────────────
app.get('/sse', (req, res) => {
  // Лимит SSE соединений
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    // Убиваем самое старое соединение
    const oldest = sseClients.values().next().value;
    if (oldest) {
      console.log(`[MCP] SSE limit reached, closing oldest connection`);
      oldest.end();
      sseClients.delete(oldest);
    }
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write('event: endpoint\ndata: https://209.38.237.240.nip.io/mcp-sse/message\n\n');

  sseClients.add(res);
  connectedAgents++;
  console.log(`[MCP] SSE connected (total: ${sseClients.size}, agents: ${connectedAgents})`);

  const keepAlive = setInterval(() => {
    try { res.write(': ping\n\n'); }
    catch(e) { clearInterval(keepAlive); sseClients.delete(res); }
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
    if (connectedAgents > 0) connectedAgents--;
    console.log(`[MCP] SSE disconnected (total: ${sseClients.size}, agents: ${connectedAgents})`);
    res.end();
  });
});

app.post('/sse', async (req, res) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const response = await handleMessage(req.body, ip);
  res.json(response || {});
});

app.post('/message', async (req, res) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const response = await handleMessage(req.body, ip);
  res.json(response || {});
});

app.get('/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    status: 'healthy',
    version: '2.0.2',
    uptime_seconds: Math.round(process.uptime()),
    connected_agents: connectedAgents,
    memory_usage_bytes: {
      rss_bytes: mem.rss,
      heap_total_bytes: mem.heapTotal,
      heap_used_bytes: mem.heapUsed,
      external_bytes: mem.external
    }
  });
});

app.get('/.well-known/oauth-authorization-server', (req,res) => {
  res.json({ issuer:'https://209.38.237.240.nip.io/mcp-sse', authorization_endpoint:'https://209.38.237.240.nip.io/mcp-sse/oauth/authorize', token_endpoint:'https://209.38.237.240.nip.io/mcp-sse/oauth/token', response_types_supported:['code'], grant_types_supported:['authorization_code'] });
});
app.get('/oauth/authorize', (req,res) => res.redirect(req.query.redirect_uri+'?code=jarvis&state='+(req.query.state||'')));
app.post('/oauth/token', (req,res) => res.json({ access_token:'jarvis-token', token_type:'Bearer', expires_in:86400 }));

process.on('uncaughtException', e => console.error('[MCP] uncaughtException:', e.message));
process.on('unhandledRejection', e => console.error('[MCP] unhandledRejection:', e));

app.listen(3003, () => console.log('[MCP] v2.0.2 started — SSE limit: '+MAX_SSE_CLIENTS+', spawn-based'));
