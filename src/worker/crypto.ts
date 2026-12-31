import { AppError, type BlobKind } from './types';

interface KeyRingJson {
  readonly current: string;
  readonly keys: Readonly<Record<string, string>>;
}

interface DerivedVersionKeys {
  readonly aesKey: CryptoKey;
  readonly csrfKey: CryptoKey;
}

export interface EncryptedBlobPayload {
  readonly keyVersion: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface CsrfBinding {
  readonly scope: 'session' | 'admin';
  readonly userId: string;
  readonly bindingId: string;
  readonly issuedAt: number;
}

const textEncoder = new TextEncoder();
const KEY_VERSION_RE = /^[a-zA-Z0-9_-]{1,32}$/;

function decodeBase64Strict(input: string): Uint8Array {
  const clean = input.trim();
  if (clean.length === 0 || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new AppError(503, 'ENCRYPTION_CONFIG_INVALID', '加密密钥格式无效。');
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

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

function isKeyRingJson(value: unknown): value is KeyRingJson {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record['current'] !== 'string' || !KEY_VERSION_RE.test(record['current'])) {
    return false;
  }
  const keys = record['keys'];
  if (typeof keys !== 'object' || keys === null || Array.isArray(keys)) {
    return false;
  }
  const keyEntries = Object.entries(keys as Record<string, unknown>);
  if (keyEntries.length === 0) return false;
  for (const [ver, secret] of keyEntries) {
    if (!KEY_VERSION_RE.test(ver) || typeof secret !== 'string') {
      return false;
    }
  }
  return Object.prototype.hasOwnProperty.call(keys, record['current']);
}

// Keep AAD format byte-for-byte identical to v1 so all existing historical clips remain decryptable
function buildAad(params: {
  readonly userId: string;
  readonly clipId: string;
  readonly blobKind: BlobKind;
  readonly expiresAt: number;
}): Uint8Array {
  return textEncoder.encode(
    `clip-bridge:v1|${params.userId}|${params.clipId}|${params.blobKind}|${params.expiresAt}`,
  );
}

function buildFileChunkAad(params: {
  readonly userId: string;
  readonly clipId: string;
  readonly chunkIndex: number;
  readonly expiresAt: number;
}): Uint8Array {
  return textEncoder.encode(
    `clip-bridge:file:v1|${params.userId}|${params.clipId}|${params.chunkIndex}|${params.expiresAt}`,
  );
}

function buildCsrfMessage(binding: CsrfBinding): Uint8Array {
  return textEncoder.encode(
    `clip-bridge:csrf:v2|${binding.scope}|${binding.userId}|${binding.bindingId}|${binding.issuedAt}`,
  );
}

function decodeSingleKeyMaterial(input: string): Uint8Array {
  const clean = input.trim();
  if (/^[0-9a-fA-F]{64}$/.test(clean)) {
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) {
      bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }
  const bytes = decodeBase64Strict(clean);
  if (bytes.byteLength !== 32) {
    throw new AppError(
      503,
      'ENCRYPTION_CONFIG_INVALID',
      '应用层加密密钥长度必须为 32 字节（256 位）。',
    );
  }
  return bytes;
}

export class KeyRing {
  readonly currentVersion: string;
  private readonly rawKeys: ReadonlyMap<string, Uint8Array>;
  private readonly derivedCache = new Map<string, Promise<DerivedVersionKeys>>();

  private constructor(currentVersion: string, rawKeys: ReadonlyMap<string, Uint8Array>) {
    this.currentVersion = currentVersion;
    this.rawKeys = rawKeys;
  }

  static parse(rawInput: string): KeyRing {
    const trimmed = rawInput.trim();
    if (trimmed === '') {
      throw new AppError(503, 'ENCRYPTION_NOT_CONFIGURED', '服务尚未配置应用层加密密钥。');
    }

    if (!trimmed.startsWith('{')) {
      const keyBytes = decodeSingleKeyMaterial(trimmed);
      return new KeyRing('v1', new Map([['v1', keyBytes]]));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new AppError(503, 'ENCRYPTION_CONFIG_INVALID', '应用层加密密钥配置不是有效 JSON。');
    }

    if (!isKeyRingJson(parsed)) {
      throw new AppError(503, 'ENCRYPTION_CONFIG_INVALID', '应用层加密密钥结构无效。');
    }

    const rawKeys = new Map<string, Uint8Array>();
    for (const [version, encoded] of Object.entries(parsed.keys)) {
      const bytes = decodeSingleKeyMaterial(encoded);
      rawKeys.set(version, bytes);
    }

    return new KeyRing(parsed.current, rawKeys);
  }

  private getVersionKeys(version: string): Promise<DerivedVersionKeys> {
    const cached = this.derivedCache.get(version);
    if (cached) return cached;

    const rawMaster = this.rawKeys.get(version);
    if (!rawMaster) {
      return Promise.reject(
        new AppError(500, 'ENCRYPTION_KEY_MISSING', '无法找到对应的加密密钥版本。'),
      );
    }

    const promise = (async (): Promise<DerivedVersionKeys> => {
      const hkdfKey = await crypto.subtle.importKey('raw', rawMaster, 'HKDF', false, [
        'deriveKey',
      ]);
      const salt = textEncoder.encode(`clip-bridge-salt:${version}`);
      const [aesKey, csrfKey] = await Promise.all([
        crypto.subtle.deriveKey(
          {
            name: 'HKDF',
            hash: 'SHA-256',
            salt,
            info: textEncoder.encode(`clip-bridge:aes-gcm:v1:${version}`),
          },
          hkdfKey,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        ),
        crypto.subtle.deriveKey(
          {
            name: 'HKDF',
            hash: 'SHA-256',
            salt,
            info: textEncoder.encode(`clip-bridge:csrf-hmac:v1:${version}`),
          },
          hkdfKey,
          { name: 'HMAC', hash: 'SHA-256', length: 256 },
          false,
          ['sign', 'verify'],
        ),
      ]);
      return { aesKey, csrfKey };
    })();

    this.derivedCache.set(version, promise);
    return promise;
  }

  async encryptBlob(params: {
    readonly plaintext: Uint8Array;
    readonly userId: string;
    readonly clipId: string;
    readonly blobKind: BlobKind;
    readonly expiresAt: number;
  }): Promise<EncryptedBlobPayload> {
    const keyVersion = this.currentVersion;
    const { aesKey } = await this.getVersionKeys(keyVersion);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = buildAad(params);

    const encrypted = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: nonce,
        additionalData,
        tagLength: 128,
      },
      aesKey,
      params.plaintext,
    );

    return {
      keyVersion,
      nonce,
      ciphertext: new Uint8Array(encrypted),
    };
  }

  async decryptBlob(params: {
    readonly keyVersion: string;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
    readonly userId: string;
    readonly clipId: string;
    readonly blobKind: BlobKind;
    readonly expiresAt: number;
  }): Promise<Uint8Array> {
    if (params.nonce.byteLength !== 12 || params.ciphertext.byteLength < 16) {
      throw new AppError(500, 'DECRYPTION_FAILED', '密文格式校验失败。');
    }

    const { aesKey } = await this.getVersionKeys(params.keyVersion);
    const additionalData = buildAad(params);

    try {
      const decrypted = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: params.nonce,
          additionalData,
          tagLength: 128,
        },
        aesKey,
        params.ciphertext,
      );
      return new Uint8Array(decrypted);
    } catch {
      throw new AppError(500, 'DECRYPTION_FAILED', '内容解密或完整性校验失败。');
    }
  }

  async encryptFileChunk(params: {
    readonly plaintext: Uint8Array;
    readonly userId: string;
    readonly clipId: string;
    readonly chunkIndex: number;
    readonly expiresAt: number;
  }): Promise<EncryptedBlobPayload> {
    const keyVersion = this.currentVersion;
    const { aesKey } = await this.getVersionKeys(keyVersion);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: nonce,
        additionalData: buildFileChunkAad(params),
        tagLength: 128,
      },
      aesKey,
      params.plaintext,
    );
    return { keyVersion, nonce, ciphertext: new Uint8Array(encrypted) };
  }

  async decryptFileChunk(params: {
    readonly keyVersion: string;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
    readonly userId: string;
    readonly clipId: string;
    readonly chunkIndex: number;
    readonly expiresAt: number;
  }): Promise<Uint8Array> {
    if (params.nonce.byteLength !== 12 || params.ciphertext.byteLength < 16) {
      throw new AppError(500, 'DECRYPTION_FAILED', '文件分块密文格式校验失败。');
    }
    const { aesKey } = await this.getVersionKeys(params.keyVersion);
    try {
      const decrypted = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: params.nonce,
          additionalData: buildFileChunkAad(params),
          tagLength: 128,
        },
        aesKey,
        params.ciphertext,
      );
      return new Uint8Array(decrypted);
    } catch {
      throw new AppError(500, 'DECRYPTION_FAILED', '文件分块解密或完整性校验失败。');
    }
  }

  async createCsrfToken(binding: CsrfBinding): Promise<string> {
    const version = this.currentVersion;
    const { csrfKey } = await this.getVersionKeys(version);
    const message = buildCsrfMessage(binding);
    const mac = await crypto.subtle.sign('HMAC', csrfKey, message);
    return `${version}.${encodeBase64Url(new Uint8Array(mac))}`;
  }

  async verifyCsrfToken(token: string, binding: CsrfBinding): Promise<boolean> {
    const dotIndex = token.indexOf('.');
    if (dotIndex <= 0 || dotIndex !== token.lastIndexOf('.')) {
      return false;
    }
    const version = token.slice(0, dotIndex);
    const encodedMac = token.slice(dotIndex + 1);
    if (!KEY_VERSION_RE.test(version) || !this.rawKeys.has(version)) {
      return false;
    }
    const macBytes = decodeBase64Url(encodedMac);
    if (!macBytes || macBytes.byteLength !== 32) {
      return false;
    }
    const { csrfKey } = await this.getVersionKeys(version);
    const message = buildCsrfMessage(binding);
    return crypto.subtle.verify('HMAC', csrfKey, macBytes, message);
  }
}

let cachedKeyRingRaw: string | null = null;
let cachedKeyRing: KeyRing | null = null;

export function getKeyRing(rawJson: string): KeyRing {
  if (cachedKeyRing && cachedKeyRingRaw === rawJson) {
    return cachedKeyRing;
  }
  const parsed = KeyRing.parse(rawJson);
  cachedKeyRingRaw = rawJson;
  cachedKeyRing = parsed;
  return parsed;
}
