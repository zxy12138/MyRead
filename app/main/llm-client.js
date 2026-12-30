'use strict';
/**
 * 大模型客户端（OpenAI 兼容协议）。
 *
 * 全部请求都在主进程发，渲染进程看不到 Key，也没有跨域问题。
 * 只依赖 Node 自带 fetch，不引第三方 SDK。
 */

const { randomUUID } = require('node:crypto');
const { version } = require('../package.json');
const goSession = 'ses_myread_' + randomUUID();

function isGo(baseUrl) {
  const url = new URL(normalizeBaseUrl(baseUrl));
  return url.origin === 'https://opencode.ai' && url.pathname === '/inference/go/openai/v1';
}

function providerHeaders(baseUrl) {
  if (!isGo(baseUrl)) return {};
  return { 'user-agent': 'MyRead/' + version, 'x-opencode-session': goSession };
}

/** 把用户填的地址规范化成「接口根」，容忍各种常见写法 */
function normalizeBaseUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('请先填写接口地址');
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;

  // 去掉结尾斜杠
  raw = raw.replace(/\/+$/, '');

  // 用户可能直接粘了完整接口地址，砍掉尾巴回到根
  raw = raw.replace(/\/(chat\/)?completions$/i, '');

  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) throw new Error('请使用不含凭据和查询参数的接口根地址');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) {
    throw new Error('远程模型服务需要 HTTPS');
  }
  return url.href.replace(/\/+$/, '');
}

/** 拼出具体接口地址，兼容「已经带 /v1」和「只有域名」两种 */
function endpoint(baseUrl, pathname) {
  const base = normalizeBaseUrl(baseUrl);
  const clean = pathname.replace(/^\//, '');
  // 已经带了版本段就不再插 /v1
  if (/\/v\d+$/i.test(base) || /\/(api|openai)$/i.test(base)) {
    return `${base}/${clean}`;
  }
  if (/deepseek\.com$/i.test(base)) return `${base}/${clean}`;
  return `${base}/v1/${clean}`;
}

/** 把 HTTP 状态码翻译成人能看懂的话 */
function explainHttp(status) {
  const map = {
    400: '请求格式有问题，检查一下接口地址和模型名',
    401: 'API Key 不对或者已失效',
    402: '账户余额不足',
    403: '这个 Key 没有权限用这个模型',
    404: '接口路径不存在，检查接口地址（常见是少了或多了 /v1）',
    422: '参数不被接受，可能是模型名写错了',
    429: '请求太频繁或额度用完了，等一会儿再试',
    500: '服务端内部错误',
    502: '网关错误，稍后重试',
    503: '服务暂时不可用',
  };
  const hint = map[status] || (status >= 500 ? '服务端出错' : '请求失败');
  return hint + '（HTTP ' + status + '）';
}

/** 带超时的 fetch */
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, redirect: 'error', signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒没有响应）`);
    if (/ENOTFOUND|EAI_AGAIN/.test(err.message)) throw new Error('域名解析失败，检查接口地址拼写或网络');
    if (/ECONNREFUSED/.test(err.message)) throw new Error('连接被拒绝，接口地址或端口不对');
    if (/CERT|TLS|SSL/i.test(err.message)) throw new Error(`证书校验失败：${err.message}`);
    throw new Error(`网络请求失败：${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉模型列表。
 * @returns {Promise<{models: string[], raw: any}>}
 */
async function listModels({ baseUrl, apiKey, timeoutMs = 20000 }) {
  if (!apiKey) throw new Error('还没填 API Key');

  const url = endpoint(baseUrl, 'models');
  const res = await fetchWithTimeout(
    url,
    {
      method: 'GET',
      headers: { ...providerHeaders(baseUrl), authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    },
    timeoutMs
  );

  const text = await res.text();
  if (!res.ok) throw new Error(explainHttp(res.status, text));

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('接口返回了非 JSON 内容，请检查接口地址');
  }

  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  const models = list
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || ''))
    .filter(Boolean);

  return { models, raw: json, url };
}

/**
 * 测试连通：两步。
 * 第一步列模型（验证 Key 和地址），第二步真的让它翻一句话（验证模型名可用、能出字）。
 * 只做第一步不够 —— Key 对了但模型名写错的情况很常见。
 */
async function testConnection({ baseUrl, apiKey, model, timeoutMs = 30000 }) {
  const started = Date.now();
  const steps = [];

  const listed = await listModels({ baseUrl, apiKey, timeoutMs });
  steps.push({
    step: 'list-models',
    ok: true,
    detail: `拿到 ${listed.models.length} 个模型`,
    ms: Date.now() - started,
  });

  // 没选模型就用列表第一个：用户填完 Key 直接点测试，不该逼他先去下拉框里挑
  const chosen = model || listed.models[0] || '';
  if (!chosen) {
    return {
      ok: false,
      steps,
      models: listed.models,
      error: '接口通了，但服务端没返回任何可用模型',
      ms: Date.now() - started,
    };
  }

  if (listed.models.length && !listed.models.includes(chosen)) {
    steps.push({
      step: 'model-exists',
      ok: false,
      detail: `模型 ${chosen} 不在可用列表里`,
    });
    return {
      ok: false,
      steps,
      models: listed.models,
      error: `这个 Key 用不了 ${chosen}。可用的有：${listed.models.slice(0, 8).join('、')}`,
      ms: Date.now() - started,
    };
  }
  steps.push({
    step: 'model-exists',
    ok: true,
    detail: `${chosen} 在可用列表里${model ? '' : '（自动选第一个）'}`,
  });

  const t0 = Date.now();
  const reply = await chatOnce({
    baseUrl,
    apiKey,
    model: chosen,
    messages: [
      { role: 'system', content: '你是一个测试助手。只回答用户要求的内容，不要任何解释。' },
      { role: 'user', content: '把 "The clock struck thirteen." 翻译成简体中文。只输出译文。' },
    ],
    temperature: 0,
    maxTokens: isGo(baseUrl) ? 128 : 60,
    connectionTest: true,
    timeoutMs,
  });
  const ms2 = Date.now() - t0;

  if (!reply.text || !reply.text.trim()) {
    steps.push({ step: 'chat', ok: false, detail: '模型返回了空内容' });
    return { ok: false, steps, models: listed.models, error: '模型能连上但返回空内容', ms: Date.now() - started };
  }

  steps.push({ step: 'chat', ok: true, detail: reply.text.trim().slice(0, 80), ms: ms2 });

  return {
    ok: true,
    steps,
    models: listed.models,
    sample: reply.text.trim(),
    usage: reply.usage,
    ms: Date.now() - started,
  };
}

/** 一次性对话（测试用） */
async function chatOnce({ baseUrl, apiKey, model, messages, temperature = 0, maxTokens = 512, timeoutMs = 60000, connectionTest = false }) {
  const url = endpoint(baseUrl, 'chat/completions');
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        ...providerHeaders(baseUrl),
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        model, messages, temperature, max_tokens: maxTokens, stream: false,
        ...(connectionTest && isGo(baseUrl) && /^deepseek-v4(?:\.\d+)?-(?:flash|pro)$/i.test(model)
          ? { thinking: { type: 'disabled' } } : {}),
      }),
    },
    timeoutMs
  );

  const text = await res.text();
  if (!res.ok) throw new Error(explainHttp(res.status, text));

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('接口返回了非 JSON 内容，请检查接口地址');
  }

  const msg = json?.choices?.[0]?.message;
  return {
    text: typeof msg?.content === 'string' ? msg.content : '',
    reasoning: typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : '',
    finishReason: json?.choices?.[0]?.finish_reason ?? null,
    usage: json?.usage || null,
    raw: json,
  };
}

/**
 * 流式对话。每收到一段增量就调用 onDelta；模型的思考过程走 onReasoning。
 *
 * 思考过程（reasoning）各家字段名不一样，这里全都认：
 *   reasoning_content —— DeepSeek reasoner / 硅基流动
 *   reasoning         —— OpenRouter / 部分中转
 *   reasoning_details —— 部分网关
 * 拿不到就是空字符串，不影响正常翻译。
 *
 * @returns {Promise<{text:string, reasoning:string, usage:any, finishReason:string|null, truncated:boolean}>}
 */
async function chatStream({
  baseUrl,
  apiKey,
  model,
  messages,
  temperature = 0.7,
  maxTokens = 8192,
  timeoutMs = 180000,
  onDelta,
  onReasoning,
  signal,
}) {
  const url = endpoint(baseUrl, 'chat/completions');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        ...providerHeaders(baseUrl),
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      }),
      redirect: 'error',
      signal: requestSignal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw new Error('请求被取消或超时');
    throw new Error(`网络请求失败：${err.message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    clearTimeout(timer);
    throw new Error(explainHttp(res.status, text));
  }
  if (!res.body) {
    clearTimeout(timer);
    throw new Error('服务端没有返回流式内容');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let full = '';
  let reasoning = '';
  let usage = null;
  /**
   * 结束原因。这是判断「回复是不是被截断了」的唯一可靠信号：
   *   'stop'   → 模型自己说完了
   *   'length' → 撞到 max_tokens 上限，输出被硬切，最后一段必定是半句
   *   null     → 流断了（网络/超时/取消），同样不可信
   * 翻译器要靠它决定最后一段能不能落盘。
   */
  let finishReason = null;

  /** 从 delta 里抠思考过程，兼容多种字段名 */
  const pickReasoning = (delta) => {
    if (!delta) return '';
    if (typeof delta.reasoning_content === 'string') return delta.reasoning_content;
    if (typeof delta.reasoning === 'string') return delta.reasoning;
    if (Array.isArray(delta.reasoning_details)) {
      return delta.reasoning_details.map((d) => d?.text || d?.content || '').join('');
    }
    return '';
  };

  const consume = (json) => {
    if (json?.error) throw new Error(json.error.message || '服务端返回错误');
    if (json?.usage) usage = json.usage;
    const choice = json?.choices?.[0];
    if (choice?.finish_reason) finishReason = choice.finish_reason;

    // 有些兼容接口忽略 stream，直接返回了完整的 message。
    const delta = choice?.delta ?? choice?.message;
    const think = pickReasoning(delta);
    if (think) {
      reasoning += think;
      onReasoning?.(think, reasoning);
    }
    if (typeof delta?.content === 'string' && delta.content) {
      full += delta.content;
      onDelta?.(delta.content, full);
    }
  };

  try {
    // 兼容网关有时把 SSE 标成 application/json，以响应的首个非空字符为准。
    let jsonResponse;
    let ended = false;
    while (!ended) {
      const { done, value } = await reader.read();
      // EOF 时冲刷 UTF-8 解码器和最后一行，网关可能没有写末尾换行。
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (jsonResponse === undefined && buffer.trimStart()) jsonResponse = buffer.trimStart().startsWith('{');
      if (jsonResponse) {
        if (!done) continue;
        consume(JSON.parse(buffer));
        break;
      }

      const lines = buffer.split(/\r\n?|\n/);
      buffer = done ? '' : lines.pop();
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') {
          ended = true;
          break;
        }
        let packet;
        try {
          packet = JSON.parse(payload);
        } catch {
          // 已经按行重组过了，坏包直接跳过会把前后残句拼成一段「完整」译文。
          throw new Error('模型返回了不完整的流式数据，请重试');
        }
        consume(packet);
      }
      if (done) break;
    }
  } finally {
    clearTimeout(timer);
    // 结束标记之后不再等网关关闭连接，异常退出也要释放流。
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  /**
   * truncated：输出是不是被硬截断的。
   * 只有明确收到 'stop' 才算干净结束；'length' 和 null（流断了）都算截断。
   * 上游据此丢弃最后一段残缺译文，避免「半句话」被当成译好的内容存下来。
   */
  return { text: full, reasoning, usage, finishReason, truncated: finishReason !== 'stop' };
}

module.exports = {
  isGo,
  normalizeBaseUrl,
  endpoint,
  explainHttp,
  listModels,
  testConnection,
  chatOnce,
  chatStream,
};
