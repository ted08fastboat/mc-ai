/**
 * 模型自动检测：按当前接口地址 + API Key 调 OpenAI 兼容的 `GET /models`，
 * 返回可用模型 id 列表，供控制台「⚙️ 高级设置」里的模型候选使用。
 *
 * 这样换供应商 / 换 key / 模型改名后不用手改一堆硬编码选项。
 */
import crypto from 'node:crypto';
import { loadApiKey } from './llm.js';

const CACHE_TTL = 5 * 60 * 1000;
const cache = new Map();
const MASK_RE = /^•+$/;

function cacheKeyOf(baseUrl, key) {
  const h = crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 16);
  return `${baseUrl}|${h}`;
}

export async function listModels(llmCfg, { baseUrl, apiKey, force = false } = {}) {
  const base = String(baseUrl || llmCfg?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('API 地址无效（需要 http:// 或 https:// 开头）');

  // 前端回传的是掩码或空串时，继续用已保存的 key
  const provided = typeof apiKey === 'string' && apiKey.trim() && !MASK_RE.test(apiKey.trim());
  let key;
  if (provided) key = apiKey.trim();
  else {
    const probeCfg = { ...(llmCfg || {}) };
    if (baseUrl) probeCfg.baseUrl = base;
    key = loadApiKey(probeCfg);
  }

  const ck = cacheKeyOf(base, key);
  if (!force) {
    const hit = cache.get(ck);
    if (hit && Date.now() - hit.detectedAt < CACHE_TTL) return hit;
  }

  const url = `${base}/models`;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(25000)
    });
  } catch (err) {
    const why = err?.name === 'TimeoutError' ? '请求超时' : err?.message || String(err);
    throw new Error(`连接 ${url} 失败：${why}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      detail = j?.error?.message || j?.message || detail;
    } catch {
      /* 保持原文 */
    }
    throw new Error(`GET ${url} 返回 HTTP ${res.status}：${detail}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('接口返回的不是合法 JSON');
  }
  const raw = Array.isArray(data) ? data : data?.data || data?.models || [];
  const seen = new Set();
  const models = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item : item?.id || item?.name || item?.model;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      owned_by: typeof item === 'object' ? item?.owned_by || item?.ownedBy || '' : '',
      created: typeof item === 'object' ? item?.created ?? null : null
    });
  }
  models.sort((a, b) => a.id.localeCompare(b.id));

  const result = {
    baseUrl: base,
    models,
    count: models.length,
    current: llmCfg?.model || '',
    detectedAt: Date.now()
  };
  cache.set(ck, result);
  return result;
}
