export interface SecretDetectionMatch {
  readonly ruleId: string;
  readonly label: string;
}

interface SecretRule {
  readonly id: string;
  readonly label: string;
  readonly pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    id: 'pem-private-key',
    label: 'PEM / SSH 私钥',
    pattern: /-----BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+|PGP\s+|ENCRYPTED\s+)?PRIVATE\s+KEY-----/i,
  },
  {
    id: 'aws-access-key',
    label: 'AWS 访问密钥 (AKIA/ASIA)',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    id: 'github-token',
    label: 'GitHub 访问令牌',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  },
  {
    id: 'provider-api-key',
    label: 'API 密钥 / 令牌',
    pattern: /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{24,}|sk_live_[A-Za-z0-9]{20,}|rk_live_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35})\b/,
  },
  {
    id: 'bearer-or-jwt',
    label: 'Bearer 令牌 / JWT',
    pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b|\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/,
  },
  {
    id: 'db-connection-uri',
    label: '含凭据的数据库连接串',
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/]+:[^@\s/]+@[^\s]+/i,
  },
  {
    id: 'password-assignment',
    label: '疑似明文密码或密钥赋值',
    pattern: /(?:^|[\s,{;'"`])(?:password|passwd|pwd|secret_key|api_key|apikey|access_token|refresh_token|client_secret|private_key|auth_token|cloudflare_api_token)\s*[:=]\s*['"]?[^\s'",;}{]{8,}/i,
  },
];

export function detectSuspectedSecrets(text: string): readonly SecretDetectionMatch[] {
  const matches: SecretDetectionMatch[] = [];
  for (const rule of SECRET_RULES) {
    if (rule.pattern.test(text)) {
      matches.push({ ruleId: rule.id, label: rule.label });
    }
  }
  return matches;
}
