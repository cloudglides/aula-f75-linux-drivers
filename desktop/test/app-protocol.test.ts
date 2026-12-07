import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppRequestHandler, resolveUnderRoot } from '../src/app-protocol';
import { inlineScriptHashes, productionCsp } from '../src/csp';
import { sameOriginAs } from '../src/config';

let root: string;
let outside: string;
let handle: (req: Request) => Promise<Response>;

const INLINE = 'self.__next_f.push([0])';
const sha = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;

beforeAll(() => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'aula-proto-'));
  root = path.join(base, 'renderer');
  outside = path.join(base, 'secret.txt');
  mkdirSync(path.join(root, '_next', 'static'), { recursive: true });
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(
    path.join(root, 'index.html'),
    `<!DOCTYPE html><html><head><script src="/_next/static/a.js" async=""></script></head><body><script>${INLINE}</script></body></html>`,
  );
  writeFileSync(path.join(root, '404.html'), '<p>not found</p>');
  writeFileSync(path.join(root, 'about.html'), '<p>about</p>');
  writeFileSync(path.join(root, 'docs', 'index.html'), '<p>docs</p>');
  writeFileSync(path.join(root, '_next', 'static', 'a.js'), 'console.log(1)');
  writeFileSync(path.join(root, '_next', 'static', 'a.css'), 'body{}');
  writeFileSync(outside, 'nope');
  handle = createAppRequestHandler({ root, host: 'aula' });
});

afterAll(() => rmSync(path.dirname(root), { recursive: true, force: true }));

describe('resolveUnderRoot', () => {
  test('stays inside root', () => {
    expect(resolveUnderRoot('/r', '/a/b.js')).toBe('/r/a/b.js');
    expect(resolveUnderRoot('/r', '/../../etc/passwd')).toBe('/r/etc/passwd');
    expect(resolveUnderRoot('/r', '/%2e%2e/%2e%2e/etc/passwd')).toBe('/r/etc/passwd');
    expect(resolveUnderRoot('/r', '/a/%00')).toBeNull();
    expect(resolveUnderRoot('/r', '/%E0%A4%A')).toBeNull();
  });
});

describe('app:// handler', () => {
  test('serves index with a CSP that hashes the inline script', async () => {
    const res = await handle(new Request('app://aula/'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(sha(INLINE));
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('static assets with correct MIME types', async () => {
    const js = await handle(new Request('app://aula/_next/static/a.js'));
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(await js.text()).toBe('console.log(1)');
    const css = await handle(new Request('app://aula/_next/static/a.css?v=1'));
    expect(css.headers.get('content-type')).toContain('text/css');
  });

  test('extensionless and directory routes', async () => {
    expect(await (await handle(new Request('app://aula/about'))).text()).toBe('<p>about</p>');
    expect(await (await handle(new Request('app://aula/docs/'))).text()).toBe('<p>docs</p>');
  });

  test('missing file → 404 page', async () => {
    const res = await handle(new Request('app://aula/nope.js'));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('<p>not found</p>');
  });

  test('traversal never reaches files outside root', async () => {
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/_next/../../secret.txt']) {
      const res = await handle(new Request(`app://aula${p}`));
      expect(await res.text()).not.toBe('nope');
    }
  });

  test('other hosts and methods are refused', async () => {
    expect((await handle(new Request('app://evil/'))).status).toBe(404);
    expect((await handle(new Request('app://aula/', { method: 'POST', body: 'x' }))).status).toBe(405);
    const head = await handle(new Request('app://aula/', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });
});

describe('csp helpers', () => {
  test('ignores external and empty scripts, dedupes', () => {
    const html = `<script src="/x.js"></script><script></script><script>a()</script><script type="text/javascript">a()</script>`;
    expect(inlineScriptHashes(html)).toEqual([sha('a()')]);
  });

  test('production policy has no unsafe sources', () => {
    expect(productionCsp([sha('x')])).not.toMatch(/unsafe|\*|https?:/);
  });
});

describe('sameOriginAs', () => {
  const isApp = sameOriginAs('app://aula/');
  const isDev = sameOriginAs('http://localhost:3000/');
  test('custom scheme origins compare by scheme + host', () => {
    expect(isApp('app://aula')).toBe(true);
    expect(isApp('app://aula/_next/x.js')).toBe(true);
    expect(isApp('app://aula.evil/')).toBe(false);
    expect(isApp('app://evil/')).toBe(false);
    expect(isApp('https://aula/')).toBe(false);
    expect(isApp('file:///etc/passwd')).toBe(false);
    expect(isApp('null')).toBe(false);
    expect(isApp(undefined)).toBe(false);
  });
  test('dev origin is exact', () => {
    expect(isDev('http://localhost:3000/')).toBe(true);
    expect(isDev('http://localhost:3001/')).toBe(false);
    expect(isDev('http://localhost.evil.com:3000/')).toBe(false);
    expect(isDev('http://127.0.0.1:3000/')).toBe(false);
  });
});
