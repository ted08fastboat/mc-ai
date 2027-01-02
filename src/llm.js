import fs from 'node:fs';

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort',stop); resolve(); }, ms);
    signal?.addEventListener('abort',stop,{once:true});
  });
}

/**
 * 读取 API Key。优先级：config.apiKey > 环境变量 > 凭证文件。
 */
export function loadApiKey(cfg) {
  if (cfg.apiKey) return cfg.apiKey;
  const envName = cfg.apiKeyEnv || 'DEEPSEEK_API_KEY';
  if (process.env[envName]) return process.env[envName];
  if (cfg.apiKeyFile) {
    try {
      const txt = fs.readFileSync(cfg.apiKeyFile, 'utf8');
      const re = new RegExp('^\\s*' + envName + '\\s*:\\s*["\']?([^"\'\n]+)', 'm');
      const m = txt.match(re);
      if (m) return m[1].trim();
    } catch (err) {
      throw new Error(`读取 ${cfg.apiKeyFile} 失败: ${err.message}`);
    }
  }
  throw new Error(
    `找不到 LLM API Key。请设置环境变量 ${envName}，或在 config.json 的 llm.apiKey 中填写。`
  );
}

export class LLM {
  constructor(cfg, log = console.log) {
    this.cfg = cfg;
    this.log = log;
    this.key = loadApiKey(cfg);
    this.calls = 0;
    this.promptTokens = 0;
    this.completionTokens = 0;
  }

  get model() {
    return this.cfg.model;
  }

  /** 配置改了以后重新解析 API Key（Web 控制台里改 Key 时用） */
  reloadKey() {
    this.key = loadApiKey(this.cfg);
    return this.key;
  }

  get keyHint() {
    const k = this.key || '';
    return k.length > 10 ? `${k.slice(0, 7)}…${k.slice(-4)}` : '(未设置)';
  }

  async chat(messages, opts = {}) {
    const body = {
      model: opts.model || this.cfg.model,
      messages,
      temperature: opts.temperature ?? this.cfg.temperature ?? 0.3,
      max_tokens: opts.maxTokens ?? this.cfg.maxTokens ?? 2000,
      stream: false
    };
    if (this.cfg.reasoningEffort) body.reasoning_effort = this.cfg.reasoningEffort;

    const url = String(this.cfg.baseUrl).replace(/\/+$/, '') + '/chat/completions';
    let lastErr;

    for (let attempt = 0; attempt < 3; attempt++) {
      opts.signal?.throwIfAborted();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.cfg.timeoutMs ?? 90000);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + this.key
          },
          body: JSON.stringify(body),
          signal: opts.signal ? AbortSignal.any([ctrl.signal,opts.signal]) : ctrl.signal
        });
        const text = await res.text();
        if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), {status:res.status});

        const json = JSON.parse(text);
        const usage = json.usage || {};
        this.calls++;
        this.promptTokens += usage.prompt_tokens || 0;
        this.completionTokens += usage.completion_tokens || 0;

        const msg = json.choices?.[0]?.message || {};
        const content = (msg.content || '').trim();
        if (content) return content;
        // 有些推理模型只返回 reasoning_content
        if (msg.reasoning_content) return msg.reasoning_content;
        throw new Error('模型返回了空内容');
      } catch (err) {
        opts.signal?.throwIfAborted();
        lastErr = err;
        if (err.status >= 400 && err.status < 500 && ![408,429].includes(err.status)) break;
        if (attempt < 2) await delay(900 * (attempt + 1),opts.signal);
      } finally { clearTimeout(timer); }
    }
    throw new Error('LLM 调用失败: ' + lastErr.message);
  }

  stats() {
    return `调用 ${this.calls} 次, 输入 ${this.promptTokens} tokens, 输出 ${this.completionTokens} tokens`;
  }
}

/**
 * 从模型输出中稳健地提取第一个完整 JSON 对象。
 * 兼容 ```json 代码块、前后多余说明文字。
 */
export function extractJson(text) {
  if (!text || !text.trim()) throw new Error('空响应');
  let s = text.trim();

  const fence = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();

  const start = s.indexOf('{');
  if (start === -1) throw new Error('响应里没有 JSON 对象');

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        const raw = s.slice(start, i + 1);
        try {
          return JSON.parse(raw);
        } catch (err) {
          throw new Error('JSON 解析失败: ' + err.message);
        }
      }
    }
  }
  throw new Error('JSON 不完整（缺少右花括号）');
}
