import React, { useEffect, useState } from 'react';
import Icon from '../icons.jsx';
import * as api from '../api.js';

// P2-8 登录页：全屏门禁。登录成功由 App 切回主界面。
// 后端探活公开（不带 token），登录页也能显示"后端已连接/未连接"。
export default function LoginPage({ onLogin }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conn, setConn] = useState('checking'); // checking | ok | down

  useEffect(() => {
    let alive = true;
    api.health()
      .then((h) => { if (alive) setConn(h?.ok ? 'ok' : 'down'); })
      .catch(() => { if (alive) setConn('down'); });
    return () => { alive = false; };
  }, []);

  const submit = async (e) => {
    e?.preventDefault?.();
    if (busy) return;
    if (!username.trim() || !password) { setError('请输入用户名和密码'); return; }
    setBusy(true);
    setError('');
    try {
      const r = await api.login(username.trim(), password);
      api.setAuth(r.token, r.user);
      onLogin(r.user);
    } catch (ex) {
      setError(ex.message || '登录失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-brand">
          <div className="brand-logo"><Icon name="logo" size={22} /></div>
          <div>
            <div className="brand-name">灵犀 RAG</div>
            <div className="brand-sub">企业级知识引擎</div>
          </div>
        </div>
        <h2 className="login-title">登录工作台</h2>
        <p className="login-sub">多用户 · 知识库级权限 · 数据不出内网</p>
        <form onSubmit={submit}>
          <label className="login-field">
            <span>用户名</span>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="请输入用户名"
              autoComplete="username"
              autoFocus
            />
          </label>
          <label className="login-field">
            <span>密码</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="请输入密码"
              autoComplete="current-password"
            />
          </label>
          {error && <div className="login-error"><Icon name="warn" size={14} />{error}</div>}
          <button className="btn btn-primary login-btn" type="submit" disabled={busy}>
            {busy ? '登录中…' : '登 录'}
          </button>
        </form>
        <div className={`login-conn ${conn}`}>
          <span className="dot" />
          {conn === 'ok' ? '后端已连接' : conn === 'down' ? '后端未连接：请确认代理服务已启动' : '正在检测后端连接…'}
        </div>
        <div className="login-hint">账号由管理员在「模型设置 → 用户与权限」中创建</div>
      </div>
    </div>
  );
}