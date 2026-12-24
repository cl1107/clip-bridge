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
const MIGRATION_SQL = readFileSync(resolve(ROOT, 'migrations/0001_init.sql'), 'utf8');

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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA (with transparency)
  const rawScanlines = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    rawScanlines[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      rawScanlines[px] = 24;
      rawScanlines[px + 1] = 88;
      rawScanlines[px + 2] = 122;
      rawScanlines[px + 3] = x < 8 && y < 8 ? 0 : 255; // transparent corner + opaque body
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

  // Compile Worker app module cleanly for Node E2E harness via Vite SSR build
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

  // Start real Miniflare D1
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: `e2e-db-${crypto.randomUUID()}` },
  });
  const db = await mf.getD1Database('DB');
  await applyMigrationSql(db, MIGRATION_SQL);

  const signer = await createRsaSigner('e2e-key-1');
  const teamDomain = 'e2e-team.cloudflareaccess.com';
  const issuer = `https://${teamDomain}`;
  const aud = 'e2e-aud-tag-clip-bridge';
  const encKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');

  const app = createApp({
    fetchJwks: async () => ({ keys: [signer.publicJwk] }),
  });

  let serverOrigin = '';
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', serverOrigin);
      if (url.pathname.startsWith('/api/')) {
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
          APP_ORIGIN: serverOrigin,
          ACCESS_TEAM_DOMAIN: teamDomain,
          ACCESS_AUD: aud,
          CLIP_ENC_KEYS: encKey,
        });
        res.statusCode = webRes.status;
        webRes.headers.forEach((value, key) => {
          res.setHeader(key, value);
        });
        const outBuf = Buffer.from(await webRes.arrayBuffer());
        res.end(outBuf);
        return;
      }

      // Serve built static assets from dist/client with strict CSP (HTTP-safe for localhost)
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
  const aliceJwt = await signer.sign({
    iss: issuer,
    aud: [aud],
    sub: 'e2e-sub-alice',
    email: 'alice@example.com',
    iat: nowSec - 10,
    exp: nowSec + 3600,
  });
  const bobJwt = await signer.sign({
    iss: issuer,
    aud: [aud],
    sub: 'e2e-sub-bob',
    email: 'bob@example.com',
    iat: nowSec - 10,
    exp: nowSec + 3600,
  });

  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({ executablePath, headless: true });
  const pageErrors = [];

  try {
    // 1. Unauthenticated browser fails closed
    const anonCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const anonPage = await anonCtx.newPage();
    anonPage.on('pageerror', (e) => pageErrors.push(`anon: ${e.message}`));
    await anonPage.goto(serverOrigin, { waitUntil: 'networkidle' });
    await anonPage.waitForSelector('text=重新验证登录');
    await anonCtx.close();

    // 2. Browser A1 (Alice, Desktop)
    const ctxA1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctxA1.addCookies([
      { name: 'CF_Authorization', value: aliceJwt, url: serverOrigin, httpOnly: true, sameSite: 'Lax' },
    ]);
    const pageA1 = await ctxA1.newPage();
    pageA1.on('pageerror', (e) => pageErrors.push(`A1: ${e.message}`));
    await pageA1.goto(serverOrigin, { waitUntil: 'networkidle' });
    await pageA1.waitForSelector('[data-testid="account-email"]');
    assert((await pageA1.textContent('[data-testid="account-email"]')) === 'alice@example.com', 'Alice email shown');

    // Set device alias
    await pageA1.fill('input[aria-label="本机设备别名"]', 'A-桌面端');

    // Verify local secret blocker blocks private key
    await pageA1.fill('[data-testid="composer-textarea"]', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc123');
    await pageA1.waitForSelector('[data-testid="secret-block-alert"]');
    assert(await pageA1.isDisabled('[data-testid="send-button"]'), 'Send button disabled when secret detected');

    // Send multiline Chinese + emoji + SQL text
    const sqlText = 'SELECT id, name\n\tFROM demo_metrics\nWHERE status = \'ok\'; -- 测试🚀';
    await pageA1.fill('[data-testid="composer-textarea"]', sqlText);
    await pageA1.click('[data-testid="send-button"]');
    await pageA1.waitForSelector('text=SELECT id, name');

    // Upload a real PNG image via file input & verify compressed staging preview
    await pageA1.setInputFiles('input[type="file"]', {
      name: 'chart.png',
      mimeType: 'image/png',
      buffer: createSamplePngBuffer(),
    });
    await pageA1.waitForSelector('[data-testid="staged-image-card"]');
    await pageA1.click('button:has-text("确认发送图片")');
    await pageA1.waitForSelector('text=64 × 48 px');

    // Capture Alice's clip IDs from DOM data-testid for cross-account check
    const aliceClipIds = await pageA1.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid^="clip-item-"]')).map((el) =>
        el.getAttribute('data-testid').replace('clip-item-', ''),
      ),
    );
    assert(aliceClipIds.length === 2, `Expected 2 Alice clips, got ${aliceClipIds.length}`);

    // 3. Browser A2 (Alice, second device — was offline while A1 sent!)
    const ctxA2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctxA2.addCookies([
      { name: 'CF_Authorization', value: aliceJwt, url: serverOrigin, httpOnly: true, sameSite: 'Lax' },
    ]);
    const pageA2 = await ctxA2.newPage();
    pageA2.on('pageerror', (e) => pageErrors.push(`A2: ${e.message}`));
    await pageA2.goto(serverOrigin, { waitUntil: 'networkidle' });
    await pageA2.fill('input[aria-label="本机设备别名"]', 'B-笔记本');
    await pageA2.waitForSelector('text=SELECT id, name');
    await pageA2.waitForSelector('text=64 × 48 px');
    await pageA2.waitForSelector('text=A-桌面端');

    // Reload A2 and confirm records are NOT consumed
    await pageA2.reload({ waitUntil: 'networkidle' });
    await pageA2.waitForSelector('text=SELECT id, name');
    await pageA2.waitForSelector('text=64 × 48 px');

    // Open text detail on A2 and verify exact text preservation
    await pageA2.click('article:has-text("SELECT id, name")');
    await pageA2.waitForSelector('[data-testid="detail-text-body"]');
    assert((await pageA2.textContent('[data-testid="detail-text-body"]')) === sqlText, 'Exact SQL text preserved');

    // Open image detail on A2 -> lazy loads full image -> open zoom lightbox
    await pageA2.click('article:has-text("64 × 48 px")');
    await pageA2.waitForSelector('[data-testid="detail-image-full"]');
    await pageA2.click('button:has-text("放大查看")');
    await pageA2.waitForSelector('dialog.lightbox-dialog[open]');
    await pageA2.keyboard.press('Escape');

    // Bidirectional reply from A2 -> A1 sees it on refresh
    await pageA2.fill('[data-testid="composer-textarea"]', '来自 B-笔记本 的双向回复文本');
    await pageA2.click('[data-testid="send-button"]');
    await pageA2.waitForSelector('text=来自 B-笔记本 的双向回复文本');

    await pageA1.click('button:has-text("刷新")');
    await pageA1.waitForSelector('text=来自 B-笔记本 的双向回复文本');

    // Test mobile responsive detail sheet on A2 (currently has image detail selected, so mobile sheet opens immediately)
    await pageA2.setViewportSize({ width: 390, height: 844 });
    await pageA2.waitForSelector('button.mobile-back-btn:visible');
    await pageA2.click('button.mobile-back-btn');
    await pageA2.click('article:has-text("SELECT id, name")');
    await pageA2.waitForSelector('button.mobile-back-btn:visible');
    await pageA2.click('button.mobile-back-btn');

    // 4. Browser C (User Bob — strictly isolated!)
    const ctxBob = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctxBob.addCookies([
      { name: 'CF_Authorization', value: bobJwt, url: serverOrigin, httpOnly: true, sameSite: 'Lax' },
    ]);
    const pageBob = await ctxBob.newPage();
    pageBob.on('pageerror', (e) => pageErrors.push(`Bob: ${e.message}`));
    await pageBob.goto(serverOrigin, { waitUntil: 'networkidle' });
    await pageBob.waitForSelector('text=当前筛选下暂无记录');

    // Direct API attempts from Bob's browser against Alice's clip IDs must all return 404
    const bobProbeStatuses = await pageBob.evaluate(async (ids) => {
      const results = [];
      for (const id of ids) {
        results.push((await fetch(`/api/v1/clips/${id}`)).status);
        results.push((await fetch(`/api/v1/clips/${id}/thumb`)).status);
        results.push((await fetch(`/api/v1/clips/${id}/image`)).status);
      }
      return results;
    }, aliceClipIds);
    assert(
      bobProbeStatuses.every((s) => s === 404),
      `Expected all 404 for Bob probing Alice clips, got ${JSON.stringify(bobProbeStatuses)}`,
    );
    await ctxBob.close();

    // 5. Delete sync & Clear-all confirmation
    const imgCard = pageA1.locator('article:has-text("64 × 48 px")');
    await imgCard.locator('button:has-text("删除")').click();
    await pageA1.waitForSelector('article:has-text("64 × 48 px")', { state: 'detached' });

    await pageA2.setViewportSize({ width: 1280, height: 800 });
    await pageA2.click('button:has-text("刷新")');
    await pageA2.waitForSelector('article:has-text("64 × 48 px")', { state: 'detached' });

    // Clear all requires secondary dialog confirmation
    await pageA1.click('button:has-text("清空全部")');
    await pageA1.waitForSelector('dialog.app-dialog[open]');
    await pageA1.click('[data-testid="confirm-clear-all-btn"]');
    await pageA1.waitForSelector('text=当前筛选下暂无记录');

    // A second login can change the cookie of a still-open tab.
    await pageA2.fill('[data-testid="composer-textarea"]', 'private draft for Alice');
    await ctxA2.addCookies([
      { name: 'CF_Authorization', value: bobJwt, url: serverOrigin, httpOnly: true, sameSite: 'Lax' },
    ]);
    await pageA2.click('button:has-text("刷新")');
    await pageA2.waitForSelector('text=重新验证登录');
    assert(await pageA2.locator('[data-testid="composer-textarea"]').count() === 0, 'Old account cleared');

    // 6. Verify zero clip content persisted in localStorage / sessionStorage, and clean logout
    const storageCheck = await pageA1.evaluate(() => ({
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
    }));
    assert(!storageCheck.local.includes('demo_metrics'), 'No clip content in localStorage');
    assert(!storageCheck.session.includes('demo_metrics'), 'No clip content in sessionStorage');

    await pageA1.click('button:has-text("退出登录")');
    await pageA1.waitForSelector('text=重新验证登录');
    const afterLogoutStorage = await pageA1.evaluate(() => Object.keys(localStorage).length);
    assert(afterLogoutStorage === 0, 'localStorage cleared after logout');

    await ctxA1.close();
    await ctxA2.close();

    assert(pageErrors.length === 0, `Unexpected browser page errors: ${pageErrors.join('; ')}`);
    console.log('✅ All real-browser Playwright E2E scenarios passed (unauth fail-closed, A1<->A2 bidirectional text+image, secret blocker, mobile sheet, Bob isolation, delete+clear sync, logout hygiene).');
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
