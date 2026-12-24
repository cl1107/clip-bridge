import { Mark, Icon } from './Symbols';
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
    <main className="gate-screen login-screen">
      <section className="gate-card login-card" aria-label="账号登录">
        <div className="identity">
          <div className="brand-group"><Mark /><strong className="brand-title">Clip Bridge</strong></div>
          <p>在自己的设备间同步文本、代码和图片</p>
        </div>
        <div className="login-fields">
        <div>
          <h1>登录个人空间</h1>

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
            <span className="form-label">设备别名 <small>可选 · 仅自己可见</small></span>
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
            {submitting ? '正在验证登录…' : '登录个人空间'} <Icon name="arrow" />
          </button>
        </form>

        <div className="login-footnote">
          <p>请使用管理员分配的账号登录，禁止公开注册。</p>
          <details>
            <summary>登录有效期</summary>
            操作后续期 7 天，最长连续登录 30 天。后台同步不计入活跃。
          </details>
          <a href="/admin" className="inline-link" data-testid="admin-portal-link">
            <Icon name="shield" /> 管理员入口 <Icon name="next" />
          </a>
        </div>
        </div>
      </section>
    </main>
  );
}
