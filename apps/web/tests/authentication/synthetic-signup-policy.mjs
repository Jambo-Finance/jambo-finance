// Test compiler infrastructure only. Product code must never import this file.
import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { URL } from 'node:url';

const requireApp = createRequire(new URL('../../package.json', import.meta.url));
const syntheticEmail = /^[a-z0-9][a-z0-9._+-]{0,63}@example\.invalid$/;
const demoEmails = new Set(['codex+founder1@placeq.com', 'codex+founder2@placeq.com',
  'codex+user@placeq.com', 'codex+staff@placeq.com']);

function fail(code) { const error = new Error(code); error.code = code; throw error; }
function checkedPlan(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 16
    || !Array.from(values).every(email => typeof email === 'string'
      && !demoEmails.has(email.toLowerCase()) && syntheticEmail.test(email))
    || new Set(values).size !== values.length) fail('EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED');
  return [...values].sort();
}

/** Deferred plans are only for the legacy local seed's progress-before-write
 * callback. No signup can pass before a complete plan exists. Once observed,
 * that exact plan is immutable for this fixture's lifetime. */
export function createSyntheticSignupPlan(values, { allowDeferred = false } = {}) {
  if (typeof values !== 'function') {
    const fixed = checkedPlan(values);
    return () => new Set(fixed);
  }
  if (!allowDeferred) fail('EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED');
  let latched, invalidated = false;
  return () => {
    if (invalidated) fail('SYNTHETIC_SIGNUP_PLAN_CHANGED');
    let current;
    try { current = checkedPlan(values()); }
    catch (error) { if (latched) invalidated = true; throw error; }
    if (!latched) latched = current;
    else if (JSON.stringify(current) !== JSON.stringify(latched)) {
      invalidated = true; fail('SYNTHETIC_SIGNUP_PLAN_CHANGED');
    }
    return new Set(latched);
  };
}

/** Substitute only the actual server module's one policy import. Every other
 * importer retains the real application policy. No source/env override exists. */
export function installSyntheticSignupPolicy(builder, { appDirectory, stateKey }) {
  assert(path.isAbsolute(appDirectory));
  assert.match(stateKey, /^__jambo[A-Za-z0-9_]+$/);
  const serverPath = path.join(appDirectory, 'src/server/authentication/server.ts');
  const namespace = 'jambo-private-synthetic-signup';
  builder.onResolve({ filter: /^\.\/development-signup-policy$/ }, async ({ importer }) => {
    if (!importer) return undefined;
    const [expected, actual] = await Promise.all([realpath(serverPath), realpath(importer)]);
    return actual === expected ? { path: 'synthetic-signup-policy', namespace } : undefined;
  });
  builder.onResolve({ filter: /^better-auth\/api$/, namespace }, () => ({
    path: requireApp.resolve('better-auth/api'), external: true,
  }));
  builder.onLoad({ filter: /^synthetic-signup-policy$/, namespace }, () => ({ loader: 'js', contents: `
    import { APIError } from 'better-auth/api';
    const demoEmails = new Set(${JSON.stringify([...demoEmails])});
    export function requireDevelopmentSignupEmail(path, body) {
      if (path !== '/sign-up/email') return;
      const value = body && typeof body === 'object' && !Array.isArray(body) ? body.email : undefined;
      const email = typeof value === 'string' ? value.toLowerCase() : '';
      const state = globalThis[${JSON.stringify(stateKey)}];
      if (state && !state.closed && !demoEmails.has(email) && ${syntheticEmail}.test(email)) {
        try {
          if (typeof state.getPlannedSignupEmails === 'function' && state.getPlannedSignupEmails().has(email)) return;
        } catch { /* A missing or changed fixture plan is a rejection. */ }
      }
      throw new APIError('FORBIDDEN', { code: 'EXACT_SYNTHETIC_SIGNUP_PLAN_REQUIRED',
        message: 'The isolated test requires its exact synthetic signup plan.' });
    }
  ` }));
}
