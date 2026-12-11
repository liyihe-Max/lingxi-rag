import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import * as api from './api.js';
import { pushUserData, pullUserData } from './sync.js';
import {
  CHAT_DEFAULTS, EMBEDDING_MODEL, LLM_ID, RERANK_ID, ZH_PROMPT_CONFIG,
  buildParserConfig, displayName, uid, suggestParser, parserLabel, chunkerConfig,
} from './lib.js';
import { runEval } from './evalRunner.js';
import { resolveTestset, saveCustomTestset, normalizeTestset, QTYPES, qtypeStats, qtypeOf, tsName } from './testsets.js';

const StoreCtx = createContext(null);
export const useStore = () => useContext(StoreCtx);

// ---------- 批量测召回记录（与跑分/出题一样属于「全局后台任务」） ----------
// 之前放在检索调试台页面组件里，切页组件卸载 → 执行流被打断。移到 store 后切页照跑。
const LAB_BATCH_KEY = 'lingxi_lab_batches_v1';
const loadLabBatches = () => { try { const a = JSON.parse(localStorage.getItem(LAB_BATCH_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const saveLabBatches = (arr) => { try { localStorage.setItem(LAB_BATCH_KEY, JSON.stringify(arr.slice(0, 10))); } catch { /* 存储满静默降级 */ } };
const slimChunk = (c) => ({
  id: c.id, content: c.content, highlight: c.highlight, document_keyword: c.document_keyword,
  similarity: c.similarity, vector_similarity: c.vector_similarity, term_similarity: c.term_similarity,
  // 增强检索标记（扩窗/多路共召）：落盘保留，刷新后徽标不丢
  window: c.window || null, merged_into: c.merged_into || null,
  from_queries: c.from_queries || null, rrf: c.rrf ?? null, content_original: c.content_original || null,
});
const slimBatch = (b) => ({
  bid: b.bid, name: b.name, cat: b.cat, dsIds: b.dsIds, createdAt: b.createdAt,
  // 增强模式与执行参数：落盘保留，历史列表据此显示「增强」标注；fromTask 供溯源/测试定位
  enh: b.enh || null, params: b.params || null, fromTask: b.fromTask || null,
  items: (b.items || []).map((it) => ({
    id: it.id, question: it.question, expected: it.expected, targetDoc: it.targetDoc, qtype: it.qtype,
    status: it.status === 'running' ? 'pending' : it.status, error: it.error || null,
    result: it.result ? { ...it.result, chunks: (it.result.chunks || []).map(slimChunk) } : null,
  })),
});

export function StoreProvider({ children }) {
  const [route, setRoute] = useState({ page: 'datasets', datasetId: null, tab: 'docs' });
  // 连接状态：checking | ok | down（真实探活，绝不回退模拟数据）
  const [conn, setConn] = useState({ status: 'checking', error: '' });
  const [config, setConfig] = useState(null); // { base_url, api_key_masked, has_key, answer_model }
  const configRef = useRef(config);
  configRef.current = config;
  const [datasets, setDatasets] = useState([]);
  const [datasetsLoading, setDatasetsLoading] = useState(false);
  const [datasetsError, setDatasetsError] = useState('');
  const [showLegacy, setShowLegacy] = useState(false);
  const [sessions, setSessions] = useState([]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const [activeSessionId, setActiveSessionId] = useState(null);
  // 消息持久化（2026-12-04 修"刷新后历史全空"）：按账号隔离存 localStorage，
  // 刷新/重登恢复；每会话留最近 200 条；流式中的消息落盘时标记为中断态。
  const MSG_KEY = 'lingxi_msgs_v1';
  const msgOwner = () => api.getSavedUser()?.id || 'anon';
  const [messages, setMessages] = useState(() => {
    try {
      const all = JSON.parse(localStorage.getItem(MSG_KEY) || '{}');
      const mine = all[msgOwner()] || {};
      // 恢复时把上次残留的 streaming 态落定为中断（流不可能跨刷新存活）
      Object.keys(mine).forEach((sid) => {
        mine[sid] = (mine[sid] || []).map((m) => (m.streaming ? { ...m, streaming: false, stopped: true } : m));
      });
      return mine;
    } catch { return {}; }
  }); // chatId -> []
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const all = JSON.parse(localStorage.getItem(MSG_KEY) || '{}');
        const slim = {};
        Object.keys(messages).forEach((sid) => {
          slim[sid] = (messages[sid] || []).slice(-200).map((m) => ({
            ...m, streaming: false,
            refs: (m.refs || []).slice(0, 30),
          }));
        });
        all[msgOwner()] = slim;
        localStorage.setItem(MSG_KEY, JSON.stringify(all));
        pushUserData(MSG_KEY, msgOwner());
      } catch { /* 存储满静默降级：不阻断问答 */ }
    }, 400);
    return () => clearTimeout(t);
  }, [messages]);
  // 服务端拉取完成后重读消息缓存（跨设备历史）
  useEffect(() => {
    const onPulled = () => {
      try {
        const all = JSON.parse(localStorage.getItem(MSG_KEY) || '{}');
        const mine = all[msgOwner()] || {};
        Object.keys(mine).forEach((sid) => {
          mine[sid] = (mine[sid] || []).map((m) => (m.streaming ? { ...m, streaming: false, stopped: true } : m));
        });
        setMessages(mine);
      } catch { /* ignore */ }
    };
    window.addEventListener('lingxi-userdata-pulled', onPulled);
    return () => window.removeEventListener('lingxi-userdata-pulled', onPulled);
  }, []);
  const [models, setModels] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [generating, setGenerating] = useState(false);
  const abortRef = useRef(null);
  const connRef = useRef(conn.status);
  connRef.current = conn.status;

  const toast = useCallback((text, type = 'success') => {
    const id = uid('t');
    setToasts((p) => [...p, { id, text, type }]);
    setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 3600);
  }, []);

  // 全局下载提示（2026-12-07 用户拍板）：顶部居中浅绿、固定 8 秒、切页不消失。
  // 存 store 而非页面组件——切页组件卸载不影响；App 壳层渲染。
  const [dlNotice, setDlNotice] = useState(null); // {id, text}
  const dlNoticeTimer = useRef(null);
  const showDlNotice = useCallback((text) => {
    const id = uid('dl');
    setDlNotice({ id, text });
    if (dlNoticeTimer.current) clearTimeout(dlNoticeTimer.current);
    dlNoticeTimer.current = setTimeout(() => setDlNotice(null), 8000);
  }, []);

  // ---------- 上传解析方案（全局后台任务，2026-12-02 修 bug：切页弹窗丢失） ----------
  // 之前放在 DocsTab 组件里，切页组件卸载 → 弹窗和探测流程全丢。移到 store 后切页照常。
  // parsePlan = { dsId, dsName, dsParserId, cfg, items: [{doc, name, sug, chosen}], probing, applying }
  const [parsePlan, setParsePlan] = useState(null);
  const parsePlanRef = useRef(null);
  parsePlanRef.current = parsePlan;

  // 上传成功后调用：建方案 → 逐份探测源文本（内容信号选切法）→ 更新推荐
  const startParsePlan = useCallback(async (ds, uploaded) => {
    const items = (uploaded || []).filter((d) => d.id).map((d) => {
      const sug = suggestParser(d.name, ds.name);
      return { doc: d, name: d.name || '', sug, chosen: sug.id };
    });
    if (!items.length) return;
    // 方案唯一标识：探测循环用它判断"还是同一方案"（不能用 items 引用——首轮更新后引用就变了）
    const key = uid('plan');
    setParsePlan({
      key, dsId: ds.id, dsName: ds.name, dsParserId: ds.parser_id || 'general',
      cfg: chunkerConfig(ds), items, probing: true, applying: false,
    });
    for (let i = 0; i < items.length; i++) {
      const p = items[i];
      if (!/\.(pdf|txt|md|markdown|docx|doc|html|htm|xlsx|xls|csv)$/i.test(p.name)) continue;
      let sug;
      try {
        const t = await api.docText(ds.id, p.doc.id, p.name);
        sug = suggestParser(p.name, ds.name, { scanned: !!t?.scanned, image: !!t?.image, ocr: !!t?.ocr, chars: t?.chars ?? (t?.text || '').length, text: t?.text || '' });
      } catch {
        sug = { ...p.sug, reason: p.sug.reason + '（源文本探测失败，按库名推荐）' };
      }
      // 不可变更新：方案已被关闭/替换则丢弃；用户在探测期间手动改选过的文档不覆盖其选择
      setParsePlan((prev) => {
        if (!prev || prev.key !== key) return prev;
        return {
          ...prev,
          items: prev.items.map((x, j) => (j === i
            ? { ...x, sug, chosen: x.chosen === x.sug.id ? sug.id : x.chosen }
            : x)),
        };
      });
    }
    setParsePlan((prev) => (prev && prev.key === key ? { ...prev, probing: false } : prev));
  }, []);

  const choosePlanParser = useCallback((idx, parserId) => {
    setParsePlan((prev) => (prev ? { ...prev, items: prev.items.map((x, j) => (j === idx ? { ...x, chosen: parserId } : x)) } : prev));
  }, []);

  const dismissParsePlan = useCallback(() => setParsePlan(null), []);

  // 按方案（或用户改选）逐文档写解析模板并提交解析；返回 {ok, failed}
  const applyParsePlan = useCallback(async () => {
    const plan = parsePlanRef.current;
    if (!plan?.items?.length) return { ok: 0, failed: [] };
    setParsePlan((prev) => (prev ? { ...prev, applying: true } : prev));
    const okIds = [];
    const failed = [];
    for (const p of plan.items) {
      try {
        if (p.chosen !== plan.dsParserId) {
          await api.updateDocument(plan.dsId, p.doc.id, {
            parser_id: p.chosen,
            parser_config: buildParserConfig(plan.cfg.chunk_token_size ?? 128, plan.cfg.overlapped_percent ?? 0, p.chosen),
          });
        }
        okIds.push(p.doc.id);
      } catch (e) {
        failed.push(`${p.name}：${e.message}`);
      }
    }
    if (failed.length) toast(`部分文档解析器设置失败（${failed.length} 份），其余继续：${failed[0]}`, 'error');
    if (okIds.length) {
      // 分批50份串行提交（2026-12-10：大批一次提交引擎~195s被nginx掐502）
      const errs = [];
      for (let i = 0; i < okIds.length; i += 50) {
        try { await api.parseDocuments(plan.dsId, okIds.slice(i, i + 50)); }
        catch (e) { errs.push(e.message); }
      }
      if (errs.length) toast(`部分批次提交失败（${errs.length}）：${errs[0]}`, 'error');
      else toast(`已提交 ${okIds.length} 份文档解析任务`);
    }
    setParsePlan(null);
    return { ok: okIds.length, failed };
  }, [toast]);

  const navigate = useCallback((page, extra = {}) => {
    setRoute({
      page, datasetId: extra.datasetId || null, tab: extra.tab || 'docs',
      // 检索调试台预填：错题一键跳转时带 query + dsIds（批量任务由 startLabBatch 建，不走路由）
      query: extra.query || null, dsIds: extra.dsIds || null,
    });
    window.scrollTo(0, 0);
  }, []);

  // ---------- 知识库 ----------
  const loadDatasets = useCallback(async () => {
    setDatasetsLoading(true);
    setDatasetsError('');
    try {
      const data = await api.listDatasets(1, 30); // GET /datasets 的 data 直接是数组
      setDatasets(Array.isArray(data) ? data : []);
    } catch (e) {
      setDatasetsError(e.message);
      setDatasets([]);
    } finally {
      setDatasetsLoading(false);
    }
  }, []);

  const createDataset = useCallback(async (form) => {
    showDlNotice(`正在创建知识库「${form.name}」…`);
    // 不传 description（实测 extra inputs are not permitted）；language 必须 Chinese
    // 实测：Go 版后端要求 parse_type=1（BuiltIn）+ parser_id，缺 parse_type 报 "parse_type is required"
    const body = {
      name: form.name,
      language: 'Chinese',
      embedding_model: EMBEDDING_MODEL,
      parse_type: 1,
      parser_id: form.parserId || 'general',
      parser_config: buildParserConfig(form.chunkTokenSize, form.overlappedPercent, form.parserId || 'general'),
    };
    const ds = await api.createDataset(body);
    toast(`知识库「${form.name}」创建成功`);
    await loadDatasets();
    return ds;
  }, [toast, loadDatasets, showDlNotice]);

  const renameDataset = useCallback(async (id, name) => {
    toast('正在重命名…');
    await api.updateDataset(id, { name });
    toast('重命名成功');
    await loadDatasets();
  }, [toast, loadDatasets]);

  const deleteDataset = useCallback(async (id) => {
    showDlNotice('正在删除知识库（含文档与解析任务清理，可能需要一会儿）…');
    await api.deleteDatasets([id]); // 批量 DELETE body，单个路径删除实测 404
    toast('知识库已删除');
    await loadDatasets();
  }, [toast, loadDatasets, showDlNotice]);

  const saveDatasetSettings = useCallback(async (id, patch) => {
    await api.updateDataset(id, patch);
    toast('库设置已保存');
    await loadDatasets();
  }, [toast, loadDatasets]);

  // ---------- 会话 ----------
  const loadChats = useCallback(async () => {
    try {
      const data = await api.listChats(1, 30);
      const chats = Array.isArray(data?.chats) ? data.chats : [];
      setSessions(chats);
      setActiveSessionId((prev) => (prev && chats.some((c) => c.id === prev) ? prev : chats[0]?.id || null));
      // 存量会话提示词同步（2026-12-07）：system 缺角标句末约束的静默补齐，每会话只补一次
      chats.forEach((c) => {
        const sys = c.prompt_config?.system || '';
        if (sys && !sys.includes('禁止插在词语中间')) {
          api.updateChat(c.id, { prompt_config: { ...c.prompt_config, system: ZH_PROMPT_CONFIG.system } }).catch(() => {});
        }
      });
    } catch (e) {
      setSessions([]);
      toast(`会话加载失败：${e.message}`, 'error');
    }
  }, [toast]);

  const createSession = useCallback(async ({ name, datasetIds }) => {
    const ids = datasetIds?.length ? datasetIds : [];
    if (!ids.length) throw new Error('请至少选择一个知识库');
    const body = {
      name: name || '新会话',
      dataset_ids: ids,
      ...CHAT_DEFAULTS,
      rerank_id: RERANK_ID,
      llm_id: LLM_ID,
      do_refer: '1',
      prompt_config: ZH_PROMPT_CONFIG,
    };
    const chat = await api.createChat(body);
    toast('会话已创建');
    await loadChats();
    if (chat?.id) setActiveSessionId(chat.id);
    return chat;
  }, [toast, loadChats]);

  const deleteSession = useCallback(async (id) => {
    await api.deleteChats([id]);
    setMessages((p) => { const n = { ...p }; delete n[id]; return n; });
    toast('会话已删除');
    await loadChats();
  }, [toast, loadChats]);

  const updateSession = useCallback(async (id, patch) => {
    await api.updateChat(id, patch);
    toast('会话设置已保存');
    await loadChats();
  }, [toast, loadChats]);

  // ---------- 问答（SSE 流式） ----------
  const patchMsg = useCallback((chatId, msgId, fn) => {
    setMessages((p) => ({
      ...p,
      [chatId]: (p[chatId] || []).map((m) => (m.id === msgId ? fn(m) : m)),
    }));
  }, []);

  // enh: 传了就走代理增强问答 /rag/answer（P1-4 改写 / P1-5 扩窗），否则走原生会话 streamChat
  const runStream = useCallback(async (chatId, aiId, question, enh) => {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setGenerating(true);
    const t0 = performance.now();
    // 计时起点用闭包变量（2026-12-04 二次修耗时 bug：原先存 msg.genT0，
    // 依赖 patch 时序且重试/恢复场景会残留旧值，导致耗时算成 1-2s）。
    // 首个 queue:0（轮到）时置一次；无排队帧的链路保持 t0。
    let genT0 = t0;
    let acc = '';
    let refs = [];
    // 进度上收 store（2026-12-04 修 bug：切页组件卸载导致进度归零重爬）。
    // 流在后台跑，进度也必须在后台爬；组件只读 msg.progress。
    let prog = 6;
    let hitsSeen = 0;
    const progIv = setInterval(() => {
      const target = hitsSeen > 0 ? 88 : 62;
      prog = Math.min(target, prog + Math.max(0.4, (target - prog) * 0.05));
      patchMsg(chatId, aiId, (m) => (m.streaming && !m.content ? { ...m, progress: prog } : m));
    }, 120);
    try {
      const onEv = ({ delta, cumulative, finalContent, reference, enh: enhMeta, queue, cache }) => {
        if (queue != null) {
          // 排队时不累计耗时（否则等待时间全算进回答耗时）；轮到后只重计一次
          // （bug 修复：增强链路每帧都带 queue:0，原先每帧重置 genT0 导致耗时只剩最后一帧间隔）
          if (queue > 0) {
            // 排队起点记一次（2026-12-11 耗时口径补全）：queueStart 不随帧刷新
            patchMsg(chatId, aiId, (m) => ({ ...m, queueAhead: queue, queueStart: m.queueStart || performance.now() }));
            return;
          }
          if (genT0 === t0) genT0 = performance.now();
          patchMsg(chatId, aiId, (m) => ({
            ...m, queueAhead: 0,
            // 轮到帧结算排队等待 = 现在 - 排队起点（含首帧前代理拿锁等待近似）
            meta: { ...m.meta, queueMs: m.queueStart ? Math.round(performance.now() - m.queueStart) : (m.meta?.queueMs || 0) },
          }));
        }
        if (reference) {
          refs = reference;
          hitsSeen = refs.length;
          patchMsg(chatId, aiId, (m) => ({ ...m, refs, meta: { ...m.meta, hits: refs.length } }));
        }
        if (enhMeta) {
          patchMsg(chatId, aiId, (m) => ({ ...m, enhMeta }));
        }
        // 缓存回放标记（2026-12-11）：原生链路看 cache，增强链路看 enh.cache.hit。
        // 回放只有几十毫秒，不代表真实回答耗时 → 气泡改显「缓存命中」，不显示秒数。
        const isCached = cache === true || enhMeta?.cache?.hit === true;
        if (isCached) {
          patchMsg(chatId, aiId, (m) => ({ ...m, meta: { ...m.meta, cached: true } }));
        }
        if (finalContent != null) {
          acc = finalContent; // 最终全文覆盖，防止拼接口吃字
        } else if (delta) {
          // 增强链路 delta 是累计全文（cumulative），原生链路是增量
          acc = cumulative ? delta : acc + delta;
        }
        const text = acc;
        patchMsg(chatId, aiId, (m) => ({ ...m, content: text, progress: 100, meta: { ...m.meta, ms: Math.round(performance.now() - genT0) } }));
      };
      if (enh?.datasetIds?.length) {
        // 增强链路补上下文（2026-12-08 用户拍板：增强=原生+扩窗+检索增强，其他不变）：
        // 原生链路历史由引擎会话托管；增强链路代理自己组提示词，历史须随请求带上。
        // 取本会话最近 6 轮已完成问答（不含本轮），检索仍只用本轮问句（与原生对齐）。
        const prior = (messagesRef.current[chatId] || []).filter((m) => m.id !== aiId && !m.streaming);
        const hist = [];
        for (let i = 0; i < prior.length; i++) {
          const m = prior[i];
          if (m.role === 'user' && prior[i + 1]?.role === 'assistant' && (prior[i + 1].content || '').trim()) {
            hist.push({ q: String(m.content || '').slice(0, 500), a: String(prior[i + 1].content || '').slice(0, 800) });
            i++;
          }
        }
        await api.streamAnswer({
          question, dataset_ids: enh.datasetIds,
          rewrite: !!enh.rewrite, window: enh.window || 0,
          top_n: enh.topN || 8, similarity_threshold: enh.threshold ?? 0,
          vector_similarity_weight: Number((1 - (enh.kwWeight ?? 0.7)).toFixed(2)),
          ...(enh.rerankId ? { rerank_id: enh.rerankId } : {}),
          ...(hist.length ? { history: hist.slice(-6) } : {}),
        }, onEv, ctrl.signal);
      } else {
        // 受限库会话被代理改道增强检索时，代理需要历史（引擎 openai 通道不落 session，
        // 代理拉不到）——随请求带上最近 6 轮，原生引擎会忽略该未知字段，行为不变。
        const prior = (messagesRef.current[chatId] || []).filter((m) => m.id !== aiId && !m.streaming);
        const hist = [];
        for (let i = 0; i < prior.length; i++) {
          const m = prior[i];
          if (m.role === 'user' && prior[i + 1]?.role === 'assistant' && (prior[i + 1].content || '').trim()) {
            hist.push({ q: String(m.content || '').slice(0, 500), a: String(prior[i + 1].content || '').slice(0, 800) });
            i++;
          }
        }
        await api.streamChat(chatId, question, onEv, ctrl.signal, 200000, hist.slice(-6));
      }
      patchMsg(chatId, aiId, (m) => ({
        ...m,
        streaming: false,
        queueAhead: 0,
        notFound: !m.content.trim() && !(m.refs || []).length,
        meta: { ...m.meta, ms: Math.round(performance.now() - genT0) },
      }));
    } catch (e) {
      patchMsg(chatId, aiId, (m) => ({ ...m, streaming: false, error: e.message, retryQuestion: question }));
    } finally {
      clearInterval(progIv);
      abortRef.current = null;
      setGenerating(false);
    }
  }, [patchMsg]);

  // ---------- 会话级检索增强开关（P1-4 改写 / P1-5 扩窗），按会话持久化 ----------
  const CHAT_ENH_KEY = 'lingxi_chat_enh_v1';
  const [chatEnh, setChatEnh] = useState(() => {
    try { const o = JSON.parse(localStorage.getItem(CHAT_ENH_KEY) || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
  });
  const chatEnhRef = useRef(chatEnh);
  chatEnhRef.current = chatEnh;
  const setSessionEnh = useCallback((chatId, patch) => {
    setChatEnh((p) => {
      const next = { ...p, [chatId]: { ...(p[chatId] || {}), ...patch } };
      try { localStorage.setItem(CHAT_ENH_KEY, JSON.stringify(next)); } catch { /* 存储满静默降级 */ }
      return next;
    });
  }, []);
  // 把会话开关 + 会话参数组装成 runStream 的 enh；两项全关返回 null（走原生会话，与基线一致）
  const buildEnh = useCallback((chatId) => {
    const e = chatEnhRef.current[chatId];
    if (!e || (!e.rewrite && !(e.window > 0))) return null;
    const s = sessionsRef.current.find((x) => x.id === chatId);
    if (!s?.dataset_ids?.length) return null;
    return {
      datasetIds: s.dataset_ids, rewrite: !!e.rewrite, window: Number(e.window) || 0,
      topN: s.top_n ?? CHAT_DEFAULTS.top_n, threshold: s.similarity_threshold ?? CHAT_DEFAULTS.similarity_threshold,
      kwWeight: s.keywords_similarity_weight ?? CHAT_DEFAULTS.keywords_similarity_weight,
      rerankId: s.rerank_id || RERANK_ID,
    };
  }, []);

  const sendMessage = useCallback((chatId, question) => {
    if (!chatId || generating || connRef.current !== 'ok') return;
    const enh = buildEnh(chatId);
    const userMsg = { id: uid('m'), role: 'user', content: question, ts: Date.now() };
    const aiId = uid('m');
    const aiMsg = {
      id: aiId, role: 'assistant', content: '', refs: [], streaming: true, meta: { hits: 0, ms: 0 }, ts: Date.now(),
      enhUsed: enh ? { rewrite: enh.rewrite, window: enh.window } : null,
    };
    setMessages((p) => ({ ...p, [chatId]: [...(p[chatId] || []), userMsg, aiMsg] }));
    runStream(chatId, aiId, question, enh);
  }, [generating, runStream, buildEnh]);

  const retryMessage = useCallback((chatId, msgId) => {
    if (generating || connRef.current !== 'ok') return;
    const list = messages[chatId] || [];
    const msg = list.find((m) => m.id === msgId);
    if (!msg?.retryQuestion) return;
    const enh = buildEnh(chatId);
    patchMsg(chatId, msgId, () => ({
      ...msg, content: '', refs: [], streaming: true, error: null, meta: { hits: 0, ms: 0 },
      enhUsed: enh ? { rewrite: enh.rewrite, window: enh.window } : null, enhMeta: null,
    }));
    runStream(chatId, msgId, msg.retryQuestion, enh);
  }, [generating, messages, patchMsg, runStream, buildEnh]);

  const stopGeneration = useCallback(() => {
    abortRef.current?.abort(); // 中断后已生成内容保留
    abortRef.current = null;
    setGenerating(false);
    setMessages((p) => {
      const n = { ...p };
      Object.keys(n).forEach((sid) => {
        n[sid] = n[sid].map((m) => (m.streaming ? { ...m, streaming: false, stopped: true } : m));
      });
      return n;
    });
  }, []);

  // 退出登录/改密踢线：立即中断进行中的回答（abort 触发代理释放全局队列锁）
  useEffect(() => {
    const onStop = () => { abortRef.current?.abort(); abortRef.current = null; };
    window.addEventListener('lingxi-stop-streams', onStop);
    return () => window.removeEventListener('lingxi-stop-streams', onStop);
  }, []);

  const regenerate = useCallback((chatId) => {
    const list = messages[chatId] || [];
    const lastUser = [...list].reverse().find((m) => m.role === 'user');
    if (!lastUser || generating) return;
    setMessages((p) => {
      const arr = p[chatId] || [];
      const idx = arr.map((m) => m.id).lastIndexOf(lastUser.id);
      return { ...p, [chatId]: arr.slice(0, idx + 1) };
    });
    setTimeout(() => sendMessage(chatId, lastUser.content), 60);
  }, [messages, generating, sendMessage]);

  // ---------- 后台跑分：多任务队列（跨库串行）+ localStorage 永久保存 ----------
  // task: { id, cat, status: queued|running|done|stopped|error, rows, summary, error,
  //         createdAt, startedAt, finishedAt, total }
  // 每任务独立临时会话（参数照抄品类会话），跑完删除；结果逐题落盘，刷新不丢。
  const EVAL_KEY = 'lingxi_eval_tasks_v1';
  const loadTasks = () => {
    try {
      const arr = JSON.parse(localStorage.getItem(EVAL_KEY) || '[]');
      if (!Array.isArray(arr)) return [];
      // 刷新恢复：运行中/排队中的任务标记为中断（页面内存里的执行流已丢失）
      // llmGrading 同理（2026-12-03 报障）：AI 复核执行流也在页面内存里，刷新即丢；
      // 不清掉会留下"AI 复核中 已判 10/24"的僵尸进度，按钮永远禁用。已判结果在 rows 里，点续判即可。
      return arr.map((t) => {
        let n = t;
        if (n.status === 'running' || n.status === 'queued') {
          n = { ...n, status: 'stopped', error: n.error || '页面刷新导致中断，可重新发起' };
        }
        if (n.llmGrading) n = { ...n, llmGrading: null };
        return n;
      });
    } catch { return []; }
  };
  const [evalTasks, setEvalTasks] = React.useState(loadTasks);
  const evalTasksRef = useRef(evalTasks);
  evalTasksRef.current = evalTasks;
  // 服务端同步拉取完成后重读 localStorage（2026-12-10 修：新浏览器/清缓存后
  // pullUserData 异步合并进 localStorage，但 store 初始化早已读空 → 跑分卡片"没了"）。
  const reloadEvalTasks = useCallback(() => { setEvalTasks(loadTasks()); }, []); // eslint-disable-line
  useEffect(() => {
    const h = () => reloadEvalTasks();
    window.addEventListener('lingxi-userdata-pulled', h);
    return () => window.removeEventListener('lingxi-userdata-pulled', h);
  }, [reloadEvalTasks]);
  const evalAbortRef = useRef(null);
  const evalPumpRef = useRef(false); // 队列执行器是否在跑
  const generatingRef = useRef(false); // 智能问答是否在生成（跑分让路依据）
  generatingRef.current = generating;

  // 逐题/逐状态落盘（rows 里只存展示与导出所需字段，控制体积）
  const persistTasks = useCallback((tasks) => {
    try { localStorage.setItem(EVAL_KEY, JSON.stringify(tasks)); pushUserData(EVAL_KEY, api.getSavedUser()?.id); }
    catch { /* 存储满时静默降级：内存态仍在 */ }
  }, []);
  // 恢复时立即把"中断标记"落盘（loadTasks 只改了内存态）
  useEffect(() => { persistTasks(evalTasksRef.current); }, [persistTasks]);
  const patchTask = useCallback((id, fn) => {
    setEvalTasks((prev) => {
      const next = prev.map((t) => (t.id === id ? fn(t) : t));
      persistTasks(next);
      return next;
    });
  }, [persistTasks]);

  // 队列执行器：取最早的 queued 任务跑，跑完取下一个（跨库串行）
  const pumpEval = useCallback(async () => {
    if (evalPumpRef.current) return;
    evalPumpRef.current = true;
    try {
      for (;;) {
        const task = evalTasksRef.current.find((t) => t.status === 'queued');
        if (!task) break;
        if (connRef.current !== 'ok') {
          patchTask(task.id, (t) => ({ ...t, status: 'error', error: '后端未连接', finishedAt: Date.now() }));
          continue;
        }
        const ctrl = new AbortController();
        evalAbortRef.current = ctrl;
        // 续跑：保留已有 rows，只跑剩余题；全新任务才清空
        const isResume = task.resume === true;
        patchTask(task.id, (t) => ({ ...t, status: 'running', startedAt: Date.now(), rows: isResume ? t.rows : [], summary: null, error: null, resume: false }));
        let tempChatId = null;
        try {
          const allItems = await resolveTestset(task);
          let items = allItems;
          if (isResume) {
            const doneIds = new Set((task.rows || []).map((r) => r.id));
            items = allItems.filter((it) => !doneIds.has(it.id));
            if (!items.length) {
              patchTask(task.id, (t) => ({ ...t, status: 'done', finishedAt: Date.now(), summary: { ...(t.summary || {}), aborted: false, done: t.rows.length } }));
              toast(`跑分已续完：${displayName(task.cat)} 全部 ${allItems.length} 题已有结果`);
              continue;
            }
          }
          const dsList = await api.listDatasets(1, 30);
          const list = Array.isArray(dsList) ? dsList : [];
          // 优先按 datasetId 精确定位（库改名也不受影响），回退按库名匹配
          const ds = (task.datasetId && list.find((d) => d.id === task.datasetId))
            || list.find((d) => d.name === task.cat);
          if (!ds) throw new Error(`知识库「${task.cat}」不存在，可能已被删除`);
          // 增强模式（P1-4/P1-5）走代理 /rag/answer，不需要临时会话；基线仍建会话
          const useEnh = !!(task.enhRewrite || task.enhWindow);
          let tempChatIdLocal = null;
          if (!useEnh) {
            const chat = await api.createChat({
              name: `评测临时_${task.cat}_${Date.now()}`,
              dataset_ids: [ds.id],
              ...CHAT_DEFAULTS,
              // 任务设置覆盖（top_n / 相似度阈值）：未设置时保持默认，与历史成绩同口径
              ...(task.topN != null ? { top_n: task.topN } : {}),
              ...(task.threshold != null ? { similarity_threshold: task.threshold } : {}),
              // rerank 默认开启：92 上服务已换 ONNX+分桶加速（38s→15s，排序不变）。
              // 任务可显式 useRerank:false 关闭。
              ...(task.useRerank !== false ? { rerank_id: RERANK_ID } : {}),
              llm_id: LLM_ID,
              do_refer: '1',
            });
            tempChatId = chat?.id;
            tempChatIdLocal = chat?.id;
            if (!tempChatIdLocal) throw new Error('创建评测会话失败');
          }
          const sum = await runEval({
            chatId: tempChatIdLocal, items, signal: ctrl.signal,
            shouldYield: () => generatingRef.current,
            useCache: !!task.useCache, // 2026-12-09：跑分默认不吃缓存
            enh: useEnh ? {
              datasetIds: [ds.id], rewrite: !!task.enhRewrite, window: task.enhWindow || 0,
              rerankId: task.useRerank !== false ? RERANK_ID : null,
              topN: task.topN ?? 8, threshold: task.threshold ?? 0,
            } : null,
            onProgress: (rec) => patchTask(task.id, (t) => ({
              ...t,
              rows: [...t.rows, {
                id: rec.item.id, question: rec.item.question, expected: rec.item.expected_answer,
                evidence: rec.item.evidence || '', targetDoc: rec.item.target_doc || '',
                qtype: rec.item.type || '',
                answer: rec.answer, grade: rec.grade, refsCount: rec.refsCount, ms: rec.ms, error: rec.error,
                enhMeta: rec.enhMeta || null,
              }],
            })),
          });
          // 汇总在 updater 内按最新 rows 计算（避免闭包读到旧 state）；toast 用函数外变量承接
          let toastMsg = '';
          patchTask(task.id, (t) => {
            const rows = t.rows || [];
            const n2 = rows.length;
            const acc2 = n2 ? rows.filter((r) => r.grade?.correct).length / n2 : 0;
            const cite2 = n2 ? rows.filter((r) => r.grade?.citeHit).length / n2 : 0;
            toastMsg = sum.aborted
              ? `跑分已停止：${displayName(task.cat)} 完成 ${n2}/${allItems.length} 题，可点「继续跑分」续跑`
              : `跑分完成：${displayName(task.cat)} 正确率 ${Math.round(acc2 * 100)}%（${n2}/${allItems.length} 题）`;
            return {
              ...t, status: sum.aborted ? 'stopped' : 'done',
              total: allItems.length,
              summary: { acc: acc2, cite: cite2, done: n2, aborted: sum.aborted }, finishedAt: Date.now(),
            };
          });
          setTimeout(() => { if (toastMsg) toast(toastMsg); }, 0);
        } catch (e) {
          patchTask(task.id, (t) => ({ ...t, status: 'error', error: e.message, finishedAt: Date.now() }));
          toast(`跑分失败：${displayName(task.cat)} ${e.message}`, 'error');
        } finally {
          if (tempChatId) { try { await api.deleteChats([tempChatId]); } catch { /* 清理失败不影响结果 */ } }
          evalAbortRef.current = null;
        }
      }
    } finally {
      evalPumpRef.current = false;
    }
  }, [patchTask, toast]);

  // 入队（支持一次多个库；同库允许重复跑，历史结果各自保留）
  // specs: [{ cat, datasetId, testsetId?, testsetItems?, testsetName?, useRerank?, rerunOf? }]
  // 兼容旧调用：直接传库名字符串或字符串数组时，按内置 20 题封存卷处理。
  // 返回新建任务 id 数组（调用方可据此自动选中新任务）。
  const enqueueEval = useCallback((specs) => {
    if (connRef.current !== 'ok') { toast('后端未连接，无法跑分', 'error'); return []; }
    const raw = (Array.isArray(specs) ? specs : [specs]).filter(Boolean);
    const arr = raw.map((s) => (typeof s === 'string' ? { cat: s } : s)).filter((s) => s.cat);
    if (!arr.length) return [];
    const now = Date.now();
    const news = arr.map((s, i) => ({
      id: `ev_${now}_${i}_${Math.random().toString(36).slice(2, 7)}`,
      cat: s.cat,
      datasetId: s.datasetId || null,
      testsetId: s.testsetId || null,
      testsetItems: s.testsetItems || null,
      testsetName: s.testsetName || null,
      useRerank: s.useRerank !== false,
      // 检索增强开关（P1-4 改写 / P1-5 扩窗）：用于同卷 A/B 对比
      enhRewrite: !!s.enhRewrite, enhWindow: Number(s.enhWindow) || 0,
      // 检索参数（任务卡片「设置」可调）：不传则沿用 CHAT_DEFAULTS，与历史成绩同口径
      topN: s.topN != null ? Number(s.topN) : null,
      threshold: s.threshold != null ? Number(s.threshold) : null,
      // 重测溯源：记录「重跑自哪个任务」，便于把两次成绩当同卷 A/B 看
      rerunOf: s.rerunOf || null,
      // 语义缓存开关（2026-12-09 用户要求）：默认关＝每题真跑；开＝命中秒回
      useCache: !!s.useCache,
      // 回答模型环境快照（2026-12-09 用户要求）：卡片标注内网/云端
      answerModel: (configRef.current?.answer_model) || 'cloud',
      status: 'queued', rows: [], summary: null, error: null,
      createdAt: now + i, startedAt: null, finishedAt: null,
      total: s.testsetItems?.length || s.total || 20,
    }));
    setEvalTasks((prev) => { const next = [...prev, ...news]; persistTasks(next); return next; });
    toast(arr.length > 1 ? `已加入 ${arr.length} 个跑分任务，将按顺序执行` : `跑分任务已加入队列：${displayName(arr[0].cat)}`);
    // 等 state 落地后再启动执行器
    setTimeout(() => { pumpEval(); }, 50);
    return news.map((t) => t.id);
  }, [toast, persistTasks, pumpEval]);

  // 重新测试（2026-12-02 用户要求：改完逻辑要能立刻一键重跑同卷同参数）。
  // 与「继续跑分」的区别：续跑只补剩余题、沿用旧结果；重测是**新建一条任务整卷重跑**，
  // 旧记录保留，两次成绩天然构成同卷 A/B（改解析器/改检索逻辑前后的对比）。
  // 考卷取快照：原任务若用自定义卷，先把当时题目固化进新任务，避免考卷被删/被改后重测题目不一致。
  const rerunEvalTask = useCallback(async (id) => {
    if (connRef.current !== 'ok') { toast('后端未连接，无法重新测试', 'error'); return null; }
    const t = evalTasksRef.current.find((x) => x.id === id);
    if (!t) return null;
    if (t.status === 'running' || t.status === 'queued') { toast('该任务正在跑或排队中，跑完再重测', 'error'); return null; }
    let items = t.testsetItems || null;
    if (!items) {
      try { items = await resolveTestset(t); }
      catch (e) { toast(`考卷读不到，无法重测：${e.message}`, 'error'); return null; }
    }
    const ids = enqueueEval([{
      cat: t.cat, datasetId: t.datasetId,
      // 自定义卷固化快照（同时保留原名与来源 id 便于溯源）；内置卷仍走封存卷
      testsetId: t.testsetId || null, testsetItems: t.testsetId ? items : null,
      testsetName: t.testsetName || null, total: items.length,
      useRerank: t.useRerank !== false,
      enhRewrite: !!t.enhRewrite, enhWindow: Number(t.enhWindow) || 0,
      topN: t.topN ?? null, threshold: t.threshold ?? null,
      useCache: !!t.useCache,
      rerunOf: t.id,
    }]);
    return ids?.[0] || null;
  }, [toast, enqueueEval]);

  const stopEvalTask = useCallback((id) => {
    const t = evalTasksRef.current.find((x) => x.id === id);
    if (!t) return;
    if (t.status === 'running') { evalAbortRef.current?.abort(); return; }
    if (t.status === 'queued') patchTask(id, (x) => ({ ...x, status: 'stopped', error: '已取消', finishedAt: Date.now() }));
  }, [patchTask]);

  // 继续跑分：stopped（含刷新中断）任务保留已有 rows，重新入队只跑剩余题。
  // resume 标记由 pumpEval 消费：跳过已完成题目 id，不清空 rows。
  const resumeEvalTask = useCallback((id) => {
    if (connRef.current !== 'ok') { toast('后端未连接，无法继续跑分', 'error'); return; }
    const t = evalTasksRef.current.find((x) => x.id === id);
    if (!t || (t.status !== 'stopped' && t.status !== 'error')) return;
    patchTask(id, (x) => ({ ...x, status: 'queued', resume: true, error: null, summary: null, finishedAt: null }));
    toast(`继续跑分：${displayName(t.cat)} 已完成 ${(t.rows || []).length} 题，剩余题已入队`);
    setTimeout(() => { pumpEval(); }, 50);
  }, [patchTask, toast, pumpEval]);


  const deleteEvalTask = useCallback((id) => {
    const t = evalTasksRef.current.find((x) => x.id === id);
    if (t?.status === 'running') { toast('任务进行中，请先停止再删除', 'error'); return; }
    setEvalTasks((prev) => { const next = prev.filter((x) => x.id !== id); persistTasks(next); return next; });
    toast('跑分记录已删除');
  }, [toast, persistTasks]);

  // ---------- LLM 语义判分（AI 复核） ----------
  // 对已完成任务逐批（每批≤10题）送 chat 模型终判，结果写入 row.llmGrade 并落盘。
  // 进度 task.llmGrading = {done,total,skipped}；total = 本卷全部题目（口径与「全部题目」一致）。
  // 跳过两类题：①请求出错没答案的（无从判起）②已判过的（force=true 时才重判）。
  const llmGradeTask = useCallback(async (id, { force = false } = {}) => {
    const t = evalTasksRef.current.find((x) => x.id === id);
    if (!t) return;
    if (t.status === 'running' || t.status === 'queued') { toast('任务还在跑，结束后再复核', 'error'); return; }
    if (t.llmGrading) { toast('该任务正在 AI 复核中', 'error'); return; }
    const allRows = t.rows || [];
    const noAnswerN = allRows.filter((r) => r.error || !r.answer).length;
    const alreadyN = force ? 0 : allRows.filter((r) => !r.error && r.answer && r.llmGrade).length;
    const targets = allRows.filter((r) => !r.error && r.answer && (force || !r.llmGrade));
    if (!targets.length) {
      toast(force ? '没有可复核的题目（都请求失败了）' : '全部题目都已复核过');
      return;
    }
    patchTask(id, (x) => ({ ...x, llmGrading: { done: 0, total: allRows.length, skipped: noAnswerN + alreadyN } }));
    let okCount = 0;
    let judged = 0;
    try {
      for (let i = 0; i < targets.length; i += 10) {
        const batch = targets.slice(i, i + 10);
        const res = await api.llmGrade(batch.map((r) => ({
          id: r.id, question: r.question, expected: r.expected, answer: r.answer,
        })));
        const byId = {};
        (res?.results || []).forEach((g) => { byId[g.id] = g; });
        okCount += Object.keys(byId).length;
        judged = Math.min(i + batch.length, targets.length);
        patchTask(id, (x) => ({
          ...x,
          rows: (x.rows || []).map((r) => (byId[r.id]
            ? { ...r, llmGrade: { verdict: byId[r.id].verdict, reason: byId[r.id].reason, at: Date.now() } }
            : r)),
          llmGrading: { done: judged, total: allRows.length, skipped: noAnswerN + alreadyN },
        }));
      }
      const skipTxt = noAnswerN ? `，${noAnswerN} 题请求失败无答案未判` : '';
      toast(`AI 复核完成：${okCount}/${targets.length} 题已终判${skipTxt}`);
    } catch (e) {
      toast(`AI 复核中断：${e.message}（已判 ${okCount} 题，可再次点击续判）`, 'error');
    } finally {
      patchTask(id, (x) => ({ ...x, llmGrading: null }));
    }
  }, [patchTask, toast]);

  // ---------- 批量测召回（全局后台任务，切页不中断） ----------
  // batch: { bid, name, cat, dsIds, createdAt, active, running, stopped,
  //          items: [{id,question,expected,targetDoc,qtype,status,result,error}] }
  // 恢复时把中断态复位（内存执行流已丢），并把最新一批设为当前批
  const loadLabForBoot = () => loadLabBatches().map((b) => ({
    ...b, running: false, stopped: true,
    items: (b.items || []).map((it) => (it.status === 'running' ? { ...it, status: 'pending' } : it)),
  }));
  const [labBatches, setLabBatches] = React.useState(loadLabForBoot);
  const [labBatchId, setLabBatchId] = React.useState(() => loadLabBatches()[0]?.bid || null);
  const labBatchesRef = useRef(labBatches);
  labBatchesRef.current = labBatches;
  const labCancelRef = useRef(false);   // 优雅暂停：当前题跑完再停
  const labAbortRef = useRef(false);    // 立即中止：不等当前题（在途请求结果丢弃）
  const labRunningRef = useRef(false);
  const persistLab = useCallback((arr) => { saveLabBatches(arr.slice(0, 10)); }, []);
  // ref 同步更新：执行器循环里能立刻读到最新状态（setState 是异步的）
  const patchLab = useCallback((bid, fn) => {
    const next = labBatchesRef.current.map((b) => (b.bid === bid ? fn(b) : b));
    labBatchesRef.current = next;
    persistLab(next.map(slimBatch));
    setLabBatches(next);
  }, [persistLab]);

  const runLabBatch = useCallback(async (bid, params) => {
    if (labRunningRef.current) { toast('已有一批在跑，等它跑完或先停止', 'error'); return; }
    const b0 = labBatchesRef.current.find((b) => b.bid === bid);
    if (!b0) return;
    const useDs = params?.dsIds?.length ? params.dsIds : (b0.dsIds || []);
    if (!useDs.length) { toast('至少选择一个知识库', 'error'); return; }
    if (connRef.current !== 'ok') { toast('后端未连接，无法测召回', 'error'); return; }
    labRunningRef.current = true;
    labCancelRef.current = false;
    labAbortRef.current = false;
    // page_size 上限 60：rerank 候选池 64，超了引擎直接报错
    const bEnh = params?.enh || b0.enh || {};
    const p = {
      pageSize: Math.min(params?.pageSize || 60, 60),
      threshold: params?.threshold ?? 0.1,
      kwWeight: params?.kwWeight ?? 0.7,
      useRerank: params?.useRerank !== false,
      dsIds: [...useDs],
      rewrite: !!bEnh.rewrite, window: Number(bEnh.window) || 0,
    };
    const enhanced = p.rewrite || p.window > 0;
    patchLab(bid, (b) => ({ ...b, running: true, stopped: false, pausing: false, dsIds: p.dsIds, params: p, enh: enhanced ? { rewrite: p.rewrite, window: p.window } : null }));
    try {
      for (let i = 0; i < b0.items.length; i++) {
        // 优雅暂停只在「题与题之间」生效：当前题一定跑完并保存结果
        if (labCancelRef.current || labAbortRef.current) break;
        const cur = labBatchesRef.current.find((b) => b.bid === bid)?.items[i];
        if (!cur || cur.status === 'done') continue; // 已完成的跳过（支持停止后继续）
        patchLab(bid, (b) => ({ ...b, active: i, items: b.items.map((it, k) => (k === i ? { ...it, status: 'running', error: null } : it)) }));
        const t0 = performance.now();
        let lastErr = null;
        // 瞬时失败自动重试 1 次；「立即中止」才打断，优雅暂停不影响本题重试
        for (let attempt = 0; attempt < 2 && !labAbortRef.current; attempt++) {
          try {
            const body = {
              question: cur.question, dataset_ids: p.dsIds, page: 1, page_size: p.pageSize,
              similarity_threshold: p.threshold,
              vector_similarity_weight: Number((1 - p.kwWeight).toFixed(2)),
              top_k: 1024, highlight: true,
              ...(p.useRerank ? { rerank_id: RERANK_ID } : {}),
            };
            // 开了改写/扩窗走代理增强层，两项全关走原生（与基线同链路）
            const data = enhanced
              ? await api.retrieveEnhanced({ ...body, rewrite: p.rewrite, rewrite_n: 3, window: p.window })
              : await api.retrieval(body);
            const r = {
              chunks: data.chunks || [], total: data.total ?? (data.chunks || []).length,
              docAggs: data.doc_aggs || [], ms: performance.now() - t0, question: cur.question,
              reranked: p.useRerank, params: { pageSize: p.pageSize, threshold: p.threshold, kwWeight: p.kwWeight },
              enh: enhanced ? {
                queries: data.queries || [], fusion: data.fusion || null, expand: data.expand || null,
                stages: data.stages || {}, errors: data.errors || [], rewrite: p.rewrite, window: p.window,
              } : null,
            };
            // 立即中止时丢弃在途结果，本题回退 pending（下次继续会重跑）
            if (labAbortRef.current) {
              patchLab(bid, (b) => ({ ...b, items: b.items.map((it, k) => (k === i ? { ...it, status: 'pending', result: null } : it)) }));
            } else {
              patchLab(bid, (b) => ({ ...b, items: b.items.map((it, k) => (k === i ? { ...it, status: 'done', result: r, error: null } : it)) }));
            }
            lastErr = null;
            break;
          } catch (e) {
            lastErr = e.message;
            if (attempt === 0 && !labAbortRef.current) await new Promise((r2) => setTimeout(r2, 3000));
          }
        }
        if (lastErr) {
          patchLab(bid, (b) => ({ ...b, items: b.items.map((it, k) => (k === i
            ? (labAbortRef.current ? { ...it, status: 'pending', error: null } : { ...it, status: 'error', error: lastErr })
            : it)) }));
        }
      }
    } finally {
      labRunningRef.current = false;
      const stopped = labCancelRef.current || labAbortRef.current;
      patchLab(bid, (b) => ({ ...b, running: false, stopped, pausing: false }));
      const fin = labBatchesRef.current.find((b) => b.bid === bid);
      const doneN = fin ? fin.items.filter((it) => it.status === 'done').length : 0;
      const totalN = fin?.items.length || 0;
      setTimeout(() => {
        toast(stopped
          ? `批量测召回已暂停：${doneN}/${totalN} 题（结果已保存，可点「继续剩余」）`
          : `批量测召回完成：${doneN}/${totalN} 题${doneN < totalN ? '（有失败题，可点「继续剩余」重跑）' : ''}`);
      }, 0);
    }
  }, [patchLab, toast]);

  // 暂停（默认优雅）：当前题测完并保存后再停，避免白花一次 rerank 的十几秒
  const stopLabBatch = useCallback(() => {
    const b = labBatchesRef.current.find((x) => x.running);
    if (!b) { labCancelRef.current = true; return; }
    if (b.pausing) return;
    labCancelRef.current = true;
    patchLab(b.bid, (x) => ({ ...x, pausing: true }));
    const cur = b.items[b.active];
    toast(`已请求暂停：当前题${cur ? `「${String(cur.question).slice(0, 16)}…」` : ''}测完后停下（结果会保存）`);
  }, [patchLab, toast]);
  // 立即中止：不等当前题，在途结果丢弃、该题回退未测
  const abortLabBatch = useCallback(() => {
    const b = labBatchesRef.current.find((x) => x.running);
    labAbortRef.current = true;
    labCancelRef.current = true;
    if (b) patchLab(b.bid, (x) => ({ ...x, pausing: true }));
    toast('已立即中止：当前题结果丢弃，下次继续会重测', 'error');
  }, [patchLab, toast]);
  const resumeLabPause = useCallback(() => {
    const b = labBatchesRef.current.find((x) => x.running);
    if (!b?.pausing) return;
    labCancelRef.current = false;
    patchLab(b.bid, (x) => ({ ...x, pausing: false }));
    toast('已取消暂停，继续跑剩余题');
  }, [patchLab, toast]);

  // 从评测页送来一批错题：建记录 + 立即开跑（切页继续）
  const startLabBatch = useCallback((items, meta = {}, params) => {
    if (!items?.length) return null;
    const bid = `lb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const enh = meta.enh && (meta.enh.rewrite || meta.enh.window > 0)
      ? { rewrite: !!meta.enh.rewrite, window: Number(meta.enh.window) || 0 } : null;
    // 名字带增强标注：历史列表一眼区分基线批 / 增强批
    const enhTxt = enh ? `（增强：${[enh.rewrite ? '查询改写' : null, enh.window > 0 ? `扩窗±${enh.window}` : null].filter(Boolean).join('+')}）` : '';
    const nb = {
      bid, name: `${meta.testsetName || meta.cat || '批量测召回'}${enhTxt}`, cat: meta.cat || '',
      dsIds: meta.dsIds || [], createdAt: Date.now(), active: 0, running: false, stopped: false,
      fromTask: meta.fromTask || null, enh,
      items: items.map((it) => ({ ...it, qtype: qtypeOf({ type: it.qtype }), status: 'pending', result: null, error: null })),
    };
    const next = [nb, ...labBatchesRef.current].slice(0, 10);
    labBatchesRef.current = next;
    persistLab(next.map(slimBatch));
    setLabBatches(next);
    setLabBatchId(bid);
    // 开跑统一交给下方「补跑 effect」：它和 runLabBatch 读同一个 labRunningRef，
    // 不会出现「effect 先跑、setTimeout 再撞车报『已有一批在跑』」的竞态。
    // 后端未就绪时批保持 pending，探活 ok 后 effect 自动补跑（不依赖页面组件挂载）。
    return bid;
  }, [persistLab, runLabBatch]);

  const openLabBatch = useCallback((bid) => {
    // 只是切换查看对象，不打断在跑的批（后台任务的语义）
    setLabBatchId(bid);
  }, []);
  const closeLabBatch = useCallback(() => { setLabBatchId(null); }, []); // 只收起面板，任务照跑
  const deleteLabBatch = useCallback((bid) => {
    if (labBatchesRef.current.find((b) => b.bid === bid)?.running) { toast('该批还在跑，请先停止再删除', 'error'); return; }
    const next = labBatchesRef.current.filter((b) => b.bid !== bid);
    labBatchesRef.current = next;
    persistLab(next.map(slimBatch));
    setLabBatches(next);
    setLabBatchId((cur) => (cur === bid ? null : cur));
    toast('批量记录已删除');
  }, [persistLab, toast]);

  // 启动落盘一次（把刷新中断的复位态写回）
  useEffect(() => { persistLab(labBatchesRef.current.map(slimBatch)); }, [persistLab]);

  // 探活成功后，补跑「刚建好但当时后端还没就绪」的批（stopped=true 的历史批不自动跑）
  useEffect(() => {
    if (conn.status !== 'ok' || labRunningRef.current) return;
    const b = labBatches.find((x) => !x.running && !x.stopped && x.items.some((it) => it.status === 'pending'));
    if (b) runLabBatch(b.bid, b.params);
  }, [conn.status, labBatches, runLabBatch]);

  const labBatch = labBatches.find((b) => b.bid === labBatchId) || null;
  const labRunningBatch = labBatches.find((b) => b.running) || null;

  // 兼容旧单任务接口（顶栏徽章等使用）：取"当前最相关"的任务
  const evalJob = React.useMemo(() => {
    const running = evalTasks.find((t) => t.status === 'running');
    if (running) return { ...running, phase: 'running' };
    const queued = evalTasks.find((t) => t.status === 'queued');
    if (queued) return { ...queued, phase: 'running' };
    const last = [...evalTasks].reverse().find((t) => t.status === 'done' || t.status === 'stopped' || t.status === 'error');
    return last ? { ...last, phase: last.status === 'error' ? 'error' : 'done' } : null;
  }, [evalTasks]);

  // ---------- 自动出题（后台任务，刷新/切页不丢进度） ----------
  // 任务在服务端执行并逐题型落盘；前端只存 job_id（localStorage），轮询恢复。
  // genJob: { jobId, dsId, dsName, status, doneTypes, qtypes, count, error }
  const GEN_KEY = 'lingxi_gen_job_v1';
  // 出题完成待查看标记：完成后不自动弹窗，顶栏「出题完成」胶囊 → 评测页消费后弹预览
  const GEN_DONE_KEY = 'lingxi_gen_done_v1';
  const loadGenJob = () => {
    try {
      const j = JSON.parse(localStorage.getItem(GEN_KEY) || 'null');
      // 刷新时占位任务（POST 在途）已丢：服务端根本没建 job，诚实标中断
      if (j && j.status === 'running' && !j.jobId) {
        return { ...j, status: 'error', pending: false, error: '页面刷新导致发起中断，请重新出卷' };
      }
      return j;
    } catch { return null; }
  };
  const [genJob, setGenJob] = useState(loadGenJob);
  const genJobRef = useRef(genJob);
  genJobRef.current = genJob;
  const genPollRef = useRef(false);
  // 出题完成待查看：{id,name,at} | null。tick 用于完成时触发顶栏重渲染
  const loadGenDone = () => {
    try { return JSON.parse(localStorage.getItem(GEN_DONE_KEY) || 'null'); } catch { return null; }
  };
  const [genDone, setGenDone] = useState(loadGenDone);
  const [, setGenDoneTick] = useState(0);
  useEffect(() => { setGenDone(loadGenDone()); }, [genJob]); // eslint-disable-line
  const consumeGenDone = useCallback(() => {
    const d = loadGenDone();
    try { localStorage.removeItem(GEN_DONE_KEY); } catch { /* 忽略 */ }
    setGenDone(null);
    return d;
  }, []);

  const persistGenJob = useCallback((j) => {
    try {
      if (j) localStorage.setItem(GEN_KEY, JSON.stringify(j));
      else localStorage.removeItem(GEN_KEY);
    } catch { /* 忽略 */ }
  }, []);

  // 出题完成 → 规范化保存为考卷（只保存一次，保存后清掉任务）
  const finalizeGenJob = useCallback((j, items, errors) => {
    const norm = normalizeTestset(items, j.dsName);
    if (!norm.ok) {
      const nj = { ...j, status: 'error', error: norm.error };
      setGenJob(nj); persistGenJob(nj);
      toast(`出题失败：${norm.error}`, 'error');
      return null;
    }
    const qtypes = (j.qtypes || []).filter((k) => QTYPES[k]);
    const stats = qtypeStats(norm.items);
    const typeTag = (qtypes.length ? qtypes : ['fact']).map((k) => QTYPES[k]?.short || k).join('+');
    const saved = saveCustomTestset({
      name: `${j.dsName}·${typeTag}卷 ${tsName()}`,
      cat: j.dsName, source: 'generated', items: norm.items,
      // 上传出卷没有绑定库（dsId 空）：标记 unbound，跑分时任何库都可选这份卷
      unbound: !j.dsId,
    });
    setGenJob(null); persistGenJob(null);
    // 完成不弹窗（用户约定 2026-12-03）：挂「出题完成」待查看标记，
    // 顶栏胶囊点击 → 跳评测页 → 评测页消费标记弹预览。跨刷新有效（localStorage）。
    try { localStorage.setItem(GEN_DONE_KEY, JSON.stringify({ id: saved.id, name: saved.name, at: Date.now() })); } catch { /* 忽略 */ }
    setGenDoneTick((t) => t + 1);
    const detail = (qtypes.length ? qtypes : ['fact']).map((k) => `${QTYPES[k]?.short || k} ${stats[k] || 0}`).join(' / ');
    toast(`已生成 ${norm.items.length} 道题（${detail}），考卷已保存，点顶栏「出题完成」查看`);
    if (errors?.length) toast(`部分题型出题失败：${errors.join('；')}`, 'error');
    return saved;
  }, [toast, persistGenJob]);

  // 轮询循环：每 4s 查一次服务端进度；done → 保存考卷；error → 记录失败
  const pollGenJob = useCallback(async () => {
    if (genPollRef.current) return;
    genPollRef.current = true;
    try {
      for (;;) {
        const j = genJobRef.current;
        if (!j || j.status !== 'running') break;
        if (!j.jobId) break; // 占位任务（POST 还在途）：等回填真 jobId 后再轮询
        let r = null;
        try {
          r = await api.genTestsetStatus(j.jobId);
        } catch (e) {
          // 404 = 任务不存在（代理重启丢失且无落盘）；网络抖动则继续重试
          if (/404|不存在/.test(e.message)) {
            const nj = { ...j, status: 'error', error: '出题任务已丢失（服务端可能重启过），请重新发起' };
            setGenJob(nj); persistGenJob(nj);
            break;
          }
          await new Promise((res) => setTimeout(res, 4000));
          continue;
        }
        if (r.status === 'done') {
          finalizeGenJob(j, r.items || [], r.errors || []);
          break;
        }
        if (r.status === 'error') {
          const nj = { ...j, status: 'error', error: r.error || '出题失败' };
          setGenJob(nj); persistGenJob(nj);
          toast(`出题失败：${nj.error}`, 'error');
          break;
        }
        // running：更新进度（已完成题型 + 已生成题数 + 正在双盲复核的题型）
        const nj = { ...j, doneTypes: r.doneTypes || [], count: r.count || 0, reviewing: r.reviewing || null };
        setGenJob(nj); persistGenJob(nj);
        await new Promise((res) => setTimeout(res, 4000));
      }
    } finally {
      genPollRef.current = false;
    }
  }, [finalizeGenJob, persistGenJob, toast]);

  // 发起出题：POST 拿 job_id → 存 localStorage → 开始轮询
  // files 非空走上传出卷（不建知识库，源文件直接出题）；否则从库挑文档（读源文件）
  const startGenTestset = useCallback(async ({ dsId, dsName, count, qtypes, seedText, files, docNames }) => {
    if (genJobRef.current?.status === 'running') {
      toast('已有出题任务在进行中，请等它完成', 'error');
      return null;
    }
    // 立即挂占位任务（用户反馈 2026-12-03：上传要几秒，之前 Banner/顶栏要等 POST 返回才出现，
    // 让人以为没开始）。jobId 空 = 发起中，轮询会跳过它，POST 返回后回填真 jobId。
    const pending = { jobId: '', dsId: dsId || '', dsName, status: 'running', pending: true,
      qtypes, doneTypes: [], count: 0, error: null, startedAt: Date.now() };
    setGenJob(pending); persistGenJob(pending);
    let r;
    try {
      if (files?.length) {
        r = await api.genTestsetUpload(files, { count, qtypes, category: dsName });
      } else {
        const body = { dataset_id: dsId, count, qtypes, category: dsName };
        if (seedText) body.seed_text = seedText;
        if (docNames?.length) body.doc_names = docNames;
        r = await api.genTestset(body);
      }
      if (!r?.job_id) throw new Error(r?.error || '发起出题失败');
    } catch (ex) {
      // 发起失败：占位转 error，Banner 显示原因（不能悄悄消失）
      const nj = { ...pending, status: 'error', pending: false, error: ex.message || '发起出题失败' };
      setGenJob(nj); persistGenJob(nj);
      throw ex;
    }
    const j = { jobId: r.job_id, dsId: dsId || '', dsName, status: 'running', qtypes, doneTypes: [], count: 0, error: null, startedAt: Date.now() };
    setGenJob(j); persistGenJob(j);
    setTimeout(() => { pollGenJob(); }, 100);
    return j;
  }, [toast, persistGenJob, pollGenJob]);

  const dismissGenJob = useCallback(() => {
    setGenJob(null); persistGenJob(null);
  }, [persistGenJob]);

  // 停止出题：通知服务端取消并清空记录，本地任务立即清除（已生成题目丢弃）
  const cancelGenJob = useCallback(async () => {
    const j = genJobRef.current;
    if (!j) return;
    setGenJob(null); persistGenJob(null); // 先清本地，轮询循环下一拍自动退出
    try { await api.genTestsetCancel(j.jobId); } catch { /* 服务端清不掉也不影响本地 */ }
    toast('出题已停止，本次记录已清空');
  }, [persistGenJob, toast]);

  // 刷新恢复：localStorage 里有 running 任务 → 继续轮询（P2-8：未登录不轮询）
  useEffect(() => {
    if (api.getToken() && genJobRef.current?.status === 'running') pollGenJob();
  }, []); // eslint-disable-line

  // 接管服务端在跑但本地没记录的任务（代理重启/多标签页场景）：
  // 启动时问服务端"当前有没有 running 的出题任务"，有则接管轮询。
  useEffect(() => {
    if (!api.getToken()) return; // P2-8：未登录不接管
    if (genJobRef.current?.status === 'running') return; // 本地已有任务在轮询
    (async () => {
      try {
        const r = await api.genTestsetLatest();
        if (r?.ok && r.status === 'running' && r.job_id && genJobRef.current?.jobId !== r.job_id) {
          const j = { jobId: r.job_id, dsId: r.datasetId || '', dsName: r.category || '上传文档',
            status: 'running', qtypes: r.qtypes || [], doneTypes: r.doneTypes || [],
            count: r.count || 0, error: null, startedAt: Date.now() };
          setGenJob(j); persistGenJob(j);
          pollGenJob();
        }
      } catch { /* 服务端不可达则跳过 */ }
    })();
  }, []); // eslint-disable-line

  // ---------- 连接配置 ----------
  const refreshHealth = useCallback(async () => {
    try {
      const h = await api.health();
      if (h?.ok) {
        setConn({ status: 'ok', error: '' });
        return true;
      }
      setConn({ status: 'down', error: h?.error || `上游状态 ${h?.upstream_status ?? '未知'}` });
      return false;
    } catch (e) {
      setConn({ status: 'down', error: e.message });
      return false;
    }
  }, []);

  const loadConfig = useCallback(async () => {
    try {
      const c = await api.getConfig();
      setConfig(c);
      return c;
    } catch {
      setConfig(null);
      return null;
    }
  }, []);

  const saveConfig = useCallback(async ({ base_url, api_key }) => {
    const body = {};
    if (base_url) body.base_url = base_url;
    if (api_key) body.api_key = api_key; // 完整 Key 仅本次提交给服务端，前端不存储
    const r = await api.postConfig(body);
    toast('连接配置已保存到服务端');
    await loadConfig();
    await refreshHealth();
    return r;
  }, [toast, loadConfig, refreshHealth]);

  const testConnection = useCallback(async (temp) => {
    const body = {};
    if (temp?.base_url) body.base_url = temp.base_url;
    if (temp?.api_key) body.api_key = temp.api_key;
    return api.postTest(body); // { ok, status, error }
  }, []);

  const loadModels = useCallback(async () => {
    try {
      const data = await api.listModels();
      setModels(Array.isArray(data) ? data : []);
    } catch {
      setModels([]);
    }
  }, []);

  // ---------- 启动：先探活，ok 才拉真实数据；绝不回退模拟 ----------
  const boot = useCallback(async () => {
    setConn({ status: 'checking', error: '' });
    const ok = await refreshHealth();
    if (!ok) return;
    // P2-8：未登录不拉业务数据（登录页由 App 门禁渲染，Store 静默等待）
    if (!api.getToken()) return;
    await Promise.all([loadDatasets(), loadChats(), loadConfig(), loadModels()]);
  }, [refreshHealth, loadDatasets, loadChats, loadConfig, loadModels]);

  useEffect(() => { boot(); }, []); // eslint-disable-line

  // 断开时每 10s 重探活（只做真实探活，不造假数据）
  useEffect(() => {
    if (conn.status !== 'down') return undefined;
    const t = setInterval(async () => {
      const ok = await refreshHealth();
      if (ok) boot();
    }, 10000);
    return () => clearInterval(t);
  }, [conn.status, refreshHealth, boot]);

  // 无对照表：所有真实库一视同仁；"历史实验库"仅按名称前缀识别（test-*/bank-*）
  const isLegacyName = (n) => /^(test-|bank-|_probe)/i.test(String(n || ''));
  const categoryDatasets = datasets.filter((d) => !isLegacyName(d.name));
  const legacyDatasets = datasets.filter((d) => isLegacyName(d.name));

  const value = {
    route, navigate, conn, config, boot, refreshHealth,
    datasets, categoryDatasets, legacyDatasets, showLegacy, setShowLegacy,
    datasetsLoading, datasetsError, loadDatasets,
    createDataset, renameDataset, deleteDataset, saveDatasetSettings,
    sessions, activeSessionId, setActiveSessionId, messages, loadChats,
    createSession, deleteSession, updateSession,
    sendMessage, stopGeneration, regenerate, retryMessage, generating,
    chatEnh, setSessionEnh,
    evalJob, evalTasks, enqueueEval, stopEvalTask, resumeEvalTask, rerunEvalTask, deleteEvalTask, llmGradeTask,
    labBatches, labBatch, labBatchId, labRunningBatch,
    startLabBatch, runLabBatch, stopLabBatch, abortLabBatch, resumeLabPause,
    openLabBatch, closeLabBatch, deleteLabBatch,
    genJob, genDone, consumeGenDone, startGenTestset, dismissGenJob, cancelGenJob,
    parsePlan, startParsePlan, choosePlanParser, dismissParsePlan, applyParsePlan,
    models, loadModels, saveConfig, loadConfig, testConnection,
    toasts, toast, dlNotice, showDlNotice, displayName,
  };

  return <StoreCtx.Provider value={value}>{children}</StoreCtx.Provider>;
}
