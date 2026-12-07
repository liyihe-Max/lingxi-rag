import React, { useEffect, useRef, useState } from 'react';
import Icon from './icons.jsx';
import { resolveRef } from './lib.js';

export function Modal({ title, onClose, children, footer, wide }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    const first = ref.current?.querySelector('input, select, textarea, button');
    first?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="关闭">
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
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
  const re = /\[ID:\d+\]/g;
  const moves = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    const start = m.index, end = start + m[0].length;
    const before = s[start - 1] || '';
    const after = s[end] || '';
    // 已在句末标点后（前字符是标点）或行尾/段尾：不动
    if ('。！？；;!?'.includes(before) || after === '' || after === '\n') continue;
    // 找本句结束标点（跳过后续连续角标），把角标插到标点之后
    let i = end;
    while (i < s.length) {
      const ch = s[i];
      if ('。！？；;!?'.includes(ch)) { moves.push({ start, end, insertAt: i + 1 }); break; }
      if (ch === '\n') { moves.push({ start, end, insertAt: i }); break; }
      i++;
    }
    if (i >= s.length) moves.push({ start, end, insertAt: s.length });
  }
  if (!moves.length) return s;
  let out = '';
  let cursor = 0;
  const inserts = {};
  moves.forEach((mv) => {
    out += s.slice(cursor, mv.start);
    cursor = mv.end;
    (inserts[mv.insertAt] = inserts[mv.insertAt] || []).push(s.slice(mv.start, mv.end));
  });
  out += s.slice(cursor);
  // 从后往前插，避免位移
  const positions = Object.keys(inserts).map(Number).sort((a, b) => b - a);
  // 注意：out 已是删除角标后的文本，insertAt 基于原文坐标，需重建
  let rebuilt = '';
  cursor = 0;
  const orig = s;
  const removed = moves.map((mv) => [mv.start, mv.end]);
  const mapPos = (p) => {
    let shift = 0;
    removed.forEach(([a, b]) => { if (b <= p) shift += b - a; else if (a < p) shift += p - a; });
    return p - shift;
  };
  positions.forEach((p) => {
    const np = mapPos(p);
    rebuilt = out.slice(0, np) + inserts[p].join('') + out.slice(np);
    out = rebuilt;
  });
  return out;
}

// 轻量 Markdown 渲染：段落、列表、粗体、行内代码、[ID:n] 引用角标。
// n 为 0 起下标（兼容历史 1 起）；refs 缺失时退化为纯文本 [n]，不报错。
export function Markdown({ text, refs, onCite, streaming }) {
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
            <button key={`${keyBase}-${k++}`} className="cite-chip" onClick={() => onCite?.(ref, idx)} title={`查看引用 ${idx} 的切片原文`} aria-label={`引用 ${idx}`}>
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
