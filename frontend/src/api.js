// 真实后端 API 封装：裸调后端薄代理（默认公网 HTTPS 隧道），业务请求一律不带鉴权头（Key 由代理在服务端注入）。
// 完整 Key 只存服务端；前端仅通过 /rag/config 拿到掩码。

import { API_BASE } from './lib.js';

async function request(path, { method = 'GET', body, formData, timeout = 15000, base = API_BASE } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const headers = {};
  let payload;
  if (formData) {
    payload = formData;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  try {
    const res = await fetch(`${base}${path}`, { method, headers, body: payload, signal: ctrl.signal });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    if (!res.ok) throw new Error(json?.message || json?.error || `HTTP ${res.status} ${res.statusText}`);
    if (json && typeof json.code === 'number' && json.code !== 0) {
      throw new Error(json.message || `API code ${json.code}`);
    }
    return json?.data !== undefined ? json.data : json;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeout / 1000)}s）`);
    if (e instanceof TypeError) throw new Error(`无法连接后端代理（${base}）：请检查网络，或在设置页确认服务地址`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 代理管理接口 ----------
export const health = () => request('/rag/health', { timeout: 8000 });
export const getConfig = () => request('/rag/config', { timeout: 8000 });
export const postConfig = (body) => request('/rag/config', { method: 'POST', body, timeout: 10000 });
export const postTest = (body) => request('/rag/test', { method: 'POST', body: body || {}, timeout: 25000 });

// ---------- 知识库 ----------
export const listDatasets = (page = 1, size = 30) =>
  request(`/api/v1/datasets?page=${page}&page_size=${size}`);

export const createDataset = (body) =>
  request('/api/v1/datasets', { method: 'POST', body, timeout: 20000 });

export const updateDataset = (id, body) =>
  request(`/api/v1/datasets/${id}`, { method: 'PUT', body, timeout: 20000 });

// 实测：单个路径删除 404，必须批量 DELETE 带 body
export const deleteDatasets = (ids) =>
  request('/api/v1/datasets', { method: 'DELETE', body: { ids } });

// ---------- 文档 ----------
export const listDocuments = (dsId, page = 1, size = 30, keywords = '') =>
  request(`/api/v1/datasets/${dsId}/documents?page=${page}&page_size=${size}${keywords ? `&keywords=${encodeURIComponent(keywords)}` : ''}`);

export const uploadDocuments = (dsId, files) => {
  const fd = new FormData();
  files.forEach((f) => fd.append('file', f));
  return request(`/api/v1/datasets/${dsId}/documents`, { method: 'POST', formData: fd, timeout: 120000 });
};

export const parseDocuments = (dsId, documentIds) =>
  request(`/api/v1/datasets/${dsId}/chunks`, { method: 'POST', body: { document_ids: documentIds }, timeout: 20000 });

export const deleteDocuments = (dsId, ids) =>
  request(`/api/v1/datasets/${dsId}/documents`, { method: 'DELETE', body: { ids } });

// ---------- 切片 ----------
export const listChunks = (dsId, docId, page = 1, size = 30, keywords = '') =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks?page=${page}&page_size=${size}${keywords ? `&keywords=${encodeURIComponent(keywords)}` : ''}`);

export const updateChunk = (dsId, docId, chunkId, body) =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks/${chunkId}`, { method: 'PUT', body });

export const deleteChunk = (dsId, docId, chunkId) =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks/${chunkId}`, { method: 'DELETE' });

export const addChunk = (dsId, docId, content) =>
  request(`/api/v1/datasets/${dsId}/documents/${docId}/chunks`, { method: 'POST', body: { content } });

// ---------- 会话 ----------
export const listChats = (page = 1, size = 30) =>
  request(`/api/v1/chats?page=${page}&page_size=${size}`);

export const createChat = (body) =>
  request('/api/v1/chats', { method: 'POST', body, timeout: 20000 });

export const updateChat = (chatId, body) =>
  request(`/api/v1/chats/${chatId}`, { method: 'PUT', body, timeout: 20000 });

export const deleteChats = (ids) =>
  request('/api/v1/chats', { method: 'DELETE', body: { ids } });

// ---------- 检索调试 ----------
export const retrieval = (body) =>
  request('/api/v1/retrieval', { method: 'POST', body, timeout: 30000 });

// ---------- 模型清单 ----------
export const listModels = () => request('/api/v1/models', { timeout: 15000 });

// ---------- 问答（SSE 流式，核心） ----------
// onEvent({ delta, finalContent, reference })；signal 用于停止生成；超时 ≥180s。
export async function streamChat(chatId, question, onEvent, signal, timeout = 200000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(`${API_BASE}/api/v1/openai/${chatId}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'model',
        messages: [{ role: 'user', content: question }], // 多轮上下文由后端会话托管，只发本轮问题
        stream: true,
        extra_body: { reference: true },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = `HTTP ${res.status}`;
      try { msg = JSON.parse(text)?.message || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (data === '[DONE]') return;
        try {
          const j = JSON.parse(data);
          const d = j.choices?.[0]?.delta || {};
          onEvent({
            delta: typeof d.content === 'string' ? d.content : '',
            finalContent: typeof d.final_content === 'string' ? d.final_content : null,
            reference: Array.isArray(d.reference) ? d.reference : null,
          });
        } catch { /* 忽略不完整帧 */ }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      if (signal?.aborted) return; // 用户主动停止：保留已生成内容
      throw new Error('生成超时（200s），请重试');
    }
    if (e instanceof TypeError) throw new Error('无法连接后端代理：请确认薄代理已启动');
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
