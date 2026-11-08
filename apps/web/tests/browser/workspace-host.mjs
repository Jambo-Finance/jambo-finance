import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const repositoryDirectory = path.resolve(appDirectory, '../..');
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const nextBinary = appRequire.resolve('next/dist/bin/next');
const temporaryPrefix = path.join(os.tmpdir(), 'jambo-finance-workspace-ui-');

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

export async function startWorkspaceHost({ fixtureFile, pageProps = {}, bridge, port: chosenPort = 0 }) {
  const port = chosenPort || await availablePort();
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, 'The review port must be 1024–65535.');
  if (bridge) {
    const location = new URL(bridge.origin);
    assert.ok(location.protocol === 'http:' && location.hostname === '127.0.0.1' && location.port
      && location.origin === bridge.origin && !location.username && !location.password,
    'The bridge must be an exact loopback HTTP origin.');
    assert.ok(typeof bridge.capability === 'string' && bridge.capability.length >= 32,
      'An unpredictable server-only bridge capability is required.');
  }

  assert.ok((await lstat(fixtureFile)).isFile(), 'The review fixture must exist before starting the host.');
  const temporaryDirectory = await mkdtemp(temporaryPrefix);
  let child;
  let stopped = false;
  let childExited = false;
  let exitPromise;
  const stop = () => { child?.kill('SIGTERM'); };

  async function stopChild() {
    if (!child || childExited) return;
    stop();
    const timeout = setTimeout(() => { child?.kill('SIGKILL'); }, 5_000);
    try { await exitPromise; } catch { /* Preserve the original startup failure. */ }
    finally { clearTimeout(timeout); }
  }

  async function cleanup() {
    if (stopped) return;
    stopped = true;
    assert.ok(temporaryDirectory.startsWith(temporaryPrefix));
    assert.equal(path.dirname(temporaryDirectory), path.dirname(temporaryPrefix));
    await rm(temporaryDirectory, { recursive: true, force: true });
  }

  try {
    const app = path.join(temporaryDirectory, 'app');
    await mkdir(app);
    await symlink(path.join(appDirectory, 'node_modules'), path.join(temporaryDirectory, 'node_modules'), 'dir');
    const manifest = JSON.parse(await readFile(path.join(appDirectory, 'package.json'), 'utf8'));
    await writeFile(path.join(temporaryDirectory, 'package.json'), JSON.stringify({
      name: 'jambo-finance-synthetic-workspace-review', private: true,
      dependencies: Object.fromEntries(['next', 'react', 'react-dom'].map((name) => [name, manifest.dependencies[name]])),
    }, null, 2) + '\n');
    await writeFile(path.join(temporaryDirectory, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2017', lib: ['dom', 'dom.iterable', 'esnext'], strict: true,
        noEmit: true, skipLibCheck: true, esModuleInterop: true, resolveJsonModule: true,
        module: 'esnext', moduleResolution: 'bundler', isolatedModules: true,
        jsx: 'react-jsx', plugins: [{ name: 'next' }],
        paths: { '@/*': [path.relative(temporaryDirectory, path.join(appDirectory, 'src/*'))] },
      },
      include: ['next-env.d.ts', '**/*.ts', '**/*.tsx', '.next/types/**/*.ts'], exclude: ['node_modules'],
    }, null, 2) + '\n');
    // This review app imports source outside its own temporary directory. Keep
    // the existing @/ alias explicit in the temporary webpack configuration;
    // the repository's Next configuration is never read or changed here.
    await writeFile(path.join(temporaryDirectory, 'next.config.mjs'), `export default {
    devIndicators: false,
    webpack(config) {
      config.resolve.alias['@'] = ${JSON.stringify(path.join(appDirectory, 'src'))};
      return config;
    },
  };
  `);
    await copyFile(path.join(appDirectory, 'postcss.config.mjs'), path.join(temporaryDirectory, 'postcss.config.mjs'));
    await copyFile(path.join(appDirectory, 'src/fonts/outfit-variable.woff2'), path.join(app, 'outfit.woff2'));
    await writeFile(path.join(app, 'layout.tsx'), `import type { ReactNode } from 'react';
  import localFont from 'next/font/local';
  import './review.css';
  const outfit = localFont({ src: './outfit.woff2', weight: '100 900', style: 'normal', display: 'swap', variable: '--font-jambo-finance-sans' });
  export const metadata = { title: 'Jambo Finance — synthetic workspace review', robots: { index: false, follow: false } };
  export default function Layout({ children }: { children: ReactNode }) {
    return <html lang="en" className={outfit.variable} data-theme="light"><body>{children}</body></html>;
  }
  `);
    await writeFile(path.join(app, 'page.tsx'), `import Fixture from ${JSON.stringify(fixtureFile)};
  export default function Page() { return <Fixture {...${JSON.stringify(pageProps)}} />; }
  `);
    await writeFile(path.join(app, 'review.css'), `@import ${JSON.stringify(path.join(appDirectory, 'src/app/globals.css'))};
  @source ${JSON.stringify(path.join(appDirectory, 'src/components'))};
  @source ${JSON.stringify(path.join(appDirectory, 'src/features/tax-filing-cases'))};
  @source ${JSON.stringify(path.join(appDirectory, 'tests/browser'))};
  html { min-height: 100%; }
  body { margin: 0; min-width: 0; }
  `);

    if (bridge) {
      await mkdir(path.join(app, 'api', '[operation]'), { recursive: true });
      await writeFile(path.join(app, 'api', '[operation]', 'route.ts'), `
  export const dynamic = 'force-dynamic';
  export async function POST(request: Request, context: { params: Promise<{ operation: string }> }) {
    const { operation } = await context.params;
    const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
    if (!['workspace', 'fixture'].includes(operation)) return new Response(null, { status: 404, headers: privateHeaders });
    if (request.headers.get('host') !== ${JSON.stringify(`127.0.0.1:${port}`)}
      || request.headers.get('origin') !== ${JSON.stringify(`http://127.0.0.1:${port}`)}) return new Response(null, { status: 403, headers: privateHeaders });
    const headers = new Headers();
    for (const name of ['content-type', 'content-encoding', 'cookie', 'origin', 'sec-fetch-site']) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set('x-jambo-local-capability', ${JSON.stringify(bridge.capability)});
    const upstream = await fetch(${JSON.stringify(bridge.origin)} + '/' + operation, {
      method: 'POST', headers, body: request.body, duplex: 'half', redirect: 'error', cache: 'no-store',
    } as RequestInit & { duplex: string });
    const responseHeaders = new Headers(privateHeaders);
    for (const name of ['content-type', 'vary']) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    for (const cookie of upstream.headers.getSetCookie()) responseHeaders.append('set-cookie', cookie);
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  }
  `);
    }

    // The temporary app has no production API/Auth/Server Action, credentials, database URL
    // or repository .env file. Only installed packages and synthetic UI are used.
    const environment = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM']
      .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
    child = spawn(process.execPath, [nextBinary, 'dev', temporaryDirectory, '--webpack',
      '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: temporaryDirectory,
      env: { ...environment, NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1' },
      stdio: 'inherit',
    });
    exitPromise = new Promise((resolve, reject) => {
      child.once('error', (error) => { childExited = true; reject(error); });
      child.once('exit', (code, signal) => { childExited = true; resolve(signal ? 0 : code ?? 1); });
    });
    // An asynchronous startup callback may fail before we await process exit.
    void exitPromise.catch(() => {});
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.log(`${bridge ? 'Local database review' : 'Synthetic review only'}: http://127.0.0.1:${port}`);
    console.log(`Launcher PID: ${process.pid}`);
    console.log(`Temporary app: ${temporaryDirectory}`);
    console.log(`Repository: ${repositoryDirectory} (no product route or configuration changed)`);
    console.log('Press Ctrl-C to stop the loopback server and remove this temporary app.');
    await bridge?.onReady?.({ port, child, temporaryDirectory });
    const exitCode = await exitPromise;
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await cleanup();
    console.log(`Workspace review stopped; removed ${temporaryDirectory}`);
    process.exitCode = exitCode;
  } catch (error) {
    await stopChild();
    await cleanup();
    throw error;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }

}
