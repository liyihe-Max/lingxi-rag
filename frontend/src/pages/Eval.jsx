import React from 'react';
import Icon from '../icons.jsx';
import { useStore } from '../store.jsx';
import { BENCHMARK_RUNS, displayName, catInfo, fmtTs } from '../lib.js';
import { Modal, Banner, Confirm } from '../ui.jsx';

const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);

// ---------- 新建任务弹窗：多选库批量入队，跨库串行执行 ----------
// 有封存测试集的库（与 public/testsets/*.json 同名）
const TESTSET_CATS = ['产品技术', '企业规章制度', '客服FAQ问答库', '法律法规', '经营分析数据库'];

function NewTaskModal({ onClose }) {
  const { conn, enqueueEval, evalTasks } = useStore();
  const cats = TESTSET_CATS;
  const [picked, setPicked] = React.useState([cats[0]]);
  const queuedCount = evalTasks.filter((t) => t.status === 'queued' || t.status === 'running').length;

  const toggle = (c) => setPicked((p) => (p.includes(c) ? p.filter((x) => x !== c) : [...p, c]));
  const start = () => { enqueueEval(picked); onClose(); };

  return (
    <Modal
      title="新建跑分任务"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={start} disabled={!picked.length || conn.status !== 'ok'}>
            <Icon name="play" size={14} />加入队列（{picked.length} 个库 · {picked.length * 20} 题）
          </button>
        </>
      }
    >
      <div className="field">
        <label>选择知识库（可多选，每库 20 题封存测试集）</label>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {cats.map((c) => {
            const info = catInfo(c);
            const on = picked.includes(c);
            return (
              <label
                key={c}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px',
                  border: `1px solid ${on ? 'var(--primary)' : 'var(--border)'}`,
                  background: on ? 'var(--primary-soft)' : 'var(--bg)',
                  borderRadius: 10, cursor: 'pointer', transition: 'all .15s',
                }}
              >
                <input type="checkbox" checked={on} onChange={() => toggle(c)} style={{ accentColor: 'var(--primary)' }} />
                <span style={{ fontSize: 17 }}>{info.icon}</span>
                <span style={{ fontWeight: 600, fontSize: 13.5 }}>{c}</span>
                <span className="badge badge-gray" style={{ marginLeft: 'auto' }}>20 题</span>
              </label>
            );
          })}
        </div>
      </div>
      <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--text-3)', lineHeight: 1.7 }}>
        多个任务<b>按加入顺序串行执行</b>（一个跑完自动跑下一个），全程后台运行，结果永久保存在本机浏览器，可随时删除。
        {queuedCount > 0 && <> 当前队列中还有 <b>{queuedCount}</b> 个任务。</>}
        跑分使用独立临时会话，智能问答提问时自动让路。
      </p>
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
          <div className="ev-ring-cap">答案正确率</div>
        </div>
      </div>
    </div>
  );
}

// ---------- 单题卡片（点开看期望/回答/判错依据） ----------
function QuestionCard({ row, defaultOpen = false }) {
  const [open, setOpen] = React.useState(defaultOpen);
  const g = row.grade || {};
  return (
    <div
      className={`ev-q-card ${g.correct ? 'right' : 'wrong'}`}
      onClick={() => setOpen((v) => !v)}
      role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') setOpen((v) => !v); }}
    >
      <div className="ev-q-top">
        <span className="ev-q-id">{row.id}</span>
        <span className={`badge ${g.correct ? 'badge-green' : 'badge-red'}`}>{g.correct ? '✓ 答对' : '✗ 答错'}</span>
        <span className={`badge ${g.citeHit ? 'badge-blue' : 'badge-gray'}`}>{g.citeHit ? '引用命中' : '引用未中'}</span>
        <span className="muted" style={{ marginLeft: 'auto', fontSize: 11.5 }}>{Math.round((row.ms || 0) / 1000)}s</span>
      </div>
      <div className="ev-q-text">{row.question}</div>
      {open && (
        <div className="ev-q-body">
          <div><b>期望：</b>{row.expected}</div>
          <div><b>回答：</b>{row.error ? `（出错：${row.error}）` : row.answer || '（空）'}</div>
          {!g.correct && !row.error && (
            <div className="ev-q-why">
              <b>判错依据：</b>
              {g.notFound ? '库中未找到答案' : ''}
              {g.numMissed?.length ? ` 缺数字 ${g.numMissed.join('、')}` : ''}
              {g.kwMissed?.length ? ` 缺关键词 ${g.kwMissed.join('、')}` : ''}
              {` （覆盖率 ${Math.round((g.coverage || 0) * 100)}%`}
              {g.evCoverage != null ? `，原文覆盖 ${Math.round(g.evCoverage * 100)}%）` : '）'}
            </div>
          )}
          {row.targetDoc && <div className="muted" style={{ fontSize: 11.5 }}>目标文档：{row.targetDoc}</div>}
        </div>
      )}
    </div>
  );
}

// ---------- 任务详情：完成 → 卡片式汇总；进行中 → 测试中提示（完成自动切换） ----------
function TaskReport({ task }) {
  const { stopEvalTask, generating } = useStore();
  const info = catInfo(task.cat);
  const rows = task.rows || [];
  const correct = rows.filter((r) => r.grade?.correct).length;
  const cited = rows.filter((r) => r.grade?.citeHit).length;
  const wrong = rows.filter((r) => !r.grade?.correct);
  const avgMs = rows.length ? rows.reduce((s, r) => s + (r.ms || 0), 0) / rows.length : 0;
  const acc = rows.length ? correct / rows.length : 0;
  const [tab, setTab] = React.useState('wrong'); // wrong | all

  const download = () => {
    const payload = {
      category: task.cat, taskId: task.id, finishedAt: task.finishedAt ? new Date(task.finishedAt).toISOString() : null,
      total: rows.length, acc, cite: rows.length ? cited / rows.length : 0,
      results: rows.map((r) => ({
        id: r.id, question: r.question, expected: r.expected, answer: r.answer,
        correct: r.grade?.correct, citeHit: r.grade?.citeHit, coverage: r.grade?.coverage,
        evCoverage: r.grade?.evCoverage, numMissed: r.grade?.numMissed, kwMissed: r.grade?.kwMissed,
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
              : <>「{displayName(task.cat)}」正在逐题测试（第 {Math.min(rows.length + 1, 20)} / 20 题）。测试完成后<b>本页会自动展示成绩汇总</b>，你可以先去使用其他功能。</>}
            {!isQueued && generating && <><br /><span className="badge badge-amber" style={{ marginTop: 6 }}>智能问答优先，跑分让路中…</span></>}
          </p>
          {!isQueued && (
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', width: '100%', maxWidth: 420 }}>
              <div className="ev-progress"><div style={{ width: `${(rows.length / 20) * 100}%` }} /></div>
              <span style={{ fontSize: 12.5, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>{rows.length} / 20</span>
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
        <Banner type="amber" icon="warn"><b>任务失败：</b>{task.error || '未知错误'}。可删除本记录后重新发起。</Banner>
      </div>
    );
  }

  // 完成 / 停止：卡片式汇总
  const verdict = acc >= 0.9 ? { txt: '优秀 · 检索质量过硬', bg: 'var(--success-soft)', fg: 'var(--success)' }
    : acc >= 0.7 ? { txt: '良好 · 少数错题值得复核', bg: 'var(--primary-soft)', fg: 'var(--primary)' }
      : acc >= 0.5 ? { txt: '及格 · 建议逐题复核错题', bg: 'var(--warning-soft)', fg: '#b45309' }
        : { txt: '待改进 · 错题较多', bg: 'var(--error-soft)', fg: 'var(--error)' };
  const shown = tab === 'wrong' ? wrong : rows;

  return (
    <div className="ev-report">
      <div className="ev-hero">
        <AccRing value={acc} />
        <div className="ev-hero-stats">
          <div className="ev-hstat">
            <div className="k">{info?.icon} {displayName(task.cat)}</div>
            <div className="v" style={{ fontSize: 16 }}>{task.status === 'stopped' ? '已停止' : '测试完成'}</div>
            <div className="s">{fmtTs(task.finishedAt || task.createdAt)}{task.status === 'stopped' ? ` · 完成 ${rows.length}/20 题` : ''}</div>
            <span className="ev-verdict" style={{ background: verdict.bg, color: verdict.fg }}>{verdict.txt}</span>
          </div>
          <div className="ev-hstat">
            <div className="k">答对 / 答错</div>
            <div className="v"><span style={{ color: 'var(--success)' }}>{correct}</span><span className="muted" style={{ fontSize: 15 }}> / </span><span style={{ color: wrong.length ? 'var(--error)' : 'var(--text-3)' }}>{wrong.length}</span></div>
            <div className="s">共 {rows.length} 题</div>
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

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
        <button className={`btn btn-sm ${tab === 'wrong' ? 'btn-primary' : ''}`} onClick={() => setTab('wrong')}>
          错题复核（{wrong.length}）
        </button>
        <button className={`btn btn-sm ${tab === 'all' ? 'btn-primary' : ''}`} onClick={() => setTab('all')}>
          全部题目（{rows.length}）
        </button>
        <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={download}>
          <Icon name="download" size={13} />导出 JSON
        </button>
      </div>

      {shown.length === 0 ? (
        <div className="card card-pad" style={{ textAlign: 'center', padding: 36 }}>
          <div style={{ fontSize: 34, marginBottom: 8 }}>🎉</div>
          <b>全部答对，没有错题</b>
          <p className="muted" style={{ fontSize: 12.5, margin: '6px 0 0' }}>切到「全部题目」可查看每题的问答详情</p>
        </div>
      ) : (
        <div className="ev-q-grid">
          {shown.map((r) => <QuestionCard key={r.id} row={r} />)}
        </div>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 12 }}>
        判分为规则式粗筛（关键数字 + 关键词覆盖 + 原文对照），错题建议点开人工复核；点击卡片展开期望答案与实际回答。
      </p>
    </div>
  );
}

// ---------- 任务卡片 ----------
function TaskCard({ task, active, onSelect, onDelete }) {
  const info = catInfo(task.cat);
  const [bg, fg] = info?.tint || ['#f8fafc', '#64748b'];
  const rows = task.rows || [];
  const acc = task.summary?.acc ?? (rows.length ? rows.filter((r) => r.grade?.correct).length / rows.length : null);
  const statusBadge = {
    queued: <span className="badge badge-gray"><Icon name="clock" size={11} />排队中</span>,
    running: <span className="badge badge-blue"><span className="dot" />测试中 {rows.length}/20</span>,
    done: <span className="badge badge-green">✓ 已完成</span>,
    stopped: <span className="badge badge-amber">已停止 {rows.length}/20</span>,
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
        <button
          className="btn btn-ghost btn-icon btn-sm ev-task-del"
          aria-label="删除该跑分记录"
          title="删除该跑分记录"
          onClick={(e) => { e.stopPropagation(); onDelete(); }}
        >
          <Icon name="trash" size={14} />
        </button>
      )}
      <div className="ev-task-head">
        <div className="ev-task-icon" style={{ background: bg, color: fg }}>{info?.icon || '📚'}</div>
        <div style={{ minWidth: 0 }}>
          <div className="ev-task-name">{displayName(task.cat)}</div>
          <div className="ev-task-sub">{fmtTs(task.createdAt)} · 20 题</div>
        </div>
        <span style={{ marginLeft: 'auto' }}>{statusBadge}</span>
      </div>
      {task.status === 'running' || task.status === 'queued' ? (
        <div className="ev-task-foot">
          <div className="ev-progress"><div style={{ width: `${(rows.length / 20) * 100}%` }} /></div>
          <span>{task.status === 'queued' ? '等待执行' : `${rows.length}/20`}</span>
        </div>
      ) : task.status === 'error' ? (
        <div className="ev-task-foot"><span style={{ color: 'var(--error)', fontSize: 12 }}>{task.error || '执行失败'}</span></div>
      ) : (
        <div className="ev-task-foot">
          <span className="ev-task-acc">{pct(acc)}</span>
          <span>正确率</span>
          <span style={{ marginLeft: 'auto' }} className="muted">引用 {pct(task.summary?.cite)}</span>
        </div>
      )}
    </div>
  );
}

// ---------- 页面 ----------
export default function EvalPage() {
  const { categoryDatasets, evalTasks, deleteEvalTask } = useStore();
  const [newOpen, setNewOpen] = React.useState(false);
  const [selectedId, setSelectedId] = React.useState(null);
  const [confirmDel, setConfirmDel] = React.useState(null);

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
          <button className="btn btn-primary" onClick={() => setNewOpen(true)}>
            <Icon name="play" size={15} />新建跑分任务
          </button>
        </div>
      </div>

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
                onSelect={() => setSelectedId(t.id)}
                onDelete={() => setConfirmDel(t)}
              />
            ))}
          </div>
          {selected && <TaskReport key={selected.id + selected.status} task={selected} />}
        </>
      )}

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
