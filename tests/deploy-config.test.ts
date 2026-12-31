import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { MIGRATION_0001_SQL, applyMigrationSql, createTestHarness } from './helpers/testEnv';

describe('Public repo hygiene, Deploy to Cloudflare config, and migration idempotency', () => {
  const root = process.cwd();

  it('keeps wrangler.jsonc free of account-specific IDs, protects /admin/api/*, and fails closed by default', () => {
    const raw = readFileSync(resolve(root, 'wrangler.jsonc'), 'utf8');
    const config = JSON.parse(raw) as {
      workers_dev: boolean;
      preview_urls: boolean;
      assets: { run_worker_first: string[] };
      d1_databases: Array<{ binding: string; database_name: string; database_id?: string; migrations_dir?: string }>;
      r2_buckets: Array<{ binding: string; bucket_name: string }>;
      triggers: { crons: string[] };
      observability: { enabled: boolean };
      keep_vars: boolean;
      vars?: Record<string, string>;
    };

    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.observability.enabled).toBe(false);
    expect(config.assets.run_worker_first).toEqual(['/api/*', '/admin/api/*']);
    expect(config.d1_databases).toHaveLength(1);
    expect(config.d1_databases[0]!.binding).toBe('DB');
    expect(config.d1_databases[0]!.database_id).toBeUndefined();
    expect(config.d1_databases[0]!.migrations_dir).toBe('migrations');
    expect(config.r2_buckets).toHaveLength(1);
    expect(config.r2_buckets[0]!.binding).toBe('FILES');
    expect(config.triggers.crons).toEqual(['0 * * * *']);
    expect(config.keep_vars).toBe(true);
    expect(config.vars).toBeUndefined();
  });

  it('configures package.json deploy script using binding name DB and cloudflare.bindings metadata', () => {
    const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
      cloudflare?: { bindings?: Record<string, { description: string }> };
    };

    expect(pkg.scripts['build']).toBe('vite build');
    expect(pkg.scripts['deploy']).toContain('wrangler d1 migrations apply DB --remote');
    expect(pkg.scripts['deploy']).toContain('wrangler deploy');
    expect(pkg.cloudflare?.bindings?.['DB']).toBeDefined();
    expect(pkg.cloudflare?.bindings?.['FILES']).toBeDefined();
    expect(pkg.cloudflare?.bindings?.['ACCESS_AUD']).toBeDefined();
    expect(pkg.cloudflare?.bindings?.['SUPER_ADMIN_EMAIL']).toBeDefined();
    expect(pkg.cloudflare?.bindings?.['CLIP_ENC_KEYS']).toBeDefined();
  });

  it('keeps pnpm-workspace.yaml compatible with pnpm 9.x and preserves pnpm 12 build allowlist', () => {
    const workspaceRaw = readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8');
    const workspace = yaml.load(workspaceRaw) as {
      packages?: string[];
      allowBuilds?: Record<string, boolean>;
    };
    const lockHeader = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8').split('\n')[0];

    expect(Array.isArray(workspace.packages)).toBe(true);
    expect(workspace.packages).toContain('.');
    expect(workspace.allowBuilds).toMatchObject({ esbuild: true, workerd: true });
    expect(lockHeader).toBe("lockfileVersion: '9.0'");
  });

  it('includes official Deploy to Cloudflare button and multi-user cutover docs in README with zero real secrets or personal paths', () => {
    const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
    const devVarsExample = readFileSync(resolve(root, '.dev.vars.example'), 'utf8');

    expect(readme).toContain(
      '[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/cl1107/clip-bridge)',
    );
    expect(readme).toContain('pnpm run deploy');
    expect(readme).toContain('SUPER_ADMIN_EMAIL');
    expect(readme).toContain('/admin');
    expect(readme).not.toContain('/Users/');
    expect(readme).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(devVarsExample).toMatch(/^ACCESS_AUD=$/m);
    expect(devVarsExample).toMatch(/^SUPER_ADMIN_EMAIL=$/m);
    expect(devVarsExample).toMatch(/^CLIP_ENC_KEYS=$/m);
  });

  it('re-applies migrations/0001_init.sql idempotently on an existing migrated D1 database', async () => {
    const harness = await createTestHarness();
    try {
      await applyMigrationSql(harness.db, MIGRATION_0001_SQL);
      const stats = await harness.db.prepare('SELECT COUNT(*) AS cnt FROM site_stats').first<{ cnt: number }>();
      expect(stats?.cnt).toBe(1);
    } finally {
      await harness.dispose();
    }
  });
});
