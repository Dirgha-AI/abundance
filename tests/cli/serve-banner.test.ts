import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCli,
  resolveServePort,
  serveBanner,
  useColor,
} from '../../src/cli/abundance.js';

/**
 * Audit F15 and F2.
 *
 * F15: `abundance serve --help` hid its port and the daemon printed no URL.
 * F2: a stale committed dist-web/index.html pointed at hashed assets that were
 * not on disk, so the web UI rendered blank. `scripts/check-dist-web.mjs` is the
 * five-line gate the audit asked for; these tests assert it fails on a stale
 * build and passes on a consistent one.
 *
 * The checker resolves `dist-web` relative to its own file, so it is copied
 * verbatim into a temp tree with a synthetic build. That exercises the real
 * script rather than a reimplementation, without touching the repo's dist-web.
 */
describe('abundance serve banner (F15)', () => {
  const serveHelp = (): string =>
    createCli().commands.find((command) => command.name() === 'serve')?.helpInformation() ?? '';

  it('documents --port and ABUNDANCE_PORT in serve --help', () => {
    const help = serveHelp();
    expect(help).toContain('--port');
    expect(help).toContain('ABUNDANCE_PORT');
    expect(help).toContain('PORT');
    expect(help).toMatch(/abundance serve --port 3019/);
  });

  it('resolves --port over ABUNDANCE_PORT over PORT over 3000', () => {
    expect(resolveServePort(3019, { ABUNDANCE_PORT: '4000', PORT: '5000' })).toBe(3019);
    expect(resolveServePort(undefined, { ABUNDANCE_PORT: '4000', PORT: '5000' })).toBe(4000);
    expect(resolveServePort(undefined, { PORT: '5000' })).toBe(5000);
    expect(resolveServePort(undefined, {})).toBe(3000);
  });

  it('refuses a malformed environment port instead of binding NaN', () => {
    for (const env of [{ ABUNDANCE_PORT: 'abc' }, { ABUNDANCE_PORT: '0' }, { PORT: '70000' }]) {
      expect(() => resolveServePort(undefined, env)).toThrow(/must be an integer in 1\.\.65535/);
    }
  });

  it('prints one line with the URL and health path', () => {
    expect(serveBanner(3019, { color: false })).toBe(
      'Listening at http://127.0.0.1:3019 (health: /health)'
    );
  });

  it('only emits ANSI when stdout is a TTY and NO_COLOR is unset', () => {
    expect(useColor({ isTTY: true }, {})).toBe(true);
    expect(useColor({ isTTY: false }, {})).toBe(false);
    expect(useColor({ isTTY: true }, { NO_COLOR: '1' })).toBe(false);
    expect(useColor({ isTTY: true }, { NO_COLOR: '' })).toBe(false);

    const colored = serveBanner(3019, { color: true });
    expect(colored).toContain('http://127.0.0.1:3019');
    expect(colored).not.toBe(serveBanner(3019, { color: false }));
  });
});

describe('check-dist-web gate (F2)', () => {
  const repoRoot = process.cwd();
  let root = '';

  const build = (html: string | null, files: string[]): void => {
    rmSync(join(root, 'dist-web'), { recursive: true, force: true });
    if (html === null) return;
    mkdirSync(join(root, 'dist-web', 'assets'), { recursive: true });
    writeFileSync(join(root, 'dist-web', 'index.html'), html);
    for (const file of files) {
      writeFileSync(join(root, 'dist-web', 'assets', file), '// build output\n');
    }
  };

  const check = () =>
    spawnSync(process.execPath, [join(root, 'scripts', 'check-dist-web.mjs')], {
      encoding: 'utf8',
    });

  const indexHtml = (script: string, style: string): string =>
    [
      '<!doctype html>',
      '<html><head>',
      `<link rel="stylesheet" href="/assets/${style}">`,
      '</head><body><div id="root"></div>',
      `<script type="module" crossorigin src="/assets/${script}"></script>`,
      '</body></html>',
    ].join('');

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'abundance-check-dist-web-'));
    mkdirSync(join(root, 'scripts'), { recursive: true });
    cpSync(
      join(repoRoot, 'scripts', 'check-dist-web.mjs'),
      join(root, 'scripts', 'check-dist-web.mjs')
    );
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('passes when every referenced asset exists', () => {
    build(indexHtml('index-new.js', 'index-new.css'), ['index-new.js', 'index-new.css']);
    const result = check();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('all 2 referenced assets present');
  });

  it('fails when index.html points at an asset from a previous build', () => {
    build(indexHtml('index-old.js', 'index-old.css'), ['index-new.js', 'index-new.css']);
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('references missing files');
    expect(result.stderr).toContain('/assets/index-old.js');
    expect(result.stderr).toContain('/assets/index-old.css');
  });

  it('fails when dist-web/index.html is absent', () => {
    build(null, []);
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('dist-web/index.html missing');
  });
});
