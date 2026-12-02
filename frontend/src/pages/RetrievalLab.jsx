// 检索调试台（P0-3）：输入问题 → 直接看检索层召回了什么。
// 只调 /api/v1/retrieval（真实检索链路，与问答同一引擎），不经过 LLM 生成。
// 用途：答错时一眼分清「没召回」（检索问题）还是「召回了没答好」（生成问题）。
import React from 'react';
import Icon from '../icons.jsx';
import { useStore } from '../store.jsx';
import { Banner, Toggle, Empty } from '../ui.jsx';
import * as api from '../api.js';
import { catInfo, displayName, RERANK_ID, fmtTs } from '../lib.js';
import { QTYPES, qtypeOf } from '../testsets.js';

const HIST_KEY = 'lingxi_retrieval_hist_v1';
const loadHist = () => { try { return JSON.parse(localStorage.getItem(HIST_KEY) || '[]'); } catch { return []; } };
const saveHist = (arr) => { try { localStorage.setItem(HIST_KEY, JSON.stringify(arr.slice(0, 30))); } catch { /* 满了就算了 */ } };

// 批量测召回的执行与落盘已上移到 store（全局后台任务），本页只做展示与交互。
// 这样切到其他页面时执行流不会被组件卸载打断。

const f3 = (v) => (v == null ? '—' : Number(v).toFixed(3));

// 高亮：RAGFlow 返回 <em> 标记，转成 React 节点（不 dangerouslySetInnerHTML）
function Highlight({ html, text }) {
  const src = html || text || '';
  const parts = String(src).split(/(<em>[\s\S]*?<\/em>)/g);
  return (
    <>
      {parts.map((p, i) => {
        const m = p.match(/^<em>([\s\S]*)<\/em>$/);
        return m ? <mark key={i} className="rl-mark">{m[1]}</mark> : <React.Fragment key={i}>{p}</React.Fragment>;
      })}
    </>
  );
}

// 分数条：label + 数值 + 横条
function ScoreBar({ label, value, color, title }) {
  const v = Math.max(0, Math.min(1, Number(value) || 0));
  return (
    <div className="rl-score" title={title}>
      <span className="rl-score-k">{label}</span>
      <div className="rl-score-track"><div style={{ width: `${v * 100}%`, background: color }} /></div>
      <span className="rl-score-v" style={{ color }}>{f3(value)}</span>
    </div>
  );
}

// 单条命中切片卡片
function ChunkCard({ chunk, rank, compare, poolSize }) {
  const [open, setOpen] = React.useState(false);
  const content = chunk.content || '';
  const long = content.length > 220;
  const cmp = compare?.get(chunk.id);
  return (
    <div className="rl-chunk">
      <div className="rl-chunk-head">
        <span className="rl-rank">#{rank}</span>
        <span className="rl-doc" title={chunk.document_keyword}>
          <Icon name="file" size={13} />{chunk.document_keyword || '未知文档'}
        </span>
        {cmp && (
          cmp.before
            ? <span className={`badge ${cmp.moved > 0 ? 'badge-green' : cmp.moved < 0 ? 'badge-red' : 'badge-gray'}`}
                title={`重排前第 ${cmp.before} 名 → 重排后第 ${rank} 名`}>
                {cmp.moved > 0 ? `↑${cmp.moved}` : cmp.moved < 0 ? `↓${-cmp.moved}` : '持平'}（原 #{cmp.before}）
              </span>
            : <span className="badge badge-blue" title={`原始召回前 ${poolSize} 名里没有这条，是 rerank 从更大候选池里捞回来的`}>
                重排捞回（原前{poolSize}未见）
              </span>
        )}
        {chunk.window && (
          <span className="badge badge-green" title={`已带出同文档第 ${chunk.window.from + 1}~${chunk.window.to + 1} 个切片，共 ${chunk.window.size} 个；本窗口合并了 ${chunk.window.merged_hits} 处命中`}>
            已扩窗 ×{chunk.window.size}
          </span>
        )}
        {chunk.merged_into && <span className="badge badge-gray" title="内容已并入同文档的上一条扩窗结果，避免重复占上下文">已并入上一窗口</span>}
        {chunk.from_queries?.length > 1 && (
          <span className="badge badge-blue" title={`被 ${chunk.from_queries.length} 个改写版本同时召回（融合分 ${chunk.rrf}），说明这条内容对多种问法都相关`}>
            {chunk.from_queries.length} 路共召
          </span>
        )}
        <span className="muted" style={{ marginLeft: 'auto', fontSize: 11 }}>切片 {chunk.id?.slice(0, 8)}</span>
      </div>
      <div className="rl-scores">
        <ScoreBar label="综合" value={chunk.similarity} color="var(--primary)"
          title={compare ? 'rerank 后的综合分（重排模型打分为主）' : '综合分 = 关键词权重×词面分 + (1-权重)×向量分'} />
        <ScoreBar label="向量" value={chunk.vector_similarity} color="var(--success)" title="语义向量相似度（bge-m3）" />
        <ScoreBar label="词面" value={chunk.term_similarity} color="#b45309" title="关键词/词面匹配分" />
      </div>
      <div className={`rl-content${open ? ' open' : ''}`} onClick={() => long && setOpen((v) => !v)}
        role={long ? 'button' : undefined} tabIndex={long ? 0 : undefined}
        onKeyDown={(e) => { if (long && e.key === 'Enter') setOpen((v) => !v); }}>
        {/* 扩窗后内容是拼接的多切片，原 highlight 只对原切片有效，故改用纯文本 */}
        <Highlight html={chunk.window ? null : chunk.highlight} text={content} />
      </div>
      {chunk.window && chunk.content_original && (
        <div className="rl-window-note muted">
          原命中切片 {chunk.content_original.length} 字 → 扩窗后 {content.length} 字（带出同文档相邻内容，供推理题看全貌）
        </div>
      )}
      {long && (
        <button className="btn btn-ghost btn-sm rl-expand" onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : `展开全文（${content.length} 字）`}
        </button>
      )}
    </div>
  );
}

export default function RetrievalLabPage() {
  const {
    datasets, categoryDatasets, datasetsLoading, loadDatasets, conn, route, toast,
    labBatches, labBatch: batch, runLabBatch, stopLabBatch, abortLabBatch, resumeLabPause,
    openLabBatch, closeLabBatch, deleteLabBatch,
  } = useStore();
  const [question, setQuestion] = React.useState(route.query || '');
  const [dsIds, setDsIds] = React.useState(route.dsIds || []);
  // 默认拉全部命中（上限 60：rerank 候选数 64，page_size 超过会报错）
  const [pageSize, setPageSize] = React.useState(60);
  const [threshold, setThreshold] = React.useState(0.1);
  const [kwWeight, setKwWeight] = React.useState(0.7); // keywords_similarity_weight（词面权重）
  const [useRerank, setUseRerank] = React.useState(true);
  // 检索增强（P1-4/P1-5）设置已统一收到跑分任务卡片的「设置」里；
  // 本页单条查询固定走原生基线链路，批量测召回的增强由 store 按批参数执行。
  const [running, setRunning] = React.useState(false);
  const [rerankRunning, setRerankRunning] = React.useState(false);
  const [result, setResult] = React.useState(null); // {chunks,total,doc_aggs,ms,params,question}
  const [compare, setCompare] = React.useState(null); // {map: id->{before,moved}, base: 原始结果, ms}
  const [error, setError] = React.useState('');
  const [hist, setHist] = React.useState(loadHist);
  const seqRef = React.useRef(0);

  // ---- 批量模式：状态与执行器都在 store（切页/刷新都不丢），本页只订阅展示 ----
  const savedBatches = labBatches;
  const batchRef = React.useRef(batch);
  batchRef.current = batch;
  // 进入页面（或切回本页）时，把当前批的结果视图恢复出来
  const shownBidRef = React.useRef(null);
  React.useEffect(() => {
    if (!batch) { shownBidRef.current = null; return; }
    if (shownBidRef.current === batch.bid) return;
    shownBidRef.current = batch.bid;
    if (batch.dsIds?.length) setDsIds(batch.dsIds);
    const idx = batch.active ?? 0;
    const it = batch.items[idx]?.result ? batch.items[idx] : batch.items.find((x) => x.result);
    if (it) { setResult(it.result); setQuestion(it.question); setCompare(null); }
  }, [batch]);
  // 批量在跑时，右侧结果视图跟着当前题走（哪怕用户切走再切回来）
  const activeKey = batch?.running ? `${batch.bid}:${batch.active}` : null;
  React.useEffect(() => {
    if (!activeKey) return;
    const b = batchRef.current;
    const it = b?.items[b.active];
    if (it?.result) { setResult(it.result); setQuestion(it.question); setCompare(null); }
  }, [activeKey]); // eslint-disable-line

  React.useEffect(() => { if (!datasets.length) loadDatasets(); }, []); // eslint-disable-line

  const toggleDs = (id) => setDsIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const buildBody = (rerank) => ({
    question: question.trim(),
    dataset_ids: dsIds,
    page: 1,
    page_size: pageSize,
    similarity_threshold: threshold,
    // RAGFlow: vector_similarity_weight 是向量权重；页面展示的是词面权重，二者互补
    vector_similarity_weight: Number((1 - kwWeight).toFixed(2)),
    top_k: 1024,
    highlight: true,
    ...(rerank ? { rerank_id: RERANK_ID } : {}),
  });

  const pushHist = (entry) => {
    setHist((prev) => {
      const next = [entry, ...prev.filter((h) => !(h.question === entry.question && h.dsIds.join() === entry.dsIds.join()))].slice(0, 30);
      saveHist(next);
      return next;
    });
  };

  // ---- 批量交互：全部转调 store 的全局执行器 ----
  const runBatch = () => {
    if (!batch) return;
    runLabBatch(batch.bid, { pageSize, threshold, kwWeight, useRerank, dsIds: dsIds.length ? dsIds : batch.dsIds });
  };
  const stopBatch = () => stopLabBatch();
  // 关闭只是收起面板，正在跑的批继续跑（顶栏有进度徽标）
  const closeBatch = () => { closeLabBatch(); setResult(null); setCompare(null); };
  const deleteBatch = (bid) => deleteLabBatch(bid);
  const openBatch = (saved) => {
    openLabBatch(saved.bid);
    setDsIds(saved.dsIds || []);
    const first = saved.items.find((it) => it.result);
    if (first) { setResult(first.result); setQuestion(first.question); setCompare(null); }
    shownBidRef.current = saved.bid;
  };
  // 点批量列表某条：已完成的直接展示其结果（active 只影响高亮，用本地态避免污染全局执行游标）
  const [pickedIdx, setPickedIdx] = React.useState(null);
  const showBatchItem = (i) => {
    const it = batchRef.current?.items[i];
    if (!it) return;
    setPickedIdx(i);
    setQuestion(it.question);
    if (it.result) { setResult(it.result); setCompare(null); }
  };
  React.useEffect(() => { setPickedIdx(null); }, [batch?.bid]);

  const run = async () => {
    if (!question.trim()) { toast('先输入要测试的问题', 'error'); return; }
    if (!dsIds.length) { toast('至少选择一个知识库', 'error'); return; }
    const seq = ++seqRef.current;
    setRunning(true); setError(''); setCompare(null);
    const t0 = performance.now();
    try {
      // 单条查询固定走原生接口（与基线链路完全一致）
      const data = await api.retrieval(buildBody(useRerank));
      if (seq !== seqRef.current) return; // 已发起新查询，丢弃旧结果
      const ms = performance.now() - t0;
      const r = {
        chunks: data.chunks || [], total: data.total ?? (data.chunks || []).length,
        docAggs: data.doc_aggs || [], ms, question: question.trim(),
        reranked: useRerank, params: { pageSize, threshold, kwWeight },
      };
      setResult(r);
      pushHist({ question: r.question, dsIds: [...dsIds], useRerank, at: Date.now(), hits: r.chunks.length });
    } catch (e) {
      if (seq === seqRef.current) setError(e.message);
    } finally {
      if (seq === seqRef.current) setRunning(false);
    }
  };

  // rerank 前后对比：保证两侧都有结果，且「重排前」参照池放大到 max(30, 展示数×3)。
  // 原因：rerank 从 top_k 大候选池重排，top10 可能与原始 top10 完全不同（实测交集可为 0），
  // 参照池太小会把「原第18名被提到第1」误标成「捞回」。当前视图是原始结果时，
  // 先把当前这发原始检索重跑成放大池，再补一发重排。
  const runCompare = async () => {
    if (!result) return;
    setRerankRunning(true); setError('');
    const t0 = performance.now();
    const n = result.params.pageSize;
    const poolSize = Math.min(60, Math.max(30, n * 3)); // 上限 60：rerank 候选数限制
    try {
      let rawChunks, rrChunks, rawTotal, rrTotal;
      if (result.reranked) {
        // 已有重排结果 → 只补原始放大池
        rrChunks = result.chunks; rrTotal = result.total;
        const d = await api.retrieval({ ...buildBody(false), question: result.question, page_size: poolSize });
        rawChunks = d.chunks || []; rawTotal = d.total ?? rawChunks.length;
      } else {
        // 已有原始结果（池只有 n 条）→ 重跑原始放大池 + 补重排
        const dRaw = await api.retrieval({ ...buildBody(false), question: result.question, page_size: poolSize });
        rawChunks = dRaw.chunks || []; rawTotal = dRaw.total ?? rawChunks.length;
        const dRr = await api.retrieval({ ...buildBody(true), question: result.question, page_size: n });
        rrChunks = dRr.chunks || []; rrTotal = dRr.total ?? rrChunks.length;
      }
      const ms = performance.now() - t0;
      const beforeRank = new Map(rawChunks.map((c, i) => [c.id, i + 1]));
      const map = new Map();
      rrChunks.forEach((c, i) => {
        const b = beforeRank.get(c.id);
        map.set(c.id, { before: b || null, moved: b ? b - (i + 1) : 0 });
      });
      if (result.reranked) {
        // 主视图=重排后，other=原始（截到 n 条展示）
        setCompare({ map, ms, poolSize: rawChunks.length, otherChunks: rawChunks.slice(0, n), otherTotal: rawTotal, otherReranked: false });
      } else {
        // 主视图=原始：把主结果换成放大池（前 n 条不变），other=重排后
        setResult((r) => ({ ...r, chunks: rawChunks.slice(0, n), total: rawTotal }));
        setCompare({ map, ms, poolSize: rawChunks.length, otherChunks: rrChunks, otherTotal: rrTotal, otherReranked: true });
      }
    } catch (e) {
      setError(`对比请求失败：${e.message}`);
    } finally {
      setRerankRunning(false);
    }
  };

  const [view, setView] = React.useState('current'); // current | other（对比后可切换视图）
  React.useEffect(() => { setView('current'); }, [result]);

  const shownResult = view === 'other' && compare
    ? { ...result, chunks: compare.otherChunks, total: compare.otherTotal, reranked: compare.otherReranked }
    : result;
  // 对比徽标只在「重排后」视图有意义
  const cmpMap = compare && shownResult?.reranked ? compare.map : null;

  const dsName = (id) => displayName(datasets.find((d) => d.id === id)?.name || id);

  return (
    <main className="page rl-page">
      <div className="page-head">
        <div>
          <h1>检索调试台</h1>
          <p className="muted">只看检索层召回，不经过大模型生成 —— 答错时先来这里分清「没召回」还是「召回了没答好」</p>
        </div>
      </div>

      {conn.status !== 'ok' && (
        <Banner type="amber" icon="warn">后端未连接，无法执行检索。请到模型设置页检查连接。</Banner>
      )}

      {batch && (() => {
        const doneN = batch.items.filter((it) => it.status === 'done').length;
        const errN = batch.items.filter((it) => it.status === 'error').length;
        const pendingN = batch.items.length - doneN - errN;
        // 目标文档命中：召回切片的 document_keyword 与 targetDoc 宽松包含匹配
        const hitOf = (it) => {
          if (!it.result || !it.targetDoc) return null;
          const t = it.targetDoc.replace(/\.[a-z0-9]+$/i, '');
          return it.result.chunks.some((c) => (c.document_keyword || '').includes(t) || t.includes((c.document_keyword || '').replace(/\.[a-z0-9]+$/i, '')));
        };
        // 分题型统计：每类的 目标命中 / 未中 / 零召回（只统计已完成的）
        const typeStats = Object.keys(QTYPES).map((k) => {
          const its = batch.items.filter((it) => qtypeOf({ type: it.qtype }) === k);
          if (!its.length) return null;
          const done = its.filter((it) => it.status === 'done');
          const hitN = done.filter((it) => hitOf(it) === true).length;
          const zeroN = done.filter((it) => it.result?.chunks.length === 0).length;
          const missN = done.length - hitN - zeroN;
          return { k, n: its.length, doneN: done.length, hitN, missN, zeroN };
        }).filter(Boolean);
        const errItems = batch.items.filter((it) => it.status === 'error');
        return (
          <div className="card card-pad rl-batch">
            <div className="rl-batch-head">
              <b style={{ fontSize: 13.5 }}><Icon name="layers" size={14} /> 批量测召回 · {batch.name}</b>
            {batch.enh && (batch.enh.rewrite || batch.enh.window > 0) && (
              <span className="badge badge-blue" title="本批走了代理增强检索层（查询改写/上下文扩窗）">
                增强：{[batch.enh.rewrite ? '查询改写' : null, batch.enh.window > 0 ? `扩窗±${batch.enh.window}` : null].filter(Boolean).join(' + ')}
              </span>
            )}
              <span className="muted" style={{ fontSize: 12 }}>
                {doneN}/{batch.items.length} 完成{errN ? ` · ${errN} 失败` : ''}
                {batch.running
                  ? (batch.pausing ? ' · 暂停中：当前题测完后停下' : ' · 逐条执行中（切页/收起面板都不中断）')
                  : batch.stopped && pendingN > 0 ? ' · 已暂停（结果已保存）' : pendingN === 0 ? ' · 全部完成（已保存）' : ''}
              </span>
              <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                {batch.running
                  ? (batch.pausing
                    ? <>
                      <button className="btn btn-sm" disabled title="正在等当前题测完"><Icon name="refresh" size={12} className="spin" />暂停中…</button>
                      <button className="btn btn-sm" onClick={resumeLabPause}>取消暂停</button>
                      <button className="btn btn-sm btn-danger-solid" onClick={abortLabBatch} title="不等当前题，立刻停下（本题结果丢弃，下次重测）">立即中止</button>
                    </>
                    : <button className="btn btn-sm btn-danger-solid" onClick={stopBatch} title="当前题测完并保存后再暂停，不浪费已跑的检索"><Icon name="stop" size={12} />暂停</button>)
                  : pendingN > 0 && <button className="btn btn-sm btn-primary" onClick={runBatch}><Icon name="play" size={12} />{doneN + errN > 0 ? '继续剩余' : '开始测试'}（{pendingN}）</button>}
                <button className="btn btn-sm" onClick={closeBatch} title="只收起面板：正在跑的批继续在后台跑，记录保存在下方历史里"><Icon name="close" size={12} />收起面板</button>
              </span>
            </div>
            {typeStats.length > 1 && (
              <div className="rl-batch-types">
                {typeStats.map((s) => {
                  const m = QTYPES[s.k];
                  return (
                    <div key={s.k} className="rl-batch-type" title={`${m.label}：已完成 ${s.doneN}/${s.n} 题`}>
                      <span className={`badge ${m.badge}`}>{m.short}</span>
                      <span className="rl-batch-type-nums">
                        <b style={{ color: 'var(--success)' }}>{s.hitN}</b> 命中 ·
                        <b style={{ color: s.missN ? '#b45309' : 'var(--text-3)' }}> {s.missN}</b> 未中 ·
                        <b style={{ color: s.zeroN ? 'var(--error)' : 'var(--text-3)' }}> {s.zeroN}</b> 零召回
                        <span className="muted">（{s.doneN}/{s.n}）</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="rl-batch-list">
              {batch.items.map((it, i) => {
                const hit = hitOf(it);
                const m = QTYPES[qtypeOf({ type: it.qtype })];
                return (
                  <button key={it.id || i} className={`rl-batch-item${(pickedIdx ?? batch.active) === i ? ' active' : ''}`} onClick={() => showBatchItem(i)}>
                    <span className="rl-batch-status">
                      {it.status === 'running' ? <Icon name="refresh" size={13} className="spin" />
                        : it.status === 'done' ? <Icon name="check" size={13} style={{ color: 'var(--success)' }} />
                          : it.status === 'error' ? <Icon name="warn" size={13} style={{ color: 'var(--error)' }} />
                            : <Icon name="clock" size={13} style={{ color: 'var(--text-3)' }} />}
                    </span>
                    <span className="ev-q-id">{it.id}</span>
                    <span className={`badge ${m.badge}`} title={m.desc}>{m.short}</span>
                    <span className="rl-batch-q" title={it.question}>{it.question}</span>
                    {it.status === 'done' && (
                      <span className={`badge ${it.result.chunks.length === 0 ? 'badge-red' : hit === false ? 'badge-amber' : 'badge-green'}`}>
                        {it.result.chunks.length === 0 ? '零召回' : hit === false ? `召回${it.result.chunks.length}条·目标未中` : `召回${it.result.chunks.length}条${hit ? '·目标命中' : ''}`}
                      </span>
                    )}
                    {it.status === 'error' && <span className="badge badge-red" title={it.error}>失败</span>}
                  </button>
                );
              })}
            </div>
            {errItems.length > 0 && (
              <div className="rl-batch-errors">
                <b>失败原因</b>（请求出错，不是零召回；点「继续剩余」会重跑失败题）：
                {errItems.map((it) => (
                  <div key={it.id} className="rl-batch-error-line"><span className="ev-q-id">{it.id}</span> {it.error || '未知错误'}</div>
                ))}
              </div>
            )}
            <p className="muted" style={{ fontSize: 11.5, margin: '8px 0 0' }}>
              点任意一条查看它的召回切片。「零召回」= 检索层的锅（也可能是解析层丢内容，先回评测页跑「解析体检」排除）；「目标未中」= 召回了别的文档；「目标命中」但评测答错 = 生成层的锅。本批在后台执行，切到其他页面照样跑（顶栏有进度），结果自动保存、刷新不丢。
            </p>
          </div>
        );
      })()}

      {!batch && savedBatches.length > 0 && (
        <div className="card card-pad rl-batch">
          <div className="rl-batch-head">
            <b style={{ fontSize: 13.5 }}><Icon name="layers" size={14} /> 批量测召回历史（{savedBatches.length}）</b>
            <span className="muted" style={{ fontSize: 12 }}>点开任意一批查看结果或继续跑剩余题</span>
          </div>
          <div className="rl-batch-list">
            {savedBatches.map((b) => {
              const done = b.items.filter((it) => it.status === 'done').length;
              return (
                <div key={b.bid} className="rl-batch-item" style={{ cursor: 'pointer' }} onClick={() => openBatch(b)} role="button" tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter') openBatch(b); }}>
                  <Icon name="clock" size={13} style={{ color: 'var(--text-3)', flexShrink: 0 }} />
                  <span className="rl-batch-q">{b.name}</span>
                  {b.enh && (b.enh.rewrite || b.enh.window > 0) && (
                    <span className="badge badge-blue" style={{ flexShrink: 0 }}>
                      增强：{[b.enh.rewrite ? '查询改写' : null, b.enh.window > 0 ? `扩窗±${b.enh.window}` : null].filter(Boolean).join(' + ')}
                    </span>
                  )}
                  <span className="muted" style={{ fontSize: 11.5 }}>{b.items.length} 题 · {done} 完成 · {fmtTs(b.createdAt)}</span>
                  <button className="btn btn-ghost btn-icon btn-sm" title="删除该批量记录"
                    onClick={(e) => { e.stopPropagation(); deleteBatch(b.bid); }}>
                    <Icon name="trash" size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="card card-pad rl-panel">
        <div className="rl-query-row">
          <input
            className="input rl-query"
            placeholder="输入要测试的问题，如：员工年假有多少天？"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !running) run(); }}
          />
          <button className="btn btn-primary" disabled={running || !!batch?.running || conn.status !== 'ok'} onClick={run}>
            {running ? <><Icon name="refresh" size={14} className="spin" />检索中…</> : <><Icon name="search" size={14} />测试召回</>}
          </button>
        </div>

        <div className="rl-ds-row">
          <span className="rl-label">知识库</span>
          {datasetsLoading && <span className="muted" style={{ fontSize: 12 }}>加载中…</span>}
          <div className="rl-ds-chips">
            {/* 与知识库页同一口径（隐藏历史实验库），所有选库处同步 */}
            {categoryDatasets.map((d) => {
              const on = dsIds.includes(d.id);
              const info = catInfo(d.name);
              return (
                <button key={d.id} className={`rl-chip${on ? ' on' : ''}`} onClick={() => toggleDs(d.id)}
                  title={`${d.document_count ?? '?'} 文档 · ${d.chunk_count ?? '?'} 切片`}>
                  <span>{info.icon}</span>{displayName(d.name)}
                  {on && <Icon name="check" size={12} />}
                </button>
              );
            })}
          </div>
        </div>

        <div className="rl-params">
          <label className="rl-param">
            <span>返回切片数</span>
            <select className="input" style={{ width: 120 }} value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
              <option value={60}>全部（≤60）</option>
              {[5, 10, 20, 30].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label className="rl-param">
            <span>相似度阈值 {threshold.toFixed(2)}</span>
            <input type="range" min="0" max="0.9" step="0.05" value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))} />
          </label>
          <label className="rl-param">
            <span>词面权重 {kwWeight.toFixed(2)}（向量 {(1 - kwWeight).toFixed(2)}）</span>
            <input type="range" min="0" max="1" step="0.05" value={kwWeight}
              onChange={(e) => setKwWeight(Number(e.target.value))} />
          </label>
          <label className="rl-param rl-param-toggle">
            <span>Rerank 重排 <span className="muted" style={{ fontSize: 11 }}>bge-reranker-v2-m3</span></span>
            <Toggle on={useRerank} onChange={setUseRerank} label="启用 rerank 重排" />
          </label>
        </div>

      </div>

      {error && <Banner type="amber" icon="warn">{error}</Banner>}

      {result && (
        <div className="card card-pad rl-result-head">
          <div className="rl-result-meta">
            <b>「{shownResult.question}」</b>
            <span className="muted">命中 {shownResult.total} 条 · 展示 {shownResult.chunks.length} 条 · 耗时 {(shownResult.ms / 1000).toFixed(1)}s</span>
            <span className={`badge ${shownResult.reranked ? 'badge-blue' : 'badge-gray'}`}>
              {shownResult.reranked ? '已 rerank 重排' : '原始召回（未重排）'}
            </span>
            {compare && (
              <span className="rl-view-switch">
                <button className={`btn btn-sm ${view === 'current' ? 'btn-primary' : ''}`} onClick={() => setView('current')}>
                  {result.reranked ? '重排后' : '原始'}
                </button>
                <button className={`btn btn-sm ${view === 'other' ? 'btn-primary' : ''}`} onClick={() => setView('other')}>
                  {compare.otherReranked ? '重排后' : '原始'}
                </button>
              </span>
            )}
            <button className="btn btn-sm" style={{ marginLeft: 'auto' }} disabled={rerankRunning || !!compare}
              onClick={runCompare}
              title={result.reranked ? '再跑一次不带 rerank 的检索，对比位次变化' : '再跑一次带 rerank 的检索，对比位次变化'}>
              {rerankRunning
                ? <><Icon name="refresh" size={13} className="spin" />对比检索中…</>
                : compare
                  ? <><Icon name="check" size={13} />已对比（{(compare.ms / 1000).toFixed(1)}s）</>
                  : <><Icon name="layers" size={13} />{result.reranked ? '对比重排前' : '对比重排后'}</>}
            </button>
          </div>
          {result.enh && (
            <div className="rl-enh-info">
              {result.enh.queries?.length > 1 && (
                <div className="rl-enh-row">
                  <span className="rl-label">改写版本</span>
                  <div className="rl-enh-queries">
                    {result.enh.queries.map((q, i) => (
                      <span key={i} className={`rl-qchip${i === 0 ? ' orig' : ''}`} title={i === 0 ? '原问题（始终保留，保证不比基线差）' : `改写第 ${i} 版`}>
                        {i === 0 ? '原问' : `改写${i}`}：{q}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              <div className="rl-enh-row">
                <span className="rl-label">增强效果</span>
                <span className="muted" style={{ fontSize: 12 }}>
                  {result.enh.fusion?.enabled
                    ? `${result.enh.fusion.paths} 路检索 → 融合 ${result.enh.fusion.candidates} 个候选（RRF 排名融合）`
                    : '单路检索（未开改写）'}
                  {result.enh.expand?.window > 0 && ` · 扩窗 ${result.enh.expand.expanded || 0} 处，合并 ${result.enh.expand.merged || 0} 处，多带 ${result.enh.expand.chars_added || 0} 字`}
                  {result.enh.stages && Object.keys(result.enh.stages).length > 0 && (
                    <> · 分步耗时 {Object.entries(result.enh.stages).map(([k, v]) => `${k.replace('_ms', '')} ${(v / 1000).toFixed(1)}s`).join(' / ')}</>
                  )}
                </span>
              </div>
              {result.enh.errors?.length > 0 && (
                <div className="rl-enh-row">
                  <span className="rl-label">降级提示</span>
                  <span style={{ fontSize: 12, color: '#b45309' }}>{result.enh.errors.join('；')}（已回退，不影响出结果）</span>
                </div>
              )}
            </div>
          )}
          {shownResult.docAggs?.length > 0 && (
            <div className="rl-aggs">
              <span className="rl-label">来源分布</span>
              {shownResult.docAggs.slice(0, 8).map((a) => (
                <span key={a.doc_id} className="rl-agg" title={a.doc_name}>
                  {a.doc_name} <b>×{a.count}</b>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {running && !result && (
        <div className="card card-pad" style={{ textAlign: 'center', padding: 40 }}>
          <Icon name="refresh" size={26} className="spin" />
          <p className="muted" style={{ marginTop: 10 }}>正在检索{useRerank ? '（含 rerank 重排，约 15~20 秒）' : ''}…</p>
        </div>
      )}

      {result && shownResult.chunks.length === 0 && (
        <div className="card card-pad">
          <Empty icon="search" title="没有召回任何切片"
            desc="这就是「没召回」：要么库里确实没有相关内容，要么阈值过高 / 措辞对不上。可试：调低阈值、降低词面权重（更偏语义）、换说法再测。" />
          {/* P1-6：零召回还有第三种可能——解析时就把原文读丢了，库里根本没有 */}
          <Banner type="amber" icon="warn">
            别急着归罪检索层：如果这段内容<b>本该在库里</b>，可能是解析时就读丢了（扫描件/表格/公式没进切片）。
            去<b>质量评测 → 任务详情 → 「解析体检」</b>先跑一遍证据完整率，排除「库里根本没有」再回来调检索参数。
          </Banner>
        </div>
      )}

      {result && shownResult.chunks.length > 0 && (
        <div className="rl-chunks">
          {shownResult.chunks.map((c, i) => (
            <ChunkCard key={c.id} chunk={c} rank={i + 1} compare={cmpMap} poolSize={compare?.poolSize} />
          ))}
        </div>
      )}

      {!result && !running && hist.length > 0 && (
        <div className="card card-pad rl-hist">
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
            <b style={{ fontSize: 13 }}>最近测试</b>
            <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }}
              onClick={() => { setHist([]); saveHist([]); }}>清空</button>
          </div>
          {hist.slice(0, 10).map((h, i) => (
            <button key={i} className="rl-hist-item" onClick={() => {
              setQuestion(h.question);
              setDsIds(h.dsIds.filter((id) => datasets.some((d) => d.id === id)));
              setUseRerank(h.useRerank);
            }}>
              <Icon name="clock" size={13} />
              <span className="rl-hist-q">{h.question}</span>
              <span className="muted" style={{ fontSize: 11 }}>{h.dsIds.map(dsName).join('、')} · {h.hits} 条 · {fmtTs(h.at)}</span>
            </button>
          ))}
        </div>
      )}

      {!result && !running && hist.length === 0 && (
        <div className="card card-pad">
          <Empty icon="search" title="输入问题，看检索层到底召回了什么"
            desc="每条命中切片带三个分数：综合分（排序依据）、向量分（语义相似）、词面分（关键词匹配）。开 rerank 后还能一键对比重排前后的位次变化。评测页的错题也可以一键跳到这里查召回。" />
        </div>
      )}
    </main>
  );
}
