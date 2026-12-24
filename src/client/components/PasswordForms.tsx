import { useState, type FormEvent } from 'react';
import { SESSION_POLICY } from '../../shared/constants';
import type { SessionResponse } from '../../shared/types';
import { ApiClientError, type ClipBridgeApi } from '../api';

interface ForcedPasswordChangeViewProps {
  readonly api: ClipBridgeApi;
  readonly email: string;
  readonly onPasswordChanged: (session: SessionResponse) => void;
  readonly onLogout: () => Promise<void>;
}

export function ForcedPasswordChangeView(props: ForcedPasswordChangeViewProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    if (newPassword.length < SESSION_POLICY.PASSWORD_MIN_LENGTH) {
      setError(`新密码长度至少需要 ${SESSION_POLICY.PASSWORD_MIN_LENGTH} 位。`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致。');
      return;
    }
    setSubmitting(true);
    try {
      const updated = await props.api.changePassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      props.onPasswordChanged(updated);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : '修改密码失败，请重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="gate-screen">
      <section className="gate-card login-card" aria-label="首次登录修改密码">
        <div className="brand-group">
          <div className="brand-mark" aria-hidden="true">
            CB
          </div>
          <div>
            <h1 className="brand-title">请先设置新的个人密码</h1>
            <p className="brand-subtitle">当前账号：{props.email}</p>
          </div>
        </div>

        <div className="banner banner-warn">
          <span>
            您正在使用临时密码登录。出于安全隔离要求，必须修改密码后才能进入个人剪贴板空间；修改成功后旧会话将立即失效。
          </span>
        </div>

        {error && (
          <div className="banner banner-danger" role="alert" data-testid="change-pw-error">
            <span>{error}</span>
          </div>
        )}

        <form className="auth-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="form-field">
            <span className="form-label">当前临时密码</span>
            <input
              type="password"
              className="form-input"
              data-testid="force-current-password"
              autoComplete="current-password"
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              disabled={submitting}
            />
          </label>

          <label className="form-field">
            <span className="form-label">新密码（至少 12 位，含字母/数字/符号中至少两种）</span>
            <input
              type="password"
              className="form-input"
              data-testid="force-new-password"
              autoComplete="new-password"
              required
              minLength={SESSION_POLICY.PASSWORD_MIN_LENGTH}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              disabled={submitting}
            />
          </label>

          <label className="form-field">
            <span className="form-label">确认新密码</span>
            <input
              type="password"
              className="form-input"
              data-testid="force-confirm-password"
              autoComplete="new-password"
              required
              minLength={SESSION_POLICY.PASSWORD_MIN_LENGTH}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              disabled={submitting}
            />
          </label>

          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="submit"
              className="btn btn-primary"
              style={{ flex: 1 }}
              data-testid="force-change-pw-submit"
              disabled={submitting}
            >
              {submitting ? '正在保存新密码…' : '确认修改并进入空间'}
            </button>
            <button type="button" className="btn" onClick={() => void props.onLogout()}>
              退出登录
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
