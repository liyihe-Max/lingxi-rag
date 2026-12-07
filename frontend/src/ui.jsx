import React, { useEffect, useRef, useState } from 'react';
import Icon from './icons.jsx';
import { resolveRef } from './lib.js';

export function Modal({ title, onClose, children, footer, wide, movable }) {
  const ref = useRef(null);
  // 可移动+可调节大小（2026-12-07 用户拍板：解析方案弹窗）
  const [pos, setPos] = useState(null); // {x,y} 左上角；null=居中
  const [size, setSize] = useState(null); // {w,h}；null=默认
  const dragRef = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    const first = ref.current?.querySelector('input, select, textarea, button');
    first?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    if (!movable) return undefined;
    const onMove = (e) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.mode === 'move') {
        setPos({ x: Math.min(Math.max(0, d.x0 + e.clientX - d.mx), window.innerWidth - 120),
                 y: Math.min(Math.max(0, d.y0 + e.clientY - d.my), window.innerHeight - 60) });
      } else {
        setSize((p) => ({
          w: d.axis.includes('x') ? Math.min(Math.max(420, d.w0 + e.clientX - d.mx), window.innerWidth - 16) : (p?.w ?? d.w0),
          h: d.axis.includes('y') ? Math.min(Math.max(280, d.h0 + e.clientY - d.my), window.innerHeight - 16) : (p?.h ?? d.h0),
        }));
      }
    };
    const onUp = () => { dragRef.current = null; document.body.style.userSelect = ''; };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
  }, [movable]);
  const startDrag = (e) => {
    if (!movable || e.target.closest('button')) return;
    const r = ref.current.getBoundingClientRect();
    dragRef.current = { mode: 'move', mx: e.clientX, my: e.clientY, x0: r.left, y0: r.top };
    setPos({ x: r.left, y: r.top });
    document.body.style.userSelect = 'none';
    e.preventDefault();
  };
  const startResize = (e, axis = 'xy') => {
    const r = ref.current.getBoundingClientRect();
    dragRef.current = { mode: 'resize', axis, mx: e.clientX, my: e.clientY, w0: r.width, h0: r.height };
    if (!pos) setPos({ x: r.left, y: r.top });
    if (!size) setSize({ w: r.width, h: r.height });
    document.body.style.userSelect = 'none';
    e.preventDefault();
    e.stopPropagation();
  };
  const style = movable ? {
    position: 'fixed', margin: 0,
    ...(pos ? { left: pos.x, top: pos.y } : { left: '50%', top: '50%', transform: 'translate(-50%,-50%)' }),
    ...(size ? { width: size.w, height: size.h, maxWidth: 'none', maxHeight: 'none' } : {}),
  } : undefined;
  return (
    <div className="modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${wide ? ' wide' : ''}${movable ? ' movable' : ''}`} role="dialog" aria-modal="true" aria-label={title} ref={ref} style={style}>
        <div className="modal-head" onMouseDown={startDrag} style={movable ? { cursor: 'move' } : undefined}>
          <h3>{title}</h3>
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="关闭">
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
        {movable && (
          <>
            <div className="modal-resize right" onMouseDown={(e) => startResize(e, 'x')} title="拖拽调节宽度" />
            <div className="modal-resize bottom" onMouseDown={(e) => startResize(e, 'y')} title="拖拽调节高度" />
            <div className="modal-resize corner" onMouseDown={(e) => startResize(e, 'xy')} title="拖拽调节大小" />
          </>
        )}
      </div>
    </div>
  );
}

export function Confirm({ title, message, confirmText = '确认删除', onConfirm, onClose, danger = true }) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className={`btn ${danger ? 'btn-danger-solid' : 'btn-primary'}`} onClick={() => { onConfirm(); onClose(); }}>
            {confirmText}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <div style={{ width: 38, height: 38, borderRadius: 10, background: danger ? 'var(--error-soft)' : 'var(--primary-soft)', color: danger ? 'var(--error)' : 'var(--primary)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
          <Icon name={danger ? 'warn' : 'info'} size={20} />
        </div>
        <p style={{ margin: 0, fontSize: 13.5, color: 'var(--text-2)', lineHeight: 1.7 }}>{message}</p>
      </div>
    </Modal>
  );
}

export function Pagination({ page, pageSize, total, onChange }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const items = [];
  const push = (n) => items.push(n);
  if (pages <= 7) { for (let i = 1; i <= pages; i++) push(i); }
  else {
    push(1);
    if (page > 3) push('…');
    for (let i = Math.max(2, page - 1); i <= Math.min(pages - 1, page + 1); i++) push(i);
    if (page < pages - 2) push('…');
    push(pages);
  }
  return (
    <div className="pagination">
      <span className="pg-info">共 {total} 条 · 第 {page}/{pages} 页</span>
      <button className="pg-btn" disabled={page <= 1} onClick={() => onChange(page - 1)} aria-label="上一页">‹</button>
      {items.map((n, i) =>
        n === '…' ? <span key={`e${i}`} style={{ padding: '0 2px' }}>…</span> : (
          <button key={n} className={`pg-btn${n === page ? ' active' : ''}`} onClick={() => onChange(n)} aria-current={n === page ? 'page' : undefined}>{n}</button>
        )
      )}
      <button className="pg-btn" disabled={page >= pages} onClick={() => onChange(page + 1)} aria-label="下一页">›</button>
    </div>
  );
}

export function Toggle({ on, onChange, label, disabled }) {
  return (
    <button
      type="button"
      className={`toggle${on ? ' on' : ''}`}
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
    />
  );
}

// 状态映射来自 lib.docStatus：queued/pending/parsing/done/failed
export function StatusBadge({ status, progress }) {
  if (status === 'parsing') {
    const pctNum = Math.round((Number(progress) || 0) * 100);
    return (
      <span className="progress-line">
        <span className="badge badge-blue"><span className="dot" />解析中</span>
        <span className="progress"><div style={{ width: `${pctNum}%` }} /></span>
        {pctNum}%
      </span>
    );
  }
  const map = {
    queued: ['badge-amber', '排队中'],
    pending: ['badge-gray', '未开始'],
    done: ['badge-green', '已完成'],
    failed: ['badge-red', '失败'],
  };
  const [cls, label] = map[status] || map.pending;
  return <span className={`badge ${cls}`}><span className="dot" />{label}</span>;
}

export function Empty({ icon = 'database', title, desc, action }) {
  return (
    <div className="empty">
      <div className="empty-icon"><Icon name={icon} size={30} /></div>
      <h3>{title}</h3>
      <p>{desc}</p>
      {action}
    </div>
  );
}

export function Toasts({ toasts }) {
  return (
    <div className="toast-wrap" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.type}`}>
          <Icon name={t.type === 'error' ? 'warn' : 'check'} size={15} />
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function FileIcon({ name }) {
  const ext = (String(name || '').split('.').pop() || '').toLowerCase();
  const map = {
    pdf: ['#fef2f2', '#dc2626', 'PDF'], docx: ['#eff6ff', '#2563eb', 'DOC'], doc: ['#eff6ff', '#2563eb', 'DOC'],
    xlsx: ['#f0fdf4', '#16a34a', 'XLS'], xls: ['#f0fdf4', '#16a34a', 'XLS'], pptx: ['#fff7ed', '#ea580c', 'PPT'],
    md: ['#f5f3ff', '#7c3aed', 'MD'], txt: ['#f8fafc', '#64748b', 'TXT'], html: ['#fffbeb', '#d97706', 'HTML'],
    png: ['#fdf2f8', '#db2777', 'IMG'], jpg: ['#fdf2f8', '#db2777', 'IMG'], jpeg: ['#fdf2f8', '#db2777', 'IMG'],
  };
  const [bg, color, label] = map[ext] || ['#f8fafc', '#64748b', ext.slice(0, 3).toUpperCase() || 'FILE'];
  return <span className="file-icon" style={{ background: bg, color }}>{label}</span>;
}

// 引用角标位置规整（2026-12-07 用户拍板）：模型有时把 [ID:n] 插在词语/句子中间
// （如"国 [ID:0] 家公园"），渲染前挪到本句句末标点之后；只改渲染位置不改原文。
// 流式期间不规整（半句话还没写完，挪动会跳），完成后一次性规整。
export function normalizeCites(text) {
  const s = String(text || '');
  const PUNCT = '。！？；;!?';
  // 1) 摘出所有角标，记录原文位置；正文去掉角标
  const cites = [];
  let plain = '';
  let cursor = 0;
  const re = /\[ID:(\d+)\]/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    plain += s.slice(cursor, m.index);
    cites.push({ id: m[1], plainPos: plain.length });
    cursor = m.index + m[0].length;
  }
  plain += s.slice(cursor);
  if (!cites.length) return s;
  // 2) 每个角标归属句子：plainPos 之前最近的句末标点/换行 = 上一句结尾；
  //    若角标紧跟句末标点（plainPos 前一字符是标点）归上一句；否则归"下一个句末标点"那句。
  const groups = new Map(); // anchor(插入坐标) -> Set(ids)
  const addG = (anchor, id) => {
    if (!groups.has(anchor)) groups.set(anchor, new Set());
    groups.get(anchor).add(id);
  };
  cites.forEach((c) => {
    const prevCh = c.plainPos > 0 ? plain[c.plainPos - 1] : '';
    if (PUNCT.includes(prevCh)) { addG(c.plainPos, c.id); return; }
    // 向前找本句结束标点（角标在句中/词中）
    let i = c.plainPos;
    while (i < plain.length && !PUNCT.includes(plain[i]) && plain[i] !== '\n') i++;
    addG(i < plain.length && PUNCT.includes(plain[i]) ? i + 1 : i, c.id);
  });
  // 3) 重建：按 anchor 从后往前插入去重后的角标串
  const anchors = [...groups.keys()].sort((a, b) => b - a);
  let out = plain;
  anchors.forEach((a) => {
    const ids = [...groups.get(a)];
    out = out.slice(0, a) + ids.map((id) => `[ID:${id}]`).join('') + out.slice(a);
  });
  return out;
}

// 轻量 Markdown 渲染：段落、列表、粗体、行内代码、[ID:n] 引用角标。
// n 为 0 起下标（兼容历史 1 起）；refs 缺失时退化为纯文本 [n]，不报错。
export function Markdown({ text, refs, onCite, streaming, hotIdx = null }) {
  const shown = streaming ? (text || '') : normalizeCites(text);
  const inline = (s, keyBase) => {
    const parts = [];
    const regex = /(\*\*[^*]+\*\*|`[^`]+`|\[ID:\d+\])/g;
    let last = 0; let m; let k = 0;
    while ((m = regex.exec(s)) !== null) {
      if (m.index > last) parts.push(s.slice(last, m.index));
      const tok = m[0];
      if (tok.startsWith('**')) parts.push(<strong key={`${keyBase}-${k++}`}>{tok.slice(2, -2)}</strong>);
      else if (tok.startsWith('`')) parts.push(<code key={`${keyBase}-${k++}`}>{tok.slice(1, -1)}</code>);
      else {
        const idx = parseInt(tok.match(/\d+/)[0], 10);
        const ref = resolveRef(refs, idx);
        if (ref) {
          parts.push(
            <button key={`${keyBase}-${k++}`} className={`cite-chip${hotIdx === idx ? ' hot' : ''}`} onClick={() => onCite?.(ref, idx)} title={`查看引用 ${idx} 的切片原文`} aria-label={`引用 ${idx}`}>
              {idx}
            </button>
          );
        } else {
          parts.push(`[${idx}]`);
        }
      }
      last = m.index + tok.length;
    }
    if (last < s.length) parts.push(s.slice(last));
    return parts;
  };

  const blocks = [];
  const lines = shown.split('\n');
  let listBuf = [];
  let paraBuf = [];
  const flushPara = () => {
    if (paraBuf.length) { blocks.push({ type: 'p', text: paraBuf.join(' ') }); paraBuf = []; }
  };
  const flushList = () => {
    if (listBuf.length) { blocks.push({ type: 'ul', items: listBuf }); listBuf = []; }
  };
  lines.forEach((ln) => {
    const t = ln.trim();
    if (!t) { flushPara(); flushList(); return; }
    if (t.startsWith('- ')) { flushPara(); listBuf.push(t.slice(2)); return; }
    flushList();
    paraBuf.push(t);
  });
  flushPara(); flushList();

  return (
    <div>
      {blocks.map((b, i) =>
        b.type === 'p' ? (
          <p key={i}>{inline(b.text, `p${i}`)}</p>
        ) : (
          <ul key={i}>{b.items.map((it, j) => <li key={j}>{inline(it, `l${i}-${j}`)}</li>)}</ul>
        )
      )}
      {streaming && <span className="typing-cursor" />}
    </div>
  );
}

export function SearchBox({ value, onChange, placeholder }) {
  return (
    <div className="search-box">
      <Icon name="search" size={15} />
      <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
    </div>
  );
}

export function useClickOutside(onOut) {
  const ref = useRef(null);
  useEffect(() => {
    const fn = (e) => { if (ref.current && !ref.current.contains(e.target)) onOut(); };
    document.addEventListener('mousedown', fn);
    return () => document.removeEventListener('mousedown', fn);
  }, [onOut]);
  return ref;
}

export function Field({ label, required, hint, children }) {
  return (
    <div className="field">
      <label>{label}{required && <span className="req"> *</span>}</label>
      {children}
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

export function Banner({ type = 'blue', icon = 'info', children, action }) {
  return (
    <div className={`banner banner-${type}`}>
      <Icon name={icon} size={16} />
      <span style={{ flex: 1, minWidth: 200 }}>{children}</span>
      {action}
    </div>
  );
}

export function Loading({ text = '加载中…' }) {
  return (
    <div className="empty" style={{ padding: '40px 20px' }}>
      <div className="empty-icon"><Icon name="refresh" size={26} className="spin" /></div>
      <p style={{ margin: 0 }}>{text}</p>
    </div>
  );
}
