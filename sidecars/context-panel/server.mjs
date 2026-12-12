import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const PANEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = path.join(PANEL_DIR, 'index.html');
const AGY_HOME = process.env.AGY_HOME || path.join(os.homedir(), '.gemini', 'antigravity');
const BRAIN_DIR = path.join(AGY_HOME, 'brain');
const SDK_PRELOAD_PATH = path.join(AGY_HOME, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');

const HOST = '127.0.0.1';
const PORT = parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '5173', 10);
const TOKEN = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';

const FALLBACK_PRELOAD = `
  window.sidecar = {
    conversationId: new URLSearchParams(window.location.search).get('conversationId') || '',
    fetch: (url, opts = {}) => fetch(url, opts)
  };
`;

function getPreloadJs() {
  try {
    if (fs.existsSync(SDK_PRELOAD_PATH)) {
      return fs.readFileSync(SDK_PRELOAD_PATH, 'utf8');
    }
  } catch {
    // ignore
  }
  return FALLBACK_PRELOAD;
}

export function getContextLimit(model) {
  if (!model) return 1_000_000;
  const m = model.toLowerCase();
  if (m.includes('gemini-4') || m.includes('gemini-3') || m.includes('gemini-2.5')) return 1_000_000;
  if (m.includes('claude-opus-5') || m.includes('claude-sonnet-5')) return 1_000_000;
  if (m.includes('claude')) return 200_000;
  return 1_000_000;
}

export function cleanUserPrompt(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const text = (match ? match[1] : raw).replace(/\s+/g, ' ').trim();
  return text.length > 48 ? text.slice(0, 48) + '…' : text;
}

function readConversationTitle(tPath, fallbackId) {
  let title = fallbackId.slice(0, 8);
  try {
    const fd = fs.openSync(tPath, 'r');
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const firstLines = buf.toString('utf8', 0, bytesRead).split('\n');
    for (const line of firstLines) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.type === 'USER_INPUT' && obj.content) {
        const cleaned = cleanUserPrompt(obj.content);
        if (cleaned) {
          title = cleaned;
          break;
        }
      }
    }
  } catch {
    // fallback
  }
  return title;
}

function findLatestTranscript() {
  if (!fs.existsSync(BRAIN_DIR)) return null;
  const entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
  let best = null;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const tPath = path.join(BRAIN_DIR, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tPath)) continue;
    try {
      const stat = fs.statSync(tPath);
      if (!best || stat.mtimeMs > best.mtimeMs) {
        best = { id: ent.name, path: tPath, mtimeMs: stat.mtimeMs, updatedAt: stat.mtime.toISOString() };
      }
    } catch {
      // ignore
    }
  }
  return best;
}

function parseTranscript(conversationId) {
  let targetId = typeof conversationId === 'string' ? conversationId.trim() : '';
  let tPath = '';
  let updatedAt = '';

  if (targetId && /^[a-zA-Z0-9_-]+$/.test(targetId)) {
    const exact = path.join(BRAIN_DIR, targetId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(exact)) {
      tPath = exact;
      try {
        updatedAt = fs.statSync(exact).mtime.toISOString();
      } catch {
        // ignore
      }
    }
  }

  if (!tPath) {
    const latest = findLatestTranscript();
    if (!latest) {
      return {
        conversationId: targetId || '',
        error: targetId
          ? `会话 ${targetId.slice(0, 8)} 暂无上下文日志`
          : '未找到本地会话日志（transcript.jsonl）',
      };
    }
    targetId = latest.id;
    tPath = latest.path;
    updatedAt = latest.updatedAt;
  }

  const title = readConversationTitle(tPath, targetId);
  const raw = fs.readFileSync(tPath, 'utf8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);

  let userTurns = 0;
  let plannerSteps = 0;
  let totalToolCalls = 0;
  let totalOutputTokens = 0;
  let totalNewInputTokens = 0;
  let totalCacheReadTokens = 0;
  let lastModel = '';
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;
  let lastOutputTokens = 0;
  let lastCreatedAt = updatedAt;
  let compactionCount = 0;
  const recentSteps = [];
  const chartSeries = [];

  let prevContext = 0;
  for (const line of lines) {
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.type === 'USER_INPUT') {
      userTurns++;
    } else if (d.type === 'CHECKPOINT' || d.type === 'COMPACTION') {
      compactionCount++;
    } else if (d.type === 'PLANNER_RESPONSE') {
      plannerSteps++;
      const inp = Number(d.input_tokens || 0);
      const cache = Number(d.cache_read_tokens || 0);
      const out = Number(d.output_tokens || 0);
      const tools = Array.isArray(d.tool_calls) ? d.tool_calls.length : 0;

      totalNewInputTokens += inp;
      totalCacheReadTokens += cache;
      totalOutputTokens += out;
      totalToolCalls += tools;

      const ctxTotal = inp + cache + out;
      const delta = prevContext > 0 ? ctxTotal - prevContext : ctxTotal;
      const isCompaction = prevContext > 0 && delta < -5000 && (-delta / prevContext) > 0.15;
      if (isCompaction) compactionCount++;
      if (ctxTotal > 0) prevContext = ctxTotal;
      const stepPromptTotal = inp + cache;
      const stepCacheHitRate = stepPromptTotal > 0 ? Number(((cache / stepPromptTotal) * 100).toFixed(1)) : 0;
      const cumulativeTokens = totalNewInputTokens + totalCacheReadTokens + totalOutputTokens;

      if (d.model) lastModel = d.model;
      if (d.created_at) lastCreatedAt = d.created_at;
      lastInputTokens = inp;
      lastCacheReadTokens = cache;
      lastOutputTokens = out;

      const stepObj = {
        step: d.step_index ?? plannerSteps,
        model: d.model || lastModel,
        contextTokens: ctxTotal,
        cumulativeTokens,
        inputTokens: inp,
        cacheReadTokens: cache,
        outputTokens: out,
        cacheHitRate: stepCacheHitRate,
        delta,
        isCompaction,
        toolCalls: tools,
        createdAt: d.created_at || '',
      };
      recentSteps.push(stepObj);
      chartSeries.push({
        step: stepObj.step,
        contextTokens: ctxTotal,
        cumulativeTokens,
        delta,
        isCompaction,
      });
    }
  }

  const currentContextTokens = lastInputTokens + lastCacheReadTokens + lastOutputTokens;
  const contextLimit = getContextLimit(lastModel);
  const usagePercent = contextLimit > 0 ? Math.min(100, (currentContextTokens / contextLimit) * 100) : 0;
  const lastPromptTotal = lastInputTokens + lastCacheReadTokens;
  const lastCacheHitRate = lastPromptTotal > 0 ? (lastCacheReadTokens / lastPromptTotal) * 100 : 0;
  const sessionPromptTotal = totalNewInputTokens + totalCacheReadTokens;
  const sessionCacheHitRate = sessionPromptTotal > 0 ? (totalCacheReadTokens / sessionPromptTotal) * 100 : 0;

  return {
    conversationId: targetId,
    conversationTitle: title,
    model: lastModel || 'unknown',
    contextLimit,
    currentContextTokens,
    remainingTokens: Math.max(0, contextLimit - currentContextTokens),
    usagePercent: Number(usagePercent.toFixed(2)),
    lastStep: {
      inputTokens: lastInputTokens,
      cacheReadTokens: lastCacheReadTokens,
      outputTokens: lastOutputTokens,
      cacheHitRate: Number(lastCacheHitRate.toFixed(1)),
    },
    totals: {
      userTurns,
      plannerSteps,
      totalToolCalls,
      totalNewInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      totalCumulativeTokens: totalNewInputTokens + totalCacheReadTokens + totalOutputTokens,
      sessionCacheHitRate: Number(sessionCacheHitRate.toFixed(1)),
      compactionCount,
    },
    recentSteps: recentSteps.slice(-12).reverse(),
    chartSeries,
    updatedAt: lastCreatedAt,
  };
}

function validateToken(req, url) {
  if (!TOKEN) return true;
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/preload.js')) {
    return true;
  }
  const headerToken = req.headers['x-sidecar-token'] || '';
  const queryToken = url.searchParams.get('token') || '';
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return headerToken === TOKEN || queryToken === TOKEN || bearer === TOKEN;
}

const MODEL_COLORS = ['#2f7fc1', '#239b56', '#8250df', '#c88a1e', '#d13b3b', '#0969da', '#bf3989', '#1b7c83'];

let PRICING = {};
try {
  PRICING = JSON.parse(fs.readFileSync(path.join(PANEL_DIR, 'pricing-catalog.json'), 'utf8')).pricing || {};
} catch { PRICING = {}; }

const EFFORT_RE = /-(xhigh|high|medium|low|max|minimal|thinking)$/;

export function lookupPricing(modelId) {
  if (!modelId || modelId === 'unknown') return null;
  let id = String(modelId).toLowerCase();
  for (let i = 0; i < 4; i++) {
    if (PRICING[id]) return PRICING[id];
    const next = id.replace(EFFORT_RE, '').replace(/-tiered$/, '');
    if (next === id) break;
    id = next;
  }
  return PRICING[id] || null;
}

function resolveRates(entry, ms) {
  if (!Array.isArray(entry.phases) || !entry.phases.length || !(ms > 0)) return entry;
  for (const ph of entry.phases) {
    const from = ph.from ? Date.parse(ph.from) : -Infinity;
    const until = ph.until ? Date.parse(ph.until) : Infinity;
    if (ms >= from && ms < until) return ph;
  }
  return entry;
}

// 单步 API 等效成本（USD）；价格未知返回 null。cacheSaved 为相对全价输入节省的金额。
function stepCost(modelId, inp, cache, out, ms) {
  const entry = lookupPricing(modelId);
  if (!entry) return null;
  const r = resolveRates(entry, ms);
  return {
    cost: (inp * r.input + cache * r.cache + out * r.output) / 1e6,
    saved: (cache * (r.input - r.cache)) / 1e6,
  };
}

function formatModelLabel(modelId) {
  if (!modelId || modelId === 'unknown') return 'Unknown Model';
  const id = String(modelId).toLowerCase();
  const effort = (id.match(EFFORT_RE) || [])[1];
  const eff = effort ? ` (${effort})` : '';
  const base = id.replace(EFFORT_RE, '').replace(/-tiered$/, (m) => m);
  if (base === 'gemini-pro-orchestrator' || base === 'orchestrator-carbon') return 'Orchestrator (Carbon)' + eff;
  let m = base.match(/^(?:gemini-pro-)?orchestrator-(.+)$/);
  if (m) return `Orchestrator (${m[1].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())})` + eff;
  m = base.match(/^gemini-4-(carbon|argon|neon|hydrogen|helix)(-tiered)?$/);
  if (m) return `Gemini 4 ${m[1][0].toUpperCase()}${m[1].slice(1)}${m[2] ? ' Tiered' : ''}` + eff;
  m = base.match(/^gemini-(\d+(?:\.\d+)?)-(flash-lite|flash|pro)$/);
  if (m) return `Gemini ${m[1]} ${m[2].replace('flash-lite', 'Flash Lite').replace('flash', 'Flash').replace('pro', 'Pro')}` + eff;
  m = base.match(/^claude-(opus|sonnet|haiku|fable)-(\d+(?:-\d+)?)$/);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2].replace('-', '.')}` + eff;
  return base.split('-').map((p) => (/^\d/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1))).join(' ') + eff;
}

function getRangeStartMs(range) {
  const now = new Date();
  if (range === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (range === '7d') return now.getTime() - 7 * 86_400_000;
  if (range === '30d') return now.getTime() - 30 * 86_400_000;
  return 0;
}

function toLocalDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function aggregateModelUsage(range = 'all') {
  const validRange = ['all', '30d', '7d', 'today'].includes(range) ? range : 'all';
  const cutoffMs = getRangeStartMs(validRange);
  const modelMap = new Map();
  const dailyMap = new Map();
  const conversations = [];
  const activeConvIds = new Set();
  const speedMap = new Map(); // modelId -> Map(bucket -> {out, sec, n})
  const hourly = validRange === 'today';

  if (!fs.existsSync(BRAIN_DIR)) {
    return {
      range: validRange,
      totals: { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0, toolCalls: 0, conversations: 0, modelCount: 0, cacheHitRate: 0 },
      models: [],
      daily: [],
      topConversations: [],
    };
  }

  for (const ent of fs.readdirSync(BRAIN_DIR, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const tPath = path.join(BRAIN_DIR, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tPath)) continue;

    let raw = '';
    let fallbackMs = 0;
    try {
      fallbackMs = fs.statSync(tPath).mtimeMs;
      raw = fs.readFileSync(tPath, 'utf8');
    } catch {
      continue;
    }

    let title = ent.name.slice(0, 8);
    let hasTitle = false;
    let convSteps = 0, convInput = 0, convCache = 0, convOutput = 0, convLastMs = 0;
    const convModelTokens = new Map();
    let pendingSpeed = null;

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }

      // 输出速度估算：模型步骤 created_at -> 下一条记录 created_at 作为生成耗时
      if (pendingSpeed) {
        const nextTs = d.created_at ? Date.parse(d.created_at) : NaN;
        if (Number.isFinite(nextTs) && nextTs > pendingSpeed.ms) {
          const sec = (nextTs - pendingSpeed.ms) / 1000;
          if (sec <= 300) {
            let bm = speedMap.get(pendingSpeed.modelId);
            if (!bm) { bm = new Map(); speedMap.set(pendingSpeed.modelId, bm); }
            const key = pendingSpeed.bucket;
            const b = bm.get(key) || { out: 0, sec: 0, n: 0 };
            b.out += pendingSpeed.out; b.sec += sec; b.n += 1;
            bm.set(key, b);
          }
          pendingSpeed = null;
        }
      }

      if (!hasTitle && d.type === 'USER_INPUT' && d.content) {
        const cleaned = cleanUserPrompt(d.content);
        if (cleaned) { title = cleaned; hasTitle = true; }
      }
      if (d.type !== 'PLANNER_RESPONSE') continue;

      const parsedTs = d.created_at ? Date.parse(d.created_at) : NaN;
      const stepMs = Number.isFinite(parsedTs) ? parsedTs : fallbackMs;
      if (cutoffMs > 0 && stepMs < cutoffMs) continue;

      const modelId = typeof d.model === 'string' && d.model.trim() ? d.model.trim() : 'unknown';
      const inp = Number(d.input_tokens || 0);
      const cache = Number(d.cache_read_tokens || 0);
      const out = Number(d.output_tokens || 0);
      const total = inp + cache + out;
      const tools = Array.isArray(d.tool_calls) ? d.tool_calls.length : 0;

      if (tools > 0 && out >= 20) {
        const dt = new Date(stepMs);
        pendingSpeed = {
          modelId, out, ms: stepMs,
          bucket: hourly ? `${String(dt.getHours()).padStart(2, '0')}:00` : toLocalDateKey(stepMs),
        };
      }

      activeConvIds.add(ent.name);
      convSteps += 1; convInput += inp; convCache += cache; convOutput += out;
      if (stepMs > convLastMs) convLastMs = stepMs;
      convModelTokens.set(modelId, (convModelTokens.get(modelId) || 0) + total);

      let mEntry = modelMap.get(modelId);
      if (!mEntry) {
        mEntry = { id: modelId, label: formatModelLabel(modelId), costUsd: 0, savedUsd: 0, pricedSteps: 0, steps: 0, toolCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, conversations: new Set(), lastUsedMs: 0 };
        modelMap.set(modelId, mEntry);
      }
      const sc = stepCost(modelId, inp, cache, out, stepMs);
      if (sc) { mEntry.costUsd += sc.cost; mEntry.savedUsd += sc.saved; mEntry.pricedSteps += 1; }
      mEntry.steps += 1; mEntry.toolCalls += tools;
      mEntry.inputTokens += inp; mEntry.cacheReadTokens += cache; mEntry.outputTokens += out; mEntry.totalTokens += total;
      mEntry.conversations.add(ent.name);
      if (stepMs > mEntry.lastUsedMs) mEntry.lastUsedMs = stepMs;

      const dateKey = toLocalDateKey(stepMs);
      let dayEntry = dailyMap.get(dateKey);
      if (!dayEntry) {
        dayEntry = { date: dateKey, totalTokens: 0, steps: 0 };
        dailyMap.set(dateKey, dayEntry);
      }
      dayEntry.totalTokens += total;
      dayEntry.steps += 1;
    }

    if (convSteps > 0) {
      let primaryModel = 'unknown', maxTok = -1;
      for (const [mid, tok] of convModelTokens.entries()) {
        if (tok > maxTok) { maxTok = tok; primaryModel = mid; }
      }
      conversations.push({
        id: ent.name, title, steps: convSteps,
        totalTokens: convInput + convCache + convOutput,
        primaryModelLabel: formatModelLabel(primaryModel),
      });
    }
  }

  let grandTotal = 0, grandInput = 0, grandCache = 0, grandOutput = 0, grandSteps = 0, grandToolCalls = 0;
  for (const m of modelMap.values()) {
    grandTotal += m.totalTokens; grandInput += m.inputTokens; grandCache += m.cacheReadTokens;
    grandOutput += m.outputTokens; grandSteps += m.steps; grandToolCalls += m.toolCalls;
  }

  const models = Array.from(modelMap.values())
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((m, idx) => {
      const promptTotal = m.inputTokens + m.cacheReadTokens;
      return {
        id: m.id, label: m.label, color: MODEL_COLORS[idx % MODEL_COLORS.length],
        priced: m.pricedSteps > 0, costUsd: Number(m.costUsd.toFixed(4)), savedUsd: Number(m.savedUsd.toFixed(4)),
        steps: m.steps, toolCalls: m.toolCalls, conversations: m.conversations.size,
        inputTokens: m.inputTokens, cacheReadTokens: m.cacheReadTokens, outputTokens: m.outputTokens, totalTokens: m.totalTokens,
        cacheHitRate: promptTotal > 0 ? Number(((m.cacheReadTokens / promptTotal) * 100).toFixed(1)) : 0,
        sharePercent: grandTotal > 0 ? Number(((m.totalTokens / grandTotal) * 100).toFixed(1)) : 0,
      };
    });

  const colorById = new Map(models.map((m) => [m.id, m.color]));
  const allBuckets = new Set();
  for (const bm of speedMap.values()) for (const k of bm.keys()) allBuckets.add(k);
  let buckets = Array.from(allBuckets).sort();
  if (!hourly) buckets = buckets.slice(-14);
  const speedSeries = [];
  for (const [mid, bm] of speedMap.entries()) {
    let so = 0, ss = 0, n = 0;
    const points = buckets.map((k) => {
      const b = bm.get(k);
      if (!b || b.sec <= 0) return null;
      so += b.out; ss += b.sec; n += b.n;
      return Number((b.out / b.sec).toFixed(1));
    });
    if (n === 0) continue;
    speedSeries.push({ id: mid, label: formatModelLabel(mid), color: colorById.get(mid) || '#888', avg: Number((so / ss).toFixed(1)), samples: n, points });
  }
  speedSeries.sort((a, b) => b.samples - a.samples);
  const speed = { granularity: hourly ? 'hour' : 'day', buckets, series: speedSeries.slice(0, 8) };

  const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)).slice(-14);
  const topConversations = conversations.sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 8);
  const grandPrompt = grandInput + grandCache;
  const grandCost = models.reduce((s, m) => s + m.costUsd, 0);
  const grandSaved = models.reduce((s, m) => s + m.savedUsd, 0);
  const unpricedModels = models.filter((m) => !m.priced).length;

  return {
    range: validRange,
    totals: {
      totalTokens: grandTotal, inputTokens: grandInput, cacheReadTokens: grandCache, outputTokens: grandOutput,
      steps: grandSteps, toolCalls: grandToolCalls, conversations: activeConvIds.size, modelCount: models.length,
      costUsd: Number(grandCost.toFixed(4)), savedUsd: Number(grandSaved.toFixed(4)), unpricedModels,
      cacheHitRate: grandPrompt > 0 ? Number(((grandCache / grandPrompt) * 100).toFixed(1)) : 0,
    },
    models,
    speed,
    daily,
    topConversations,
  };
}

// ---------- Swarm / 子代理 ----------
const SWARM_ACTIVE_MS = 45_000;
const metaCache = new Map(); // id -> { parentId, name }
const summaryCache = new Map(); // id -> { sig, summary }

function readConvMeta(id, tPath) {
  const hit = metaCache.get(id);
  if (hit) return hit;
  let parentId = '';
  let name = '';
  try {
    const fd = fs.openSync(tPath, 'r');
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const line of buf.toString('utf8', 0, n).split('\n').slice(0, 8)) {
      if (!line.trim()) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      if (d.type !== 'SYSTEM_MESSAGE' || typeof d.content !== 'string') continue;
      const m = d.content.match(/sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
      if (m && m[1] !== id) {
        parentId = m[1];
        const nm = d.content.match(/for @([\w-]+)/) || d.content.match(/@([\w-]+)/);
        if (nm) name = nm[1];
        break;
      }
    }
  } catch { /* ignore */ }
  const meta = { parentId, name };
  if (parentId) metaCache.set(id, meta); // 无父会话的结果不缓存（日志可能尚未写入）
  return meta;
}

function summarizeConversation(id, tPath, stat) {
  const sig = `${stat.mtimeMs}:${stat.size}`;
  const cached = summaryCache.get(id);
  if (cached && cached.sig === sig) return cached.summary;

  let steps = 0, tools = 0, inp = 0, cache = 0, out = 0, cost = 0;
  let model = '', lastCtx = 0, lastTool = '', lastTs = 0;
  const swarmTools = { spawned: 0 };
  let raw = '';
  try { raw = fs.readFileSync(tPath, 'utf8'); } catch { /* ignore */ }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type !== 'PLANNER_RESPONSE') continue;
    const i = Number(d.input_tokens || 0), c = Number(d.cache_read_tokens || 0), o = Number(d.output_tokens || 0);
    steps++; inp += i; cache += c; out += o;
    lastCtx = i + c + o;
    if (d.model) model = d.model;
    const ts = d.created_at ? Date.parse(d.created_at) : NaN;
    if (Number.isFinite(ts)) lastTs = ts;
    if (Array.isArray(d.tool_calls)) {
      tools += d.tool_calls.length;
      if (d.tool_calls.length) lastTool = d.tool_calls[d.tool_calls.length - 1].name || lastTool;
      for (const tc of d.tool_calls) {
        if (tc.name === 'swarm' && /add/.test(JSON.stringify(tc.args || {}))) swarmTools.spawned++;
      }
    }
    const sc = stepCost(model, i, c, o, ts);
    if (sc) cost += sc.cost;
  }
  const limit = getContextLimit(model);
  const summary = {
    id, title: readConversationTitle(tPath, id), model: model || 'unknown', modelLabel: formatModelLabel(model),
    steps, toolCalls: tools, inputTokens: inp, cacheReadTokens: cache, outputTokens: out,
    totalTokens: inp + cache + out, costUsd: Number(cost.toFixed(4)),
    contextTokens: lastCtx, contextLimit: limit,
    usagePercent: Number(Math.min(100, (lastCtx / limit) * 100).toFixed(1)),
    lastTool, lastActiveMs: Math.max(lastTs, 0) || stat.mtimeMs, mtimeMs: stat.mtimeMs,
  };
  summaryCache.set(id, { sig, summary });
  return summary;
}

function buildSwarm(conversationId) {
  const infos = new Map(); // id -> { tPath, stat, parentId, name }
  if (!fs.existsSync(BRAIN_DIR)) return { isSwarm: false, members: [] };
  for (const ent of fs.readdirSync(BRAIN_DIR, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const tPath = path.join(BRAIN_DIR, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    let stat;
    try { stat = fs.statSync(tPath); } catch { continue; }
    const meta = readConvMeta(ent.name, tPath);
    infos.set(ent.name, { tPath, stat, parentId: meta.parentId, name: meta.name });
  }

  let cur = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!cur || !infos.has(cur)) {
    const latest = findLatestTranscript();
    cur = latest ? latest.id : '';
  }
  if (!cur) return { isSwarm: false, members: [] };

  // 向上找到根协调者
  let root = cur;
  for (let i = 0; i < 10; i++) {
    const p = infos.get(root)?.parentId;
    if (p && infos.has(p)) root = p; else break;
  }

  const depthOf = (id) => {
    let d = 0, x = id;
    while (d < 10) {
      const p = infos.get(x)?.parentId;
      if (p && infos.has(p)) { x = p; d++; } else break;
    }
    return x === root ? d : -1;
  };

  const now = Date.now();
  const members = [];
  for (const [id, info] of infos.entries()) {
    const depth = id === root ? 0 : depthOf(id);
    if (depth < 0) continue;
    const s = summarizeConversation(id, info.tPath, info.stat);
    const active = now - info.stat.mtimeMs < SWARM_ACTIVE_MS;
    members.push({
      ...s,
      name: id === root ? 'coordinator' : (info.name || id.slice(0, 6)),
      role: id === root ? 'coordinator' : 'worker',
      parentId: info.parentId || '',
      depth,
      status: active ? 'working' : 'idle',
      isCurrent: id === cur,
    });
  }
  members.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));

  const totals = members.reduce((t, m) => {
    t.totalTokens += m.totalTokens; t.inputTokens += m.inputTokens; t.cacheReadTokens += m.cacheReadTokens;
    t.outputTokens += m.outputTokens; t.steps += m.steps; t.toolCalls += m.toolCalls; t.costUsd += m.costUsd;
    if (m.status === 'working') t.working++;
    return t;
  }, { totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0, toolCalls: 0, costUsd: 0, working: 0 });
  const prompt = totals.inputTokens + totals.cacheReadTokens;
  totals.cacheHitRate = prompt > 0 ? Number(((totals.cacheReadTokens / prompt) * 100).toFixed(1)) : 0;
  totals.costUsd = Number(totals.costUsd.toFixed(4));
  totals.members = members.length;

  return {
    isSwarm: members.length > 1,
    rootId: root,
    currentId: cur,
    totals,
    members,
    updatedAt: new Date().toISOString(),
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token, Authorization',
    });
    res.end();
    return;
  }

  if (!validateToken(req, url)) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (url.pathname === '/preload.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(getPreloadJs());
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const html = fs.readFileSync(INDEX_PATH, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (url.pathname === '/api/context') {
    const convId = url.searchParams.get('conversationId') || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
    const data = parseTranscript(convId);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
    return;
  }

  if (url.pathname === '/api/swarm') {
    const convId = url.searchParams.get('conversationId') || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(buildSwarm(convId)));
    return;
  }

  if (url.pathname === '/api/model-usage') {
    const range = url.searchParams.get('range') || 'all';
    const data = aggregateModelUsage(range);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(data));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    console.log(`[agy-context-sidebar] Listening on http://${HOST}:${PORT}`);
  });
}
