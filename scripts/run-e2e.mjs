import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { build as viteBuild } from 'vite';
import { Miniflare } from 'miniflare';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const CLIENT_DIR = resolve(ROOT, 'dist/client');
const MIGRATION_0001_SQL = readFileSync(resolve(ROOT, 'migrations/0001_init.sql'), 'utf8');
const MIGRATION_0002_SQL = readFileSync(resolve(ROOT, 'migrations/0002_multi_user.sql'), 'utf8');
const MIGRATION_0003_SQL = readFileSync(resolve(ROOT, 'migrations/0003_file_transfer.sql'), 'utf8');

function findChromiumExecutable() {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH;
  }

  const cacheDirs = [
    join(homedir(), 'Library/Caches/ms-playwright'),
    join(homedir(), '.cache/ms-playwright'),
  ];

  for (const dir of cacheDirs) {
    if (!existsSync(dir)) continue;
    const entries = readdirSync(dir)
      .filter((name) => name.startsWith('chromium_headless_shell-') || name.startsWith('chromium-'))
      .sort()
      .reverse();

    for (const entry of entries) {
      const candidates = [
        join(dir, entry, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        join(dir, entry, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
        join(dir, entry, 'chrome-headless-shell-mac-arm64/chrome-headless-shell'),
        join(dir, entry, 'chrome-linux/chrome'),
        join(dir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  const systemCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ];
  for (const candidate of systemCandidates) {
    if (existsSync(candidate)) return candidate;
  }

  throw new Error('未找到可用的 Chromium/Chrome/Edge 浏览器，请设置 CHROMIUM_PATH 环境变量。');
}

function base64UrlEncode(bytes) {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function createRsaSigner(kid = 'e2e-kid-1') {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  return {
    publicJwk: { kty: 'RSA', kid, alg: 'RS256', use: 'sig', n: pubJwk.n, e: pubJwk.e },
    async sign(claims) {
      const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })));
      const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)));
      const sig = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        keyPair.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      );
      return `${header}.${payload}.${base64UrlEncode(new Uint8Array(sig))}`;
    },
  };
}

async function applyMigrationSql(db, sql) {
  const statements = [];
  let current = '';
  let inTrigger = false;
  for (const rawLine of sql.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('--')) continue;
    current += `${rawLine}\n`;
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) inTrigger = true;
    if (inTrigger) {
      if (rawLine.trimEnd() === 'END;') {
        statements.push(current.trim());
        current = '';
        inTrigger = false;
      }
    } else if (trimmed.endsWith(';')) {
      statements.push(current.trim());
      current = '';
    }
  }
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function createSamplePngBuffer(width = 64, height = 48) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawScanlines = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    rawScanlines[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      rawScanlines[px] = 24;
      rawScanlines[px + 1] = 88;
      rawScanlines[px + 2] = 122;
      rawScanlines[px + 3] = x < 8 && y < 8 ? 0 : 255;
    }
  }
  const idat = deflateSync(rawScanlines);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function mimeForPath(filePath) {
  switch (extname(filePath)) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    default:
      return 'application/octet-stream';
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`E2E Assertion Failed: ${message}`);
  }
}

async function main() {
  assert(existsSync(join(CLIENT_DIR, 'index.html')), 'dist/client/index.html missing — run `pnpm run build` first');

  const bundleDir = resolve(ROOT, '.wrangler/e2e-bundle');
  await viteBuild({
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: resolve(ROOT, 'src/worker/app.ts'),
      outDir: bundleDir,
      emptyOutDir: true,
      target: 'es2022',
      rollupOptions: {
        output: {
          entryFileNames: 'app.mjs',
        },
      },
    },
  });
  const { createApp } = await import(pathToFileURL(join(bundleDir, 'app.mjs')).href);

  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: `e2e-db-${crypto.randomUUID()}` },
    r2Buckets: { FILES: `e2e-files-${crypto.randomUUID()}` },
  });
  const db = await mf.getD1Database('DB');
  const files = await mf.getR2Bucket('FILES');
  await applyMigrationSql(db, MIGRATION_0001_SQL);
  await applyMigrationSql(db, MIGRATION_0002_SQL);
  await applyMigrationSql(db, MIGRATION_0003_SQL);

  const signer = await createRsaSigner('e2e-key-1');
  const teamDomain = 'e2e-team.cloudflareaccess.com';
  const issuer = `https://${teamDomain}`;
  const aud = 'e2e-aud-tag-clip-bridge';
  const superAdminEmail = 'owner@example.com';
  const encKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');

  const app = createApp({
    fetchJwks: async () => ({ keys: [signer.publicJwk] }),
  });

  let serverOrigin = '';
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', serverOrigin);
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin/api/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(', '));
        }
        const webReq = new Request(url.toString(), {
          method: req.method,
          headers,
          body: req.method !== 'GET' && req.method !== 'HEAD' ? bodyBuf : undefined,
        });
        const webRes = await app.fetch(webReq, {
          DB: db,
          FILES: files,
          APP_ORIGIN: serverOrigin,
          ACCESS_TEAM_DOMAIN: teamDomain,
          ACCESS_AUD: aud,
          SUPER_ADMIN_EMAIL: superAdminEmail,
          CLIP_ENC_KEYS: encKey,
        });
        res.statusCode = webRes.status;
        const setCookies =
          typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
        webRes.headers.forEach((value, key) => {
          if (key.toLowerCase() !== 'set-cookie') {
            res.setHeader(key, value);
          }
        });
        if (setCookies.length > 0) {
          res.setHeader('Set-Cookie', setCookies);
        }
        const outBuf = Buffer.from(await webRes.arrayBuffer());
        res.end(outBuf);
        return;
      }

      let filePath = join(CLIENT_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(CLIENT_DIR, 'index.html');
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', mimeForPath(filePath));
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cache-Control', 'no-store');
      res.end(readFileSync(filePath));
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  serverOrigin = `http://127.0.0.1:${address.port}`;

  const nowSec = Math.floor(Date.now() / 1000);
  const ownerAccessJwt = await signer.sign({
    iss: issuer,
    aud: [aud],
    sub: 'e2e-sub-owner',
    email: superAdminEmail,
    iat: nowSec - 10,
    exp: nowSec + 3600,
  });

  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({ executablePath, headless: true });
  const pageErrors = [];

  try {
    // 1. Unauthenticated browser sees Chinese login page on / and denied gate on /admin
    const anonCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const anonPage = await anonCtx.newPage();
    anonPage.on('pageerror', (e) => pageErrors.push(`anon: ${e.message}`));
    await anonPage.goto(serverOrigin, { waitUntil: 'networkidle' });
    await anonPage.waitForSelector('[data-testid="login-submit"]');
    await anonPage.waitForSelector('text=禁止公开注册');

    await anonPage.goto(`${serverOrigin}/admin`, { waitUntil: 'networkidle' });
    await anonPage.waitForSelector('text=超级管理员入口受限');
    await anonCtx.close();

    // 2. Super Admin accesses /admin via Cloudflare Access cookie, bootstraps password, creates Alice & Bob
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await adminCtx.addCookies([
      { name: 'CF_Authorization', value: ownerAccessJwt, url: serverOrigin, httpOnly: true, sameSite: 'Lax' },
    ]);
    const adminPage = await adminCtx.newPage();
    adminPage.on('pageerror', (e) => pageErrors.push(`admin: ${e.message}`));
    await adminPage.goto(`${serverOrigin}/admin`, { waitUntil: 'networkidle' });
    await adminPage.waitForSelector('[data-testid="admin-email"]');
    assert((await adminPage.textContent('[data-testid="admin-email"]')) === superAdminEmail, 'Admin email displayed');

    // Set super admin personal password & sign in to personal space
    await adminPage.getByRole('button', { name: '设置管理员密码' }).click();
    await adminPage.fill('[data-testid="admin-recovery-password"]', 'OwnerStrong!2026');
    await adminPage.click('[data-testid="admin-recovery-submit"]');
    await adminPage.waitForSelector('[data-testid="admin-feedback"]');

    // Create ordinary users Alice & Bob
    await adminPage.getByRole('button', { name: '添加用户' }).click();
    await adminPage.fill('[data-testid="create-user-email"]', 'alice@example.com');
    await adminPage.fill('[data-testid="create-user-password"]', 'AliceTemp!2026Init');
    await adminPage.click('[data-testid="create-user-submit"]');
    await adminPage.waitForSelector('[data-testid="admin-user-row-alice@example.com"]');

    await adminPage.getByRole('button', { name: '添加用户' }).click();
    await adminPage.fill('[data-testid="create-user-email"]', 'bob@example.com');
    await adminPage.fill('[data-testid="create-user-password"]', 'BobTemp!2026Init');
    await adminPage.click('[data-testid="create-user-submit"]');
    await adminPage.waitForSelector('[data-testid="admin-user-row-bob@example.com"]');

    // Verify admin can also open personal space / directly
    const adminHome = await adminCtx.newPage();
    adminHome.on('pageerror', (e) => pageErrors.push(`adminHome: ${e.message}`));
    await adminHome.goto(serverOrigin, { waitUntil: 'networkidle' });
    await adminHome.waitForSelector('[data-testid="header-admin-link"]');
    await adminHome.fill('[data-testid="composer-textarea"]', '管理员私有记录');
    await adminHome.click('[data-testid="send-button"]');
    await adminHome.waitForSelector('text=管理员私有记录');

    // 3. Alice Device 1: login with temp password -> forced password change -> send text & PNG
    const ctxA1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageA1 = await ctxA1.newPage();
    pageA1.on('pageerror', (e) => pageErrors.push(`A1: ${e.message}`));
    await pageA1.goto(serverOrigin, { waitUntil: 'networkidle' });
    await pageA1.fill('[data-testid="login-email"]', 'alice@example.com');
    await pageA1.fill('[data-testid="login-password"]', 'AliceTemp!2026Init');
    await pageA1.fill('[data-testid="login-device-alias"]', 'A-桌面端');
    await pageA1.click('[data-testid="login-submit"]');

    // Forced first-time password change screen
    await pageA1.waitForSelector('[data-testid="force-current-password"]');
    await pageA1.fill('[data-testid="force-current-password"]', 'AliceTemp!2026Init');
    await pageA1.fill('[data-testid="force-new-password"]', 'AliceFinal!2026Pass');
    await pageA1.fill('[data-testid="force-confirm-password"]', 'AliceFinal!2026Pass');
    await pageA1.click('[data-testid="force-change-pw-submit"]');

    await pageA1.waitForSelector('[data-testid="account-email"]');
    assert((await pageA1.textContent('[data-testid="account-email"]')) === 'alice@example.com', 'Alice logged in');
    // Alice sees ZERO of admin's clips
    assert((await pageA1.locator('text=管理员私有记录').count()) === 0, 'Alice isolated from admin');

    // Local secret blocker
    await pageA1.fill('[data-testid="composer-textarea"]', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc123');
    await pageA1.waitForSelector('[data-testid="secret-block-alert"]');
    assert(await pageA1.isDisabled('[data-testid="send-button"]'), 'Secret blocker disables Send');

    // Send multiline SQL + Chinese + emoji
    const sqlText = 'SELECT id, name\n\tFROM demo_metrics\nWHERE status = \'ok\'; -- 测试🚀';
    await pageA1.fill('[data-testid="composer-textarea"]', sqlText);
    await pageA1.click('[data-testid="send-button"]');
    await pageA1.waitForSelector('text=SELECT id, name');

    // Send 64x48 transparent PNG
    await pageA1.setInputFiles('[data-testid="image-file-input"]', {
      name: 'chart.png',
      mimeType: 'image/png',
      buffer: createSamplePngBuffer(),
    });
    await pageA1.waitForSelector('[data-testid="staged-image-card"]');
    await pageA1.click('button:has-text("确认发送图片")');
    await pageA1.waitForSelector('text=64 × 48 px');

    const aliceClipIds = await pageA1.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid^="clip-item-"]')).map((el) =>
        el.getAttribute('data-testid').replace('clip-item-', ''),
      ),
    );
    assert(aliceClipIds.length === 2, `Expected 2 Alice clips, got ${aliceClipIds.length}`);

    // Drag the selector (4 tabs: 全部 / 文本 / 图片 / 文件), then switch with keyboard and restore.
    const filters = pageA1.getByRole('radiogroup', { name: '类型筛选' });
    const bounds = await filters.boundingBox();
    const midY = bounds.y + bounds.height / 2;
    await pageA1.mouse.move(bounds.x + bounds.width / 8, midY);
    await pageA1.mouse.down();
    await pageA1.mouse.move(bounds.x + bounds.width * 5 / 8, midY, { steps: 8 });
    await pageA1.mouse.up();
    await pageA1.waitForSelector('article:has-text("SELECT id, name")', { state: 'hidden' });
    assert(await filters.getByRole('radio', { name: '图片' }).isChecked(), 'Drag selects images');
    await pageA1.keyboard.press('ArrowLeft');
    await pageA1.waitForSelector('article:has-text("SELECT id, name")');
    assert(await filters.getByRole('radio', { name: '文本' }).isChecked(), 'Arrow selects text');
    await pageA1.keyboard.press('Home');
    await pageA1.waitForSelector('article:has-text("64 × 48 px")');

    // Upload, filter, inspect detail, download, and delete an encrypted file clip.
    const filePayload = Buffer.from('clip-bridge-e2e-file-payload\n第二行测试');
    await pageA1.setInputFiles('[data-testid="generic-file-input"]', {
      name: 'e2e-notes.txt',
      mimeType: 'text/plain',
      buffer: filePayload,
    });
    await pageA1.waitForSelector('[data-testid="staged-file-card"]');
    await pageA1.click('button:has-text("确认发送文件")');
    await pageA1.waitForSelector('article:has-text("e2e-notes.txt")');
    await filters.getByRole('radio', { name: '文件' }).click();
    assert(await filters.getByRole('radio', { name: '文件' }).isChecked(), 'File filter selected');
    await pageA1.waitForSelector('article:has-text("e2e-notes.txt")');
    const [download] = await Promise.all([
      pageA1.waitForEvent('download'),
      pageA1.getByRole('button', { name: '下载文件' }).click(),
    ]);
    assert(download.suggestedFilename() === 'e2e-notes.txt', `Unexpected download filename: ${download.suggestedFilename()}`);
    const downloadPath = await download.path();
    assert(downloadPath && readFileSync(downloadPath).equals(filePayload), 'Downloaded file bytes match original');
    await pageA1.locator('article:has-text("e2e-notes.txt") .clip-open').click();
    await pageA1.waitForSelector('[data-testid="detail-file"]');
    await pageA1.getByRole('button', { name: '关闭弹窗' }).click();
    await pageA1.locator('article:has-text("e2e-notes.txt")').getByRole('button', { name: '删除文件' }).click();
    await pageA1.getByRole('button', { name: '确认删除' }).click();
    await pageA1.waitForSelector('article:has-text("e2e-notes.txt")', { state: 'hidden' });
    await filters.getByRole('radio', { name: '全部' }).click();
    await pageA1.waitForSelector('article:has-text("64 × 48 px")');

    // Inspect the browser-generated clipboard payloads without touching the host clipboard.
    await pageA1.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text) => { window.copiedText = text; },
          write: async ([item]) => {
            const blob = await item.getType(item.types[0]);
            if (blob.type === 'image/png') window.copiedPngBytes = blob.size;
            else window.copiedText = await blob.text();
          },
        },
      });
    });
    await pageA1.getByRole('button', { name: '复制文本' }).click();
    assert(await pageA1.evaluate((text) => window.copiedText === text, sqlText), 'Copy preserves SQL');
    await pageA1.getByRole('button', { name: '复制图片' }).click();
    await pageA1.waitForFunction(() => window.copiedPngBytes > 0);
    await pageA1.waitForSelector('.quick-copy.copied:has-text("已复制")');
    for (const colorScheme of ['light', 'dark']) {
      await pageA1.emulateMedia({ colorScheme });
      const copied = await pageA1.locator('.quick-copy.copied').evaluate(el => [
        getComputedStyle(el).backgroundColor, getComputedStyle(el).color, getComputedStyle(el.querySelector('svg')).color,
      ]);
      assert(copied.join('|') === 'rgb(0, 145, 255)|rgb(255, 255, 255)|rgb(255, 255, 255)', 'Copied state ' + colorScheme);
    }
    const longCode = 'const example = "' + '示例'.repeat(1000) + '";';
    await pageA1.fill('textarea', longCode);
    await pageA1.press('textarea', 'Control+Enter');
    const longRow = pageA1.locator('article').filter({ hasText: 'const example' });
    await longRow.locator('.quick-copy').click();
    await pageA1.waitForFunction((text) => window.copiedText === text, longCode);
    assert(await pageA1.locator('dialog[open]').count() === 0, 'Quick copy does not open details');
    for (const [width, height] of [[1280, 800], [390, 844], [320, 640]]) {
      await pageA1.setViewportSize({ width, height });
      assert(await pageA1.evaluate(() => {
        const rect = el => el.getBoundingClientRect();
        const writer = rect(document.querySelector('.writer'));
        const history = rect(document.querySelector('.history'));
        return writer.bottom <= history.top && Math.abs(writer.width - history.width) < 1 &&
          document.documentElement.scrollWidth <= innerWidth &&
          [...document.querySelectorAll('.clip-card')].every(row => {
            const content = rect(row.querySelector('.clip-open'));
            const copy = rect(row.querySelector('.quick-copy'));
            const remove = rect(row.querySelector('.quick-delete'));
            return copy.left >= content.right && remove.left > copy.right && remove.right <= innerWidth &&
              Math.abs(copy.y - remove.y) < 1 &&
              (innerWidth > 760 || Math.min(copy.width, remove.width, copy.height, remove.height) >= 44);
          });
      }), 'Stacked workspace and paired actions at ' + width);
    }
    await longRow.locator('.clip-open').press('Enter');
    await pageA1.waitForSelector('dialog.detail-panel[open] .detail-text-body');
    assert(await pageA1.evaluate(() => document.documentElement.scrollWidth <= 320 &&
      document.querySelector('.detail-text-body').scrollWidth <= 320), 'Long code fits a narrow screen');
    let nativeDialogCount = 0;
    const trackNativeDialog = (dialog) => {
      nativeDialogCount++;
      void dialog.dismiss();
    };
    pageA1.on('dialog', trackNativeDialog);
    await pageA1.getByRole('button', { name: '删除', exact: true }).click();
    const detailPopconfirm = pageA1.locator('[data-testid="popconfirm"]:popover-open');
    await detailPopconfirm.waitFor({ state: 'visible' });
    await detailPopconfirm.getByRole('button', { name: '取消' }).click();
    await detailPopconfirm.waitFor({ state: 'hidden' });
    assert(await pageA1.locator('dialog.detail-panel[open]').count() === 1, 'Cancel popconfirm keeps detail dialog open');
    await pageA1.keyboard.press('Escape');
    assert(await longRow.isVisible(), 'Cancel deletion keeps the clip');
    const deletes = [];
    pageA1.on('request', req => {
      if (req.method() === 'DELETE') deletes.push(new URL(req.url()).pathname);
    });
    const deleteLong = longRow.getByRole('button', { name: '删除文本' });
    await deleteLong.click();
    const rowPopconfirm = pageA1.locator('[data-testid="popconfirm"]:popover-open');
    await rowPopconfirm.waitFor({ state: 'visible' });
    await rowPopconfirm.getByRole('button', { name: '取消' }).click();
    await rowPopconfirm.waitFor({ state: 'hidden' });
    assert(deletes.length === 0 && await longRow.isVisible(), 'Cancel quick delete leaves the row intact');
    const target = (await longRow.getAttribute('data-testid')).slice('clip-item-'.length);
    await deleteLong.click();
    await rowPopconfirm.waitFor({ state: 'visible' });
    await rowPopconfirm.getByRole('button', { name: '确认删除' }).click();
    await longRow.waitFor({ state: 'detached' });
    assert(nativeDialogCount === 0, 'Delete confirmation uses Popconfirm instead of native confirm()');
    pageA1.off('dialog', trackNativeDialog);
    assert(deletes.length === 1 && deletes[0] === '/api/v1/clips/' + target, 'Deleted only the selected clip');
    assert(await pageA1.locator('dialog[open]').count() === 0, 'Quick delete does not open details');
    await pageA1.reload({ waitUntil: 'networkidle' });
    for (const id of aliceClipIds) await pageA1.getByTestId('clip-item-' + id).waitFor();
    assert(await pageA1.locator('.clip-card').count() === 2, 'Original text and image survive reload');
    await pageA1.setViewportSize({ width: 1280, height: 800 });

    // Multi-tab check: open second tab in ctxA1 and verify logout broadcasts cleanly
    const pageA1Tab2 = await ctxA1.newPage();
    pageA1Tab2.on('pageerror', (e) => pageErrors.push(`A1Tab2: ${e.message}`));
    await pageA1Tab2.goto(serverOrigin, { waitUntil: 'networkidle' });
    await pageA1Tab2.waitForSelector('text=SELECT id, name');

    // 4. Alice Device 2 (fresh browser): logs in with new password, sees both clips, bidirectional reply, mobile sheet
    const ctxA2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageA2 = await ctxA2.newPage();
    pageA2.on('pageerror', (e) => pageErrors.push(`A2: ${e.message}`));
    await pageA2.goto(serverOrigin, { waitUntil: 'networkidle' });
    await pageA2.fill('[data-testid="login-email"]', 'alice@example.com');
    await pageA2.fill('[data-testid="login-password"]', 'AliceFinal!2026Pass');
    await pageA2.fill('[data-testid="login-device-alias"]', 'B-笔记本');
    await pageA2.click('[data-testid="login-submit"]');

    await pageA2.waitForSelector('text=SELECT id, name');
    await pageA2.waitForSelector('text=64 × 48 px');
    await pageA2.reload({ waitUntil: 'networkidle' });
    await pageA2.waitForSelector('text=SELECT id, name');

    await pageA2.click('article:has-text("64 × 48 px")');
    await pageA2.waitForSelector('[data-testid="detail-image-full"]');
    await pageA2.click('button:has-text("放大查看")');
    await pageA2.waitForSelector('dialog.lightbox-dialog[open]');
    await pageA2.keyboard.press('Escape');

    // Mobile responsive sheet on A2
    await pageA2.setViewportSize({ width: 390, height: 844 });
    await pageA2.waitForSelector('button.mobile-back-btn:visible');
    await pageA2.click('button.mobile-back-btn');

    // Playwright emulates foreground focus. Drive both visibility properties
    // together to cover background pauses and a delayed passive sync deterministically.
    const resumePage = pageA2;
    await resumePage.clock.install();
    await resumePage.reload({ waitUntil: 'networkidle' });
    await resumePage.getByRole('radio', { name: '文本' }).click();
    await resumePage.waitForSelector('.clip-type.image', { state: 'hidden' });
    await resumePage.fill('textarea', '未发送的演示草稿');
    for (const colorScheme of ['light', 'dark']) {
      await resumePage.emulateMedia({ colorScheme });
      const colors = await resumePage.evaluate(() => {
        const style = selector => getComputedStyle(document.querySelector(selector));
        return [style('.lens').backgroundColor, style('[aria-checked=true]').color,
          style('[data-testid=send-button]').backgroundColor, style('[data-testid=send-button]').color,
          style('[data-testid=send-button] svg').color];
      });
      const blue = 'rgb(0, 145, 255)';
      const white = 'rgb(255, 255, 255)';
      assert(colors.join() === [blue, white, blue, white, white].join(), colorScheme + ' solid controls: ' + colors);
    }
    let sessions = 0;
    let syncs = 0;
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    resumePage.on('request', req => { if (req.url().endsWith('/api/v1/session')) sessions++; });
    await resumePage.route('**/api/v1/sync', async route => {
      syncs++;
      assert(route.request().headers()['x-clip-activity'] === 'background', 'Resume must not renew');
      await delayed;
      await route.continue();
    });
    const visible = show => resumePage.evaluate(value => {
      Object.defineProperties(document, {
        hidden: { configurable: true, value: !value },
        visibilityState: { configurable: true, value: value ? 'visible' : 'hidden' },
      });
      document.dispatchEvent(new Event('visibilitychange'));
      return !!document.querySelector('.privacy-veil');
    }, show);
    await resumePage.setViewportSize({ width: 390, height: 420 });
    const scrollBefore = await resumePage.evaluate(() => { scrollTo(0, 80); return scrollY; });
    for (let i = 0; i < 5; i++) {
      assert(await visible(false), 'Hidden page is masked');
      assert(!await visible(true), 'No foreground veil');
    }
    assert(await resumePage.evaluate(() => document.activeElement === document.querySelector('textarea')), 'Draft focus retained');
    assert(scrollBefore > 0 && await resumePage.evaluate(() => scrollY) === scrollBefore, 'Scroll retained');
    assert(syncs === 0 && sessions === 0, 'Rapid returns add no requests');
    await resumePage.locator('.clip-open').first().click();
    await resumePage.waitForSelector('.detail-text-body');
    await visible(false);
    assert(await resumePage.locator('.detail-panel').evaluate(el => getComputedStyle(el).opacity === '0'), 'Modal is protected');
    await resumePage.clock.fastForward(20000);
    assert(syncs === 0, 'No hidden polls');
    assert(!await visible(true), 'Resume immediately before slow poll');
    const poll = resumePage.waitForRequest('**/api/v1/sync');
    await resumePage.clock.fastForward(50);
    await poll;
    for (let i = 0; i < 3; i++) {
      await visible(false);
      assert(!await visible(true), 'No wait on in-flight poll');
    }
    await resumePage.clock.fastForward(17000);
    assert(syncs === 1 && sessions === 0, 'Single sync in flight');
    const response = resumePage.waitForResponse('**/api/v1/sync');
    release();
    await response;
    assert(await resumePage.locator('dialog.detail-panel[open]').count() === 1, 'Detail survives');
    await resumePage.keyboard.press('Escape');
    assert(await resumePage.inputValue('textarea') === '未发送的演示草稿', 'Draft retained');
    assert(await resumePage.getByRole('radio', { name: '文本' }).isChecked(), 'Filter retained');
    await visible(false);
    await resumePage.clock.fastForward(2 * 86400000);
    assert(await resumePage.locator('.clip-card').count() > 0, 'Clip history is retained without expiring');
    await resumePage.clock.fastForward(6 * 86400000);
    await visible(true);
    await resumePage.waitForSelector('[data-testid=login-submit]');
    assert(await resumePage.locator('.clip-card').count() === 0, 'Expired session clears clips');

    // 5. Bob Browser C: logs in, changes password, creates clip, cannot access Alice's clips or /admin/api/*
    const ctxBob = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageBob = await ctxBob.newPage();
    pageBob.on('pageerror', (e) => pageErrors.push(`Bob: ${e.message}`));
    await pageBob.goto(serverOrigin, { waitUntil: 'networkidle' });
    await pageBob.fill('[data-testid="login-email"]', 'bob@example.com');
    await pageBob.fill('[data-testid="login-password"]', 'BobTemp!2026Init');
    await pageBob.click('[data-testid="login-submit"]');

    await pageBob.waitForSelector('[data-testid="force-current-password"]');
    await pageBob.fill('[data-testid="force-current-password"]', 'BobTemp!2026Init');
    await pageBob.fill('[data-testid="force-new-password"]', 'BobFinal!2026Pass');
    await pageBob.fill('[data-testid="force-confirm-password"]', 'BobFinal!2026Pass');
    await pageBob.click('[data-testid="force-change-pw-submit"]');
    await pageBob.waitForSelector('text=当前筛选下暂无记录');

    await pageBob.fill('[data-testid="composer-textarea"]', 'Bob 自己的私有内容');
    await pageBob.click('[data-testid="send-button"]');
    await pageBob.waitForSelector('text=Bob 自己的私有内容');

    const bobProbe = await pageBob.evaluate(async (ids) => {
      const results = [];
      for (const id of ids) {
        results.push((await fetch(`/api/v1/clips/${id}`)).status);
        results.push((await fetch(`/api/v1/clips/${id}/image`)).status);
      }
      results.push((await fetch('/admin/api/overview')).status);
      return results;
    }, aliceClipIds);
    assert(bobProbe.slice(0, -1).every((s) => s === 404), `Bob probing Alice clips: ${JSON.stringify(bobProbe)}`);
    assert(bobProbe[bobProbe.length - 1] === 401, `Bob probing /admin/api/overview must be 401, got ${bobProbe[bobProbe.length - 1]}`);

    // 6. Super Admin resets Bob's password via UI -> Bob's active session revoked, clips preserved after password change!
    await adminPage.click('button:has-text("刷新数据")');
    const bobRow = adminPage.locator('[data-testid="admin-user-row-bob@example.com"]');
    await bobRow.locator('button:has-text("重置密码")').click();
    await adminPage.waitForSelector('[data-testid="reset-temp-password"]');
    const bobResetTempPw = await adminPage.inputValue('[data-testid="reset-temp-password"]');
    await adminPage.click('[data-testid="reset-pw-confirm-btn"]');
    await adminPage.waitForSelector('text=原有历史记录已保留');

    // Bob's browser sees immediate session revocation on refresh, then logs in with temp pw -> forced change -> sees preserved clip!
    await pageBob.click('button:has-text("刷新")');
    await pageBob.waitForSelector('[data-testid="login-submit"]');
    await pageBob.fill('[data-testid="login-email"]', 'bob@example.com');
    await pageBob.fill('[data-testid="login-password"]', bobResetTempPw);
    await pageBob.click('[data-testid="login-submit"]');
    await pageBob.waitForSelector('[data-testid="force-current-password"]');
    await pageBob.fill('[data-testid="force-current-password"]', bobResetTempPw);
    await pageBob.fill('[data-testid="force-new-password"]', 'BobAfterReset!2026');
    await pageBob.fill('[data-testid="force-confirm-password"]', 'BobAfterReset!2026');
    await pageBob.click('[data-testid="force-change-pw-submit"]');
    await pageBob.waitForSelector('text=Bob 自己的私有内容');

    // A different account marker must invalidate the older tab without a poll.
    const switchTab = await ctxBob.newPage();
    await switchTab.goto(serverOrigin + '/index.html', { waitUntil: 'networkidle' });
    await switchTab.evaluate(() => localStorage.setItem('clip-bridge:session-marker', 'another-demo-user'));
    await pageBob.waitForSelector('[data-testid=login-submit]');
    assert(await pageBob.locator('.clip-card').count() === 0, 'Old account cleared after identity change');

    // 7. Logout broadcast across Alice's two tabs + zero content in localStorage/sessionStorage
    const storageCheck = await pageA1.evaluate(() => ({
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
    }));
    assert(!storageCheck.local.includes('demo_metrics'), 'No clip content in localStorage');
    assert(!storageCheck.session.includes('demo_metrics'), 'No clip content in sessionStorage');

    await pageA1.click('.account-btn');
    await pageA1.click('button:has-text("退出登录")');
    await pageA1.waitForSelector('[data-testid="login-submit"]');
    await pageA1Tab2.waitForSelector('[data-testid="login-submit"]');

    await ctxA1.close();
    await ctxA2.close();
    await ctxBob.close();
    await adminCtx.close();

    assert(pageErrors.length === 0, `Unexpected browser page errors: ${pageErrors.join('; ')}`);
    console.log('✅ All multi-user real-browser Playwright E2E scenarios passed (unauth login/admin gates, Access admin bootstrap & user management, forced password change, Alice 2-device text+image+mobile+multi-tab logout, Bob isolation & password-reset clip preservation).');
  } finally {
    await browser.close();
    server.close();
    await mf.dispose();
  }
}

main().catch((err) => {
  console.error('❌ E2E failed:', err);
  process.exit(1);
});
