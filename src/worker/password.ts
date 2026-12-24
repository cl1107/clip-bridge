import { SESSION_POLICY } from '../shared/constants';
import { AppError } from './types';

const textEncoder = new TextEncoder();
const SALT_BYTES = 16;
const DERIVED_KEY_BYTES = 32;
const HASH_PREFIX = 'pbkdf2_sha256';

// Static dummy hash used when email does not exist or has no password set,
// keeping response timing uniform to resist account enumeration.
const DUMMY_PASSWORD_HASH =
  'pbkdf2_sha256$50000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded =
    input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function validatePasswordStrength(password: unknown): string {
  if (typeof password !== 'string') {
    throw new AppError(400, 'PASSWORD_REQUIRED', '请输入密码。');
  }
  if (password.trim().length === 0) {
    throw new AppError(400, 'PASSWORD_WEAK', '密码不能为空白字符。');
  }
  if (password.length < SESSION_POLICY.PASSWORD_MIN_LENGTH) {
    throw new AppError(
      400,
      'PASSWORD_WEAK',
      `密码长度至少需要 ${SESSION_POLICY.PASSWORD_MIN_LENGTH} 位。`,
    );
  }
  if (password.length > SESSION_POLICY.PASSWORD_MAX_LENGTH) {
    throw new AppError(
      400,
      'PASSWORD_TOO_LONG',
      `密码长度不能超过 ${SESSION_POLICY.PASSWORD_MAX_LENGTH} 位。`,
    );
  }

  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^a-zA-Z0-9\s]/.test(password)) classes += 1;

  if (classes < 2) {
    throw new AppError(
      400,
      'PASSWORD_WEAK',
      '密码至少需包含大写字母、小写字母、数字或符号中的两种。',
    );
  }

  if (/^(.)\1+$/.test(password)) {
    throw new AppError(400, 'PASSWORD_WEAK', '密码不能全部为相同字符。');
  }

  return password;
}

async function derivePbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt,
      iterations,
    },
    keyMaterial,
    DERIVED_KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iterations = SESSION_POLICY.PBKDF2_ITERATIONS;
  const derived = await derivePbkdf2(password, salt, iterations);
  return `${HASH_PREFIX}$${iterations}$${encodeBase64Url(salt)}$${encodeBase64Url(derived)}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string | null,
): Promise<boolean> {
  const candidate = storedHash ?? DUMMY_PASSWORD_HASH;
  const parts = candidate.split('$');
  const validFormat =
    storedHash !== null &&
    parts.length === 4 &&
    parts[0] === HASH_PREFIX;

  const parsedIters = validFormat ? Number.parseInt(parts[1]!, 10) : SESSION_POLICY.PBKDF2_ITERATIONS;
  const salt = validFormat ? decodeBase64Url(parts[2]!) : null;
  const expected = validFormat ? decodeBase64Url(parts[3]!) : null;

  if (
    !validFormat ||
    !salt ||
    !expected ||
    salt.byteLength !== SALT_BYTES ||
    expected.byteLength !== DERIVED_KEY_BYTES ||
    !Number.isInteger(parsedIters) ||
    parsedIters < 10_000 ||
    parsedIters > 200_000
  ) {
    // Perform dummy derivation to equalize timing even when hash is absent
    const dummySalt = new Uint8Array(SALT_BYTES);
    await derivePbkdf2(password, dummySalt, SESSION_POLICY.PBKDF2_ITERATIONS);
    return false;
  }

  const derived = await derivePbkdf2(password, salt, parsedIters);
  return constantTimeEqual(derived, expected);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function generateOpaqueToken(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}
