import React, { useEffect, useRef, useState } from 'react';
import Icon from './icons.jsx';
import { useStore } from './store.jsx';
import { Toasts, Banner } from './ui.jsx';
import DatasetsPage from './pages/Datasets.jsx';
import DatasetDetailPage from './pages/DatasetDetail.jsx';
import ChatPage from './pages/Chat.jsx';
import EvalPage from './pages/Eval.jsx';
import RetrievalLabPage from './pages/RetrievalLab.jsx';
import SettingsPage from './pages/Settings.jsx';

const NAV = [
  { id: 'datasets', label: '知识库', icon: 'database' },
  { id: 'chat', label: '智能问答', icon: 'chat' },
  { id: 'eval', label: '质量评测', icon: 'chart', badge: 'Pro' },
  { id: 'retrieval', label: '检索调试台', icon: 'search' },
  { id: 'settings', label: '模型设置', icon: 'settings' },
];

const TITLES = { datasets: '知识库管理', detail: '知识库详情', chat: '智能问答', eval: '质量评测', retrieval: '检索调试台', settings: '模型设置' };

// 「管」头像入口：跳转两家模型平台的余额/额度页（新标签页打开，需已登录对应平台）
const BALANCE_LINKS = [
  { name: '百炼平台', desc: '我的订阅 · 套餐额度', url: 'https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal' },
  { name: '硅基流动', desc: '余额充值 · 账户余额', url: 'https://cloud.siliconflow.cn/me/expansebill' },
];

function AdminBalanceMenu() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <div className="admin-wrap" ref={wrapRef}>
      <button
        className="avatar"
        title="账户与平台余额"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >管</button>
      {open && (
        <div className="admin-menu" role="menu">
          <div className="admin-menu-head">平台余额 · 新标签页打开</div>
          {BALANCE_LINKS.map((l) => (
            <a
              key={l.name}
              className="admin-menu-item"
              role="menuitem"
              href={l.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setOpen(false)}
            >
              <span className="admin-menu-name">{l.name}</span>
              <span className="admin-menu-desc">{l.desc}</span>
              <Icon name="link" size={13} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export default function App() {
  const { route, navigate, toasts, conn, boot, evalJob, evalTasks, genJob, genDone, labRunningBatch, openLabBatch } = useStore();
  const evalQueueLeft = (evalTasks || []).filter((t) => t.status === 'queued').length;
  const [sideOpen, setSideOpen] = useState(false);
  const activeNav = route.page === 'detail' ? 'datasets' : route.page;

  const go = (id) => { navigate(id); setSideOpen(false); };

  const pill = conn.status === 'ok'
    ? { cls: 'live', text: '已连接后端' }
    : conn.status === 'checking'
      ? { cls: '', text: '连接检测中…' }
      : { cls: 'down', text: '后端未连接' };

  return (
    <div className="app">
      {sideOpen && <div className="sidebar-mask" onClick={() => setSideOpen(false)} />}
      <aside className={`sidebar${sideOpen ? ' open' : ''}`}>
        <div className="brand">
          <div className="brand-logo"><Icon name="logo" size={20} /></div>
          <div>
            <div className="brand-name">灵犀 RAG</div>
            <div className="brand-sub">企业级知识引擎</div>
          </div>
        </div>
        <nav className="nav" aria-label="主导航">
          <div className="nav-label">工作台</div>
          {NAV.map((n) => (
            <button
              key={n.id}
              className={`nav-item${activeNav === n.id ? ' active' : ''}`}
              onClick={() => go(n.id)}
              aria-current={activeNav === n.id ? 'page' : undefined}
            >
              <Icon name={n.icon} size={17} />
              {n.label}
              {n.badge && <span className="nav-badge">{n.badge}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="upgrade-card">
            <h4><Icon name="spark" size={14} /> 本地推理 · 数据不出内网</h4>
            <p>Embedding 与 Rerank 均在内网本地运行，建库与检索数据不出内网。</p>
            <button onClick={() => go('settings')}>查看模型与连接</button>
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <button className="btn btn-ghost btn-icon mobile-menu-btn" onClick={() => setSideOpen(true)} aria-label="打开菜单">
            <Icon name="menu" size={18} />
          </button>
          <span className="topbar-title">{TITLES[route.page] || '灵犀 RAG'}</span>
          <div className="topbar-right">
            {genJob?.status === 'running' && route.page !== 'eval' && (
              <button
                className="demo-pill"
                style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
                onClick={() => navigate('eval')}
                title="点击查看出题进度"
              >
                <span className="dot" />
                {genJob.pending ? '出题发起中…' : <>出题中 {genJob.doneTypes?.length || 0}/{genJob.qtypes?.length || 1} 类 · {genJob.count || 0} 题</>}
              </button>
            )}
            {/* 出题完成待查看：点击跳评测页弹考卷预览（消费后消失）。这是用户明确要求的完成通知入口 */}
            {genDone && route.page !== 'eval' && (
              <button
                className="demo-pill live"
                style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
                onClick={() => navigate('eval')}
                title="点击查看刚出完的考卷"
              >
                <span className="dot" />出题完成 · 查看考卷
              </button>
            )}
            {/* 顶栏胶囊只显进行中任务的进度（用户约定 2026-12-03）：完成/失败即消失，结果去评测页看 */}
            {evalJob?.phase === 'running' && route.page !== 'eval' && (
              <button
                className="demo-pill"
                style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
                onClick={() => navigate('eval')}
                title="点击查看跑分进度"
              >
                <span className="dot" />跑分 {evalJob.rows.length}/{evalJob.total || evalJob.testsetItems?.length || 20}{evalQueueLeft > 0 ? ` · 排队${evalQueueLeft}` : ''}
              </button>
            )}
            {labRunningBatch && route.page !== 'retrieval' && (
              <button
                className="demo-pill"
                style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
                onClick={() => { openLabBatch(labRunningBatch.bid); navigate('retrieval'); }}
                title="批量测召回在后台继续跑，点击回到检索调试台看进度"
              >
                <span className="dot" />
                测召回 {labRunningBatch.items.filter((it) => it.status === 'done' || it.status === 'error').length}/{labRunningBatch.items.length}
              </button>
            )}
            <span className={`demo-pill ${pill.cls}`} role="status">
              <span className="dot" />
              {pill.text}
            </span>
            <AdminBalanceMenu />
          </div>
        </header>

        {conn.status === 'down' && (
          <div style={{ padding: '16px 24px 0', maxWidth: 1280, width: '100%', margin: '0 auto' }}>
            <Banner
              type="amber"
              icon="warn"
              action={
                <span style={{ display: 'flex', gap: 8 }}>
                  <button className="btn btn-sm" onClick={boot}><Icon name="refresh" size={13} />重新检测</button>
                  <button className="btn btn-sm btn-primary" onClick={() => navigate('settings')}>去配置连接</button>
                </span>
              }
            >
              <b>后端未连接</b>：{conn.error || '无法访问后端代理'}。请确认后端服务可达，或在设置页配置服务地址与 API Key。页面不会显示模拟数据。
            </Banner>
          </div>
        )}

        <div className="main-scroll" key={route.page}>
          {route.page === 'datasets' && <DatasetsPage />}
          {route.page === 'detail' && <DatasetDetailPage />}
          {route.page === 'chat' && <ChatPage />}
          {route.page === 'eval' && <EvalPage />}
          {route.page === 'retrieval' && <RetrievalLabPage />}
          {route.page === 'settings' && <SettingsPage />}
        </div>
      </div>

      <Toasts toasts={toasts} />
    </div>
  );
}
