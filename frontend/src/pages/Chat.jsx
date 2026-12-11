import React, { useEffect, useRef, useState } from 'react';
import Icon from '../icons.jsx';
import * as api from '../api.js';
import { useStore } from '../store.jsx';
import { catInfo, displayName, refPage, CHAT_DEFAULTS } from '../lib.js';
import { Modal, Confirm, Field, Markdown, Loading, Toggle } from '../ui.jsx';
import { FB_REASONS, saveFeedback, removeFeedback, getFeedbackByMsg, fbReasonLabel } from '../feedback.js';



// 源文件预览（2026-12-04 用户拍板：溯源弹窗点文件名预览源文件）
// 2026-12-10 导出复用：知识库"空内容"文档点名字直接打开源文件核对
export function SourcePreviewModal({ cite, onClose }) {
  const { toast } = useStore();
  const [state, setState] = useState({ loading: true });
  const name = cite.document_name || cite.document_keyword || '未知文档';
  const ext = (name.split('.').pop() || '').toLowerCase();
  useEffect(() => {
    let url = null;
    let alive = true;
    (async () => {
      try {
        if (!cite.dataset_id || !cite.document_id) throw new Error('该引用缺少源文件定位信息');
        const r = await api.fetchDocRaw(cite.dataset_id, cite.document_id);
        url = r.url;
        if (!alive) { URL.revokeObjectURL(url); return; }
        setState({ loading: false, ...r });
      } catch (e) {
        if (alive) setState({ loading: false, error: e.message });
      }
    })();
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [cite.dataset_id, cite.document_id]);
  const isImg = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext);
  const isPdf = ext === 'pdf';
  const isText = state.text != null;
  const isOffice = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext);
  return (
    <Modal title={`源文件预览 · ${name}`} onClose={onClose} wide footer={
      <>
        {state.url && (
          <button className="btn" onClick={() => { const a = document.createElement('a'); a.href = state.url; a.download = name; a.click(); }}>
            <Icon name="download" size={13} />下载源文件
          </button>
        )}
        <button className="btn" onClick={onClose}>关闭</button>
      </>
    }>
      {state.loading ? (
        <p className="muted" style={{ fontSize: 13, textAlign: 'center', padding: 24 }}><Icon name="refresh" size={14} className="spin" style={{ verticalAlign: -2 }} /> 正在拉取源文件…</p>
      ) : state.error ? (
        <p style={{ fontSize: 13, color: 'var(--error)', textAlign: 'center', padding: 24 }}>{state.error}</p>
      ) : isImg ? (
        <img src={state.url} alt={name} style={{ maxWidth: '100%', maxHeight: '62vh', display: 'block', margin: '0 auto', borderRadius: 8 }} />
      ) : isPdf ? (
        <iframe src={state.url} title={name} style={{ width: '100%', height: '62vh', border: '1px solid var(--border)', borderRadius: 8 }} />
      ) : isText ? (
        <pre style={{ maxHeight: '62vh', overflow: 'auto', fontSize: 12.5, lineHeight: 1.7, whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: 12, margin: 0 }}>{state.text}</pre>
      ) : isOffice ? (
        <div style={{ textAlign: 'center', padding: 24 }}>
          <p className="muted" style={{ fontSize: 13 }}>Office 格式浏览器无法内嵌预览。用本机 Office/WPS 直接打开，或下载后查看。</p>
          {state.url && (
            <button className="btn btn-primary" style={{ marginTop: 10 }} onClick={() => {
              // 新标签打开 blob URL：浏览器按扩展名交给本机 Office/WPS（2026-12-10 用户要求"直接打开源文件"）
              const w = window.open(state.url, '_blank');
              if (!w) toast('弹窗被拦截，请改用「下载源文件」', 'error');
            }}>
              <Icon name="link" size={13} />用本机 Office 打开
            </button>
          )}
        </div>
      ) : (
        <div style={{ textAlign: 'center', padding: 24 }}>
          <p className="muted" style={{ fontSize: 13 }}>该格式暂不支持在线预览，请下载后查看。</p>
        </div>
      )}
    </Modal>
  );
}

function CiteModal({ cite, idx, onClose }) {
  const page = refPage(cite);
  const [preview, setPreview] = useState(false);
  const me = api.getSavedUser();
  const canPreview = me?.role === 'admin' || me?.role === 'developer' || (me?.role !== 'viewer' && me?.download !== false);
  return (
    <Modal title={`引用 [ID:${idx}] · 切片溯源`} onClose={onClose}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        {canPreview ? (
          <button className="badge badge-blue" style={{ cursor: 'pointer', border: '1px solid var(--primary-border)' }} title="点击预览源文件" onClick={() => setPreview(true)}>
            <Icon name="doc" size={12} />{cite.document_name || cite.document_keyword || '未知文档'}
          </button>
        ) : (
          <span className="badge badge-blue"><Icon name="doc" size={12} />{cite.document_name || cite.document_keyword || '未知文档'}</span>
        )}
        {page != null && <span className="badge badge-amber">第 {page} 页</span>}
        {cite.similarity != null && <span className="badge badge-gray">相似度 {Number(cite.similarity).toFixed(4)}</span>}
      </div>
      {preview && <SourcePreviewModal cite={cite} onClose={() => setPreview(false)} />}
      <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 10, padding: 14, fontSize: 13.5, lineHeight: 1.8, whiteSpace: 'pre-wrap' }}>
        {cite.content}
      </div>
      <p style={{ fontSize: 12, color: 'var(--text-3)', margin: '10px 0 0' }}>
        以上为知识库切片原文，回答中的对应论述均可在此溯源核验。
      </p>
    </Modal>
  );
}

function NewSessionModal({ onClose }) {
  const { categoryDatasets, createSession, toast } = useStore();
  const [name, setName] = useState('新会话');
  const [ids, setIds] = useState(categoryDatasets[0] ? [categoryDatasets[0].id] : []);
  const [saving, setSaving] = useState(false);
  const toggleDs = (id) => setIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const submit = async () => {
    setSaving(true);
    try { await createSession({ name: name.trim() || '新会话', datasetIds: ids }); onClose(); }
    catch (e) { toast(`创建失败：${e.message}`, 'error'); setSaving(false); }
  };
  return (
    <Modal
      title="新建会话"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={!ids.length || saving} onClick={submit}>
            {saving ? <Icon name="refresh" size={14} className="spin" /> : <Icon name="plus" size={14} />}创建会话
          </button>
        </>
      }
    >
      <Field label="会话名称" required>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
      </Field>
      <Field label="检索知识库（可多选）" required hint={`默认参数：top_n=${CHAT_DEFAULTS.top_n} · 阈值 ${CHAT_DEFAULTS.similarity_threshold} · 关键词权重 ${CHAT_DEFAULTS.keywords_similarity_weight}（实测最优）`}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 220, overflowY: 'auto' }}>
          {categoryDatasets.map((d) => (
            <label key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: `1px solid ${ids.includes(d.id) ? 'var(--primary-border)' : 'var(--border)'}`, background: ids.includes(d.id) ? 'var(--primary-soft)' : 'var(--bg)', borderRadius: 10, cursor: 'pointer', fontSize: 13 }}>
              <input type="checkbox" className="checkbox" checked={ids.includes(d.id)} onChange={() => toggleDs(d.id)} />
              <span>{catInfo(d.name)?.icon || '📚'}</span>
              <span style={{ flex: 1, fontWeight: 600 }}>{displayName(d.name)}</span>
              <span className="muted" style={{ fontSize: 12 }}>{d.chunk_count ?? 0} 切片</span>
            </label>
          ))}
        </div>
      </Field>
    </Modal>
  );
}


// P1-7 👎 原因选择弹窗：必选原因才算反馈成立；存完整现场供"真实错题"转考卷
// 会话编辑（2026-12-04 用户拍板）：改名+换知识库+检索参数。
// 知识库/参数仅管理员与可编辑可见可改；只读账号只能改名。
function RenameSessionModal({ session, onClose }) {
  const { updateSession, toast, categoryDatasets } = useStore();
  const role = api.getSavedUser()?.role;
  const canEditParams = role === 'admin' || role === 'developer' || role === 'editor';
  const [name, setName] = useState(String(session.name || '').replace(/-chat$/, ''));
  const [ids, setIds] = useState(session.dataset_ids || []);
  const [topN, setTopN] = useState(session.top_n ?? CHAT_DEFAULTS.top_n);
  const [threshold, setThreshold] = useState(session.similarity_threshold ?? 0);
  const [busy, setBusy] = useState(false);
  const toggleDs = (id) => setIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const submit = async () => {
    if (busy || !name.trim() || (canEditParams && !ids.length)) return;
    setBusy(true);
    try {
      const patch = { name: name.trim() };
      if (canEditParams) {
        const old = [...(session.dataset_ids || [])].sort().join(',');
        if ([...ids].sort().join(',') !== old) patch.dataset_ids = ids;
        if (topN !== (session.top_n ?? CHAT_DEFAULTS.top_n)) patch.top_n = topN;
        if (threshold !== (session.similarity_threshold ?? 0)) patch.similarity_threshold = threshold;
      }
      await updateSession(session.id, patch);
      onClose();
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title="编辑会话" onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" disabled={!name.trim() || (canEditParams && !ids.length) || busy} onClick={submit}>{busy ? '保存中…' : '保存'}</button>
      </>
    }>
      <Field label="会话名称" required>
        <input className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />
      </Field>
      {canEditParams && (
        <>
          <Field label="检索知识库（可多选）" required hint="改绑后下一轮问答即按新知识库检索；历史回答不变">
            <div className="ds-picker">
              {categoryDatasets.map((d) => (
                <label key={d.id} className={`ds-pick${ids.includes(d.id) ? ' on' : ''}`}>
                  <input type="checkbox" checked={ids.includes(d.id)} onChange={() => toggleDs(d.id)} />
                  <span>{displayName(d.name)}</span>
                </label>
              ))}
            </div>
          </Field>
          <div className="field-row">
            <Field label="top_n" hint="默认 8（与评测同口径）；广召回可调 20，但长上下文更慢">
              <input className="input" type="number" min={1} max={100} value={topN} onChange={(e) => setTopN(Math.max(1, Math.min(100, Number(e.target.value) || 20)))} />
            </Field>
            <Field label={`相似度阈值：${Number(threshold).toFixed(2)}`} hint="实测推荐 0，表示不过滤">
              <input type="range" min={0} max={1} step={0.05} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} style={{ width: '100%', accentColor: 'var(--primary)' }} aria-label="相似度阈值" />
            </Field>
          </div>
        </>
      )}
    </Modal>
  );
}

function DownReasonModal({ msg, question, sessionLabel, onClose, onSaved }) {
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const submit = () => {
    if (!reason) return;
    const refs = msg.refs || [];
    const saved = saveFeedback({
      msgId: msg.id, rating: 'down', reason, note: note.trim() || undefined,
      question: question || '', answer: msg.content || '',
      notFound: !!msg.notFound,
      refs: refs.slice(0, 5).map((r) => ({
        document_name: r.document_name || r.document_keyword || '',
        content: String(r.content || '').slice(0, 600),
      })),
      sessionName: sessionLabel || '', enhUsed: msg.enhUsed || null, msgTs: msg.ts || Date.now(),
    });
    if (saved) onSaved(saved);
    onClose();
  };
  return (
    <Modal
      title="这条回答哪里不对？"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" disabled={!reason} onClick={submit}>
            <Icon name="thumbdown" size={13} />记下这条错题
          </button>
        </>
      }
    >
      <p style={{ margin: '0 0 10px', fontSize: 12.5, color: 'var(--text-3)', lineHeight: 1.7 }}>
        问题、回答与引用切片会一起存到本机，稍后可在<b>质量评测 → 真实错题</b>里补上正确答案、一键转成考卷，让跑分持续贴近实战。
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
        {FB_REASONS.map((r) => (
          <label key={r.key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: `1px solid ${reason === r.key ? 'var(--primary-border)' : 'var(--border)'}`, background: reason === r.key ? 'var(--primary-soft)' : 'var(--bg)', borderRadius: 10, cursor: 'pointer', fontSize: 13 }}>
            <input type="radio" name="fb-reason" className="checkbox" checked={reason === r.key} onChange={() => setReason(r.key)} />
            <span style={{ fontWeight: 600 }}>{r.label}</span>
          </label>
        ))}
      </div>
      <Field label="补充说明（可选）" hint="比如正确答案应该是什么、原文在哪个文档——转考卷时能少打字">
        <textarea className="input" rows={2} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="正确答案应该是…" />
      </Field>
    </Modal>
  );
}

// 复制按钮（2026-12-04 用户拍板：问句和回答都要能一键复制）
async function copyText(text, toast) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      // http 非安全上下文降级：隐藏 textarea + execCommand
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('已复制到剪贴板');
  } catch {
    toast('复制失败，请手动选择文本复制', 'error');
  }
}

function CopyBtn({ text, toast, className = '' }) {
  if (!text) return null;
  return (
    <button className={`copy-btn ${className}`} onClick={() => copyText(text, toast)} title="复制" aria-label="复制">
      <Icon name="copy" size={13} />
    </button>
  );
}

function UserMessage({ msg }) {
  const { toast } = useStore();
  return (
    <div className="msg user">
      <div className="msg-avatar">我</div>
      <div className="msg-bubble">{msg.content}</div>
      <CopyBtn text={msg.content} toast={toast} className="copy-user" />
    </div>
  );
}

// 回答过程进度条（2026-12-04 用户拍板口径）：
// 排队=独立胶囊不进进度；轮到后→首字前=进度条+流光按真实事件推进；
// 首字到达=收满100%+0.4s淡出，正文接管。不报假百分比。
function AnswerProgress({ msg }) {
  // 进度值由 store 后台爬升写入 msg.progress（切页不丢）；本组件只渲染+管淡出
  const [gone, setGone] = useState(false);
  const hasText = !!msg.content;
  const hits = msg.meta?.hits || 0;
  const pct = hasText ? 100 : (msg.progress ?? 6);
  useEffect(() => {
    if (hasText) {
      const t = setTimeout(() => setGone(true), 450);
      return () => clearTimeout(t);
    }
  }, [hasText]);
  if (gone) return null;
  const fading = hasText;
  const stage = hasText ? 2 : hits > 0 ? 1 : 0;
  const labels = ['理解问题', '检索知识库'];
  // 思考过程描述（2026-12-07 用户拍板）：随真实阶段切换文案，淡入动画。
  // 增强链路用 enhMeta 真实信息（改写版本数/扩窗档位）；原生链路用通用描述。
  const enh = msg.enhMeta;
  const rewN = enh?.rewrite?.queries?.length || 0;
  const winN = enh?.expand?.window || 0;
  const desc = hasText ? '正在逐句组织答案，引用角标可点开核对原文…'
    : hits > 0 ? (winN > 0 ? `命中 ${hits} 个切片，正在带出相邻片段扩充上下文（前后各 ${winN}）…` : `命中 ${hits} 个切片，正在筛选最相关的证据…`)
    : rewN > 0 ? `已把问题改写成 ${rewN} 个检索版本，正在多路检索知识库…`
    : msg.enhUsed?.rewrite ? '正在把问题改写成多个规范检索版本…'
    : '正在理解问题，并在知识库中检索相关内容…';
  return (
    <div className={`ans-progress${fading ? ' fade' : ''}`}>
      <div className="ans-stages">
        {labels.map((l, i) => (
          <span key={l} className={`ans-stage${i < stage ? ' done' : i === stage ? ' on' : ''}`}>
            {i < stage ? '✓ ' : ''}{l}{i === 1 && hits > 0 ? ` · ${hits} 切片` : ''}
          </span>
        ))}
      </div>
      <div className="ans-desc" key={desc}>{desc}</div>
      <div className="ans-track">
        <div className="ans-fill" style={{ width: `${pct}%` }}>
          {!fading && <span className="ans-shine" />}
        </div>
      </div>
    </div>
  );
}

function AiMessage({ msg, question, sessionLabel, onCite, onRetry }) {
  const [panelOpen, setPanelOpen] = useState(false);
  // 切片↔角标联动（2026-12-07 用户拍板）：悬停被引用的切片时，正文对应角标变深
  const [hotIdx, setHotIdx] = useState(null);
  // P1-7 反馈：挂载时读 localStorage 恢复（刷新后按钮状态不丢）
  const [fb, setFb] = useState(() => getFeedbackByMsg(msg.id));
  const [downOpen, setDownOpen] = useState(false);
  const { toast } = useStore();
  const refs = msg.refs || [];
  const canFeedback = !msg.streaming && !msg.error && (msg.content || msg.notFound);
  const thumbUp = () => {
    if (fb?.rating === 'up') { removeFeedback(msg.id); setFb(null); return; }
    const saved = saveFeedback({
      msgId: msg.id, rating: 'up', question: question || '', answer: msg.content || '',
      sessionName: sessionLabel || '', enhUsed: msg.enhUsed || null, msgTs: msg.ts || Date.now(),
    });
    if (saved) { setFb(saved); toast('已记录 👍，感谢反馈'); }
  };
  const thumbDown = () => {
    if (fb?.rating === 'down') { removeFeedback(msg.id); setFb(null); toast('已撤销这条错题反馈'); return; }
    setDownOpen(true);
  };
  return (
    <div className="msg ai">
      <div className="msg-avatar"><Icon name="logo" size={16} /></div>
      <div style={{ maxWidth: '78%', minWidth: 0, flex: 1 }}>
        <div className="msg-bubble" style={{ maxWidth: '100%' }}>
          {msg.error ? (
            <div className="notfound-box" style={{ background: 'var(--error-soft)', borderColor: '#fecaca', color: '#991b1b' }}>
              <Icon name="warn" size={18} style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ flex: 1 }}>
                <b>请求失败</b>
                <div style={{ marginTop: 4, fontSize: 12.5 }}>{msg.error}</div>
                {msg.retryQuestion && (
                  <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={onRetry}>
                    <Icon name="refresh" size={13} />点击重试
                  </button>
                )}
              </div>
            </div>
          ) : msg.notFound ? (
            <div className="notfound-box">
              <Icon name="warn" size={18} style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                <b>知识库中未找到相关内容</b>
                <div style={{ marginTop: 4, fontSize: 12.5 }}>
                  当前所选知识库中没有与该问题匹配的切片。为避免误导，系统不会编造答案。建议：换个问法、在会话设置中扩大知识库范围，或先上传相关文档。
                </div>
              </div>
            </div>
          ) : msg.content ? (
            <Markdown text={msg.content} refs={refs} onCite={onCite} streaming={msg.streaming} hotIdx={hotIdx} />
          ) : msg.queueAhead > 0 ? (
            <span className="queue-box">
              <Icon name="clock" size={14} style={{ verticalAlign: -2 }} />
              正在排队中，前方有 <b>{msg.queueAhead}</b> 人 · 多人提问时全局按顺序回答，轮到后自动开始
            </span>
          ) : null}
          {msg.streaming && (msg.queueAhead || 0) === 0 && !msg.error && <AnswerProgress msg={msg} />}
          {!msg.streaming && !msg.error && (
            <div className="msg-foot">
              <span><Icon name="layers" size={12} style={{ verticalAlign: -2 }} /> 命中 {refs.length} 个切片</span>
              {(msg.meta?.cached || ((msg.meta?.ms || 0) > 0 && (msg.meta.ms < 500))) ? (
                // 缓存回放（2026-12-11 用户拍板）：命中后仅几十毫秒即返回，
                // 展示秒数会显示成 0 s 误导用户 → 只标命中，不给时间。
                // 兜底条件 ms<500：改动前的存量历史消息 meta 无 cached 标记，
                // 但真跑不可能 0.5s 出完答案，按回放展示（否则刷新后仍是 0 s）。
                <span title="该问题此前已问过，直接回放上次答案，未重新检索与生成">
                  <Icon name="bolt" size={12} style={{ verticalAlign: -2 }} /> 缓存命中
                </span>
              ) : (
                <span><Icon name="clock" size={12} style={{ verticalAlign: -2 }} /> {Math.round((msg.meta?.ms || 0) / 100) / 10} s
                  {(msg.meta?.queueMs || 0) >= 500 && (
                    <span className="muted" style={{ marginLeft: 4 }} title="回答耗时不含排队；此处补记排队等待">（含排队 {Math.round((msg.meta.queueMs) / 100) / 10} s）</span>
                  )}
                </span>
              )}
              {msg.stopped && <span className="badge badge-amber">已停止生成</span>}
              {msg.notFound && <span className="badge badge-amber">未找到 · 拒绝编造</span>}
              {canFeedback && (
                <span className="fb-btns">
                  {msg.content && <CopyBtn text={msg.content} toast={toast} />}
                  <button
                    className={`fb-btn${fb?.rating === 'up' ? ' on-up' : ''}`}
                    onClick={thumbUp}
                    title={fb?.rating === 'up' ? '点击撤销 👍' : '回答有帮助'}
                    aria-label="回答有帮助"
                  ><Icon name="thumbup" size={13} /></button>
                  <button
                    className={`fb-btn${fb?.rating === 'down' ? ' on-down' : ''}`}
                    onClick={thumbDown}
                    title={fb?.rating === 'down' ? `已记为错题（${fbReasonLabel(fb.reason)}），点击撤销` : '回答有问题，记为真实错题'}
                    aria-label="回答有问题"
                  ><Icon name="thumbdown" size={13} /></button>
                  {fb?.rating === 'down' && <span className="badge badge-red">已记错题 · {fbReasonLabel(fb.reason)}</span>}
                </span>
              )}
            </div>
          )}
          {downOpen && (
            <DownReasonModal
              msg={msg} question={question} sessionLabel={sessionLabel}
              onClose={() => setDownOpen(false)}
              onSaved={(saved) => { setFb(saved); toast('已记为真实错题，可在质量评测页转考卷'); }}
            />
          )}
          {/* 2026-12-04 用户拍板：问答气泡只留答案+引用（出处藏在角标/引用面板里），
              改写版本/RRF/扩窗等增强过程信息一律不在问答页出现——那是质量评测页的调试信息。
              enhMeta 仍随消息保存（feedback 溯源用），只是不渲染。 */}
        </div>
        {refs.length > 0 && !msg.streaming && (
          <div className="cite-panel">
            <button className="cite-panel-head" onClick={() => setPanelOpen((v) => !v)} aria-expanded={panelOpen}>
              <Icon name="link" size={13} />
              本次回答引用 {refs.length} 个切片
              <span style={{ marginLeft: 'auto' }}>{panelOpen ? '收起 ▲' : '展开 ▼'}</span>
            </button>
            {panelOpen && refs.map((r, i) => (
              <div key={r.id || i} className="cite-item" role="button" tabIndex={0} onClick={() => onCite(r, i)} onKeyDown={(e) => { if (e.key === 'Enter') onCite(r, i); }}
                onMouseEnter={() => setHotIdx(i)} onMouseLeave={() => setHotIdx(null)}>
                <span className="ci-idx">[ID:{i}]</span>
                <div style={{ minWidth: 0 }}>
                  <div className="ci-text">{r.content}</div>
                  <div className="ci-src">{r.document_name || r.document_keyword}{refPage(r) != null ? ` · 第 ${refPage(r)} 页` : ''}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function ChatPage() {
  const {
    conn, sessions, activeSessionId, setActiveSessionId, messages, deleteSession,
    sendMessage, stopGeneration, regenerate, retryMessage, generating, navigate, loadChats,
    chatEnh, setSessionEnh, datasets,
  } = useStore();
  const [input, setInput] = useState('');
  const [cite, setCite] = useState(null);
  const [delSession, setDelSession] = useState(null);
  const [renameSession, setRenameSession] = useState(null);
  const role = api.getSavedUser()?.role;
  const isAdmin = ['admin', 'developer'].includes(role);
  const canEnh = ['admin', 'developer', 'editor'].includes(role); // 只读不给检索增强（2026-12-04 拍板）
  const [outlineOpen, setOutlineOpen] = useState(false);
  // 双标记语义（2026-12-04 用户拍板 B 方案）：
  // selectedQ=深黑加粗（点击/默认最新，稳定不随滚动变）；readingQ=中灰微加粗（视口阅读位置）
  const [selectedQ, setSelectedQ] = useState(null);
  const [readingQ, setReadingQ] = useState(null);
  const [outlineLeft, setOutlineLeft] = useState(null);
  const [outlineHidden, setOutlineHidden] = useState(false);
  const outlinePanelRef = useRef(null);
  const outlineRef = useRef(null);
  const jumpRef = useRef(null);
  const [newSession, setNewSession] = useState(false);
  const [sideMobile, setSideMobile] = useState(false);
  const scrollRef = useRef(null);
  const taRef = useRef(null);

  const session = sessions.find((s) => s.id === activeSessionId) || sessions[0] || null;
  const list = session ? messages[session.id] || [] : [];
  const jumpTo = (id) => {
    setSelectedQ(id);
    jumpRef.current?.querySelector(`[data-mid="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  // 选中态默认最新一条；会话切换/新问句时同步（不随滚动变）
  useEffect(() => {
    const users = list.filter((m) => m.role === 'user');
    if (!users.length) { setSelectedQ(null); return; }
    setSelectedQ((prev) => (prev && users.some((u) => u.id === prev) ? prev : users[users.length - 1].id));
  }, [list.length, session?.id]);
  // 排队态判定（2026-12-04 用户拍板）：全局串行下，本浏览器正在生成的回答若不在
  // 当前会话（切去别的会话看），或当前会话末条正在排队 → 输入区显示「正在排队中」
  // 而非「停止生成」。N 来自后端全局队列前方人数。
  const lastAi = [...list].reverse().find((m) => m.role !== 'user');
  const queueingHere = !!lastAi?.streaming && (lastAi?.queueAhead || 0) > 0;
  const busyElsewhere = generating && !list.some((m) => m.role !== 'user' && m.streaming);
  // 全局找正在排队的消息（切会话后也能显示前方 N 人）
  const queuedMsg = Object.values(messages).flat().find((m) => m.role !== 'user' && m.streaming && (m.queueAhead || 0) > 0);
  // 会话级检索增强开关（P1-4 改写 / P1-5 扩窗）：两项全关＝原生会话链路
  const enh = (session && chatEnh[session.id]) || {};
  const enhOn = !!enh.rewrite || (enh.window > 0);
  const enhLabel = [enh.rewrite ? '查询改写' : null, enh.window > 0 ? `扩窗±${enh.window}` : null].filter(Boolean).join(' + ');
  const sessionLabel = session ? displayName(String(session.name || '').replace(/-chat$/, '')) : '智能问答';

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [list, generating]);

  // 大纲浮层收起判定：鼠标离开【面板或刻度列】才收。
  // 2026-12-04 修闪烁：面板打开时刻度列 display:none，鼠标在刻度列上移动时
  // 面板矩形判定认为"在外"→收起→刻度重现→mouseenter 又打开→循环闪烁。
  // 现把刻度列矩形并入保留区，并加 120ms 宽限防边界抖动。
  useEffect(() => {
    if (!outlineOpen) return;
    let closeTimer = 0;
    const onMove = (e) => {
      const inRect = (r) => r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      const panel = outlinePanelRef.current?.getBoundingClientRect();
      const ticks = outlineRef.current?.getBoundingClientRect();
      if (inRect(panel) || inRect(ticks)) {
        clearTimeout(closeTimer);
        return;
      }
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => setOutlineOpen(false), 120);
    };
    document.addEventListener('mousemove', onMove);
    return () => { clearTimeout(closeTimer); document.removeEventListener('mousemove', onMove); };
  }, [outlineOpen]);

  // 刻度列锚定正文列右缘+14px（2026-12-04 自省修正：原先钉在容器右缘，
  // 宽屏时离正文几百像素、窄屏时压滚动条。现随正文列宽动态定位，保持小段距离）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const main = el.parentElement;
      if (!main) return;
      // 锚定【实际内容右缘】+145px（2026-12-04 用户拍板间距）。
      // 窗口缩小时刻度左缘若即将碰到用户头像（「我」）右缘则隐藏刻度列。
      const blocks = el.querySelectorAll('.msg-bubble, .ans-progress, .cite-panel');
      let maxRight = 0;
      blocks.forEach((b) => { maxRight = Math.max(maxRight, b.getBoundingClientRect().right); });
      const inner = el.querySelector('.chat-inner');
      if (!maxRight && inner) maxRight = inner.getBoundingClientRect().right;
      const mainLeft = main.getBoundingClientRect().left;
      const left = maxRight - mainLeft + 145;
      let avatarRight = 0;
      el.querySelectorAll('.msg.user .msg-avatar').forEach((a) => {
        avatarRight = Math.max(avatarRight, a.getBoundingClientRect().right - mainLeft);
      });
      // 刻度列宽约20px；左缘与头像右缘间隙<8px 即隐藏
      setOutlineLeft(left);
      setOutlineHidden(avatarRight > 0 && left < avatarRight + 8);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // 流式生成时 bubble 宽度随内容长高/长宽变化，逐帧重锚（rAF 节流）
    let raf = 0;
    const onMut = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(measure); };
    const mo = new MutationObserver(onMut);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', measure);
    return () => { ro.disconnect(); mo.disconnect(); cancelAnimationFrame(raf); window.removeEventListener('resize', measure); };
  }, [list.length, session?.id]);

  // 当前问题高亮：滚动时取视口中心线以上最近的一条问句（WorkBuddy 式加粗当前项）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // 阅读位置只写 readingQ（中灰微加粗），不碰 selectedQ（深黑加粗）——双标记互不抢
    const onScroll = () => {
      const nodes = el.querySelectorAll('[data-mid]');
      if (!nodes.length) return;
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
      if (atBottom) {
        setReadingQ(nodes[nodes.length - 1].getAttribute('data-mid'));
        return;
      }
      const top = el.getBoundingClientRect().top;
      const bottom = top + el.clientHeight * 0.8;
      let cur = null;
      nodes.forEach((n) => {
        const r = n.getBoundingClientRect();
        if (r.top <= bottom && r.bottom >= top) cur = n.getAttribute('data-mid');
      });
      if (!cur) {
        const mid = top + el.clientHeight * 0.4;
        nodes.forEach((n) => { if (n.getBoundingClientRect().top <= mid) cur = n.getAttribute('data-mid'); });
      }
      setReadingQ(cur || nodes[0].getAttribute('data-mid'));
    };
    onScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [list.length, session?.id]);

  const send = (text) => {
    const t = (text ?? input).trim();
    if (!t || !session || generating || conn.status !== 'ok') return;
    sendMessage(session.id, t);
    setInput('');
    if (taRef.current) taRef.current.style.height = 'auto';
  };

  const onKey = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  if (conn.status !== 'ok') {
    return (
      <main className="page">
        <div className="card">
          {conn.status === 'checking' ? <Loading text="正在检测后端连接…" /> : (
            <div className="empty">
              <div className="empty-icon"><Icon name="warn" size={30} /></div>
              <h3>后端未连接</h3>
              <p>问答需要真实后端支持，不会显示模拟回答。请先配置连接。</p>
              <button className="btn btn-primary" onClick={() => navigate('settings')}>去配置连接</button>
            </div>
          )}
        </div>
      </main>
    );
  }

  return (
    <div className="chat-layout">
      {sideMobile && <div className="sidebar-mask" style={{ display: 'block' }} onClick={() => setSideMobile(false)} />}
      <aside className={`chat-side${sideMobile ? ' mobile-open' : ''}`}>
        <div className="chat-side-head">
          <button className="btn btn-primary" style={{ width: '100%' }} onClick={() => { setNewSession(true); setSideMobile(false); }}>
            <Icon name="plus" size={15} />新建会话
          </button>
        </div>
        <div className="session-list">
          {sessions.length === 0 && (
            <p className="muted" style={{ fontSize: 12.5, textAlign: 'center', padding: 16 }}>
              暂无会话<br />
              <button className="btn-link" onClick={loadChats}>重新加载</button>
            </p>
          )}
          {sessions.map((s) => (
            <div
              key={s.id}
              className={`session-item${session?.id === s.id ? ' active' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => { setActiveSessionId(s.id); setSideMobile(false); }}
              onKeyDown={(e) => { if (e.key === 'Enter') setActiveSessionId(s.id); }}
            >
              <Icon name="chat" size={14} />
              <span className="s-name">{s.name}</span>
              <button className="s-ren" onClick={(e) => { e.stopPropagation(); setRenameSession(s); }} aria-label={`编辑会话 ${s.name}`} title="编辑（改名/换知识库）">
                <Icon name="edit" size={13} />
              </button>
              <button className="s-del" onClick={(e) => { e.stopPropagation(); setDelSession(s); }} aria-label={`删除会话 ${s.name}`}>
                <Icon name="trash" size={13} />
              </button>
            </div>
          ))}
        </div>
      </aside>

      <div className="chat-main">
        <div className="chat-head">
          <button className="btn btn-ghost btn-icon mobile-menu-btn" onClick={() => setSideMobile(true)} aria-label="会话列表">
            <Icon name="menu" size={17} />
          </button>
          <span className="ch-title">{sessionLabel}</span>
          {/* 检索参数（top_n/阈值）仅管理员可见（2026-12-04 用户拍板） */}
          {session && isAdmin && (
            <span className="muted" style={{ fontSize: 12 }}>
              {(session.dataset_ids || []).length} 个知识库 · top_n {session.top_n ?? CHAT_DEFAULTS.top_n} · 阈值 {Number(session.similarity_threshold ?? 0).toFixed(2)}
            </span>
          )}
          {session && !isAdmin && (
            <span className="muted" style={{ fontSize: 12 }}>
              {(session.dataset_ids || []).length} 个知识库
            </span>
          )}
          {session && enhOn && (
            <span className="badge badge-blue" title="本会话已启用检索增强，走代理增强问答链路">增强：{enhLabel}</span>
          )}
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            {list.some((m) => m.role === 'user') && !generating && (
              <button className="btn btn-sm" onClick={() => regenerate(session.id)}><Icon name="refresh" size={13} />重新生成</button>
            )}
          </div>
        </div>

        {/* 问题大纲浮层（2026-12-04 用户拍板：替代历史记录按钮，参考 WorkBuddy 的
            右侧悬停刻度+悬停展开问题列表交互思路，自绘实现不抄代码/素材） */}
        {list.some((m) => m.role === 'user') && !outlineHidden && (
          <div className={`q-outline${outlineOpen ? ' open' : ''}`} ref={outlineRef}
            style={outlineLeft != null ? { left: outlineLeft, right: 'auto' } : undefined}
            onMouseEnter={() => setOutlineOpen(true)}>
            <div className="q-outline-ticks">
              {list.map((m) => m.role === 'user' ? (
                <button key={m.id} className={`q-tick${selectedQ === m.id ? ' active' : readingQ === m.id ? ' reading' : ''}`} title={m.content}
                  onClick={() => jumpTo(m.id)} />
              ) : null)}
            </div>
            <div className="q-outline-panel" ref={outlinePanelRef}>
              <div className="q-outline-head">本会话问题 · {list.filter((m) => m.role === 'user').length}</div>
              {list.map((m) => m.role === 'user' ? (
                <button key={m.id} className={`q-outline-item${selectedQ === m.id ? ' active' : readingQ === m.id ? ' reading' : ''}`}
                  onClick={() => jumpTo(m.id)}>
                  {m.content}
                </button>
              ) : null)}
            </div>
          </div>
        )}

        <div className="chat-scroll" ref={(el) => { scrollRef.current = el; jumpRef.current = el; }}>
          {list.length === 0 ? (
            <div className="chat-inner">
              <div className="chat-hero">
                <div className="hero-logo"><Icon name="logo" size={30} /></div>
                <h2>基于您的知识库，有据可查地回答</h2>
                <p>每个论述都带 [ID:n] 引用角标，点击即可溯源到切片原文 · 检索不到时明确告知，绝不编造</p>
                {session && (
                  <div className="hero-ds">
                    {(session.dataset_ids || []).map((id) => {
                      const d = datasets.find((x) => x.id === id);
                      return d ? <span key={id} className="hero-ds-chip">{displayName(d.name)}</span> : null;
                    })}
                  </div>
                )}
                <div className="hero-caps">
                  <span className="hero-cap"><Icon name="link" size={13} />引用可溯源</span>
                  <span className="hero-cap"><Icon name="shield" size={13} />检索不到拒答</span>
                  <span className="hero-cap"><Icon name="layers" size={13} />本地推理不出内网</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="chat-inner">
              {list.map((m, i) =>
                m.role === 'user' ? (
                  <div key={m.id} data-mid={m.id}><UserMessage msg={m} /></div>
                ) : (
                  <AiMessage
                    key={m.id}
                    msg={m}
                    question={m.retryQuestion || (list[i - 1]?.role === 'user' ? list[i - 1].content : '')}
                    sessionLabel={sessionLabel}
                    onCite={(ref, idx) => setCite({ ref, idx })}
                    onRetry={() => retryMessage(session.id, m.id)}
                  />
                )
              )}
            </div>
          )}
        </div>

        <div className="chat-input-wrap">
          {session && canEnh && (
            <div className="chat-enh-bar">
              <span className="rl-label">检索增强</span>
              <label className="chat-enh-item" title="让大模型把问题改写成 3 个检索版本（术语还原/换句式/关键词），分别检索后融合重排。主攻同义改写类，每题约多花 10-20 秒">
                <Toggle on={!!enh.rewrite} onChange={(v) => setSessionEnh(session.id, { rewrite: v })} label="问答启用查询改写" disabled={generating} />
                <span>查询改写</span>
              </label>
              <label className="chat-enh-item" title="命中小切片后自动带出同文档相邻切片，凑成更大上下文。主攻单文档推理类">
                <span>上下文扩窗</span>
                <select
                  className="input" style={{ width: 110, padding: '3px 6px', fontSize: 12 }}
                  value={enh.window || 0} disabled={generating}
                  onChange={(e) => setSessionEnh(session.id, { window: Number(e.target.value) })}
                  aria-label="上下文扩窗档位"
                >
                  <option value={0}>关闭</option>
                  <option value={1}>前后各 1</option>
                  <option value={2}>前后各 2</option>
                  <option value={3}>前后各 3</option>
                </select>
              </label>
              <span className="muted" style={{ fontSize: 11.5 }}>
                {enhOn ? '增强问答：检索更准但每题略慢' : '默认关闭＝与基线同链路'}
              </span>
            </div>
          )}
          <div className="chat-input-box">
            <textarea
              ref={taRef}
              rows={2}
              value={input}
              placeholder={session ? '输入问题，Enter 发送，Shift+Enter 换行…' : '请先新建会话'}
              disabled={!session}
              onChange={(e) => {
                setInput(e.target.value);
                e.target.style.height = 'auto';
                e.target.style.height = Math.min(140, e.target.scrollHeight) + 'px';
              }}
              onKeyDown={onKey}
              aria-label="问题输入框"
            />
            <div className="chat-input-actions">
              <span className="hint">
                <Icon name="shield" size={12} style={{ verticalAlign: -2 }} /> 回答仅基于所选知识库生成，支持引用溯源
              </span>
              {queueingHere ? (
                <span className="queue-pill"><Icon name="clock" size={13} />正在排队中，前方有 {lastAi.queueAhead} 人</span>
              ) : busyElsewhere ? (
                <span className="queue-pill">
                  <Icon name="clock" size={13} />
                  {queuedMsg ? <>正在排队中，前方有 {queuedMsg.queueAhead} 人</> : '正在排队中 · 其他会话回答占用中'}
                </span>
              ) : generating ? (
                <button className="btn btn-danger" onClick={stopGeneration}><Icon name="stop" size={14} />停止生成</button>
              ) : (
                <button className="btn btn-primary" onClick={() => send()} disabled={!input.trim() || !session}>
                  <Icon name="send" size={14} />发送
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {cite && <CiteModal cite={cite.ref} idx={cite.idx} onClose={() => setCite(null)} />}
      {renameSession && <RenameSessionModal session={renameSession} onClose={() => setRenameSession(null)} />}
      {newSession && <NewSessionModal onClose={() => setNewSession(false)} />}
      {delSession && (
        <Confirm
          title="删除会话"
          message={`确定删除会话「${delSession.name}」吗？全部消息记录将被清除，此操作不可恢复。`}
          onConfirm={() => deleteSession(delSession.id).catch(() => {})}
          onClose={() => setDelSession(null)}
        />
      )}
    </div>
  );
}
