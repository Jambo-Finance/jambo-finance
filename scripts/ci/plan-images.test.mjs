import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {changedComponents, changedPaths, planImages} from './plan-images.mjs';

const baseline = '1'.repeat(40);
const revision = '2'.repeat(40);
const web = `ghcr.io/jambo-finance/web@sha256:${'a'.repeat(64)}`;
const proxy = `ghcr.io/jambo-finance/nginx@sha256:${'b'.repeat(64)}`;
const env = {
  GITHUB_REPOSITORY: 'Jambo-Finance/jambo-finance', GITHUB_SHA: revision,
  GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', FORCE_PUBLISH: 'false', MANUAL_DEPLOY: 'false',
  BASELINE_REVISION: baseline, BASELINE_WEB_IMAGE: web, BASELINE_PROXY_IMAGE: proxy
};
const plan = (paths, overrides = {}) => planImages({...env, ...overrides}, (from, to) => {
  assert.equal(from, baseline);
  assert.equal(to, revision);
  return paths;
});

test('web-only release retains the exact accepted Nginx digest', () => {
  const result = plan(['apps/web/src/app/page.tsx']);
  assert.equal(result.web_changed, true);
  assert.equal(result.proxy_changed, false);
  assert.equal(result.proxy_image, proxy);
  assert.equal(result.web_image, `ghcr.io/jambo-finance/web:sha-${revision}-123-2`);
  assert.equal(result.test_pair, true);
  assert.equal(result.test_proxy_logging, false);
  assert.equal(result.release_requested, true);
});
test('Nginx-only release retains the exact accepted web digest', () => {
  const result = plan(['apps/nginx/nginx.conf']);
  assert.equal(result.web_changed, false);
  assert.equal(result.web_image, web);
  assert.equal(result.proxy_changed, true);
  assert.equal(result.test_proxy_logging, true);
});
test('both contexts changing rebuilds both', () => {
  const result = plan(['apps/web/Dockerfile', 'apps/nginx/Dockerfile']);
  assert.equal(result.web_changed, true);
  assert.equal(result.proxy_changed, true);
});
for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.dockerignore']) {
  test(`shared web build input ${path} rebuilds web only`, () => {
    assert.deepEqual(changedComponents([path]), {web: true, proxy: false, smoke: false, logging: false});
  });
}
for (const path of ['README.md', '.github/workflows/ci.yml', 'infrastructure/deploy.sh', 'infrastructure/compose.web.yaml', 'scripts/ci/plan-images.mjs']) {
  test(`non-image input ${path} does not rebuild or deploy`, () => {
    const result = plan([path]);
    assert.equal(result.web_image, web);
    assert.equal(result.proxy_image, proxy);
    assert.equal(result.test_pair, false);
    assert.equal(result.test_proxy_logging, false);
    assert.equal(result.release_requested, false);
  });
}
test('smoke harness change tests the accepted pair without deploying', () => {
  const result = plan(['scripts/ci/smoke-containers.sh']);
  assert.equal(result.test_pair, true);
  assert.equal(result.release_requested, false);
});
test('logging harness change tests accepted images without builds or deployment', () => {
  const result = plan(['scripts/ci/test-nginx-logging.mjs']);
  assert.equal(result.web_changed, false);
  assert.equal(result.proxy_changed, false);
  assert.equal(result.web_image, web);
  assert.equal(result.proxy_image, proxy);
  assert.equal(result.test_pair, true);
  assert.equal(result.test_proxy_logging, true);
  assert.equal(result.release_requested, false);
});
test('manual deployment can repair/reapply an unchanged pair without builds', () => {
  const result = plan([], {MANUAL_DEPLOY: 'true'});
  assert.equal(result.web_changed, false);
  assert.equal(result.proxy_changed, false);
  assert.equal(result.test_pair, true);
  assert.equal(result.release_requested, true);
  assert.equal(result.test_proxy_logging, false);
});
test('explicit full publication builds both without needing a VPS baseline or Git diff', () => {
  const result = planImages({...env, FORCE_PUBLISH: 'true', BASELINE_REVISION: '', BASELINE_WEB_IMAGE: '', BASELINE_PROXY_IMAGE: ''}, () => {
    throw new Error('Must not compare on a forced build');
  });
  assert.equal(result.web_changed, true);
  assert.equal(result.proxy_changed, true);
  assert.equal(result.release_requested, true);
  assert.equal(result.test_proxy_logging, true);
});
for (const overrides of [
  {BASELINE_REVISION: ''}, {BASELINE_REVISION: 'main'}, {BASELINE_WEB_IMAGE: ''}, {BASELINE_PROXY_IMAGE: ''},
  {BASELINE_WEB_IMAGE: proxy}, {BASELINE_PROXY_IMAGE: web}, {BASELINE_WEB_IMAGE: `${web}\nother=value`},
  {BASELINE_WEB_IMAGE: 'ghcr.io/jambo-finance/web:latest'}, {BASELINE_REVISION: 'A'.repeat(40)}
]) {
  test(`invalid baseline fails before comparison: ${Object.keys(overrides)[0]} ${JSON.stringify(Object.values(overrides)[0])}`, () => {
    assert.throws(() => planImages({...env, ...overrides}, () => { throw new Error('Comparison must not run'); }), /baseline unavailable/);
  });
}
for (const overrides of [{GITHUB_SHA: 'main'}, {GITHUB_REPOSITORY: 'other/repo'}, {GITHUB_RUN_ID: '1\nattack'}, {GITHUB_RUN_ATTEMPT: ''}, {FORCE_PUBLISH: ''}, {MANUAL_DEPLOY: 'yes'}]) {
  test(`invalid workflow input ${Object.keys(overrides)[0]} is rejected`, () => {
    assert.throws(() => plan([], overrides), /Expected|Unexpected/);
  });
}
test('Git comparison includes changes from failed/skipped intermediate releases and rename endpoints', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'jambo-image-plan-'));
  const git = (...args) => execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}}).trim();
  const write = (path, value) => { mkdirSync(join(cwd, path, '..'), {recursive: true}); writeFileSync(join(cwd, path), value); };
  const commit = () => { git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q');
    write('apps/nginx/nginx.conf', 'original');
    write('README.md', 'original');
    const accepted = commit();
    write('apps/nginx/nginx.conf', 'intermediate changed Nginx');
    commit(); // Not accepted on VPS. Comparing only the last push would miss this.
    mkdirSync(join(cwd, 'apps/web'), {recursive: true});
    renameSync(join(cwd, 'README.md'), join(cwd, 'apps/web/moved.md'));
    write('apps/web/odd\nname.ts', 'export {};');
    for (let i = 0; i < 350; i++) write(`docs/${i}.md`, 'fixture');
    const head = commit();
    const paths = changedPaths(accepted, head, cwd);
    assert.equal(paths.length, 354);
    assert.ok(paths.includes('README.md'));
    assert.ok(paths.includes('apps/web/moved.md'));
    assert.ok(paths.includes('apps/web/odd\nname.ts'));
    assert.deepEqual(changedComponents(paths), {web: true, proxy: true, smoke: false, logging: false});
    assert.deepEqual(changedPaths(head, head, cwd), []);
    assert.throws(() => changedPaths(accepted, accepted, cwd), /does not match/);
    assert.throws(() => changedPaths('f'.repeat(40), head, cwd), /missing from history/);
    assert.throws(() => changedPaths('main', head, cwd), /full lowercase/);
    git('checkout', '--detach', '-q', accepted);
    write('branch.md', 'diverged');
    const divergent = commit();
    assert.throws(() => changedPaths(head, divergent, cwd), /not an ancestor/);
  } finally { rmSync(cwd, {recursive: true, force: true}); }
});
