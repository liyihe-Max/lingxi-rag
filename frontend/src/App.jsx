import React, { useEffect, useRef, useState } from 'react';
import Icon from './icons.jsx';
import { useStore } from './store.jsx';
import * as api from './api.js';
import { Toasts, Banner, Modal, Field } from './ui.jsx';
import LoginPage from './pages/Login.jsx';
import DatasetsPage from './pages/Datasets.jsx';
import DatasetDetailPage from './pages/DatasetDetail.jsx';
import ChatPage from './pages/Chat.jsx';
import EvalPage from './pages/Eval.jsx';
import RetrievalLabPage from './pages/RetrievalLab.jsx';
import SettingsPage from './pages/Settings.jsx';
import CostPage from './pages/Cost.jsx';

const NAV = [
  { id: 'datasets', label: '知识库', icon: 'database' },
  { id: 'chat', label: '智能问答', icon: 'chat' },
  { id: 'eval', label: '质量评测', icon: 'chart', badge: 'Pro', devOnly: true },
  { id: 'retrieval', label: '检索调试台', icon: 'search', devOnly: true },
  { id: 'cost', label: '成本看板', icon: 'bolt', badge: 'Pro', adminOnly: true },
  { id: 'settings', label: '模型设置', icon: 'settings', adminOnly: true },
];

// 页面权限（2026-12-04 用户拍板）：质量评测+检索调试台仅开发者（内置 admin 账号）；
// 模型设置仅管理员及以上。菜单隐藏 + 路由拦截双保险；后端同款校验兜底。
const ADMIN_PAGES = new Set(['settings', 'cost']);
const DEV_PAGES = new Set(['eval', 'retrieval']);

const TITLES = { datasets: '知识库管理', detail: '知识库详情', chat: '智能问答', eval: '质量评测', retrieval: '检索调试台', cost: '成本看板', settings: '模型设置' };

// 「管」头像入口：跳转两家模型平台的余额/额度页（新标签页打开，需已登录对应平台）
const BALANCE_LINKS = [
  { name: '百炼平台', desc: '我的订阅 · 套餐额度', url: 'https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal' },
  { name: '硅基流动', desc: '余额充值 · 账户余额', url: 'https://cloud.siliconflow.cn/me/expansebill' },
];

function AdminBalanceMenu({ user, onLogout, onChangePw }) {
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
  const initial = String(user?.username || '管').slice(0, 1).toUpperCase();
  return (
    <div className="admin-wrap" ref={wrapRef}>
      <button
        className="avatar"
        title={`${user?.username || ''} · 账户菜单`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >{initial}</button>
      {open && (
        <div className="admin-menu" role="menu">
          <div className="admin-menu-head">
            {user?.username || '未登录'}
            <span className={`role-tag ${user?.role === 'admin' || user?.role === 'developer' ? 'admin' : ''}`}>
              {user?.role === 'developer' ? '开发者' : user?.role === 'admin' ? '管理员' : user?.role === 'viewer' ? '只读' : '可编辑'}
            </span>
          </div>
          <button className="admin-menu-item as-btn" role="menuitem" onClick={() => { setOpen(false); onChangePw(); }}>
            <span className="admin-menu-name">修改密码</span>
            <span className="admin-menu-desc">改后需重新登录</span>
          </button>
          <div className="admin-menu-sep" />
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
          <div className="admin-menu-sep" />
          <button className="admin-menu-item as-btn danger" role="menuitem" onClick={() => { setOpen(false); onLogout(); }}>
            <span className="admin-menu-name">退出登录</span>
          </button>
        </div>
      )}
    </div>
  );
}

// 修改密码弹窗：改成功后所有端 token 失效，回登录页
function ChangePwModal({ onClose, toast }) {
  const [oldPw, setOldPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    if (!oldPw || !newPw) { toast('请填写完整', 'error'); return; }
    if (newPw.length < 6) { toast('新密码至少 6 位', 'error'); return; }
    if (newPw !== newPw2) { toast('两次输入的新密码不一致', 'error'); return; }
    setBusy(true);
    try {
      await api.changePassword(oldPw, newPw);
      toast('密码已修改，请重新登录');
      api.clearAuth();
      window.dispatchEvent(new Event('lingxi-auth-expired'));
    } catch (e) {
      toast(`修改失败：${e.message}`, 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title="修改密码" onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? '提交中…' : '确认修改'}</button>
      </>
    }>
      <Field label="旧密码" required><input className="input" type="password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} autoComplete="current-password" /></Field>
      <Field label="新密码" required hint="至少 6 位；修改后所有设备需重新登录">
        <input className="input" type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" />
      </Field>
      <Field label="确认新密码" required><input className="input" type="password" value={newPw2} onChange={(e) => setNewPw2(e.target.value)} autoComplete="new-password" /></Field>
    </Modal>
  );
}

export default function App() {
  // P2-8 登录门禁：无 token 一律先见登录页；401（过期/改密/被删）广播后回登录页
  const [authUser, setAuthUser] = useState(() => (api.getToken() ? api.getSavedUser() : null));
  const [pwModal, setPwModal] = useState(false);
  useEffect(() => {
    const onExpired = () => setAuthUser(null);
    window.addEventListener('lingxi-auth-expired', onExpired);
    return () => window.removeEventListener('lingxi-auth-expired', onExpired);
  }, []);
  // 有 token 但本地没用户缓存（旧版本升级）：拉一次 /rag/me 补齐
  useEffect(() => {
    if (api.getToken() && !authUser) {
      api.me().then((r) => { if (r?.user) { api.setAuth(api.getToken(), r.user); setAuthUser(r.user); } }).catch(() => {});
    }
  }, []); // eslint-disable-line
  // 登录后从服务端拉用户数据（2026-12-07 迁服务端）：消息/考卷/跑分/反馈跨设备同步
  useEffect(() => {
    if (authUser?.id) {
      import('./sync.js').then(({ pullUserData }) => pullUserData(authUser.id)).catch(() => {});
    }
  }, [authUser?.id]);

  if (!authUser) {
    return <LoginPage onLogin={(u) => { setAuthUser(u); window.location.reload(); }} />;
  }
  return <AppShell authUser={authUser} onLogout={async () => {
    // 退出登录：正在进行的回答立即中断（abort 会让代理释放全局队列锁，不堵后面的人），
    // 内存消息随 reload 清空；服务端会话历史仍在 RAGFlow，重新登录可见。
    window.dispatchEvent(new Event('lingxi-stop-streams'));
    try { await api.logout(); } catch { /* 网络失败也照样清本地 */ }
    api.clearAuth();
    setAuthUser(null);
    window.location.reload();
  }} onChangePw={() => setPwModal(true)} pwModal={pwModal} closePw={() => setPwModal(false)} />;
}

function AppShell({ authUser, onLogout, onChangePw, pwModal, closePw }) {
  const { route, navigate, toasts, toast, conn, boot, evalJob, evalTasks, genJob, genDone, labRunningBatch, openLabBatch, dlNotice } = useStore();
  const evalQueueLeft = (evalTasks || []).filter((t) => t.status === 'queued').length;
  const [sideOpen, setSideOpen] = useState(false);
  const [upgradeDismissed, setUpgradeDismissed] = useState(() => {
    try { return localStorage.getItem('lingxi_upgrade_dismissed') === '1'; } catch { return false; }
  });
  const isDev = authUser?.role === 'developer';
  const isAdmin = isDev || authUser?.role === 'admin';
  // 误入受限页（旧路由/顶栏胶囊跳转）：一律弹回知识库页
  useEffect(() => {
    if (DEV_PAGES.has(route.page) && !isDev) {
      toast('该功能仅开发者可用', 'error');
      navigate('datasets');
    } else if (ADMIN_PAGES.has(route.page) && !isAdmin) {
      toast('该功能仅管理员可用', 'error');
      navigate('datasets');
    }
  }, [route.page, isAdmin, isDev]); // eslint-disable-line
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
          {NAV.filter((n) => (n.devOnly ? isDev : !n.adminOnly || isAdmin)).map((n) => (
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
        {/* 本地推理卡片仅开发者/管理员可见（2026-12-04 用户拍板）；右上角可关闭（本浏览器记住） */}
        {isAdmin && !upgradeDismissed && (
          <div className="sidebar-foot">
            <div className="upgrade-card">
              <button className="upgrade-close" aria-label="关闭卡片" title="关闭"
                onClick={() => { setUpgradeDismissed(true); try { localStorage.setItem('lingxi_upgrade_dismissed', '1'); } catch { /* ignore */ } }}>
                <Icon name="close" size={13} />
              </button>
              <h4><Icon name="spark" size={14} /> 本地推理 · 数据不出内网</h4>
              <p>Embedding 与 Rerank 均在内网本地运行，建库与检索数据不出内网。</p>
              <button onClick={() => go('settings')}>查看模型与连接</button>
            </div>
          </div>
        )}
      </aside>

      <div className="main">
        <header className="topbar">
          <button className="btn btn-ghost btn-icon mobile-menu-btn" onClick={() => setSideOpen(true)} aria-label="打开菜单">
            <Icon name="menu" size={18} />
          </button>
          <span className="topbar-title">{TITLES[route.page] || '灵犀 RAG'}</span>
          <div className="topbar-right">
            {isDev && genJob?.status === 'running' && route.page !== 'eval' && (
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
            {isDev && genDone && route.page !== 'eval' && (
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
            {isDev && evalJob?.phase === 'running' && route.page !== 'eval' && (
              <button
                className="demo-pill"
                style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
                onClick={() => navigate('eval')}
                title="点击查看跑分进度"
              >
                <span className="dot" />跑分 {evalJob.rows.length}/{evalJob.total || evalJob.testsetItems?.length || 20}{evalQueueLeft > 0 ? ` · 排队${evalQueueLeft}` : ''}
              </button>
            )}
            {isDev && labRunningBatch && route.page !== 'retrieval' && (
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
            <AdminBalanceMenu user={authUser} onLogout={onLogout} onChangePw={onChangePw} />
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
                  {isAdmin && <button className="btn btn-sm btn-primary" onClick={() => navigate('settings')}>去配置连接</button>}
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
          {isDev && route.page === 'eval' && <EvalPage />}
          {isDev && route.page === 'retrieval' && <RetrievalLabPage />}
          {isAdmin && route.page === 'cost' && <CostPage />}
          {isAdmin && route.page === 'settings' && <SettingsPage />}
        </div>
      </div>

      <Toasts toasts={toasts} />
      {dlNotice && (
        <div className="dl-notice" key={dlNotice.id}>
          <Icon name="download" size={14} />
          <span>{dlNotice.text}</span>
        </div>
      )}
      {pwModal && <ChangePwModal onClose={closePw} toast={toast} />}
    </div>
  );
}
