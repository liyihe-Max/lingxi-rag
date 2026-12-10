import React from 'react';
import Icon from '../icons.jsx';
import { useStore } from '../store.jsx';
import { BENCHMARK_RUNS, displayName, catInfo, fmtTs, suggestParser, parserLabel, PARSERS, buildParserConfig, chunkerConfig, docStatus } from '../lib.js';
import { Modal, Banner, Confirm, Loading, Toggle, Field, useClickOutside } from '../ui.jsx';
import * as api from '../api.js';
import {
  BUILTIN_CATS, loadCustomTestsets, saveCustomTestset,
  deleteCustomTestset, normalizeTestset, resolveTestset, QTYPES, qtypeOf, qtypeStats, tsName, backfillTsNames,
} from '../testsets.js';

// 时间戳功能上线前保存的旧自动出卷：进评测页时把 HH:MM 补回卷名（幂等，见 testsets.js）
backfillTsNames();
// 解析质量四指标（照 OmniDocBench 口径拆分：字覆盖 / 编辑距离 / 阅读顺序 / 表格结构）
import { normText, parseMetrics, classify as classifyParse, looksLikeTable, TH as PM_TH } from '../parseMetrics.js';
// P1-7 问答反馈闭环：真实错题列表 + 一键转考卷
import { loadFeedback, removeFeedback, markConverted, feedbackStats, fbReasonLabel } from '../feedback.js';

const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);

// 跑分任务的检索增强模式标注（P1-4 查询改写 / P1-5 上下文扩窗），用于同卷 A/B 对比
const enhLabel = (t) => {
  const parts = [];
  if (t.enhRewrite) parts.push('查询改写');
  if (t.enhWindow > 0) parts.push(`扩窗±${t.enhWindow}`);
  return parts.length ? `增强：${parts.join(' + ')}` : '';
};

// 考卷显示名：开了增强就在卷名后带标注（下拉/历史/详情统一用这个）
const paperName = (t) => {
  const base = t.testsetName || '内置封存卷';
  const lab = enhLabel(t);
  return lab ? `${base}（${lab}）` : base;
};

// ---------- 考卷预览弹窗：逐题查看 + 分题型构成 + 导出 JSON + 删除 ----------
function TestsetPreviewModal({ name, items, onClose, testsetId, onDeleted }) {
  const { toast } = useStore();
  const [filter, setFilter] = React.useState('all'); // all | fact | paraphrase | reasoning
  const [confirmDel, setConfirmDel] = React.useState(false);
  const stats = qtypeStats(items);
  const shown = filter === 'all' ? items : items.filter((it) => qtypeOf(it) === filter);

  const download = () => {
    const blob = new Blob([JSON.stringify(items, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `考卷_${name}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const doDelete = () => {
    deleteCustomTestset(testsetId);
    toast('考卷已删除');
    onDeleted?.(testsetId);
    onClose();
  };

  return (
    <Modal
      title={`考卷预览 · ${name}`}
      onClose={onClose}
      footer={
        <>
          {testsetId && (
            <button className="btn btn-danger-solid" onClick={() => setConfirmDel(true)} title="永久删除这份考卷">
              <Icon name="trash" size={13} />删除考卷
            </button>
          )}
          <button className="btn" onClick={download}><Icon name="download" size={13} />导出考卷 JSON</button>
          <button className="btn btn-primary" onClick={onClose}>关闭</button>
        </>
      }
    >
      {confirmDel && (
        <Confirm
          title="删除考卷"
          message={`确定删除「${name}」吗？${items.length} 道题将被永久移除，此操作不可恢复。已跑过的成绩记录不受影响。`}
          onConfirm={doDelete}
          onClose={() => setConfirmDel(false)}
        />
      )}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <button className={`btn btn-sm ${filter === 'all' ? 'btn-primary' : ''}`} onClick={() => setFilter('all')}>
          全部（{items.length}）
        </button>
        {Object.entries(QTYPES).map(([k, m]) => stats[k] > 0 && (
          <button key={k} className={`btn btn-sm ${filter === k ? 'btn-primary' : ''}`} onClick={() => setFilter(k)} title={m.desc}>
            {m.label}（{stats[k]}）
          </button>
        ))}
      </div>
      {(() => {
        // 文档覆盖统计：考卷代表性一眼可见（每份来源文档出了几题）
        const byDoc = {};
        items.forEach((it) => { const d = it.target_doc || '（未标注）'; byDoc[d] = (byDoc[d] || 0) + 1; });
        const docs = Object.entries(byDoc).sort((a, b) => b[1] - a[1]);
        if (docs.length <= 1) return null;
        return (
          <div style={{ fontSize: 12, color: 'var(--text-2)', marginBottom: 10, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <b style={{ color: 'var(--text-1)' }}>覆盖 {docs.length} 份文档：</b>
            {docs.map(([d, n]) => (
              <span key={d} className="badge badge-blue" title={`${d}：${n} 题`} style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {d} ×{n}
              </span>
            ))}
          </div>
        );
      })()}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '55vh', overflowY: 'auto', paddingRight: 4 }}>
        {shown.map((it, i) => {
          const qt = qtypeOf(it);
          const m = QTYPES[qt];
          return (
            <div key={it.id || i} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '10px 14px', background: 'var(--bg)' }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                <span className="ev-q-id">{it.id || `Q-${i + 1}`}</span>
                <span className={`badge ${m.badge}`} title={m.desc}>{m.label}</span>
                {it.review?.status === 'pass' && (
                  <span className="badge badge-green" title="双盲复核通过：另一家族模型遮住标准答案、只凭题目+原文重答，与标准答案实质一致">双盲✓</span>
                )}
                {it.review?.status === 'error' && (
                  <span className="badge badge-amber" title={`未能完成双盲复核（${it.review.reason || '百炼调用失败'}），建议人工抽查这道题`}>未复核</span>
                )}
                {it.evidence_verified === false && (
                  <span className="badge badge-amber" title={`evidence 未能逐字命中出题素材（命中率 ${Math.round((it.evidence_hit_ratio || 0) * 100)}%），建议人工核对`}>依据待核</span>
                )}
                {it.badcase && (
                  <span className="badge badge-red" title={`真实使用踩过的题（${fbReasonLabel(it.badcase.reason)}）${it.badcase.note ? `；补充：${it.badcase.note}` : ''}`}>真实错题</span>
                )}
                {it.target_doc && <span className="muted" style={{ fontSize: 11.5, marginLeft: 'auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '50%' }}>{it.target_doc}</span>}
              </div>
              <div style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.6 }}>{it.question}</div>
              {qt === 'paraphrase' && it.original_question && (
                <div style={{ fontSize: 12, color: 'var(--text-3)', lineHeight: 1.7, marginTop: 4, borderLeft: '3px solid var(--border)', paddingLeft: 8 }}>
                  改写前：{it.original_question}
                  <span className="muted" style={{ marginLeft: 8, fontSize: 11 }}>（上方问题为改写后问法）</span>
                </div>
              )}
              <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.7, marginTop: 4 }}>
                <b>标准答案：</b>{it.expected_answer}
              </div>
              {it.evidence && (
                <div style={{ fontSize: 12, color: 'var(--text-3)', lineHeight: 1.7, marginTop: 4, borderLeft: '3px solid var(--border)', paddingLeft: 8 }}>
                  原文依据：{it.evidence}
                </div>
              )}
              {it.badcase?.badAnswer && (
                <div style={{ fontSize: 12, color: '#991b1b', lineHeight: 1.7, marginTop: 4, borderLeft: '3px solid #fecaca', paddingLeft: 8 }}>
                  当时被踩的回答：{it.badcase.badAnswer}
                </div>
              )}
            </div>
          );
        })}
        {!shown.length && <p className="muted" style={{ fontSize: 13 }}>该题型下没有题目。</p>}
      </div>
    </Modal>
  );
}

// ---------- 新建任务弹窗 ----------
// 知识库列表来自后端真实数据（与知识库页同源），不再硬编码库名。
// 考卷三种来源：内置封存卷 / 上传 JSON / 由测试文档自动出题。
function NewTaskModal({ onClose }) {
  const { conn, enqueueEval, evalTasks, categoryDatasets, datasetsLoading, loadDatasets, toast, genJob } = useStore();
  const [picked, setPicked] = React.useState([]);      // 选中的库 id
  const [customs, setCustoms] = React.useState(() => loadCustomTestsets());
  const [choice, setChoice] = React.useState({});      // { [dsId]: 'builtin' | testsetId }
  const [busy, setBusy] = React.useState('');          // 上传考卷中的库 id
  const [err, setErr] = React.useState('');
  const [preview, setPreview] = React.useState(null);  // { name, items } 考卷预览
  const [enhRewrite, setEnhRewrite] = React.useState(false); // P1-4 查询改写（默认关＝基线）
  const [enhWindow, setEnhWindow] = React.useState(0);       // P1-5 上下文扩窗（0=关）
  const [useCache, setUseCache] = React.useState(false);     // 2026-12-09 用户要求：跑分默认不吃缓存（考试要真跑）
  const fileRef = React.useRef(null);
  const uploadTarget = React.useRef(null);
  // 跑分前防线（2026-12-02 报障根因一）：选中的库若有未解析文档，考题必然零召回全错。
  // 实测曾有 11 篇 0 切片文档静默混在库里，跑完才发现分数被拖垮——这里在入队前先拦一道。
  const [unparsed, setUnparsed] = React.useState({}); // { [dsId]: {n, names} }

  React.useEffect(() => {
    let alive = true;
    (async () => {
      for (const id of picked) {
        if (unparsed[id]) continue;
        try {
          const names = [];
          for (let p = 1; p <= 10; p++) {
            const data = await api.listDocuments(id, p, 100, '');
            const docs = Array.isArray(data?.docs) ? data.docs : [];
            for (const d of docs) {
              const st = docStatus(d);
              // 空内容（解析完成但0切片=源文件无文本，2026-12-10）不算未解析：
              // 重解析永远0切片，拦跑分无意义；与知识库页 scanUnparsed 同口径。
              if (st === 'pending') names.push(d.name);
            }
            if (docs.length < 100 || p * 100 >= (Number(data?.total) || 0)) break;
          }
          if (alive) setUnparsed((prev) => ({ ...prev, [id]: { n: names.length, names } }));
        } catch { if (alive) setUnparsed((prev) => ({ ...prev, [id]: { n: 0, names: [] } })); }
      }
    })();
    return () => { alive = false; };
  }, [picked]); // eslint-disable-line

  React.useEffect(() => { if (conn.status === 'ok') loadDatasets(); }, [conn.status]); // eslint-disable-line

  const queuedCount = evalTasks.filter((t) => t.status === 'queued' || t.status === 'running').length;
  // 与知识库页同一口径（隐藏 test-*/bank-* 历史实验库），保证所有选库处同步
  const list = Array.isArray(categoryDatasets) ? categoryDatasets : [];

  // 某库可用的考卷：内置卷（同名）+ 绑定该库的自定义卷 + 上传出卷（unbound，任何库可选）
  const optionsFor = (ds) => {
    const opts = [];
    if (BUILTIN_CATS.includes(ds.name)) opts.push({ key: 'builtin', label: '内置封存卷', n: 20 });
    customs.filter((c) => c.cat === ds.name || c.unbound).forEach((c) => {
      opts.push({ key: c.id, label: c.unbound ? `${c.name}（通用）` : c.name, n: c.items.length, source: c.source });
    });
    return opts;
  };

  const toggle = (ds) => {
    const opts = optionsFor(ds);
    setPicked((p) => {
      if (p.includes(ds.id)) return p.filter((x) => x !== ds.id);
      if (!opts.length) { toast(`「${ds.name}」还没有考卷，请先上传或自动出题`, 'error'); return p; }
      setChoice((c) => ({ ...c, [ds.id]: c[ds.id] || opts[0].key }));
      return [...p, ds.id];
    });
  };

  const totalQ = picked.reduce((sum, id) => {
    const ds = list.find((d) => d.id === id);
    if (!ds) return sum;
    const key = choice[id] || 'builtin';
    if (key === 'builtin') return sum + 20;
    return sum + (customs.find((c) => c.id === key)?.items.length || 0);
  }, 0);

  // ---- 上传 JSON 考卷 ----
  const onPickFile = (ds) => { uploadTarget.current = ds; fileRef.current?.click(); };
  const onFile = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    const ds = uploadTarget.current;
    if (!f || !ds) return;
    setErr(''); setBusy(ds.id);
    try {
      const text = await f.text();
      const parsed = JSON.parse(text);
      const r = normalizeTestset(Array.isArray(parsed) ? parsed : parsed.items, ds.name);
      if (!r.ok) throw new Error(r.error);
      const saved = saveCustomTestset({
        name: f.name.replace(/\.json$/i, ''), cat: ds.name, source: 'upload', items: r.items,
      });
      setCustoms(loadCustomTestsets());
      setChoice((c) => ({ ...c, [ds.id]: saved.id }));
      setPicked((p) => (p.includes(ds.id) ? p : [...p, ds.id]));
      toast(`考卷已导入：${r.items.length} 题${r.skipped?.length ? `（跳过 ${r.skipped.length} 条不合格）` : ''}`);
    } catch (ex) {
      setErr(`导入失败：${ex.message}`);
    } finally { setBusy(''); }
  };

  // 出题完成后：刷新考卷列表并自动选中新卷（弹窗还开着时）
  const prevGenRef = React.useRef(genJob);
  React.useEffect(() => {
    const prev = prevGenRef.current;
    prevGenRef.current = genJob;
    if (!(prev?.status === 'running' && !genJob)) return; // 只处理 running → 完成
    const fresh = loadCustomTestsets();
    setCustoms(fresh);
    const newest = fresh.find((c) => c.source === 'generated' && Date.now() - c.createdAt < 60000);
    if (newest) {
      const ds = list.find((d) => d.name === newest.cat);
      if (ds) {
        setChoice((c) => ({ ...c, [ds.id]: newest.id }));
        setPicked((p) => (p.includes(ds.id) ? p : [...p, ds.id]));
      }
      setPreview({ id: newest.id, name: newest.name, items: newest.items });
    }
  }, [genJob]); // eslint-disable-line

  const removeCustom = (id) => {
    deleteCustomTestset(id);
    setCustoms(loadCustomTestsets());
    setChoice((c) => {
      const n = { ...c };
      Object.keys(n).forEach((k) => { if (n[k] === id) delete n[k]; });
      return n;
    });
    toast('考卷已删除');
  };

  const start = () => {
    const specs = picked.map((id) => {
      const ds = list.find((d) => d.id === id);
      const key = choice[id] || 'builtin';
      const spec = { cat: ds.name, datasetId: ds.id, enhRewrite, enhWindow, useCache };
      if (key !== 'builtin') {
        const c = customs.find((x) => x.id === key);
        spec.testsetId = key;
        spec.testsetItems = c?.items;
        spec.testsetName = c?.name;
        spec.total = c?.items.length;
      }
      return spec;
    });
    enqueueEval(specs); onClose();
  };

  return (
    <Modal
      title="新建跑分任务"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={start} disabled={!picked.length || conn.status !== 'ok' || !!busy}>
            <Icon name="play" size={14} />加入队列（{picked.length} 个库 · {totalQ} 题）
          </button>
        </>
      }
    >
      <input ref={fileRef} type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={onFile} />

      {err && <div style={{ marginBottom: 10 }}><Banner type="amber" icon="warn">{err}</Banner></div>}

      {/* 跑分前拦一道：选中库有未解析文档时明示，避免拿「库里根本没有内容」的库跑分 */}
      {picked.some((id) => unparsed[id]?.n > 0) && (
        <div style={{ marginBottom: 10 }}>
          <Banner type="amber" icon="warn">
            <b>选中的库有文档尚未解析，跑分会失真</b>
            {picked.filter((id) => unparsed[id]?.n > 0).map((id) => {
              const ds = list.find((d) => d.id === id);
              const u = unparsed[id];
              return (
                <div key={id} style={{ fontSize: 12.5, marginTop: 4 }}>
                  「{ds?.name}」有 <b>{u.n}</b> 份未解析：{u.names.slice(0, 3).join('、')}{u.names.length > 3 ? ` 等 ${u.names.length} 份` : ''}
                  ——这些文档的内容不在检索范围内，相关考题会全部答错。请先到知识库页解析后再跑分。
                </div>
              );
            })}
          </Banner>
        </div>
      )}

      <div className="nt-scroll">
      <div className="field">
        <label>选择知识库（来自后端实时列表，可多选）</label>
        {conn.status !== 'ok' ? (
          <p className="muted" style={{ fontSize: 13 }}>后端未连接，无法加载知识库。</p>
        ) : datasetsLoading && !list.length ? (
          <Loading text="正在加载知识库…" />
        ) : !list.length ? (
          <p className="muted" style={{ fontSize: 13 }}>还没有知识库，请先在知识库页建库。</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {list.map((ds) => {
              const info = catInfo(ds.name);
              const opts = optionsFor(ds);
              const on = picked.includes(ds.id);
              const sel = choice[ds.id] || opts[0]?.key;
              const working = busy === ds.id;
              return (
                <div key={ds.id} style={{
                  border: `1px solid ${on ? 'var(--primary)' : 'var(--border)'}`,
                  background: on ? 'var(--primary-soft)' : 'var(--bg)',
                  borderRadius: 10, transition: 'all .15s',
                }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', cursor: 'pointer' }}>
                    <input type="checkbox" checked={on} onChange={() => toggle(ds)} style={{ accentColor: 'var(--primary)' }} />
                    <span style={{ fontSize: 17 }}>{info.icon}</span>
                    <span style={{ fontWeight: 600, fontSize: 13.5 }}>{ds.name}</span>
                    <span className={`badge ${opts.length ? 'badge-gray' : 'badge-amber'}`} style={{ marginLeft: 'auto' }}>
                      {opts.length ? `${opts.find((o) => o.key === sel)?.n ?? 0} 题` : '无考卷'}
                    </span>
                  </label>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 14px 10px', flexWrap: 'wrap' }}>
                    {opts.length > 0 && (
                      <select
                        value={sel}
                        onChange={(e) => setChoice((c) => ({ ...c, [ds.id]: e.target.value }))}
                        style={{ fontSize: 12.5, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', maxWidth: 240 }}
                      >
                        {opts.map((o) => (
                          <option key={o.key} value={o.key}>{o.label}（{o.n} 题）</option>
                        ))}
                      </select>
                    )}
                    <button className="btn btn-sm btn-ghost" onClick={() => onPickFile(ds)} disabled={working}>
                      <Icon name="upload" size={12} />上传考卷
                    </button>
                    {sel && sel !== 'builtin' && (
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={() => { const c = customs.find((x) => x.id === sel); if (c) setPreview({ id: c.id, name: c.name, items: c.items }); }}
                        disabled={working}
                        title="打开考卷逐题查看"
                      >
                        <Icon name="eye" size={12} />查看考卷
                      </button>
                    )}
                    {sel && sel !== 'builtin' && (
                      <button className="btn btn-sm btn-ghost" onClick={() => removeCustom(sel)} disabled={working}>
                        <Icon name="trash" size={12} />删除该卷
                      </button>
                    )}
                    {working && <span className="muted" style={{ fontSize: 12 }}><Icon name="refresh" size={12} className="spin" />处理中…</span>}
                  </div>

                </div>
              );
            })}
          </div>
        )}
      </div>
      </div>
      <div className="nt-fixed">
      <div className="rl-enh" style={{ marginTop: 12 }}>
        <span className="rl-label">检索增强（A/B 对比用）</span>
        <label className="rl-param rl-param-toggle" title="每题先让大模型改写成 3 个检索版本，分别检索后 RRF 融合再统一重排。主攻同义改写类">
          <span>查询改写 <span className="muted" style={{ fontSize: 11 }}>多查询融合 · 主攻改写类</span></span>
          <Toggle on={enhRewrite} onChange={setEnhRewrite} label="跑分启用查询改写" />
        </label>
        <label className="rl-param" title="命中小切片后自动带出同文档相邻切片，凑成更大上下文。主攻单文档推理类">
          <span>上下文扩窗 <span className="muted" style={{ fontSize: 11 }}>前后各带 N 个相邻切片</span></span>
          <select className="input" style={{ width: 120 }} value={enhWindow} onChange={(e) => setEnhWindow(Number(e.target.value))}>
            <option value={0}>关闭</option>
            <option value={1}>前后各 1（共3）</option>
            <option value={2}>前后各 2（共5）</option>
            <option value={3}>前后各 3（共7）</option>
          </select>
        </label>
        {(enhRewrite || enhWindow > 0)
          ? <span className="badge badge-blue" style={{ alignSelf: 'center' }}>增强模式（走代理增强问答，每题略慢）</span>
          : <span className="badge badge-gray" style={{ alignSelf: 'center' }}>基线模式（与历史成绩同口径）</span>}
      </div>
      <p style={{ margin: '8px 0 0', fontSize: 12.5, color: 'var(--text-3)', lineHeight: 1.7 }}>
        多个任务<b>按加入顺序串行执行</b>（一个跑完自动跑下一个），全程后台运行，结果永久保存在本机浏览器，可随时删除。
        {queuedCount > 0 && <> 当前队列中还有 <b>{queuedCount}</b> 个任务。</>}
        跑分使用独立临时会话，智能问答提问时自动让路。
      </p>
      {/* 语义缓存开关放弹窗最底部（2026-12-09 用户要求）：库列表长，滚到底才见开关，避免漏看 */}
      <div className="rl-enh" style={{ marginTop: 12 }}>
        <span className="rl-label">语义缓存</span>
        <label className="rl-param rl-param-toggle" title="开启后同问题命中缓存秒回（1s/题），测的是缓存回放；关闭则每题真实调用模型，测当前模型真实水平。考试建议关">
          <span>跑分吃缓存 <span className="muted" style={{ fontSize: 11 }}>默认关＝每题真跑</span></span>
          <Toggle on={useCache} onChange={setUseCache} label="跑分启用语义缓存" />
        </label>
        {useCache
          ? <span className="badge badge-amber" style={{ alignSelf: 'center' }}>缓存模式（命中秒回，非实时成绩）</span>
          : <span className="badge badge-green" style={{ alignSelf: 'center' }}>真跑模式（每题真实调用）</span>}
      </div>
      </div>
      {preview && (
        <TestsetPreviewModal
          name={preview.name} items={preview.items} testsetId={preview.id}
          onClose={() => setPreview(null)}
          onDeleted={(id) => { setCustoms(loadCustomTestsets()); setChoice((c) => { const n = { ...c }; Object.keys(n).forEach((k) => { if (n[k] === id) delete n[k]; }); return n; }); }}
        />
      )}
    </Modal>
  );
}

// ---------- 环形正确率 ----------
function AccRing({ value, size = 132 }) {
  const r = (size - 14) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(1, value || 0));
  const color = v >= 0.9 ? 'var(--success)' : v >= 0.7 ? 'var(--primary)' : v >= 0.5 ? '#f59e0b' : 'var(--error)';
  return (
    <div className="ev-ring" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border)" strokeWidth="10" />
        <circle
          cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth="10"
          strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - v)}
          style={{ transition: 'stroke-dashoffset .8s ease' }}
        />
      </svg>
      <div className="ev-ring-txt">
        <div>
          <div className="ev-ring-num" style={{ color }}>{pct(v)}</div>
          <div className="ev-ring-cap">综合得分率</div>
        </div>
      </div>
    </div>
  );
}

// ---------- 证据在库体检（P1-6：解析层归因，纯文本比对不走大模型） ----------
// 思路来自 HiChunk/HiCBench 的 Evidence Recall：拿考卷 evidence（原文依据）当标准答案，
// 检查它是否完整落在该文档的切片里 → 分清「解析丢内容」还是「检索没召回」。
// 归一化统一走 parseMetrics.normText，避免两处口径漂移（去 HTML 标签 + 去标点空白 + 小写）。
// 去 HTML 标签的原因：laws/manual 等结构模板把表格存成 <table><tr><td>，
// 标签字母不是标点，不去掉会"内容明明在库却判缺失"（艾艾精工持股表实测踩到）。
const evNorm = normText;
const stripExt = (s) => String(s || '').replace(/\.[a-z0-9]+$/i, '');
// 最长连续命中片段：evidence 里能在库文本中找到的最长连续子串（采样步长4，二分长度）
function longestHit(evN, libN) {
  if (!evN || !libN) return { len: 0, frag: '' };
  let lo = 0, hi = Math.min(evN.length, 200), best = 0, bestAt = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (mid === 0) { lo = 1; continue; }
    let found = -1;
    for (let i = 0; i + mid <= evN.length; i += 4) {
      if (libN.includes(evN.slice(i, i + mid))) { found = i; break; }
    }
    if (found >= 0) { best = mid; bestAt = found; lo = mid + 1; } else hi = mid - 1;
  }
  // 精修起点（步长4可能错过最优起点）
  for (let i = Math.max(0, bestAt - 4); i < Math.min(bestAt + 4, evN.length - best + 1); i++) {
    if (libN.includes(evN.slice(i, i + best + 1))) { best += 1; bestAt = i; }
  }
  // 完整命中时直接取全长（二分上界200会截断长证据的显示值）
  if (libN.includes(evN)) return { len: evN.length, frag: evN };
  return { len: best, frag: evN.slice(bestAt, bestAt + best) };
}

// 文档切片缓存：同一文档多题体检只拉一次（page_size 上限 100，实测 200 报错）
const evDocCache = new Map();
async function fetchDocChunks(dsId, doc) {
  const chunks = [];
  for (let p = 1; p <= 20; p++) {
    const cd = await api.listChunks(dsId, doc.id, p, 100);
    const arr = Array.isArray(cd?.chunks) ? cd.chunks : [];
    chunks.push(...arr);
    if (chunks.length >= (Number(cd?.total) || 0) || !arr.length) break;
  }
  // 按页码+坐标排序还原阅读顺序（positions: [页,x1,x2,y1,y2]）
  const posOf = (c) => { const p = c.positions?.[0]; return p ? [p[0], p[3], p[1]] : [9999, 0, 0]; };
  chunks.sort((a, b) => { const pa = posOf(a), pb = posOf(b); return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2]; });
  // libRaw 保留原始文本：四指标的「整词通道」要靠原始空格切词，
  // 归一化后空格全没了就切不出词（上一版冤案的根因之一）。
  return {
    docName: doc.name, chunkN: chunks.length,
    libN: chunks.map((c) => evNorm(c.content)).join(''),
    singleN: chunks.map((c) => evNorm(c.content)),
    libRaw: chunks.map((c) => String(c.content || '')).join('\n'),
  };
}
async function loadDocChunks(dsId, targetDoc) {
  const key = `${dsId}:${targetDoc}`;
  if (evDocCache.has(key)) return evDocCache.get(key);
  const promise = (async () => {
    const t = stripExt(targetDoc);
    // 按文件名关键词搜文档（宽松包含匹配，与跑分引用判定同口径）
    const dd = await api.listDocuments(dsId, 1, 30, t.slice(0, 12));
    const docs = Array.isArray(dd?.docs) ? dd.docs : [];
    const doc = docs.find((d) => stripExt(d.name) === t)
      || docs.find((d) => stripExt(d.name).includes(t) || t.includes(stripExt(d.name)));
    if (!doc) return { error: `库里没找到文档「${targetDoc}」——可能没上传或已删除` };
    const lib = await fetchDocChunks(dsId, doc);
    if (!lib.chunkN) return { error: `文档「${doc.name}」在库但没有任何切片——解析可能失败` };
    return { ...lib, docId: doc.id };
  })();
  evDocCache.set(key, promise);
  promise.catch(() => evDocCache.delete(key));
  return promise;
}

// 全库追查（missing/mostly_missing 时自动触发）：一步分清「解析丢内容」还是「考卷标错文档」。
// 两阶段：①拿依据原文当查询，对全部库做一次检索（引擎索引秒级定位候选文档）
//        ②只对候选文档（排除已查过的目标文档，最多3篇）拉切片做纯文本精确比对确认。
// 比逐篇全扫快几个量级：34000 切片的库群逐篇扫要几十分钟，检索定位只要几秒。
const evAllCache = new Map();
async function scanAllDocs(evN, evidence, datasets, excludeDsId, excludeDocName) {
  const key = `${evN}|${datasets.map((d) => d.id).join(',')}|${excludeDsId}:${excludeDocName}`;
  if (evAllCache.has(key)) return evAllCache.get(key);
  const promise = (async () => {
    // 1. 用原文依据检索全部库，收集候选文档（chunk 自带 dataset_id/document_id，精确归属）
    const cand = new Map(); // `${dsId}|${docId}` -> {ds, doc, hits}
    try {
      const r = await api.retrieval({
        question: String(evidence).slice(0, 500),
        dataset_ids: datasets.map((d) => d.id),
        page: 1, page_size: 20, similarity_threshold: 0, vector_similarity_weight: 0.3,
      });
      for (const c of (Array.isArray(r?.chunks) ? r.chunks : [])) {
        const ds = datasets.find((d) => d.id === c.dataset_id);
        const name = c.document_keyword || c.docnm_kwd || '';
        if (!ds || !c.document_id) continue;
        if (ds.id === excludeDsId && name === excludeDocName) continue; // 目标文档已精确查过
        const k = `${ds.id}|${c.document_id}`;
        const e = cand.get(k) || { ds, doc: { id: c.document_id, name }, hits: 0 };
        e.hits += 1; cand.set(k, e);
      }
    } catch { return { found: null, searched: false, verified: 0 }; }
    const list = [...cand.values()].sort((a, b) => b.hits - a.hits).slice(0, 3);
    // 2. 候选文档逐篇拉切片精确比对（带上下文片段方便肉眼确认）
    for (let i = 0; i < list.length; i++) {
      const { ds, doc } = list[i];
      try {
        const lib = await fetchDocChunks(ds.id, doc);
        if (!lib.chunkN) continue;
        const hit = longestHit(evN, lib.libN);
        const ratio = evN.length ? hit.len / evN.length : 0;
        if (ratio >= 0.6) {
          const at = lib.libN.indexOf(hit.frag);
          return { found: { dsName: ds.name, docName: lib.docName, ratio, frag: hit.frag,
            context: lib.libN.slice(Math.max(0, at - 15), at + hit.frag.length + 15) }, searched: true, verified: i + 1 };
        }
      } catch { /* 单篇失败跳过 */ }
    }
    return { found: null, searched: true, verified: list.length };
  })();
  evAllCache.set(key, promise);
  promise.catch(() => evAllCache.delete(key));
  return promise;
}

async function checkEvidence(dsId, row, allDatasets) {
  if (!row.evidence) return { verdict: 'none', note: '这道题没有存原文依据（evidence），无法体检。上传考卷时带上 evidence 字段即可支持。' };
  if (!dsId) return { verdict: 'none', note: '任务未绑定知识库 id，无法定位文档' };
  const lib = await loadDocChunks(dsId, row.targetDoc || '');
  if (lib.error) return { verdict: 'nodoc', note: lib.error };
  const evN = evNorm(row.evidence);
  const { len, frag } = longestHit(evN, lib.libN);
  const ratio = evN.length ? len / evN.length : 0;
  const base = { docName: lib.docName, chunkN: lib.chunkN, evLen: evN.length, hitLen: len, ratio };
  if (lib.libN.includes(evN)) {
    // 完整在库。再看单切片是否装得下：装不下=被切片边界切断，检索可能只召回一半
    const inOne = lib.singleN.some((s) => s.includes(evN));
    return inOne
      ? { ...base, verdict: 'full' }
      : { ...base, verdict: 'split', note: '原文完整在库，但被切片边界切断（没有一个切片独立装下整段）——检索可能只召回一半，开上下文扩窗可缓解' };
  }
  // 60%~99%：差一点点。这一步只比了「库 vs 考卷」，对不上的字有三种可能——
  // ①解析真丢了 ②考卷 evidence 抄写/改写误差 ③表格双栏阅读顺序被打乱（字都在但连不成串）。
  // 分不清就不能定罪，故先给「疑似」；随后同样走源文件裁判把它定性（2026-12-02 补齐，
  // 用户反馈 45 题里一堆 99%/94% 全停在「疑似」等于没结论）。
  const partial = ratio >= 0.6;
  if (partial && !lib.docId) {
    return { ...base, verdict: 'partial', frag, note: `原文约 ${Math.round(ratio * 100)}% 在库，但有缺字/改写——疑似解析丢内容` };
  }
  // 目标文档切片里没有/只剩零碎 → 两级追查：
  // ①源文件裁判（决定性证据）：下载源 PDF 提取解析前原文比对——
  //   原话在源文件里 → 铁证「解析丢内容」；源文件里也没有 → 「考卷依据抄错」
  // ②源文件拿不到时降级：全库检索定位 + 精确核对（大概率归因，非铁证）
  const mostly = len >= 6;
  const baseVerdict = mostly ? 'mostly_missing' : 'missing';
  let src = null;
  if (lib.docId) {
    try {
      const t = await api.docText(dsId, lib.docId, lib.docName, row.evidence || '');
      if (t?.ok) src = { text: t.text || '', scanned: !!t.scanned, image: !!t.image, ocr: !!t.ocr, ocrError: t.ocr_error || '', locate: t.locate || null };
    } catch { /* 接口不可用（旧代理/不支持的格式）→ 走降级追查 */ }
  }
  if (src) {
    const srcN = evNorm(src.text);
    // 扫描件/图片：代理已自动走百炼视觉 OCR（2026-12-02）。OCR 拿到字 → 走四指标，
    // 但 OCR 可能"编字"（幻觉），结论一律注明"OCR 识别参考，非逐字铁证"。
    if (src.image && !srcN) {
      return { ...base, verdict: 'parse_loss',
        note: `源文件是图片且未能 OCR 读出文字${src.ocrError ? `（${src.ocrError}）` : '（百炼 Key 未配置或识别失败）'}——解析器不带 OCR 时内容全丢`,
        next: '配置百炼 Key 后重试（自动 OCR）；或人工打开图片核对原话是否存在' };
    }
    if (!srcN && src.scanned) {
      return { ...base, verdict: 'parse_loss',
        note: `源文件是扫描版 PDF（没有文字层）且未能 OCR 读出文字${src.ocrError ? `（${src.ocrError}）` : ''}——解析器不带 OCR 时整页内容都会丢`,
        next: '配置百炼 Key 后重试（自动逐页 OCR）；或给该文档换带 OCR 的解析器重新入库' };
    }
    // ===== 四指标定性（照 OmniDocBench 口径，2026-12-02 改造）=====
    // 旧实现只比「最长连续子串」，把「字丢没丢」和「顺序对不对」混为一谈，
    // 导致 R-010（双栏把 BERT/BASE 拆行、Parameters 断成 Param-+eters）、
    // P-007（脚注整段插进句中）这类一个字没丢的题被判「考卷依据有误」——全是冤案。
    // 现在两侧各算四项独立指标，再相减定责：
    //   srcM = 源文件（解析前）vs 考卷   libM = 库切片（解析后）vs 考卷
    // 源文件侧的 inserted/order_broken 属【提取噪声】（pdfplumber 读双栏本来就这样），
    // 不能算解析器的锅；只有「库明显比源文件差」才是真丢字。
    const srcM = parseMetrics(row.evidence, src.text);
    const libM = parseMetrics(row.evidence, lib.libRaw || lib.libN);
    const sCov = srcM.coverage, lCov = libM.coverage;
    const sHit = longestHit(evN, srcN);
    const sRatio = evN.length ? sHit.len / evN.length : 0;
    const pm = { src: srcM, lib: libM };
    const P = (x) => `${Math.round(x * 100)}%`;
    // OCR 来源（扫描件/图片）：字是"认"出来的不是"抄"出来的，可能编字——
    // 所有结论追加免责声明，且 parse_loss 不称"铁证"（诚实口径）。
    const ocrNote = src.ocr ? '〔源文件文字由 OCR 识别（扫描件/图片），可能存在识别误差，本结论供参考、非逐字铁证〕' : '';
    const srcKind = classifyParse(srcM).kind;
    // 源文件侧「字基本都在」的三种形态：完整命中 / 中间插入 / 顺序错乱 / 零碎差异
    const srcHasWords = ['exact', 'inserted', 'order_broken', 'minor'].includes(srcKind);
    const ctxOf = () => {
      const at = srcN.indexOf(sHit.frag);
      return at >= 0 ? srcN.slice(Math.max(0, at - 15), at + sHit.frag.length + 15) : undefined;
    };
    // 表格题：结构相似度单列（OmniDocBench 的 TEDS 项）。
    // 「字都在但行列散了」是表格解析的典型故障，字覆盖率看不出来，必须单独判。
    const tbl = srcM.tableTeds != null && libM.tableTeds != null
      ? { src: srcM.tableTeds, lib: libM.tableTeds } : null;
    if (tbl && srcHasWords && tbl.src - tbl.lib >= 0.25 && lCov >= PM_TH.covHigh) {
      return { ...base, pm, verdict: 'table_broken', srcRatio: sCov, frag, locate: src.locate,
        note: `字覆盖：库 ${P(lCov)} / 源文件 ${P(sCov)}，字基本没丢；但表格结构相似度从源文件 ${P(tbl.src)} 掉到库 ${P(tbl.lib)}——解析把表格的行列结构拆散了${ocrNote}`,
        next: '换支持表格识别的解析器（如 paper/带版面识别）重新入库；表格题答错多半是行列错位而非缺字' };
    }

    if (srcHasWords) {
      const gap = sCov - lCov;
      const noise = srcKind === 'inserted' ? '（源文件提取时中间被插入脚注/邻栏内容，属提取噪声）'
        : srcKind === 'order_broken' ? '（源文件提取时阅读顺序被打乱，属提取噪声）' : '';
      // ① 库里的字也不比源文件少 → 解析没丢字。若仍连不成串，是顺序/插入问题。
      if (gap <= 0.02) {
        if (libM.exact) {
          return { ...base, pm, verdict: 'partial_minor', srcRatio: sCov, frag,
            note: `库里字覆盖 ${P(lCov)}、源文件 ${P(sCov)}——解析完好${ocrNote}`,
            next: '解析无罪。这道题若答错，去调试台查召回或看生成层' };
        }
        const libKind = classifyParse(libM).kind;
        if (libKind === 'order_broken') {
          return { ...base, pm, verdict: 'order_broken', srcRatio: sCov, frag, locate: src.locate,
            note: `字覆盖：库 ${P(lCov)} / 源文件 ${P(sCov)}，字一个没丢；但库内阅读顺序逆序 ${P(libM.orderEdit)}（${libM.orderFound}/${libM.orderPieces} 片段可定位）——解析把版面顺序排错了${noise}${ocrNote}`,
            next: '不是考卷的错，也不是丢字。换保留阅读顺序的解析器/分块方式（如按标题分块、开版面识别）重新入库' };
        }
        if (libKind === 'inserted' || libKind === 'minor') {
          return { ...base, pm, verdict: 'partial_minor', srcRatio: sCov, frag,
            note: `字覆盖：库 ${P(lCov)} / 源文件 ${P(sCov)}，字基本没丢；两侧都是「中间有插入/零碎差异」而非缺字${noise}${ocrNote}`,
            next: '解析基本完好，不必重入库。这道题若答错，去调试台查召回或看生成层' };
        }
        return { ...base, pm, verdict: 'partial_minor', srcRatio: sCov, frag,
          note: `字覆盖：库 ${P(lCov)} / 源文件 ${P(sCov)}——解析没有丢字${noise}${ocrNote}`,
          next: '解析基本完好。这道题若答错，去调试台查召回或看生成层' };
      }
      // ② 库比源文件少一点点（<5%）→ 零碎差异，不值得重入库
      if (gap < 0.05) {
        return { ...base, pm, verdict: 'partial_minor', srcRatio: sCov, frag,
          note: `字覆盖：源文件 ${P(sCov)} → 库 ${P(lCov)}，只差 ${P(gap)}，多为公式符号/连字符类零碎差异${noise}${ocrNote}`,
          next: '解析基本完好，不必重入库。这道题若答错，去调试台查召回或看生成层' };
      }
      // ③ 库明显比源文件少 → 解析真丢字（铁证：源文件里有、库里没有）
      return { ...base, pm, verdict: 'parse_loss', srcRatio: sCov, locate: src.locate, frag,
        srcContext: ctxOf(),
        note: `字覆盖：源文件 ${P(sCov)} → 库 ${P(lCov)}，解析少读了 ${P(gap)} 的字${src.locate ? `，见第 ${src.locate.page} 页` : ''}${noise}${ocrNote}`,
        next: '换解析器重新入库（图表/公式密集可试 paper），再重跑这道题' };
    }
    // 源文件侧字就不全 → 缺的字在「解析前的提取」这一步就没有，不是解析器的锅。
    // 但要区分两种：源文件也读不到（考卷抄错 / 图表公式本地读不出）vs 源文件读得到一部分。
    if (sCov >= PM_TH.covMid) {
      return { ...base, pm, verdict: 'bad_evidence', srcRatio: sCov, frag,
        note: `字覆盖：源文件仅 ${P(sCov)}（库 ${P(lCov)}）——缺的字在提取阶段就没有，不是解析丢的：考卷 evidence 抄写/改写有误，或这段是图表/公式（本地提取器读不出）${ocrNote}`,
        next: '解析器无罪。核对这道题的 evidence 是否逐字照抄原文；若原文是图表/公式，需带 OCR/版面识别的解析器才能读进来' };
    }
    return { ...base, pm, verdict: 'bad_evidence', srcRatio: sCov,
      note: `源文件里字覆盖仅 ${P(sCov)}（最长连续 ${sHit.len} 字）——考卷的 evidence 抄错/改写了，或 target_doc 挂错文档。不是解析的问题${ocrNote}`,
      next: '核对出卷来源，修正这道题的 evidence（逐字照抄原文）或 target_doc 后重跑；新版出题已带逐字质检，可重新生成考卷' };
  }
  // 降级：源文件文本拿不到 → 全库检索追查
  const scan = allDatasets?.length
    ? await scanAllDocs(evN, row.evidence, allDatasets, dsId, lib.docName)
    : null;
  if (scan?.found) {
    const f = scan.found;
    return { ...base, verdict: 'wrong_doc', scan,
      note: `在「${f.dsName} / ${f.docName}」里找到了这段原文（匹配 ${Math.round(f.ratio * 100)}%）——大概率是考卷标错目标文档。例外：若两篇文档本来就含同一条款（如都抄自同一法规），也可能是目标文档解析丢了这段`,
      next: `最终确认：去知识库页下载目标文档源文件，搜这句话——源文件里有 → 解析丢内容，重入库；源文件里没有 → 考卷标错，把 target_doc 改成「${f.docName}」后重跑` };
  }
  if (scan?.searched) {
    return { ...base, verdict: baseVerdict, scan,
      note: mostly
        ? `目标文档只有零碎片段（最长 ${len} 字），全库检索定位也没在别的文档找到——大概率解析丢内容（源文件裁判不可用，未能铁证）`
        : '已用全库检索追查，别的文档里也没有这段原文——大概率解析丢内容（源文件裁判不可用，未能铁证）',
      next: '去知识库详情页看该文档切片，换解析器（如 PDF 改 paper/ocr）重新入库',
      frag: mostly ? frag : undefined };
  }
  return { ...base, verdict: baseVerdict,
    note: mostly
      ? `只有零碎片段在库（最长连续 ${len} 字）——大概率解析丢内容（源文件与全库追查均不可用）`
      : '依据原文完全不在该文档的切片里——两种可能：①解析没把这段读进来 ②考卷标错文档（自动追查不可用，请手动核对源文件）',
    frag: mostly ? frag : undefined };
}

const EV_VERDICT = {
  full: { cls: 'badge-green', icon: 'check', txt: '证据完整在库', next: '解析无罪 → 点右边「去调试台查召回」，问题在检索或生成层' },
  split: { cls: 'badge-amber', icon: 'warn', txt: '在库但被切断', next: '切片边界切断了依据 → 跑分任务设置里开「上下文扩窗」，或换按标题分块（P1-5b）' },
  partial: { cls: 'badge-amber', icon: 'warn', txt: '证据部分缺失（疑似）', next: '源文件读不到，无法定性 → 去知识库详情页人工核对该文档切片' },
  partial_minor: { cls: 'badge-blue', icon: 'info', txt: '零碎差异（解析基本完好）', next: '缺口极小，不影响答题 → 这道题若答错，查召回或生成层' },
  mostly_missing: { cls: 'badge-red', icon: 'warn', txt: '证据大段缺失', next: '解析层的锅 → 去知识库详情页看该文档切片，换解析器或重入库' },
  missing: { cls: 'badge-red', icon: 'warn', txt: '证据完全不在库', next: '去知识库详情页看该文档切片，换解析器或重入库' },
  wrong_doc: { cls: 'badge-amber', icon: 'warn', txt: '原文在别的文档', next: '下载目标文档源文件搜原话做最终确认：有 → 解析丢内容；没有 → 考卷标错文档' },
  parse_loss: { cls: 'badge-red', icon: 'warn', txt: '解析丢内容（铁证）', next: '换解析器重新入库' },
  // 以下两档为四指标改造新增（2026-12-02）：字没丢，但顺序/表格结构被解析破坏。
  // 单列出来是为了不再把这类题误判成「考卷依据有误」——实测 R-010/P-007 全是冤案。
  order_broken: { cls: 'badge-red', icon: 'warn', txt: '阅读顺序错乱（字没丢）', next: '换保留阅读顺序的解析器/分块方式重新入库；不是考卷的错' },
  table_broken: { cls: 'badge-red', icon: 'warn', txt: '表格结构拆散（字没丢）', next: '换支持表格识别的解析器重新入库；不是考卷的错' },
  bad_evidence: { cls: 'badge-amber', icon: 'warn', txt: '考卷依据有误', next: '修正考卷 evidence/target_doc 后重跑' },
  nodoc: { cls: 'badge-red', icon: 'warn', txt: '文档不在库', next: '先去知识库页上传/确认目标文档' },
  none: { cls: 'badge-gray', icon: 'warn', txt: '无法体检', next: '' },
};

// ---------- 出错位置弹窗：小窗口显示出丢的那一块 + 溯源路径（P1-6） ----------
// 高亮命中：把窗口文本归一化后找 evidence 前缀位置，命中行/段/行号整块标黄。
function LocateModal({ datasetId, row, docName, onClose }) {
  const [st, setSt] = React.useState({ loading: true });
  React.useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const dd = await api.listDocuments(datasetId, 1, 30, stripExt(docName).slice(0, 12));
        const docs = Array.isArray(dd?.docs) ? dd.docs : [];
        const t = stripExt(docName);
        const doc = docs.find((d) => stripExt(d.name) === t)
          || docs.find((d) => stripExt(d.name).includes(t) || t.includes(stripExt(d.name)));
        if (!doc) throw new Error(`库里没找到文档「${docName}」`);
        const r = await api.docLocate(datasetId, doc.id, doc.name, row.evidence);
        if (!dead) setSt(r?.ok ? { data: r } : { error: r?.error || '定位失败' });
      } catch (err) { if (!dead) setSt({ error: err.message }); }
    })();
    return () => { dead = true; };
  }, [datasetId, docName, row.evidence]);

  const d = st.data;
  const w = d?.window || {};
  const hitMark = { background: '#fef3c7', borderLeft: '3px solid #f59e0b', paddingLeft: 8 };
  const normHit = (txt) => {
    const n = evNorm(txt), e = evNorm(row.evidence);
    return n && e && (n.includes(e) || (e.length > 20 && n.includes(e.slice(0, 20))));
  };
  return (
    <Modal title={`出错位置 · ${docName}`} onClose={onClose}
      footer={<button className="btn" onClick={onClose}>关闭</button>}>
      {st.loading && <Loading text="正在源文件里定位丢失内容…" />}
      {st.error && <Banner type="red" icon="warn">定位失败：{st.error}</Banner>}
      {d && (
        <>
          {/* 溯源路径面包屑 */}
          <div className="ev-loc-path" style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', marginBottom: 10 }}>
            <Icon name="doc" size={13} />
            <span className="muted" style={{ fontSize: 12 }}>{d.filename}</span>
            {(d.path || []).map((p, i) => (
              <React.Fragment key={i}>
                <span className="muted">›</span>
                <span className="badge badge-blue" style={{ fontSize: 11.5 }}>{p}</span>
              </React.Fragment>
            ))}
          </div>
          {/* 小窗口内容：按格式渲染 */}
          <div className="ev-loc-window" style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, maxHeight: 380, overflow: 'auto', fontSize: 12.5, lineHeight: 1.8 }}>
            {d.kind === 'pdf' && (w.lines || []).map((ln, i) => (
              <div key={i} style={i === w.hitLine ? hitMark : null}>{ln || '\u00a0'}</div>
            ))}
            {d.kind === 'xlsx' && (
              <table style={{ borderCollapse: 'collapse', width: '100%' }}>
                {w.header && (
                  <thead><tr>{w.header.map((c, i) => (
                    <th key={i} style={{ border: '1px solid var(--border)', padding: '3px 8px', background: 'var(--bg-soft, #f6f7f9)', fontSize: 11.5 }}>{c}</th>
                  ))}</tr></thead>
                )}
                <tbody>
                  {(w.rows || []).map((r, i) => (
                    <tr key={i} style={i === w.hitRow ? { background: '#fef3c7' } : null}>
                      <td style={{ border: '1px solid var(--border)', padding: '3px 6px', color: '#94a3b8', fontSize: 11 }}>{r.rowNum}</td>
                      {r.cells.map((c, j) => (
                        <td key={j} style={{ border: '1px solid var(--border)', padding: '3px 8px' }}>{c}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {d.kind === 'pptx' && (w.lines || []).map((ln, i) => (
              <div key={i} style={i === w.hitLine ? hitMark : null}>{ln}</div>
            ))}
            {(d.kind === 'docx' || d.kind === 'md') && (w.paras || []).map((p, i) => (
              <div key={i} style={{
                ...(i === w.hitPara ? hitMark : null),
                fontWeight: p.heading ? 500 : 400, whiteSpace: 'pre-wrap', marginBottom: 4,
              }}>
                <span className="muted" style={{ fontSize: 10.5, marginRight: 6 }}>¶{p.paraNum}</span>{p.text}
              </div>
            ))}
            {d.kind === 'html' && (w.blocks || []).map((b, i) => (
              <div key={i} style={{
                ...(i === w.hitBlock ? hitMark : null),
                fontWeight: /^h[1-4]$/.test(b.tag) ? 500 : 400, marginBottom: 4,
              }}>
                <span className="muted" style={{ fontSize: 10.5, marginRight: 6 }}>&lt;{b.tag}&gt;</span>{b.text}
              </div>
            ))}
            {d.kind === 'txt' && (w.lines || []).map((l, i) => (
              <div key={i} style={i === w.hitLine ? hitMark : null}>
                <span className="muted" style={{ fontSize: 10.5, marginRight: 6 }}>{l.lineNum}</span>{l.text || '\u00a0'}
              </div>
            ))}
          </div>
          {/* PDF 附整页截图（人工比对版面/表格最直观） */}
          {d.kind === 'pdf' && w.image && (
            <details style={{ marginTop: 10 }}>
              <summary className="muted" style={{ fontSize: 12, cursor: 'pointer' }}>展开该页原版面截图（核对表格/图是否被解析丢）</summary>
              <img src={`data:image/png;base64,${w.image}`} alt={`第 ${d.anchor?.page} 页截图`}
                style={{ maxWidth: '100%', border: '1px solid var(--border)', borderRadius: 6, marginTop: 6 }} />
            </details>
          )}
          {d.hint && <p className="muted" style={{ fontSize: 12, marginTop: 10 }}><b>人工溯源：</b>{d.hint}</p>}
        </>
      )}
    </Modal>
  );
}

// P1-5b 1b：体检报「解析丢内容」→ 一键按建议解析器重入库（替代人工指引）
function ReparseModal({ datasetId, docName, onClose }) {
  const { datasets, toast } = useStore();
  const ds = datasets.find((d) => d.id === datasetId);
  const [doc, setDoc] = React.useState(null);
  const [sug, setSug] = React.useState(null);
  const [chosen, setChosen] = React.useState('');
  const [phase, setPhase] = React.useState('loading'); // loading | ready | applying | done | error
  const [err, setErr] = React.useState('');
  React.useEffect(() => {
    (async () => {
      try {
        const data = await api.listDocuments(datasetId, 1, 100, docName);
        const list = Array.isArray(data?.docs) ? data.docs : [];
        const d = list.find((x) => x.name === docName) || list[0];
        if (!d) throw new Error(`库里找不到文档「${docName}」`);
        setDoc(d);
        let probe = null;
        if (/\.(pdf|txt|md|markdown|docx|doc|html|htm|xlsx|xls|csv)$/i.test(d.name)) {
          try {
            const t = await api.docText(datasetId, d.id, d.name);
            probe = { scanned: !!t?.scanned, image: !!t?.image, ocr: !!t?.ocr, chars: t?.chars ?? (t?.text || '').length, text: t?.text || '' };
          } catch { /* 探测失败退回库名推荐 */ }
        }
        const s = suggestParser(d.name, ds?.name || '', probe);
        // 建议与当前解析器相同时，换一个真能改变切法的候选（laws 优先，其次 manual）
        const cur = d.parser_id || ds?.parser_id || 'general';
        if (s.id === cur && !s.warn) {
          s.id = cur === 'laws' ? 'manual' : 'laws';
          s.reason += `；与当前解析器相同，改推「${parserLabel(s.id)}」换一种切法`;
        }
        setSug(s); setChosen(s.id); setPhase('ready');
      } catch (e) { setErr(e.message); setPhase('error'); }
    })();
  }, [datasetId, docName]); // eslint-disable-line
  const apply = async () => {
    setPhase('applying');
    try {
      const cfg = chunkerConfig(ds);
      await api.updateDocument(datasetId, doc.id, {
        parser_id: chosen,
        parser_config: buildParserConfig(cfg.chunk_token_size ?? 128, cfg.overlapped_percent ?? 0, chosen),
      });
      await api.parseDocuments(datasetId, [doc.id]);
      setPhase('done');
      toast(`已按「${parserLabel(chosen)}」重新入库，解析完成后重跑这道题`, 'success');
    } catch (e) { setErr(e.message); setPhase('error'); }
  };
  return (
    <Modal title="按建议解析器重入库" onClose={onClose}
      footer={phase === 'done'
        ? <button className="btn btn-primary" onClick={onClose}>知道了</button>
        : (
          <>
            <button className="btn" onClick={onClose}>取消</button>
            <button className="btn btn-primary" disabled={phase !== 'ready'} onClick={apply}>
              {phase === 'applying' ? <Icon name="refresh" size={14} className="spin" /> : <Icon name="refresh" size={14} />}换解析器并重新入库
            </button>
          </>
        )}>
      {phase === 'loading' && <Loading text="正在读取文档与推荐解析器…" />}
      {phase === 'error' && <Banner type="red" icon="warn">操作失败：{err}</Banner>}
      {phase === 'done' && (
        <Banner type="green" icon="check">
          已提交重新解析（{doc?.name} → {parserLabel(chosen)}）。解析完成后重跑这道题 + 再点「查证据在库」，对比证据完整率是否恢复。
        </Banner>
      )}
      {(phase === 'ready' || phase === 'applying') && sug && (
        <>
          <p style={{ margin: '0 0 8px', fontSize: 13.5, color: 'var(--text-2)' }}>
            文档：<b>{doc?.name}</b> · 当前解析器：<span className="mono">{doc?.parser_id || ds?.parser_id || 'general'}</span>
          </p>
          <div className="field">
            <select className="select" value={chosen} aria-label="重入库解析器" onChange={(e) => setChosen(e.target.value)}>
              {PARSERS.map((p) => <option key={p.id} value={p.id}>{p.label}{p.id === sug.id ? '（推荐）' : ''}</option>)}
            </select>
            <div className="hint" style={{ marginTop: 4 }}>{sug.reason}</div>
            {sug.warn && <div className="hint" style={{ marginTop: 4, color: 'var(--warning, #d97706)' }}>⚠ {sug.warn}</div>}
          </div>
          <Banner type="amber" icon="warn">重新入库会<b>删除旧切片并按新模板重建</b>；建议重入库后重跑「查证据在库」对比完整率。</Banner>
        </>
      )}
    </Modal>
  );
}

// ---------- 四指标读数条（OmniDocBench 口径，2026-12-02） ----------
// 四项各自独立展示，绝不合并成一个总分 —— 合并就会互相掩盖：
// 「字都在但顺序乱」和「字丢了」总分可能一样，行动项却完全不同。
// 每项都标注方向（↑越高越好 / ↓越低越好），避免用户看反。
function ParseMetricsBar({ pm }) {
  if (!pm?.src || !pm?.lib) return null;
  const P = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
  const items = [
    { k: 'cov', name: '字覆盖率', dir: '↑', src: pm.src.coverage, lib: pm.lib.coverage,
      tip: '依据里的字有多少能在文本中找到（不管顺序）。这项低才是真丢字' },
    { k: 'edit', name: '编辑距离', dir: '↓', src: pm.src.textEdit, lib: pm.lib.textEdit,
      tip: '最接近的段落与依据的差异程度。字覆盖高但这项高 = 中间被插了东西，不是丢字' },
    // 顺序项：一个片段都定位不到时内部记 1（=未知，不是「完全逆序」），
    // 直接显示 100% 会误导成「顺序全乱」。故 found=0 时显示「—」。
    { k: 'order', name: '阅读顺序逆序', dir: '↓',
      src: pm.src.orderFound ? pm.src.orderEdit : null,
      lib: pm.lib.orderFound ? pm.lib.orderEdit : null,
      tip: '命中片段的先后次序被打乱的比例。双栏交错会在这里暴露，字覆盖率不受影响。多句依据按句分别判、取最差一句',
      warn: (m) => m.orderExcerpted ? '依据含省略号（摘写拼接），顺序不适用'
        : !m.orderReliable
          ? (m.orderFound ? `仅 ${m.orderFound}/${m.orderPieces} 片段可定位，样本不足` : '无片段可定位，不判定')
          : null },
    { k: 'teds', name: '表格结构', dir: '↑', src: pm.src.tableTeds, lib: pm.lib.tableTeds,
      tip: '表格行列结构与单元格内容的保留程度（TEDS 简化版）。非表格题不显示' },
  ].filter((it) => it.k !== 'teds' || (it.src != null && it.lib != null));
  return (
    <div className="ev-pm-bar" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 11.5, marginTop: 2 }}>
      {items.map((it) => {
        const w = it.warn ? it.warn(pm.lib) : null;
        return (
          <span key={it.k} title={it.tip}
            style={{ display: 'inline-flex', gap: 4, alignItems: 'baseline', padding: '2px 7px', borderRadius: 6, background: 'rgba(127,127,127,.10)' }}>
            <span className="muted">{it.name}{it.dir}</span>
            <b>{P(it.lib)}</b>
            <span className="muted">/ 源 {P(it.src)}</span>
            {w && <span style={{ color: '#b45309' }}>（{w}）</span>}
          </span>
        );
      })}
    </div>
  );
}

function EvidenceCheck({ row, datasetId }) {
  const { categoryDatasets } = useStore();
  const [state, setState] = React.useState(null); // null | {loading} | result | {error}
  const [showLoc, setShowLoc] = React.useState(false);
  const [showReparse, setShowReparse] = React.useState(false);
  const run = async (e) => {
    e.stopPropagation();
    setState({ loading: true });
    try { setState(await checkEvidence(datasetId, row, categoryDatasets)); }
    catch (err) { setState({ error: err.message }); }
  };
  const v = state && !state.loading && !state.error ? EV_VERDICT[state.verdict] : null;
  return (
    <>
      <button className="btn btn-sm" onClick={run} disabled={state?.loading}
        title="解析层体检：核对该题的原文依据（evidence）是否完整落在知识库切片里——分清「解析丢内容」还是「检索没召回」">
        {state?.loading
          ? <><Icon name="refresh" size={13} className="spin" />体检中…</>
          : <><Icon name="doc" size={13} />查证据在库</>}
      </button>
      {state && !state.loading && (
        <div className="ev-evidence-result" onClick={(e) => e.stopPropagation()}>
          {state.error
            ? <span className="badge badge-red">体检失败：{state.error}</span>
            : (
              <>
                <span className={`badge ${v.cls}`}><Icon name={v.icon} size={12} style={{ verticalAlign: -2 }} /> {v.txt}</span>
                {state.docName && (
                  <span className="muted" style={{ fontSize: 11.5 }}>
                    {state.docName} · {state.chunkN} 切片 · 依据 {state.evLen} 字，最长连续在库 {state.hitLen} 字（{Math.round((state.ratio || 0) * 100)}%）
                  </span>
                )}
                <ParseMetricsBar pm={state.pm} />
                {state.note && <div style={{ fontSize: 12, color: '#b45309' }}>{state.note}</div>}
                {state.frag && state.verdict !== 'full' && state.verdict !== 'wrong_doc' && (
                  <div className="muted" style={{ fontSize: 11.5 }}>在库最长片段：「{state.frag.slice(0, 60)}{state.frag.length > 60 ? '…' : ''}」</div>
                )}
                {state.scan?.found && (
                  <div className="muted" style={{ fontSize: 11.5 }}>那边文档里的原文：「…{state.scan.found.context.slice(0, 90)}{state.scan.found.context.length > 90 ? '…' : ''}」</div>
                )}
                {state.srcContext && (
                  <div className="muted" style={{ fontSize: 11.5 }}>源文件里的原文：「…{state.srcContext.slice(0, 90)}{state.srcContext.length > 90 ? '…' : ''}」</div>
                )}
                {state.scan && !state.scan.found && state.scan.searched && (
                  <div className="muted" style={{ fontSize: 11 }}>已自动全库追查：检索定位 {state.scan.verified} 篇候选文档并逐篇核对，均未找到</div>
                )}
                {(state.next || v.next) && <div style={{ fontSize: 12 }}><b>下一步：</b>{state.next || v.next}</div>}
                {['parse_loss', 'order_broken', 'table_broken'].includes(state.verdict) && state.docName && (
                  <span style={{ display: 'inline-flex', gap: 8, marginTop: 4 }}>
                    <button className="btn btn-sm btn-primary"
                      aria-label="查看出错位置"
                      onClick={(e) => { e.stopPropagation(); setShowLoc(true); }}>
                      <Icon name="search" size={13} />查看出错位置
                    </button>
                    <button className="btn btn-sm"
                      aria-label="按建议解析器重入库"
                      onClick={(e) => { e.stopPropagation(); setShowReparse(true); }}>
                      <Icon name="refresh" size={13} />按建议解析器重入库
                    </button>
                  </span>
                )}
              </>
            )}
        </div>
      )}
      {showLoc && <LocateModal datasetId={datasetId} row={row} docName={state.docName} onClose={() => setShowLoc(false)} />}
      {showReparse && <ReparseModal datasetId={datasetId} docName={state.docName} onClose={() => setShowReparse(false)} />}
    </>
  );
}

// ---------- 库级批量解析体检（P1-6 收尾，2026-12-02） ----------
// 对任务全部带 evidence 的题逐题跑单题体检逻辑（checkEvidence，文档切片带缓存），
// 出「证据完整率」报告；结果按任务落盘 localStorage，重入库前后各跑一次即可对比完整率升降。
const EV_BATCH_KEY = 'lingxi_ev_batch_v1';
const loadEvBatchHist = () => { try { return JSON.parse(localStorage.getItem(EV_BATCH_KEY) || '{}'); } catch { return {}; } };
const saveEvBatchHist = (taskId, entry) => {
  try {
    const all = loadEvBatchHist();
    all[taskId] = [entry, ...(all[taskId] || [])].slice(0, 5); // 每任务留最近 5 次
    localStorage.setItem(EV_BATCH_KEY, JSON.stringify(all));
  } catch { /* 存储满静默降级 */ }
};
const deleteEvBatchHist = (taskId, at) => {
  try {
    const all = loadEvBatchHist();
    all[taskId] = (all[taskId] || []).filter((h) => h.at !== at);
    if (!all[taskId].length) delete all[taskId];
    localStorage.setItem(EV_BATCH_KEY, JSON.stringify(all));
  } catch { /* 静默 */ }
};
// 汇总结论口径：full=完整在库；split=在库但被切断（算"在库"，扩窗可救）；其余为问题档
const EV_BATCH_GROUPS = [
  { k: 'ok', txt: '完整在库', cls: 'badge-green', vs: ['full'] },
  { k: 'split', txt: '在库但被切断', cls: 'badge-amber', vs: ['split'] },
  { k: 'loss', txt: '解析丢内容（铁证）', cls: 'badge-red', vs: ['parse_loss'] },
  // 四指标新增：字没丢但版面被破坏，与「丢字」分开统计，行动项也不同
  { k: 'order', txt: '阅读顺序错乱（字没丢）', cls: 'badge-red', vs: ['order_broken'] },
  { k: 'table', txt: '表格结构拆散（字没丢）', cls: 'badge-red', vs: ['table_broken'] },
  { k: 'minor', txt: '零碎差异（解析基本完好）', cls: 'badge-blue', vs: ['partial_minor'] },
  { k: 'partial', txt: '部分/大段缺失（疑似）', cls: 'badge-red', vs: ['partial', 'mostly_missing', 'missing'] },
  { k: 'paper', txt: '考卷问题（依据错/标错文档）', cls: 'badge-amber', vs: ['bad_evidence', 'wrong_doc'] },
  { k: 'nodoc', txt: '文档不在库', cls: 'badge-red', vs: ['nodoc'] },
  { k: 'skip', txt: '无法体检（无依据）', cls: 'badge-gray', vs: ['none'] },
];
function EvBatchModal({ task, onClose }) {
  const { categoryDatasets, toast } = useStore();
  const rows = task.rows || [];
  const [st, setSt] = React.useState({ phase: 'idle', done: 0, results: [] }); // idle | running | done
  const [reparseFor, setReparseFor] = React.useState(null); // {docName}
  const [hist, setHist] = React.useState(() => loadEvBatchHist()[task.id] || []);
  const [viewAt, setViewAt] = React.useState(null); // 查看某条历史记录的时间戳；null=看本次
  const [delAt, setDelAt] = React.useState(null); // 待确认删除的记录
  const abortRef = React.useRef(false);
  const checkable = rows.filter((r) => r.evidence && r.targetDoc);
  const totalN = rows.length;

  const run = async () => {
    abortRef.current = false;
    setViewAt(null); // 新体检开始，退出历史查看态
    setSt({ phase: 'running', done: 0, results: [] });
    const results = [];
    for (let i = 0; i < rows.length; i++) {
      if (abortRef.current) break;
      const r = rows[i];
      let res;
      try { res = await checkEvidence(task.datasetId, r, categoryDatasets); }
      catch (e) { res = { verdict: 'none', note: `体检出错：${e.message}` }; }
      // pm 只留展示所需字段：完整指标对象含 missUnits/frag 等长文本，
      // 45 题 × 每任务 5 次历史全量落盘会撑爆 localStorage 配额。
      const slim = (m) => m && {
        coverage: m.coverage, textEdit: m.textEdit, orderEdit: m.orderEdit,
        orderFound: m.orderFound, orderPieces: m.orderPieces, orderReliable: m.orderReliable,
        orderExcerpted: m.orderExcerpted, tableTeds: m.tableTeds,
      };
      const resOut = res.pm ? { ...res, pm: { src: slim(res.pm.src), lib: slim(res.pm.lib) } } : res;
      results.push({ id: r.id, question: r.question, targetDoc: r.targetDoc || '', ...resOut });
      setSt({ phase: 'running', done: i + 1, results: [...results] });
    }
    const checked = results.filter((x) => x.verdict !== 'none');
    const fullN = results.filter((x) => x.verdict === 'full').length;
    const inLibN = results.filter((x) => x.verdict === 'full' || x.verdict === 'split').length;
    const entry = {
      at: Date.now(), total: rows.length, checked: checked.length,
      fullN, inLibN,
      fullRate: checked.length ? fullN / checked.length : null,
      inLibRate: checked.length ? inLibN / checked.length : null,
      groups: EV_BATCH_GROUPS.map((g) => ({ k: g.k, n: results.filter((x) => g.vs.includes(x.verdict)).length })),
      results,
    };
    saveEvBatchHist(task.id, entry);
    setHist(loadEvBatchHist()[task.id] || []);
    setSt({ phase: 'done', done: results.length, results, entry });
    if (!abortRef.current) toast(`解析体检完成：证据完整率 ${entry.fullRate == null ? '—' : Math.round(entry.fullRate * 100) + '%'}（${fullN}/${checked.length}）`);
  };

  const doDelete = () => {
    deleteEvBatchHist(task.id, delAt);
    const next = loadEvBatchHist()[task.id] || [];
    setHist(next);
    if (viewAt === delAt) setViewAt(null); // 正在看的记录被删 → 退回本次/空态
    setDelAt(null);
    toast('体检记录已删除');
  };

  // 展示口径：viewAt 有值 → 看历史那条；否则看本次结果
  const viewed = viewAt != null ? hist.find((h) => h.at === viewAt) : null;
  const entry = viewed || (st.phase === 'done' ? st.entry : null);
  const shownResults = viewed ? (viewed.results || []) : st.results;
  // 零碎差异（partial_minor）已定性为解析基本完好，不算问题题，避免报告里堆一片无行动项的黄条
  const problems = shownResults.filter((x) => !['full', 'split', 'none', 'partial_minor'].includes(x.verdict));
  return (
    <>
    <Modal title={`解析体检 · ${displayName(task.cat)}（${totalN} 题）`} onClose={onClose}
      footer={
        <>
          {st.phase === 'running'
            ? <button className="btn btn-danger-solid" onClick={() => { abortRef.current = true; }}>停止</button>
            : <button className="btn btn-primary" disabled={!checkable.length || !task.datasetId} onClick={run}>
                <Icon name="doc" size={14} />{st.phase === 'done' ? '重新体检' : `开始体检（${checkable.length} 题有依据）`}
              </button>}
          <button className="btn" onClick={onClose}>关闭</button>
        </>
      }>
      <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--text-2)' }}>
        拿每道题的<b>原文依据（evidence）</b>与库切片纯文本比对，量化解析层有没有把原文读丢——重入库前后各跑一次，对比完整率即知换解析器是否有效。
        {!checkable.length && <b style={{ color: 'var(--error)' }}> 本任务没有带依据的题，无法体检（出题/上传考卷时带 evidence 字段）。</b>}
      </p>
      {st.phase === 'running' && (
        <div style={{ margin: '10px 0' }}>
          <div className="ev-progress"><div style={{ width: `${(st.done / totalN) * 100}%` }} /></div>
          <span className="muted" style={{ fontSize: 12 }}>逐题比对中 {st.done}/{totalN}（同文档切片只拉一次，已有缓存会很快）</span>
        </div>
      )}
      {entry && (
        <>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap', margin: '8px 0' }}>
            <div>
              <div className="muted" style={{ fontSize: 11.5 }}>证据完整率（单切片独立装下）</div>
              <div style={{ fontSize: 24, fontWeight: 800, color: (entry.fullRate ?? 0) >= 0.9 ? 'var(--success)' : '#b45309' }}>
                {entry.fullRate == null ? '—' : `${Math.round(entry.fullRate * 100)}%`}
              </div>
            </div>
            <div>
              <div className="muted" style={{ fontSize: 11.5 }}>在库率（含被切断，扩窗可救）</div>
              <div style={{ fontSize: 24, fontWeight: 800, color: (entry.inLibRate ?? 0) >= 0.9 ? 'var(--success)' : '#b45309' }}>
                {entry.inLibRate == null ? '—' : `${Math.round(entry.inLibRate * 100)}%`}
              </div>
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              可体检 {entry.checked}/{entry.total} 题 · {fmtTs(entry.at)}
              {viewed && <span className="badge badge-blue" style={{ marginLeft: 6 }}>历史记录</span>}
            </div>
            {viewed && (
              <button className="btn btn-sm" onClick={() => setViewAt(null)}>
                <Icon name="close" size={12} />退出查看{st.phase === 'done' ? '，回本次结果' : ''}
              </button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
            {EV_BATCH_GROUPS.map((g) => {
              const n = entry.groups.find((x) => x.k === g.k)?.n || 0;
              return n ? <span key={g.k} className={`badge ${g.cls}`}>{g.txt} {n}</span> : null;
            })}
          </div>
        </>
      )}
      {shownResults.length > 0 && (
        <div style={{ maxHeight: '42vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {(problems.length ? problems : shownResults).map((x) => {
            const v = EV_VERDICT[x.verdict] || EV_VERDICT.none;
            return (
              <div key={x.id} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', fontSize: 12.5 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="ev-q-id">{x.id}</span>
                  <span className={`badge ${v.cls}`}>{v.txt}</span>
                  <span style={{ flex: 1, minWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={x.question}>{x.question}</span>
                  {['parse_loss', 'order_broken', 'table_broken'].includes(x.verdict) && x.docName && (
                    <button className="btn btn-sm" onClick={() => setReparseFor({ docName: x.docName })}>
                      <Icon name="refresh" size={12} />重入库
                    </button>
                  )}
                </div>
                <ParseMetricsBar pm={x.pm} />
                {x.note && <div className="muted" style={{ fontSize: 11.5, marginTop: 3 }}>{x.note}</div>}
              </div>
            );
          })}
          {problems.length > 0 && <div className="muted" style={{ fontSize: 11.5 }}>只列出 {problems.length} 道有问题的题；完整在库/被切断的题不逐条展开。</div>}
        </div>
      )}
      {/* 历史体检记录（2026-12-02 用户需求）：可查看完整报告、可删除；与上一条自动对比升降 */}
      {st.phase !== 'running' && hist.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>历史体检记录（{hist.length}）</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: '30vh', overflowY: 'auto' }}>
            {hist.map((h, i) => {
              const prev = hist[i + 1]; // 上一条（更早一次）
              const delta = prev && h.fullRate != null && prev.fullRate != null
                ? Math.round((h.fullRate - prev.fullRate) * 100) : null;
              const isViewing = viewAt === h.at;
              const isCurrent = st.phase === 'done' && st.entry?.at === h.at && viewAt == null;
              return (
                <div key={h.at} className={`rl-batch-item${isViewing || isCurrent ? ' active' : ''}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12.5 }}>
                  <Icon name="clock" size={13} style={{ color: 'var(--text-3)', flexShrink: 0 }} />
                  <span style={{ flexShrink: 0 }}>{fmtTs(h.at)}</span>
                  <span>完整率 <b style={{ color: (h.fullRate ?? 0) >= 0.9 ? 'var(--success)' : '#b45309' }}>
                    {h.fullRate == null ? '—' : Math.round(h.fullRate * 100) + '%'}</b></span>
                  <span className="muted">在库率 {h.inLibRate == null ? '—' : Math.round(h.inLibRate * 100) + '%'} · {h.checked}/{h.total} 题</span>
                  {delta != null && delta !== 0 && (
                    <span className={`badge ${delta > 0 ? 'badge-green' : 'badge-red'}`} title="与上一条记录相比">
                      {delta > 0 ? '↑' : '↓'}{Math.abs(delta)}pt
                    </span>
                  )}
                  {isCurrent && <span className="badge badge-blue">本次</span>}
                  <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button className="btn btn-sm" onClick={() => setViewAt(isViewing ? null : h.at)}>
                      <Icon name="eye" size={12} />{isViewing ? '收起' : '查看'}
                    </button>
                    <button className="btn btn-ghost btn-icon btn-sm" title="删除该体检记录" aria-label="删除该体检记录"
                      onClick={() => setDelAt(h.at)}>
                      <Icon name="trash" size={13} />
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {reparseFor && <ReparseModal datasetId={task.datasetId} docName={reparseFor.docName} onClose={() => setReparseFor(null)} />}
    </Modal>
    {/* Confirm 与主 Modal 平级（Fragment 包裹）：嵌套时点内层遮罩会冒泡触发外层 onClose 误关 */}
    {delAt != null && (
      <Confirm
        title="删除体检记录"
        message={`确定删除 ${fmtTs(delAt)} 这次体检记录吗？删除后无法恢复，与相邻记录的升降对比也会随之变化。`}
        onConfirm={doDelete}
        onClose={() => setDelAt(null)}
      />
    )}
    </>
  );
}

// ---------- 单题卡片（点开看期望/回答/判错依据） ----------
function QuestionCard({ row, defaultOpen = false, datasetId, selectable, selected, onToggleSelect }) {
  const [open, setOpen] = React.useState(defaultOpen);
  const { navigate } = useStore();
  const g = row.grade || {};
  // 最终结论：AI 终判优先（correct/partial/wrong），未复核的题用规则初判
  const v = row.llmGrade?.verdict;
  const state = v === 'correct' ? 'right' : v === 'partial' ? 'half' : v === 'wrong' ? 'wrong' : (g.correct ? 'right' : 'wrong');
  const stateBadge = {
    right: { cls: 'badge-green', txt: '✓ 答对', title: row.llmGrade ? (row.llmGrade.reason || 'AI 终判：语义一致') : '规则初判通过（关键数字与关键词齐全）' },
    half: { cls: 'badge-amber', txt: '½ 半对', title: row.llmGrade?.reason || 'AI 终判：部分一致，答对一部分但有缺漏，计 0.5 分' },
    wrong: { cls: 'badge-red', txt: '✗ 答错', title: row.llmGrade ? (row.llmGrade.reason || 'AI 终判：不一致') : '规则初判未通过，可点「AI 复核」确认是否误判' },
  }[state];
  return (
    <div
      className={`ev-q-card ${state}`}
      onClick={() => setOpen((v2) => !v2)}
      role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') setOpen((v2) => !v2); }}
    >
      <div className="ev-q-top">
        {selectable && (
          <input
            type="checkbox" className="checkbox" checked={!!selected}
            aria-label={`选中 ${row.id} 送调试台`}
            onClick={(e) => e.stopPropagation()}
            onChange={() => onToggleSelect?.(row.id)}
          />
        )}
        <span className="ev-q-id">{row.id}</span>
        {(() => { const qt = qtypeOf({ type: row.qtype }); const m = QTYPES[qt]; return (
          <span className={`badge ${m.badge}`} title={m.desc}>{m.short}</span>
        ); })()}
        <span className={`badge ${stateBadge.cls}`} title={stateBadge.title}>{stateBadge.txt}</span>
        {row.llmGrade
          ? <span className="badge badge-gray" title="已由 AI 语义终判">AI已判</span>
          : <span className="badge badge-gray" title="仅规则初判，尚未 AI 复核">规则判</span>}
        <span className={`badge ${g.citeHit ? 'badge-blue' : 'badge-gray'}`}>{g.citeHit ? '引用命中' : '引用未中'}</span>
        <span className="muted" style={{ marginLeft: 'auto', fontSize: 11.5 }}>{Math.round((row.ms || 0) / 1000)}s</span>
      </div>
      <div className="ev-q-text">{row.question}</div>
      {open && (
        <div className="ev-q-body">
          <div><b>期望：</b>{row.expected}</div>
          <div><b>回答：</b>{row.error ? `（出错：${row.error}）` : row.answer || '（空）'}</div>
          {row.llmGrade && (
            <div style={{ color: row.llmGrade.verdict === 'correct' ? 'var(--success)' : row.llmGrade.verdict === 'partial' ? '#b45309' : 'var(--error)' }}>
              <b>AI 终判：</b>{row.llmGrade.verdict === 'correct' ? '语义一致 ✓' : row.llmGrade.verdict === 'partial' ? '部分一致 ½' : '不一致 ✗'}
              {row.llmGrade.reason ? ` —— ${row.llmGrade.reason}` : ''}
            </div>
          )}
          {!g.correct && !row.error && (
            <div className="ev-q-why">
              <b>规则判错依据：</b>
              {g.notFound ? '库中未找到答案' : ''}
              {g.numMissed?.length ? ` 缺数字 ${g.numMissed.join('、')}` : ''}
              {g.kwMissed?.length ? ` 缺关键词 ${g.kwMissed.join('、')}` : ''}
              {` （覆盖率 ${Math.round((g.coverage || 0) * 100)}%`}
              {g.evCoverage != null ? `，原文覆盖 ${Math.round(g.evCoverage * 100)}%）` : '）'}
            </div>
          )}
          {row.targetDoc && <div className="muted" style={{ fontSize: 11.5 }}>目标文档：{row.targetDoc}</div>}
          {/* 2026-12-04 用户拍板：改写版本等增强过程信息从问答气泡挪到这里（质量评测才是看调试信息的地方） */}
          {row.enhMeta && (row.enhMeta.queries?.length > 1 || row.enhMeta.fusion?.enabled || row.enhMeta.expand?.expanded > 0) && (
            <div className="msg-enh-detail" style={{ marginTop: 6 }} onClick={(e) => e.stopPropagation()}>
              {row.enhMeta.queries?.length > 1 && (
                <div className="rl-enh-row">
                  <span className="muted" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>改写版本：</span>
                  <div className="rl-enh-queries">
                    {row.enhMeta.queries.map((q, i) => (
                      <span key={i} className={`rl-qchip${i === 0 ? ' orig' : ''}`} title={q}>{i === 0 ? '原问' : `改写${i}`}：{q}</span>
                    ))}
                  </div>
                </div>
              )}
              <div className="rl-enh-row muted" style={{ fontSize: 11.5 }}>
                {row.enhMeta.fusion?.enabled && <span>{row.enhMeta.fusion.paths} 路检索 → 融合 {row.enhMeta.fusion.candidates} 个候选（RRF）</span>}
                {row.enhMeta.expand?.expanded > 0 && <span>扩窗 {row.enhMeta.expand.expanded} 处 · 并入 {row.enhMeta.expand.merged || 0} · 补 {row.enhMeta.expand.chars_added || 0} 字</span>}
                {row.enhMeta.retrieve_ms != null && <span>检索 {Math.round(row.enhMeta.retrieve_ms / 100) / 10}s</span>}
              </div>
            </div>
          )}
          {/* 按钮顺序 = 归因顺序：先查解析层（证据在库吗），再查检索层（召回了吗） */}
          <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <EvidenceCheck row={row} datasetId={datasetId} />
            <button
              className="btn btn-sm"
              title="带这道题去检索调试台，看检索层召回了什么——分清「没召回」还是「召回了没答好」"
              onClick={(e) => {
                e.stopPropagation();
                navigate('retrieval', { query: row.question, dsIds: datasetId ? [datasetId] : [] });
              }}
            >
              <Icon name="search" size={13} />去调试台查召回
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- 任务详情：完成 → 卡片式汇总；进行中 → 测试中提示（完成自动切换） ----------
function TaskReport({ task, onRerun }) {
  const { stopEvalTask, resumeEvalTask, rerunEvalTask, generating, llmGradeTask, navigate, toast, startLabBatch } = useStore();
  const info = catInfo(task.cat);
  const rows = task.rows || [];
  const total = task.total || task.testsetItems?.length || 20;
  const correct = rows.filter((r) => r.grade?.correct).length;
  const cited = rows.filter((r) => r.grade?.citeHit).length;
  // AI 复核统计：已终判的题按 LLM 结论算（partial 记 0.5），未判的题沿用规则分
  const gradedRows = rows.filter((r) => r.llmGrade);
  const aiScore = rows.reduce((s, r) => {
    if (r.llmGrade) return s + (r.llmGrade.verdict === 'correct' ? 1 : r.llmGrade.verdict === 'partial' ? 0.5 : 0);
    return s + (r.grade?.correct ? 1 : 0);
  }, 0);
  const aiAcc = rows.length ? aiScore / rows.length : 0;
  const rescued = rows.filter((r) => !r.grade?.correct && r.llmGrade?.verdict === 'correct').length;
  // 复核清单：最终结论非「答对」的题（含半对——半对也有缺漏值得看），AI 终判优先
  const wrong = rows.filter((r) => (r.llmGrade ? r.llmGrade.verdict !== 'correct' : !r.grade?.correct));
  // 三桶互斥计数：答对 + 半对 + 答错 = 总数（半对 = AI 终判「部分一致」，此前被漏计导致对不上总数）
  const aiCorrectN = rows.filter((r) => r.llmGrade?.verdict === 'correct').length;
  const aiPartialN = rows.filter((r) => r.llmGrade?.verdict === 'partial').length;
  const finalCorrectN = aiCorrectN + rows.filter((r) => !r.llmGrade && r.grade?.correct).length;
  const finalWrongN = rows.length - finalCorrectN - aiPartialN;
  const avgMs = rows.length ? rows.reduce((s, r) => s + (r.ms || 0), 0) / rows.length : 0;
  // 大圆环与总评：AI 复核过的题以终判为准，避免「卡片 AI判✓ 但圆环还算错」的矛盾
  const acc = rows.length ? aiScore / rows.length : 0;
  const [tab, setTab] = React.useState('wrong'); // wrong | all
  const [typeFilter, setTypeFilter] = React.useState(null); // null | fact | paraphrase | reasoning
  const [showEvBatch, setShowEvBatch] = React.useState(false); // P1-6 库级批量解析体检
  const [rerunning, setRerunning] = React.useState(false); // 重新测试：读考卷快照期间
  const [confirmRerun, setConfirmRerun] = React.useState(false);
  const [selectedIds, setSelectedIds] = React.useState(() => new Set()); // 勾选送调试台的题
  const toggleSelect = (id) => setSelectedIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  // 分题型统计（P0-2）：规则分与 AI 复核分并排；合格线参考——事实90% / 改写85% / 推理80%
  const TYPE_PASS = { fact: 0.9, paraphrase: 0.85, reasoning: 0.8 };
  const typeGroups = Object.keys(QTYPES).map((k) => {
    const rs = rows.filter((r) => qtypeOf({ type: r.qtype }) === k);
    if (!rs.length) return null;
    const ruleAcc = rs.filter((r) => r.grade?.correct).length / rs.length;
    const graded = rs.filter((r) => r.llmGrade);
    const aiS = rs.reduce((s, r) => {
      if (r.llmGrade) return s + (r.llmGrade.verdict === 'correct' ? 1 : r.llmGrade.verdict === 'partial' ? 0.5 : 0);
      return s + (r.grade?.correct ? 1 : 0);
    }, 0);
    return { k, n: rs.length, ruleAcc, aiAcc: aiS / rs.length, gradedN: graded.length };
  }).filter(Boolean);
  const multiType = typeGroups.length > 1;

  const download = () => {
    const payload = {
      category: task.cat, taskId: task.id, finishedAt: task.finishedAt ? new Date(task.finishedAt).toISOString() : null,
      enh: { rewrite: !!task.enhRewrite, window: task.enhWindow || 0 },
      total: rows.length, acc, ruleAcc: rows.length ? correct / rows.length : 0,
      counts: { correct: finalCorrectN, partial: aiPartialN, wrong: finalWrongN },
      cite: rows.length ? cited / rows.length : 0,
      aiAcc: gradedRows.length ? aiAcc : null, aiGraded: gradedRows.length,
      byType: typeGroups.map((g) => ({
        type: g.k, n: g.n, ruleAcc: g.ruleAcc, aiAcc: g.gradedN ? g.aiAcc : null, aiGraded: g.gradedN,
      })),
      results: rows.map((r) => ({
        id: r.id, type: qtypeOf({ type: r.qtype }), question: r.question, expected: r.expected, answer: r.answer,
        correct: r.grade?.correct, citeHit: r.grade?.citeHit, coverage: r.grade?.coverage,
        evCoverage: r.grade?.evCoverage, numMissed: r.grade?.numMissed, kwMissed: r.grade?.kwMissed,
        llmVerdict: r.llmGrade?.verdict || null, llmReason: r.llmGrade?.reason || null,
        finalVerdict: r.llmGrade ? r.llmGrade.verdict : (r.grade?.correct ? 'correct' : 'wrong'),
        refsCount: r.refsCount, ms: r.ms, error: r.error,
      })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `跑分结果_${task.cat}_${task.id}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  // 导出菜单（2026-12-02 用户需求）：评测结果 / 考卷 二选一。
  // 考卷用 resolveTestset 统一读取（自定义卷存内存、内置卷走 fetch），
  // 导出格式与"导入考卷"完全兼容（question/expected_answer 数组），可直接回灌复用。
  const [exportMenu, setExportMenu] = React.useState(false);
  const [exportingPaper, setExportingPaper] = React.useState(false);
  const exportMenuRef = useClickOutside(() => setExportMenu(false));
  const downloadPaper = async () => {
    setExportingPaper(true);
    try {
      const items = await resolveTestset(task);
      const blob = new Blob([JSON.stringify(items, null, 1)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `考卷_${task.testsetName || task.cat}_${task.id}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      toast(`考卷已导出（${items.length} 题），可在新建跑分任务里导入复用`);
    } catch (e) {
      toast(`考卷导出失败：${e.message}`, 'error');
    } finally { setExportingPaper(false); }
  };

  // 重新测试：同卷同参数新建一条任务整卷重跑，旧成绩保留做前后对比。
  // 用户场景（2026-12-02）：改完解析器/检索逻辑，想立刻验证效果，不该再手动去新建弹窗选一遍库和卷。
  // 注意：必须定义在下面所有 early return（进行中/失败态）之前——否则失败态分支引用会踩
  // TDZ（Cannot access 'rerunBtn' before initialization）导致整页白屏，实测已踩到。
  const doRerun = async () => {
    setConfirmRerun(false);
    setRerunning(true);
    try {
      const nid = await rerunEvalTask(task.id);
      if (nid) onRerun?.(nid); // 交父组件自动选中新任务，直接看进度
    } finally { setRerunning(false); }
  };
  // 失败任务可能一题未跑（如「库不存在」），此时更要能重测，故不按 rows 是否为空禁用
  const rerunBtn = (
    <button className="btn btn-sm btn-primary" disabled={rerunning}
      onClick={() => setConfirmRerun(true)}
      title="用同一份考卷、同一套参数新建任务整卷重跑（旧成绩保留）。改完解析器或检索逻辑后点它，立刻对比前后效果">
      <Icon name={rerunning ? 'refresh' : 'play'} size={13} className={rerunning ? 'spin' : ''} />
      {rerunning ? '准备考卷…' : '重新测试'}
    </button>
  );

  // 进行中 / 排队中：不展示汇总，只给"正在测试"提示 + 实时逐题流水
  if (task.status === 'running' || task.status === 'queued') {
    const isQueued = task.status === 'queued';
    return (
      <div className="card ev-report">
        <div className="ev-running-hero">
          <div className="big-icon"><Icon name={isQueued ? 'clock' : 'refresh'} size={28} className={isQueued ? '' : 'spin'} /></div>
          <h3>{isQueued ? '排队等待中' : '正在测试中…'}</h3>
          <p>
            {isQueued
              ? '前面还有任务在执行，轮到本任务后自动开跑。'
              : <>「{displayName(task.cat)}」正在逐题测试（第 {Math.min(rows.length + 1, total)} / {total} 题）。测试完成后<b>本页会自动展示成绩汇总</b>，你可以先去使用其他功能。</>}
            {!isQueued && generating && <><br /><span className="badge badge-amber" style={{ marginTop: 6 }}>智能问答优先，跑分让路中…</span></>}
          </p>
          {!isQueued && (
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', width: '100%', maxWidth: 420 }}>
              <div className="ev-progress"><div style={{ width: `${(rows.length / total) * 100}%` }} /></div>
              <span style={{ fontSize: 12.5, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>{rows.length} / {total}</span>
            </div>
          )}
          {!isQueued && (
            <button className="btn btn-danger-solid btn-sm" onClick={() => stopEvalTask(task.id)}>
              <Icon name="close" size={13} />停止本任务
            </button>
          )}
          {rows.length > 0 && (
            <div className="ev-live-list">
              {rows.slice(-6).map((r) => (
                <div key={r.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 8 }}>
                  <span className={`badge ${r.grade?.correct ? 'badge-green' : 'badge-red'}`}>{r.grade?.correct ? '✓' : '✗'}</span>
                  <span className="ev-q-id">{r.id}</span>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-2)' }}>{r.question}</span>
                  <span className="muted" style={{ fontSize: 11 }}>{Math.round((r.ms || 0) / 1000)}s</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 失败：错误提示
  if (task.status === 'error') {
    return (
      <div className="card card-pad ev-report">
        <Banner type="amber" icon="warn"
          action={
            <span style={{ display: 'inline-flex', gap: 8 }}>
              {rows.length > 0 && (
                <button className="btn btn-sm" onClick={() => resumeEvalTask(task.id)}>
                  <Icon name="play" size={13} />继续跑分（已完成 {rows.length} 题）
                </button>
              )}
              {rerunBtn}
            </span>
          }>
          <b>任务失败：</b>{task.error || '未知错误'}。{rows.length > 0 ? '已完成的结果保留，可继续跑剩余题；' : ''}修好问题后点「重新测试」整卷重跑。
        </Banner>
        {confirmRerun && (
          <Confirm
            title="重新测试这份考卷？"
            message={`将用同一份考卷（${total} 题）、同一套参数新建一条任务整卷重跑。本次记录会保留。`}
            confirmText="开始重测" danger={false}
            onConfirm={doRerun} onClose={() => setConfirmRerun(false)}
          />
        )}
      </div>
    );
  }

  // 完成 / 停止：卡片式汇总
  const verdict = acc >= 0.9 ? { txt: '优秀 · 检索质量过硬', bg: 'var(--success-soft)', fg: 'var(--success)' }
    : acc >= 0.7 ? { txt: '良好 · 少数错题值得复核', bg: 'var(--primary-soft)', fg: 'var(--primary)' }
      : acc >= 0.5 ? { txt: '及格 · 建议逐题复核错题', bg: 'var(--warning-soft)', fg: '#b45309' }
        : { txt: '待改进 · 错题较多', bg: 'var(--error-soft)', fg: 'var(--error)' };
  const base = tab === 'wrong' ? wrong : rows;
  const shown = typeFilter ? base.filter((r) => qtypeOf({ type: r.qtype }) === typeFilter) : base;

  // 批量送调试台：勾选题目 → 带题目+库跳转，调试台逐条自动测召回
  const shownIds = shown.map((r) => r.id);
  const selectedShown = shownIds.filter((id) => selectedIds.has(id));
  const allShownSelected = shown.length > 0 && selectedShown.length === shown.length;
  const toggleSelectAll = () => setSelectedIds((prev) => {
    const next = new Set(prev);
    if (allShownSelected) shownIds.forEach((id) => next.delete(id));
    else shownIds.forEach((id) => next.add(id));
    return next;
  });
  const sendToLab = () => {
    const picked = rows.filter((r) => selectedIds.has(r.id));
    if (!picked.length) { toast('先勾选要测召回的题目', 'error'); return; }
    if (!task.datasetId) { toast('该任务未关联知识库，无法定位检索范围', 'error'); return; }
    // 建全局后台批任务（执行器在 store，切页/关闭面板都不中断），再跳过去看进度
    startLabBatch(
      picked.map((r) => ({
        id: r.id, question: r.question, expected: r.expected, targetDoc: r.targetDoc || '',
        qtype: qtypeOf({ type: r.qtype }),
      })),
      {
        fromTask: task.id, cat: task.cat, testsetName: task.testsetName || '', dsIds: [task.datasetId],
        // 任务开了增强 → 批量测召回也走增强层，批名带标注
        enh: (task.enhRewrite || task.enhWindow > 0) ? { rewrite: !!task.enhRewrite, window: task.enhWindow || 0 } : null,
      },
    );
    navigate('retrieval', { dsIds: [task.datasetId] });
  };

  return (
    <div className="ev-report">
      <div className="ev-hero">
        <div title="每题得分：答对 1 分、半对 0.5 分、答错 0 分；已 AI 复核的题以终判为准，未复核的按规则初判计">
          <AccRing value={acc} />
        </div>
        <div className="ev-hero-stats">
          <div className="ev-hstat">
            <div className="k">{info?.icon} {displayName(task.cat)}</div>
            <div className="v" style={{ fontSize: 16 }}>{task.status === 'stopped' ? '已停止' : '测试完成'}</div>
            <div className="s">{fmtTs(task.finishedAt || task.createdAt)}{task.status === 'stopped' ? ` · 完成 ${rows.length}/${total} 题` : ''}{task.testsetName ? ` · ${paperName(task)}` : ''}</div>
            {enhLabel(task)
              ? <span className="badge badge-blue" style={{ marginTop: 4 }} title="本次跑分走了代理增强问答链路（检索增强后由大模型生成），与基线任务同卷对比即为 A/B">{enhLabel(task)}</span>
              : <span className="badge badge-gray" style={{ marginTop: 4 }}>基线模式</span>}
            {task.rerunOf && (
              <span className="badge badge-blue" style={{ marginTop: 4, marginLeft: 6 }}
                title="本次是同卷同参数重测，可与上一条任务的成绩直接对比（改解析器/检索逻辑前后的效果）">重测</span>
            )}
            <span className={`badge ${task.answerModel === 'local' ? 'badge-green' : 'badge-blue'}`} style={{ marginTop: 4, marginLeft: 6 }} title="本次跑分使用的回答模型环境（老任务实际均为云端模型）">{task.answerModel === 'local' ? '内网模型' : '云端模型'}</span>
            {task.useCache && <span className="badge badge-amber" style={{ marginTop: 4, marginLeft: 6 }} title="命中语义缓存秒回，非实时成绩">缓存</span>}
            <span className="ev-verdict" style={{ background: verdict.bg, color: verdict.fg }}>{verdict.txt}</span>
            {/* 重新测试：改完逻辑一键同卷重跑（旧记录保留做 A/B）；未跑完的另给「继续跑分」补剩余题 */}
            <div style={{ marginTop: 8, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {rerunBtn}
              {task.status === 'stopped' && rows.length < total && (
                <button className="btn btn-sm" onClick={() => resumeEvalTask(task.id)}
                  title={`保留已完成的 ${rows.length} 题结果，只跑剩余 ${total - rows.length} 题`}>
                  <Icon name="play" size={13} />继续跑分（剩 {total - rows.length} 题）
                </button>
              )}
            </div>
          </div>
          <div className="ev-hstat">
            <div className="k">答对 / 半对 / 答错</div>
            <div className="v">
              <span style={{ color: 'var(--success)' }} title="完全答对">{finalCorrectN}</span>
              <span className="muted" style={{ fontSize: 15 }}> / </span>
              <span style={{ color: aiPartialN ? '#b45309' : 'var(--text-3)' }} title="AI 判部分一致，计 0.5 分">{aiPartialN}</span>
              <span className="muted" style={{ fontSize: 15 }}> / </span>
              <span style={{ color: finalWrongN ? 'var(--error)' : 'var(--text-3)' }} title="答错">{finalWrongN}</span>
            </div>
            <div className="s">{finalCorrectN} + {aiPartialN} + {finalWrongN} = 共 {rows.length} 题{gradedRows.length < rows.length ? ` · ${rows.length - gradedRows.length} 题未AI复核（按规则初判计）` : ' · 已全部AI终判'}</div>
          </div>
          <div className="ev-hstat">
            <div className="k">AI 复核进度</div>
            <div className="v" style={{ color: gradedRows.length ? 'var(--primary)' : 'var(--text-3)' }}>
              {gradedRows.length ? `${gradedRows.length} / ${rows.length}` : '未复核'}
            </div>
            <div className="s">
              {gradedRows.length
                ? `已语义终判${rescued ? ` · 平反 ${rescued} 题规则误判` : ''}${gradedRows.length < rows.length ? ' · 可点「AI 复核（续判）」' : ' · 全部完成'}`
                : '点下方「AI 复核」语义终判'}
            </div>
          </div>
          <div className="ev-hstat">
            <div className="k">引用命中率</div>
            <div className="v" style={{ color: 'var(--success)' }}>{rows.length ? pct(cited / rows.length) : '—'}</div>
            <div className="s">{cited} 题引用指向目标文档</div>
          </div>
          <div className="ev-hstat">
            <div className="k">平均耗时</div>
            <div className="v">{(avgMs / 1000).toFixed(1)}s</div>
            <div className="s">每题检索 + 生成</div>
          </div>
        </div>
      </div>

      {multiType && (
        <div className="card card-pad" style={{ marginBottom: 10, padding: '12px 16px' }}>
          <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>分题型得分率（答对 1 分 / 半对 0.5 分；点卡片可只看该题型）</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {typeGroups.map((g) => {
              const m = QTYPES[g.k];
              const shownAcc = g.gradedN ? g.aiAcc : g.ruleAcc;
              const pass = shownAcc >= TYPE_PASS[g.k];
              const on = typeFilter === g.k;
              return (
                <button
                  key={g.k}
                  onClick={() => setTypeFilter(on ? null : g.k)}
                  title={`${m.desc} · 合格线 ${Math.round(TYPE_PASS[g.k] * 100)}%`}
                  style={{
                    flex: '1 1 150px', textAlign: 'left', cursor: 'pointer',
                    border: `1px solid ${on ? 'var(--primary)' : 'var(--border)'}`,
                    background: on ? 'var(--primary-soft)' : 'var(--bg)',
                    borderRadius: 10, padding: '10px 12px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={`badge ${m.badge}`}>{m.label}</span>
                    <span className="muted" style={{ fontSize: 11.5 }}>{g.n} 题</span>
                    <span className={`badge ${pass ? 'badge-green' : 'badge-red'}`} style={{ marginLeft: 'auto' }}>
                      {pass ? '达标' : `线 ${Math.round(TYPE_PASS[g.k] * 100)}%`}
                    </span>
                  </div>
                  <div style={{ fontSize: 20, fontWeight: 800, marginTop: 6, color: pass ? 'var(--success)' : 'var(--error)' }}>
                    {pct(shownAcc)}
                    <span className="muted" style={{ fontSize: 11.5, fontWeight: 400, marginLeft: 6 }}>
                      {g.gradedN ? 'AI复核分' : '规则分'}
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
                    规则 {pct(g.ruleAcc)}{g.gradedN ? ` · AI已判 ${g.gradedN}/${g.n}` : ' · 未AI复核'}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
        <button className={`btn btn-sm ${tab === 'wrong' ? 'btn-primary' : ''}`} onClick={() => setTab('wrong')}>
          待复核（{wrong.length}）
        </button>
        <button className={`btn btn-sm ${tab === 'all' ? 'btn-primary' : ''}`} onClick={() => setTab('all')}>
          全部题目（{rows.length}）
        </button>
        {/* 取消筛选按钮已移除（2026-12-02 用户拍板）：再点一次选中的题型卡片即取消，无需重复入口 */}
        <button
          className="btn btn-sm"
          disabled={!!task.llmGrading || !rows.length}
          onClick={() => llmGradeTask(task.id)}
          title="把期望答案与实际回答交给 chat 模型逐题语义终判，平反措辞不同导致的误判"
        >
          {task.llmGrading
            ? <><Icon name="refresh" size={13} className="spin" />AI 复核中 已判 {task.llmGrading.done}/{task.llmGrading.total - (task.llmGrading.skipped || 0)}</>
            : <><Icon name="check" size={13} />AI 复核{gradedRows.length && gradedRows.length < rows.length ? '（续判）' : ''}</>}
        </button>
        {(() => {
          // 口径说明：AI 复核是「全量语义终判」，但两类题判不了——请求失败没答案的、以及已判过的。
          // 分母若只显示可判题数，会和「全部题目（50）」对不上，故这里把差额讲清楚。
          const noAnswerN = rows.filter((r) => r.error || !r.answer).length;
          const judgedN = gradedRows.length;
          const pendingN = rows.length - judgedN - noAnswerN;
          if (!rows.length) return null;
          return (
            <span className="muted" style={{ fontSize: 11.5 }}
              title={`共 ${rows.length} 题 = 已终判 ${judgedN} + 待判 ${pendingN} + 无答案跳过 ${noAnswerN}`}>
              全量 {rows.length} 题：已判 {judgedN}
              {pendingN > 0 ? ` · 待判 ${pendingN}` : ''}
              {noAnswerN > 0 ? ` · ${noAnswerN} 题请求失败无答案（判不了）` : ''}
            </span>
          );
        })()}
        {gradedRows.length > 0 && !task.llmGrading && (
          <button className="btn btn-sm" onClick={() => llmGradeTask(task.id, { force: true })} title="忽略已有终判结果，全部重新复核">
            重新复核
          </button>
        )}
        <button className="btn btn-sm" disabled={!rows.length || !task.datasetId} onClick={() => setShowEvBatch(true)}
          title="库级解析体检：逐题核对原文依据是否完整在库，出证据完整率报告——重入库前后各跑一次对比升降（P1-6）">
          <Icon name="doc" size={13} />解析体检
        </button>
        {shown.length > 0 && (
          <>
            <span style={{ width: 1, height: 18, background: 'var(--border)', margin: '0 2px' }} />
            <button className="btn btn-sm" onClick={toggleSelectAll} title="选中/取消当前列表全部题目">
              {allShownSelected ? '取消全选' : `全选（${shown.length}）`}
            </button>
            <button className="btn btn-sm btn-primary" disabled={!selectedIds.size} onClick={sendToLab}
              title="把勾选的题送到检索调试台，逐条自动测试召回——分清「没召回」还是「召回了没答好」">
              <Icon name="search" size={13} />送调试台测召回{selectedIds.size ? `（${selectedIds.size}）` : ''}
            </button>
          </>
        )}
        <div className="ds-menu" ref={exportMenuRef} style={{ marginLeft: 'auto' }}>
          <button className="btn btn-sm" onClick={() => setExportMenu((v) => !v)} aria-expanded={exportMenu}
            title="选择导出内容：本次评测结果，或这份考卷（可导入复用）">
            <Icon name={exportingPaper ? 'refresh' : 'download'} size={13} className={exportingPaper ? 'spin' : ''} />导出 JSON
          </button>
          {exportMenu && (
            <div className="menu-pop" style={{ minWidth: 210 }}>
              <button onClick={() => { setExportMenu(false); download(); }}>
                <Icon name="chart" size={14} />评测结果（成绩 + 逐题判定）
              </button>
              <button onClick={() => { setExportMenu(false); downloadPaper(); }} disabled={exportingPaper}>
                <Icon name="file" size={14} />考卷（{total} 题，可导入复用）
              </button>
            </div>
          )}
        </div>
      </div>
      {showEvBatch && <EvBatchModal task={task} onClose={() => setShowEvBatch(false)} />}
      {confirmRerun && (
        <Confirm
          title="重新测试这份考卷？"
          message={`将用同一份考卷（${total} 题）、同一套参数新建一条任务整卷重跑。本次成绩会保留，两次结果可直接对比——适合改完解析器或检索逻辑后验证效果。整卷重跑会重新消耗模型调用。`}
          confirmText="开始重测"
          danger={false}
          onConfirm={doRerun}
          onClose={() => setConfirmRerun(false)}
        />
      )}

      {shown.length === 0 ? (
        <div className="card card-pad" style={{ textAlign: 'center', padding: 36 }}>
          <div style={{ fontSize: 34, marginBottom: 8 }}>🎉</div>
          <b>全部答对，没有需要复核的题</b>
          <p className="muted" style={{ fontSize: 12.5, margin: '6px 0 0' }}>切到「全部题目」可查看每题的问答详情</p>
        </div>
      ) : (
        <div className="ev-q-cols">
          <div className="ev-q-col">
            {shown.filter((_, i) => i % 2 === 0).map((r) => (
              <QuestionCard key={r.id} row={r} datasetId={task.datasetId}
                selectable selected={selectedIds.has(r.id)} onToggleSelect={toggleSelect} />
            ))}
          </div>
          <div className="ev-q-col">
            {shown.filter((_, i) => i % 2 === 1).map((r) => (
              <QuestionCard key={r.id} row={r} datasetId={task.datasetId}
                selectable selected={selectedIds.has(r.id)} onToggleSelect={toggleSelect} />
            ))}
          </div>
        </div>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 12 }}>
        判分两层：规则粗筛（关键数字 + 关键词覆盖）+「AI 复核」语义终判（同义改写、单位换算不扣分）。每题最终只有一个结论：答对 1 分 / 半对 0.5 分 / 答错 0 分，三者相加 = 总题数；已 AI 复核的题以终判为准，未复核的按规则初判计。「待复核」列出所有非满分题（含半对）。
      </p>
    </div>
  );
}

// ---------- 任务卡片 ----------
function TaskCard({ task, active, onSelect, onDelete }) {
  const info = catInfo(task.cat);
  const [bg, fg] = info?.tint || ['#f8fafc', '#64748b'];
  const rows = task.rows || [];
  const total = task.total || task.testsetItems?.length || 20;
  // 与详情页口径一致：AI 终判优先（partial 记 0.5），未复核题沿用规则分
  const acc = rows.length
    ? rows.reduce((s, r) => s + (r.llmGrade
        ? (r.llmGrade.verdict === 'correct' ? 1 : r.llmGrade.verdict === 'partial' ? 0.5 : 0)
        : (r.grade?.correct ? 1 : 0)), 0) / rows.length
    : (task.summary?.acc ?? null);
  const statusBadge = {
    queued: <span className="badge badge-gray"><Icon name="clock" size={11} />排队中</span>,
    running: <span className="badge badge-blue"><span className="dot" />测试中 {rows.length}/{total}</span>,
    done: <span className="badge badge-green">✓ 已完成</span>,
    stopped: <span className="badge badge-amber">已停止 {rows.length}/{total}</span>,
    error: <span className="badge badge-red">失败</span>,
  }[task.status];

  return (
    <div
      className={`ev-task-card${active ? ' active' : ''}`}
      onClick={onSelect}
      role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') onSelect(); }}
      aria-label={`查看跑分任务 ${displayName(task.cat)}`}
    >
      {task.status !== 'running' && (
        <span className="ev-task-actions">
          {/* 齿轮「任务设置」已移除（2026-12-02 用户拍板）：改完设置已有结果不重算、
              也无法整卷重跑，实际用不上。要换参数就新建任务做同卷 A/B（新建弹窗里已有这些开关）。 */}
          <button
            className="btn btn-ghost btn-icon btn-sm"
            aria-label="删除该跑分记录"
            title="删除该跑分记录"
            onClick={(e) => { e.stopPropagation(); onDelete(); }}
          >
            <Icon name="trash" size={14} />
          </button>
        </span>
      )}
      <div className="ev-task-head">
        <div className="ev-task-icon" style={{ background: bg, color: fg }}>{info?.icon || '📚'}</div>
        <div style={{ minWidth: 0 }}>
          <div className="ev-task-name">{displayName(task.cat)}</div>
          <div className="ev-task-sub">{fmtTs(task.createdAt)} · {total} 题{task.testsetName ? ` · ${paperName(task)}` : ''}</div>
          {enhLabel(task) && <span className="badge badge-blue" style={{ marginTop: 3 }} title="本次跑分启用了检索增强，与基线任务同卷对比即为 A/B">{enhLabel(task)}</span>}
          {task.rerunOf && <span className="badge badge-gray" style={{ marginTop: 3, marginLeft: enhLabel(task) ? 6 : 0 }} title="同卷同参数重测，可与上一条成绩直接对比">重测</span>}
          <span className={`badge ${task.answerModel === 'local' ? 'badge-green' : 'badge-blue'}`} style={{ marginTop: 3, marginLeft: 6 }} title="本次跑分使用的回答模型环境（标注功能上线前的老任务实际均为云端模型，直接标云端）">{task.answerModel === 'local' ? '内网模型' : '云端模型'}</span>
          {task.useCache && <span className="badge badge-amber" style={{ marginTop: 3, marginLeft: 6 }} title="本次跑分命中语义缓存秒回，非实时成绩">缓存</span>}
        </div>
        <span style={{ marginLeft: 'auto' }}>{statusBadge}</span>
      </div>
      {task.status === 'running' || task.status === 'queued' ? (
        <div className="ev-task-foot">
          <div className="ev-progress"><div style={{ width: `${(rows.length / total) * 100}%` }} /></div>
          <span>{task.status === 'queued' ? '等待执行' : `${rows.length}/${total}`}</span>
        </div>
      ) : task.status === 'error' ? (
        <div className="ev-task-foot"><span style={{ color: 'var(--error)', fontSize: 12 }}>{task.error || '执行失败'}</span></div>
      ) : (
        <div className="ev-task-foot">
          <span className="ev-task-acc">{pct(acc)}</span>
          <span>得分率</span>
          <span style={{ marginLeft: 'auto' }} className="muted">引用 {pct(task.summary?.cite)}</span>
        </div>
      )}
    </div>
  );
}

// ---------- 出卷弹窗（2026-12-03 独立入口：给文档 → 出卷 → 导出，与跑分解耦） ----------
// 两条路都读【源文件】出题（扫描件/图片自动 OCR），与知识库解析结果无关——
// 入口从"新建跑分任务"里挪出来，就是为了消除"拿解析好的库出卷"的误解。
const GEN_ACCEPT = '.pdf,.docx,.xlsx,.pptx,.md,.markdown,.html,.htm,.txt,.png,.jpg,.jpeg,.gif,.bmp,.webp,.tiff,.tif';

function GenTestsetModal({ onClose }) {
  const { conn, categoryDatasets, loadDatasets, toast, genJob, startGenTestset } = useStore();
  const [mode, setMode] = React.useState('upload');   // upload | library
  const [files, setFiles] = React.useState([]);        // 上传的文档 File 列表
  const [dsId, setDsId] = React.useState('');          // 从库挑文档：选中的库
  const [docs, setDocs] = React.useState([]);          // 该库文档列表
  const [docsLoading, setDocsLoading] = React.useState(false);
  const [pickedDocs, setPickedDocs] = React.useState([]); // 勾选的文档名（空=全部）
  const [count, setCount] = React.useState(20);
  const [types, setTypes] = React.useState(['fact', 'paraphrase', 'reasoning']);
  const [err, setErr] = React.useState('');
  const [starting, setStarting] = React.useState(false);
  const [drag, setDrag] = React.useState(false);       // 拖拽悬停高亮
  const fileRef = React.useRef(null);

  React.useEffect(() => { if (conn.status === 'ok') loadDatasets(); }, [conn.status]); // eslint-disable-line
  const list = Array.isArray(categoryDatasets) ? categoryDatasets : [];

  // 选库后拉文档列表（供勾选；不勾=全库前10篇）
  React.useEffect(() => {
    if (!dsId) { setDocs([]); setPickedDocs([]); return; }
    let alive = true;
    setDocsLoading(true);
    (async () => {
      try {
        const data = await api.listDocuments(dsId, 1, 100, '');
        if (alive) setDocs(Array.isArray(data?.docs) ? data.docs : []);
      } catch { if (alive) setDocs([]); }
      finally { if (alive) setDocsLoading(false); }
    })();
    return () => { alive = false; };
  }, [dsId]);

  // 统一收文件：点选与拖拽共用。拖拽绕过 accept 属性，这里按八格式白名单再过滤一道
  const GEN_EXTS = GEN_ACCEPT.split(',');
  const addFiles = (list) => {
    const fs = Array.from(list || []);
    if (!fs.length) return;
    const bad = fs.filter((f) => !GEN_EXTS.some((ext) => f.name.toLowerCase().endsWith(ext)));
    const good = fs.filter((f) => GEN_EXTS.some((ext) => f.name.toLowerCase().endsWith(ext)));
    setErr(bad.length ? `已跳过不支持的文件：${bad.map((f) => f.name).join('、')}（支持 PDF/DOCX/XLSX/PPTX/Markdown/HTML/TXT/图片）` : '');
    if (!good.length) return;
    setFiles((prev) => {
      const next = [...prev];
      for (const f of good) {
        if (next.length >= 10) { setErr('单次最多 10 个文档'); break; }
        if (!next.some((x) => x.name === f.name && x.size === f.size)) next.push(f);
      }
      return next;
    });
  };
  const onFiles = (e) => { addFiles(e.target.files); e.target.value = ''; };
  const toggleType = (k) => setTypes((p) => (p.includes(k) ? p.filter((x) => x !== k) : [...p, k]));
  const toggleDoc = (name) => setPickedDocs((p) => (p.includes(name) ? p.filter((x) => x !== name) : [...p, name]));

  const start = async () => {
    if (!types.length) { setErr('请至少勾选一种题型'); return; }
    if (mode === 'upload' && !files.length) { setErr('请先选择要出题的文档'); return; }
    if (mode === 'library' && !dsId) { setErr('请选择知识库'); return; }
    setErr(''); setStarting(true);
    try {
      const qtypes = ['fact', 'paraphrase', 'reasoning'].filter((k) => types.includes(k));
      if (mode === 'upload') {
        // 上传出卷：卷名用第一个文件名（多文档加"等N篇"），不绑库
        const label = files.length > 1 ? `${files[0].name} 等${files.length}篇` : files[0].name;
        await startGenTestset({ dsId: '', dsName: label, count: Number(count) || 20, qtypes, files });
      } else {
        const ds = list.find((d) => d.id === dsId);
        await startGenTestset({ dsId, dsName: ds?.name || '', count: Number(count) || 20, qtypes, docNames: pickedDocs });
      }
      toast('出题任务已在后台启动，可关窗/切页/刷新，完成后点顶栏「出题完成」查看考卷');
      onClose();
    } catch (ex) {
      // 失败态已写入 genJob（Banner 会显示原因），关窗让用户直接看到
      onClose();
    } finally { setStarting(false); }
  };

  const running = genJob?.status === 'running';
  return (
    <Modal
      title="出卷 · 给文档出考卷"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={start} disabled={starting || running}>
            <Icon name="bolt" size={13} />{starting ? '启动中…' : running ? '已有出题任务进行中' : '开始出卷'}
          </button>
        </>
      }
    >
      <p style={{ margin: '0 0 10px', fontSize: 12.5, color: 'var(--text-3)', lineHeight: 1.7 }}>
        直接读<b>文档源文件</b>出题（扫描件/图片自动 OCR），与知识库解析结果无关。
        每题带逐字质检 + 双盲复核（另一模型遮答案重答，一致才收，不合格自动重出）。
        出完自动保存考卷，可导出 JSON。
      </p>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <button className={`btn btn-sm ${mode === 'upload' ? 'btn-primary' : ''}`} onClick={() => { setMode('upload'); setErr(''); }}>
          <Icon name="upload" size={12} />上传文档出卷
        </button>
        <button className={`btn btn-sm ${mode === 'library' ? 'btn-primary' : ''}`} onClick={() => { setMode('library'); setErr(''); }}>
          <Icon name="book" size={12} />从已有库挑文档
        </button>
      </div>

      {mode === 'upload' ? (
        <div className="field">
          <label>选择文档（支持 PDF / DOCX / XLSX / PPTX / Markdown / HTML / TXT / 图片，最多 10 个）</label>
          <input ref={fileRef} type="file" accept={GEN_ACCEPT} multiple style={{ display: 'none' }} onChange={onFiles} />
          <div
            className={`dropzone${drag ? ' drag' : ''}`}
            role="button"
            tabIndex={0}
            aria-label="上传文档出卷"
            onClick={() => fileRef.current?.click()}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileRef.current?.click(); }}
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); }}
          >
            <div className="dz-icon"><Icon name="upload" size={22} /></div>
            <b>拖拽文件到此处，或点击选择文件</b>
            <p>直接读源文件出题，扫描件/图片自动 OCR · 单次最多 10 个</p>
          </div>
          {files.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              {files.map((f, i) => (
                <div key={`${f.name}_${i}`} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, border: '1px solid var(--border)', borderRadius: 8, padding: '6px 10px' }}>
                  <Icon name="file" size={13} />
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                  <span className="muted" style={{ fontSize: 11 }}>{(f.size / 1024).toFixed(0)} KB</span>
                  <button className="btn btn-sm btn-ghost" onClick={() => setFiles((p) => p.filter((_, j) => j !== i))} title="移除">
                    <Icon name="close" size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="field">
          <label>选择知识库（出题仍读源文件，不用解析后的切片）</label>
          <select className="input" value={dsId} onChange={(e) => { setDsId(e.target.value); setPickedDocs([]); }}>
            <option value="">— 请选择 —</option>
            {list.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          {dsId && (
            docsLoading ? <Loading text="加载文档列表…" /> : (
              <div style={{ maxHeight: 180, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 8, marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="muted" style={{ fontSize: 11.5, display: 'flex', alignItems: 'center', gap: 8 }}>
                  不勾选＝全库前 10 篇；勾选则只出所选文档（上限 30 篇）
                  {docs.length > 0 && (
                    <button
                      className="btn btn-sm btn-ghost"
                      style={{ padding: '1px 8px', fontSize: 11 }}
                      onClick={() => setPickedDocs(pickedDocs.length === docs.length ? [] : docs.map((d) => d.name))}
                    >{pickedDocs.length === docs.length ? '取消全选' : `全选 ${docs.length} 篇`}</button>
                  )}
                </span>
                {docs.map((d) => (
                  <label key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
                    <input type="checkbox" checked={pickedDocs.includes(d.name)} onChange={() => toggleDoc(d.name)} style={{ accentColor: 'var(--primary)' }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
                  </label>
                ))}
              </div>
            )
          )}
        </div>
      )}

      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', margin: '10px 0' }}>
        <span style={{ fontSize: 12.5 }}>题型</span>
        {Object.entries(QTYPES).map(([k, m]) => (
          <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12.5, cursor: 'pointer' }} title={m.desc}>
            <input type="checkbox" checked={types.includes(k)} onChange={() => toggleType(k)} style={{ accentColor: 'var(--primary)' }} />
            {m.label}
          </label>
        ))}
        <span className="muted" style={{ fontSize: 11.5 }}>题数按勾选均分</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 12.5 }}>出题总数</span>
        <input type="number" min={1} max={60} value={count} onChange={(e) => setCount(e.target.value)}
          style={{ width: 64, fontSize: 12.5, padding: '3px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)' }} />
        <span className="muted" style={{ fontSize: 11.5 }}>上限 60</span>
      </div>
      {err && <p style={{ color: 'var(--error)', fontSize: 12.5, margin: '10px 0 0' }}>{err}</p>}
    </Modal>
  );
}

// ---------- P1-7 真实错题：Chat 👎 反馈 → 补正确答案 → 一键转考卷 ----------
// 离线考卷测不到真实使用的坏答案；这里把踩过的题收进考卷，让验收持续贴近实战。
function RealBadCases() {
  const { toast } = useStore();
  const [list, setList] = React.useState(() => loadFeedback());
  const [checked, setChecked] = React.useState(() => new Set());
  const [answers, setAnswers] = React.useState({});   // msgId -> 用户补的正确答案
  const [openId, setOpenId] = React.useState(null);   // 展开看现场（被踩回答+引用）
  const [converting, setConverting] = React.useState(false);
  const [showDone, setShowDone] = React.useState(false);
  const refresh = () => setList(loadFeedback());

  const stats = feedbackStats();
  const pending = list.filter((x) => x.rating === 'down' && !x.convertedTo);
  const done = list.filter((x) => x.rating === 'down' && x.convertedTo);
  const shown = showDone ? done : pending;
  const toggle = (id) => setChecked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const convert = () => {
    const picked = pending.filter((x) => checked.has(x.msgId));
    if (!picked.length) { toast('请先勾选要转考卷的错题', 'error'); return; }
    const missing = picked.filter((x) => !String(answers[x.msgId] || '').trim());
    if (missing.length) {
      toast(`还有 ${missing.length} 题没填正确答案——坏答案不能当标准答案，请展开补上`, 'error');
      setOpenId(missing[0].msgId);
      return;
    }
    setConverting(true);
    try {
      // 复用出卷规范化：question=原问题；expected_answer=用户修正；evidence=当时命中的首条切片
      const raw = picked.map((x, i) => {
        const ref = (x.refs || [])[0] || {};
        return {
          id: `R-${String(i + 1).padStart(3, '0')}`,
          question: x.question,
          expected_answer: String(answers[x.msgId]).trim(),
          target_doc: ref.document_name || '',
          evidence: ref.content || '',
          type: 'fact',
          category: '真实错题',
          badcase: { reason: x.reason, note: x.note || '', badAnswer: String(x.answer || '').slice(0, 400), at: x.msgTs || x.ts },
        };
      });
      const norm = normalizeTestset(raw, '真实错题');
      if (!norm.ok) { toast(`转考卷失败：${norm.error}`, 'error'); return; }
      const saved = saveCustomTestset({
        name: `真实错题·${picked.length}题卷 ${tsName()}`,
        cat: '真实错题', source: 'upload', items: norm.items, unbound: true,
      });
      markConverted(picked.map((x) => x.msgId), saved.id);
      setChecked(new Set()); setAnswers({});
      refresh();
      toast(`已转成考卷「${saved.name}」，新建跑分任务时任何库都可选它`);
    } finally { setConverting(false); }
  };

  const del = (msgId) => { removeFeedback(msgId); refresh(); setChecked((p) => { const n = new Set(p); n.delete(msgId); return n; }); };

  if (!stats.up && !stats.down) return null; // 没有任何反馈就不占版面
  return (
    <>
      <div className="section-title" style={{ marginTop: 26, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        真实错题（问答反馈 👍 {stats.up} · 👎 {stats.down} · 已转考卷 {stats.converted}）
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button className={`btn btn-sm ${!showDone ? 'btn-primary' : ''}`} onClick={() => setShowDone(false)}>待转（{pending.length}）</button>
          <button className={`btn btn-sm ${showDone ? 'btn-primary' : ''}`} onClick={() => setShowDone(true)}>已转（{done.length}）</button>
          {!showDone && pending.length > 0 && (
            <button className="btn btn-sm btn-primary" onClick={convert} disabled={converting} title="勾选错题并补上正确答案后，一键生成考卷（不绑库，任何库可选）">
              <Icon name="bolt" size={13} />转考卷（已勾 {checked.size}）
            </button>
          )}
        </span>
      </div>
      {shown.length === 0 ? (
        <Banner type="blue" icon="info">
          {showDone ? '还没有转过考卷的错题。' : '暂无待转错题——去智能问答页对不满意的回答点 👎，这里就会出现。'}
        </Banner>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
          {shown.map((x) => (
            <div key={x.msgId} className="card card-pad" style={{ padding: '10px 14px' }}>
              <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                {!showDone && (
                  <input type="checkbox" className="checkbox" style={{ marginTop: 3 }} checked={checked.has(x.msgId)} onChange={() => toggle(x.msgId)} aria-label="选择此错题" />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <b style={{ fontSize: 13.5 }}>{x.question || '（未记录到问题）'}</b>
                    <span className="badge badge-red">{fbReasonLabel(x.reason)}</span>
                    {x.convertedTo && <span className="badge badge-green">已转考卷</span>}
                    <span className="muted" style={{ fontSize: 11.5 }}>{x.sessionName} · {new Date(x.msgTs || x.ts).toLocaleString('zh-CN')}</span>
                  </div>
                  {x.note && <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>补充：{x.note}</div>}
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <button className="btn btn-sm" onClick={() => setOpenId(openId === x.msgId ? null : x.msgId)}>
                      {openId === x.msgId ? '收起现场 ▲' : '看现场 / 补正确答案 ▼'}
                    </button>
                    {!showDone && <button className="btn btn-sm btn-danger" onClick={() => del(x.msgId)} title="删除这条反馈记录"><Icon name="trash" size={12} />删除</button>}
                  </div>
                  {openId === x.msgId && (
                    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div style={{ background: 'var(--error-soft)', border: '1px solid #fecaca', borderRadius: 8, padding: '8px 12px', fontSize: 12.5, lineHeight: 1.7, whiteSpace: 'pre-wrap', maxHeight: 180, overflowY: 'auto' }}>
                        <b style={{ color: '#991b1b' }}>被踩的回答：</b>{x.answer || '（未找到内容·拒答）'}
                      </div>
                      {(x.refs || []).length > 0 && (
                        <div className="muted" style={{ fontSize: 12 }}>
                          当时命中切片：{x.refs.map((r, i) => <span key={i} className="badge badge-gray" style={{ marginRight: 4 }}>{r.document_name || '未知文档'}</span>)}
                        </div>
                      )}
                      {!showDone && (
                        <Field label="正确答案（必填，转考卷时作为标准答案）" hint={x.note ? '你踩时的补充说明可参考' : '按原文写，尽量含关键数字/条件'}>
                          <textarea
                            className="input" rows={2} maxLength={500}
                            value={answers[x.msgId] || ''}
                            onChange={(e) => setAnswers((p) => ({ ...p, [x.msgId]: e.target.value }))}
                            placeholder="这道题的正确答案应该是…"
                          />
                        </Field>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// 服务端已完成但本地没接管的考卷（代理重启/换浏览器场景）：
// latest 返回 done 且本地没有同名考卷时，给一条「领回考卷」提示，点了才保存（不悄悄写用户数据）。
function RecoverDoneGen() {
  const { toast } = useStore();
  const [cand, setCand] = React.useState(null);
  const [confirmDel, setConfirmDel] = React.useState(false);
  React.useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await api.genTestsetLatest();
        if (!alive || !r?.ok || r.status !== 'done' || !r.job_id) return;
        const st = await api.genTestsetStatus(r.job_id);
        if (!alive || st.status !== 'done' || !(st.items || []).length) return;
        // 已领过（同名考卷存在）则不再提示
        const name = `${st.category || r.category || '上传文档'}·`;
        const dup = loadCustomTestsets().some((c) => (c.name || '').startsWith(name) && c.items?.length === st.items.length);
        if (!dup) setCand({ job: r, items: st.items, errors: st.errors || [] });
      } catch { /* 服务端不可达则跳过 */ }
    })();
    return () => { alive = false; };
  }, []);
  if (!cand) return null;
  const claim = () => {
    const j = cand.job;
    const norm = normalizeTestset(cand.items, j.category || '上传文档');
    if (!norm.ok) { toast(`考卷领回失败：${norm.error}`, 'error'); setCand(null); return; }
    const qtypes = (j.qtypes || []).filter((k) => QTYPES[k]);
    const typeTag = (qtypes.length ? qtypes : ['fact']).map((k) => QTYPES[k]?.short || k).join('+');
    saveCustomTestset({
      name: `${j.category || '上传文档'}·${typeTag}卷 ${tsName()}`,
      cat: j.category || '', source: 'generated', items: norm.items, unbound: !j.datasetId,
    });
    toast(`已领回 ${norm.items.length} 道题，考卷已保存`);
    setCand(null);
  };
  // 删除：连服务端记录一起清掉（含上传原件），刷新后不再提示。区别于「忽略」只关本次提示。
  const doDelete = async () => {
    try {
      await api.genTestsetDelete(cand.job.job_id);
      toast('服务端考卷记录已删除');
    } catch (e) {
      toast(`删除失败：${e.message || e}`, 'error');
    }
    setCand(null);
  };
  return (
    <div style={{ marginBottom: 12 }}>
      {confirmDel && (
        <Confirm
          title="删除服务端考卷"
          message={`确定删除服务端的「${cand.job.category}」（${cand.items.length} 题）吗？出题记录与上传的原始文档将一并删除，不可恢复。本地已保存的考卷不受影响。`}
          onConfirm={doDelete}
          onClose={() => setConfirmDel(false)}
        />
      )}
      <Banner type="blue" icon="doc" action={
        <span style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-sm btn-primary" onClick={claim}><Icon name="check" size={13} />领回考卷</button>
          <button className="btn btn-sm" onClick={() => setCand(null)}>忽略</button>
          <button className="btn btn-sm btn-danger" onClick={() => setConfirmDel(true)} title="删除服务端这份考卷记录（含上传原件），刷新后不再提示"><Icon name="trash" size={13} />删除</button>
        </span>
      }>
        服务端有一份已出完的考卷「{cand.job.category}」（{cand.items.length} 题）尚未保存到本机——可能因代理重启错过了自动保存。
      </Banner>
    </div>
  );
}

// ---------- 页面 ----------
export default function EvalPage() {
  const { categoryDatasets, evalTasks, deleteEvalTask, genJob, genDone, consumeGenDone, dismissGenJob, cancelGenJob } = useStore();
  const [newOpen, setNewOpen] = React.useState(false);
  const [genOpen, setGenOpen] = React.useState(false);   // 独立出卷弹窗
  const [selectedId, setSelectedId] = React.useState(null);
  const [confirmDel, setConfirmDel] = React.useState(null);
  const [genPreview, setGenPreview] = React.useState(null);

  // 出题完成不自动弹窗（用户约定 2026-12-03）：只有带着「待查看」标记进入本页才弹。
  // 标记由 finalizeGenJob 写入，顶栏「出题完成」胶囊点击跳来时消费；直接切页进来也会消费。
  React.useEffect(() => {
    if (!genDone) return;
    const d = consumeGenDone();
    if (!d) return;
    const ts = loadCustomTestsets().find((c) => c.id === d.id);
    if (ts) setGenPreview({ id: ts.id, name: ts.name, items: ts.items });
  }, [genDone]); // eslint-disable-line

  // 默认选中：手动选择 > 运行中 > 最新一条
  const selected = evalTasks.find((t) => t.id === selectedId)
    || evalTasks.find((t) => t.status === 'running')
    || evalTasks[evalTasks.length - 1] || null;

  const sorted = [...evalTasks].reverse(); // 新任务在前

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>质量评测</h1>
          <div className="sub">用数据证明检索质量 · 多任务串行跑分 · 结果永久保存</div>
        </div>
        <div className="actions">
          <button className="btn" onClick={() => setGenOpen(true)} title="上传文档或从库挑文档出考卷（读源文件，与解析结果无关），出完可导出 JSON">
            <Icon name="bolt" size={15} />出卷
          </button>
          <button className="btn btn-primary" onClick={() => setNewOpen(true)}>
            <Icon name="play" size={15} />新建跑分任务
          </button>
        </div>
      </div>

      {genJob?.status === 'running' && (
        <div style={{ marginBottom: 12 }}>
          <Banner
            type="blue" icon="bolt"
            action={
              <button className="btn btn-sm btn-danger-solid" onClick={cancelGenJob} title="停止出题并清空本次记录（已生成的题目将被丢弃）">
                <Icon name="close" size={13} />停止出题
              </button>
            }
          >
            <b>后台出题中</b>：「{genJob.dsName}」正在生成考卷
            {genJob.qtypes?.length > 0 && <>（{genJob.qtypes.map((k) => QTYPES[k]?.short || k).join('+')}）</>}
            {genJob.pending
              ? <>，正在上传文档并发起任务…</>
              : <>，已完成 {genJob.doneTypes?.length || 0}/{genJob.qtypes?.length || 1} 类、{genJob.count || 0} 题。</>}
            {genJob.reviewing && <>正在对「{QTYPES[genJob.reviewing]?.short || genJob.reviewing}」做双盲复核（另一模型遮答案重答，一致才收）。</>}
            可随意切换页面或刷新，完成后自动保存考卷并弹出预览。
          </Banner>
        </div>
      )}
      {genJob?.status === 'error' && (
        <div style={{ marginBottom: 12 }}>
          <Banner
            type="amber" icon="warn"
            action={<button className="btn btn-sm" onClick={dismissGenJob}>知道了</button>}
          >
            <b>出题失败</b>：{genJob.error || '未知错误'}。可重新发起自动出题。
          </Banner>
        </div>
      )}
      <RecoverDoneGen />

      {evalTasks.length === 0 ? (
        <Banner type="blue" icon="info">
          还没有跑分记录。点「新建跑分任务」选择知识库（可多选），任务将按顺序后台执行，结果永久保存在本机，随时点开查看卡片式成绩汇总。
        </Banner>
      ) : (
        <>
          <div className="section-title">跑分任务（{evalTasks.length}）</div>
          <div className="ev-task-grid">
            {sorted.map((t) => (
              <TaskCard
                key={t.id}
                task={t}
                active={selected?.id === t.id}
                onSelect={() => {
                  setSelectedId(t.id);
                  // 点卡片自动滚到详情报告（2026-12-10 用户要求）：等报告挂载后滚入视野
                  setTimeout(() => {
                    document.getElementById('ev-task-report')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }, 60);
                }}
                onDelete={() => setConfirmDel(t)}
              />
            ))}
          </div>
          {selected && <div id="ev-task-report" style={{ scrollMarginTop: 12 }}><TaskReport key={selected.id + selected.status} task={selected} onRerun={(nid) => setSelectedId(nid)} /></div>}
        </>
      )}

      <RealBadCases />

      <div className="section-title" style={{ marginTop: 26 }}>历史实测基线（银行基准库 · 100 份文档 · 只读）</div>
      <div className="compare-grid" style={{ marginBottom: 16 }}>
        {BENCHMARK_RUNS.map((r) => (
          <div key={r.id} className="card card-pad" style={r.best ? { borderColor: 'var(--primary-border)', boxShadow: '0 0 0 3px rgba(37,99,235,0.08)' } : undefined}>
            <h3 className="card-title">
              {r.name}
              {r.best && <span className="badge badge-blue">当前最优</span>}
            </h3>
            <p className="card-sub">{r.note}</p>
            <div style={{ display: 'flex', gap: 24 }}>
              <div>
                <div className="muted" style={{ fontSize: 12 }}>答案正确率</div>
                <div style={{ fontSize: 24, fontWeight: 800, color: r.best ? 'var(--primary)' : 'var(--text)' }}>{pct(r.acc)}</div>
                <div className="m-bar" style={{ height: 6, borderRadius: 999, background: 'var(--border)', overflow: 'hidden', width: 120 }}>
                  <div style={{ height: '100%', width: `${r.acc * 100}%`, background: r.best ? 'var(--primary)' : 'var(--secondary)' }} />
                </div>
              </div>
              <div>
                <div className="muted" style={{ fontSize: 12 }}>引用命中率</div>
                <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--success)' }}>{pct(r.cite)}</div>
                <div className="m-bar" style={{ height: 6, borderRadius: 999, background: 'var(--border)', overflow: 'hidden', width: 120 }}>
                  <div style={{ height: '100%', width: `${(r.cite || 0) * 100}%`, background: 'var(--success)' }} />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="card card-pad">
        <h3 className="card-title"><Icon name="info" size={16} />实测结论</h3>
        <p className="card-sub" style={{ margin: 0, lineHeight: 1.9 }}>
          · <b>128 token 切片 + 0 重叠</b>为最优配置：切片过大（512）稀释检索精度，正确率跌至 68%；加 25% 重叠会因重复切片挤占检索席位，正确率降至 78%<br />
          · <b>本地检索链路</b>（Ollama bge-m3 + 本地 bge-reranker-v2-m3）正确率 92%，优于全云端 86%，且建库与检索数据不出内网<br />
          · 品类测试集已就绪：{categoryDatasets.length > 0 ? `${categoryDatasets.length} 个品类库` : '5 个品类库'} × 20 题，新建任务即可在线跑分
        </p>
      </div>

      {newOpen && <NewTaskModal onClose={() => setNewOpen(false)} />}
      {genOpen && <GenTestsetModal onClose={() => setGenOpen(false)} />}
      {genPreview && (
        <TestsetPreviewModal name={genPreview.name} items={genPreview.items} testsetId={genPreview.id} onClose={() => setGenPreview(null)} />
      )}
      {confirmDel && (
        <Confirm
          title="删除跑分记录"
          message={`确定删除「${displayName(confirmDel.cat)}」的这次跑分记录吗？${confirmDel.rows?.length || 0} 题的结果与汇总将被永久移除，此操作不可恢复。知识库与测试集不受影响。`}
          onConfirm={() => { deleteEvalTask(confirmDel.id); if (selectedId === confirmDel.id) setSelectedId(null); }}
          onClose={() => setConfirmDel(null)}
        />
      )}
    </main>
  );
}
