// Match the current Docker COPY inputs. New shared build inputs belong here too.
import {execFileSync} from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const revisionPattern = /^[0-9a-f]{40}$/;
const repositories = {
  web: 'ghcr.io/jambo-finance/web',
  proxy: 'ghcr.io/jambo-finance/nginx'
};
const webRootInputs = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.dockerignore']);

export function changedComponents(paths) {
  return {
    web: paths.some(path => path.startsWith('apps/web/') || webRootInputs.has(path)),
    proxy: paths.some(path => path.startsWith('apps/nginx/')),
    smoke: paths.includes('scripts/ci/smoke-containers.sh'),
    logging: paths.includes('scripts/ci/test-nginx-logging.mjs')
  };
}

export function changedPaths(baseline, revision, cwd = process.cwd()) {
  if (!revisionPattern.test(baseline) || !revisionPattern.test(revision)) {
    throw new Error('Comparison requires two full lowercase commit IDs.');
  }
  const git = args => execFileSync('git', args, {cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  if (git(['rev-parse', 'HEAD']).trim() !== revision) throw new Error('Checked-out source does not match this workflow commit.');
  try {
    git(['merge-base', '--is-ancestor', baseline, revision]);
  } catch {
    throw new Error('The accepted VPS commit is missing from history or is not an ancestor. Fetch history or deliberately force a full publication.');
  }
  // NUL delimiters preserve unusual filenames; --no-renames includes both sides
  // of a move. No GitHub Compare API file limit or previous-push assumption.
  return git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', baseline, revision, '--'])
    .split('\0').filter(Boolean);
}

export function planImages(env, compare = changedPaths) {
  const revision = env.GITHUB_SHA ?? '';
  if (!revisionPattern.test(revision)) throw new Error('Expected the full workflow commit ID.');
  if (env.GITHUB_REPOSITORY?.toLowerCase() !== 'jambo-finance/jambo-finance') throw new Error('Unexpected image repository.');
  for (const key of ['FORCE_PUBLISH', 'MANUAL_DEPLOY']) {
    if (!['true', 'false'].includes(env[key])) throw new Error(`Expected a boolean ${key}.`);
  }
  if (!/^\d+$/.test(env.GITHUB_RUN_ID ?? '') || !/^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? '')) {
    throw new Error('Expected numeric workflow run and attempt IDs.');
  }
  const force = env.FORCE_PUBLISH === 'true';
  let changes;
  if (force) {
    changes = {web: true, proxy: true, smoke: false, logging: false};
  } else {
    const {BASELINE_REVISION: baseline, BASELINE_WEB_IMAGE: web, BASELINE_PROXY_IMAGE: proxy} = env;
    if (!revisionPattern.test(baseline ?? '') || !/^ghcr\.io\/jambo-finance\/web@sha256:[0-9a-f]{64}$/.test(web ?? '') ||
        !/^ghcr\.io\/jambo-finance\/nginx@sha256:[0-9a-f]{64}$/.test(proxy ?? '')) {
      throw new Error('Accepted VPS image baseline unavailable. Install the compatible receiver first; no images will be built. A deliberate full publication can bypass reuse.');
    }
    changes = changedComponents(compare(baseline, revision));
  }
  const tag = `sha-${revision}-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const releaseRequested = changes.web || changes.proxy || env.MANUAL_DEPLOY === 'true';
  return {
    web_changed: changes.web,
    proxy_changed: changes.proxy,
    web_image: changes.web ? `${repositories.web}:${tag}` : env.BASELINE_WEB_IMAGE,
    proxy_image: changes.proxy ? `${repositories.proxy}:${tag}` : env.BASELINE_PROXY_IMAGE,
    test_pair: releaseRequested || changes.smoke || changes.logging,
    test_proxy_logging: changes.proxy || changes.logging,
    release_requested: releaseRequested
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const plan = planImages(process.env);
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(plan).map(([key, value]) => `${key}=${value}\n`).join(''));
    const summary = [
      `Image plan for \`${process.env.GITHUB_SHA}\`:`,
      `- Web: ${plan.web_changed ? 'build' : 'reuse accepted digest'}.`,
      `- Nginx: ${plan.proxy_changed ? 'build' : 'reuse accepted digest'}.`,
      plan.release_requested ? 'The exact image pair must pass container tests before release.' : 'No runtime image changed; no deployment is requested.',
      ''
    ].join('\n');
    console.log(summary);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
