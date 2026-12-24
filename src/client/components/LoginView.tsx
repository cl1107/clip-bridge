import { useState, type FormEvent } from 'react';
import { LIMITS } from '../../shared/constants';
import type { SessionResponse } from '../../shared/types';
import { ApiClientError, type ClipBridgeApi } from '../api';

interface LoginViewProps {
  readonly api: ClipBridgeApi;
  readonly initialNotice: string;
  readonly defaultDeviceAlias: string;
  readonly onDeviceAliasChange: (alias: string) => void;
  readonly onLoggedIn: (session: SessionResponse) => void;
}

export function LoginView(props: LoginViewProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [deviceAlias, setDeviceAlias] = useState(props.defaultDeviceAlias);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>(props.initialNotice);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    setSubmitting(true);
    try {
      const normalizedAlias = deviceAlias.trim() || '本机设备';
      props.onDeviceAliasChange(normalizedAlias);
      const session = await props.api.login({
        email: email.trim(),
        password,
        deviceAlias: normalizedAlias,
      });
      setPassword('');
      props.onLoggedIn(session);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError('登录请求失败，请稍后重试。');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="gate-screen">
      <section className="gate-card login-card" aria-label="账号登录">
        <div className="brand-group">
          <div className="brand-mark" aria-hidden="true">
            CB
          </div>
          <div>
            <h1 className="brand-title">Clip Bridge · 个人双向剪贴板</h1>
            <p className="brand-subtitle">仅面向获准使用的个人设备 · 账号间严格隔离</p>
          </div>
        </div>

        {error && (
          <div className="banner banner-danger" role="alert" data-testid="login-error">
            <span>{error}</span>
          </div>
        )}

        <form className="auth-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="form-field">
            <span className="form-label">邮箱</span>
            <input
              type="email"
              className="form-input"
              data-testid="login-email"
              autoComplete="username"
              required
              placeholder="name@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={submitting}
            />
          </label>

          <label className="form-field">
            <span className="form-label">密码</span>
            <input
              type="password"
              className="form-input"
              data-testid="login-password"
              autoComplete="current-password"
              required
              placeholder="输入个人密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
            />
          </label>

          <label className="form-field">
            <span className="form-label">本机设备别名（可选，仅自己空间可见）</span>
            <input
              type="text"
              className="form-input"
              data-testid="login-device-alias"
              maxLength={LIMITS.DEVICE_ALIAS_MAX_CHARS}
              placeholder="如 MacBook / 办公桌面"
              value={deviceAlias}
              onChange={(e) => setDeviceAlias(e.target.value)}
              disabled={submitting}
            />
          </label>

          <button
            type="submit"
            className="btn btn-primary auth-submit-btn"
            data-testid="login-submit"
            disabled={submitting || email.trim() === '' || password.length === 0}
          >
            {submitting ? '正在验证登录…' : '登录个人空间'}
          </button>
        </form>

        <div className="login-footnote">
          <p style={{ margin: '0 0 6px' }}>
            本服务<strong>禁止公开注册</strong>，请使用超级管理员分配的邮箱与密码登录。正常操作自动滑动续期 7 天（最长连续 30 天），后台轮询不计入活跃。
          </p>
          <p style={{ margin: 0 }}>
            管理员身份引导或忘记管理员密码？{' '}
            <a href="/admin" className="inline-link" data-testid="admin-portal-link">
              前往超级管理员后台（需 Cloudflare Access 验证）
            </a>
          </p>
        </div>
      </section>
    </main>
  );
}
