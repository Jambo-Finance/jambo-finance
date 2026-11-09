'use client';

import { createContext, Fragment, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { AuthenticationFlowContext, type OnboardingResult } from '../flow-context';
import { advanceAccountSetup, initialAccountSetupProgress, type AccountSetupEvent, type AccountSetupScreen } from '../setup-state';

export const previewScenarios = ['normal', 'request-error', 'existing-account', 'email-unconfirmed', 'email-invalid', 'email-expired', 'email-consumed',
  'code-expired', 'batch-changed', 'passkey-cancelled', 'passkey-unavailable', 'passkey-duplicate'] as const;
export type PreviewScenario = (typeof previewScenarios)[number];

// A browser-memory test transport survives locale segment remounts. React's
// server snapshot is always empty; no request/account data is shared by SSR.
// Nothing is written to cookies, sessionStorage, localStorage or a database.
type PreviewSnapshot = { progress:ReturnType<typeof initialAccountSetupProgress>; scenario:PreviewScenario; resendAvailableAt:number; batchCounter:number; viewRevision:number };
const serverSnapshot:PreviewSnapshot = { progress:initialAccountSetupProgress(), scenario:'normal', resendAvailableAt:0, batchCounter:1, viewRevision:0 };
let browserSnapshot = serverSnapshot;
const subscribers = new Set<()=>void>();
function getSnapshot() { return browserSnapshot; }
function getServerSnapshot() { return serverSnapshot; }
function subscribe(listener:()=>void) { subscribers.add(listener); return ()=>{subscribers.delete(listener);}; }
function publish(next:PreviewSnapshot) { browserSnapshot=next; for (const listener of subscribers) listener(); }
const PreviewContext = createContext<{
  scenario: PreviewScenario; setScenario(value: PreviewScenario): void;
  reset(): void; jump(screen: AccountSetupScreen): void;
} | null>(null);
export function useOnboardingPreview() {
  const value = useContext(PreviewContext);
  if (!value) throw new Error('Development preview controls require their provider.');
  return value;
}

// Deliberately non-scannable sample, matching the prototype's synthetic QR role.
// A real integration supplies the controller's actual QR node and setup key.
function SampleQr() {
  const cells = Array.from({ length: 21 * 21 }, (_, index) => {
    const x = index % 21, y = Math.floor(index / 21);
    const finder = [[0,0],[14,0],[0,14]].some(([left,top]) => x >= left && x < left + 7 && y >= top && y < top + 7
      && (x === left || x === left + 6 || y === top || y === top + 6 || (x >= left + 2 && x <= left + 4 && y >= top + 2 && y <= top + 4)));
    const reserved = (x < 8 && y < 8) || (x > 12 && y < 8) || (x < 8 && y > 12);
    return finder || (!reserved && (x * 11 + y * 7 + x * y) % 5 < 2)
      ? <rect key={index} x={x + 2} y={y + 2} width='1' height='1' /> : null;
  });
  return <svg viewBox='0 0 25 25' aria-hidden='true' focusable='false'><rect width='25' height='25' fill='white' /><g fill='#17141c'>{cells}</g></svg>;
}

export function OnboardingPreviewProvider({ children }: { children: ReactNode }) {
  const {progress,scenario,resendAvailableAt,viewRevision} = useSyncExternalStore(subscribe,getSnapshot,getServerSnapshot);
  const revision = useRef(0);
  useEffect(()=>()=>{revision.current++;},[]);
  function setScenario(value:PreviewScenario) { publish({...getSnapshot(),scenario:value}); }
  function commit(event: AccountSetupEvent) {
    const current=getSnapshot();
    publish({...current,progress:advanceAccountSetup(current.progress,event)});
  }
  function replaceBatch() {
    const current=getSnapshot(),counter=current.batchCounter+1;
    publish({...current,batchCounter:counter,progress:advanceAccountSetup(current.progress,{type:'recovery-regenerated',version:'preview-batch-'+counter})});
  }
  function reset() {
    revision.current++;
    publish({...serverSnapshot,viewRevision:getSnapshot().viewRevision+1});
  }
  async function wait(): Promise<boolean> {
    const started = revision.current;
    // Test transport latency makes pending/duplicate-submit handling observable.
    await new Promise((resolve) => setTimeout(resolve, 250));
    return started === revision.current;
  }
  const fail = (message = 'requestError'): OnboardingResult => ({ ok: false, message });
  const success: OnboardingResult = { ok: true };
  function jump(screen: AccountSetupScreen) {
    revision.current++;
    let next = initialAccountSetupProgress();
    if (screen !== 'registration') next = advanceAccountSetup(next, { type:'registered', email:'preview@example.invalid' });
    if (!['registration','email-verification'].includes(screen)) next = advanceAccountSetup(next, { type:'email-verified' });
    if (['recovery-codes','passkey-setup','setup-complete'].includes(screen)) next = advanceAccountSetup(next, { type:'authenticator-verified', recoveryVersion:'preview-batch-1' });
    if (['passkey-setup','setup-complete'].includes(screen)) next = advanceAccountSetup(next, { type:'recovery-acknowledged', version:next.recoveryVersion });
    if (screen === 'setup-complete') next = advanceAccountSetup(next, { type:'passkey-skipped' });
    publish({progress:next,scenario:'normal',resendAvailableAt:0,batchCounter:1,viewRevision:getSnapshot().viewRevision+1});
  }
  return <PreviewContext value={{ scenario, setScenario, reset, jump }}>
    <AuthenticationFlowContext value={{ progress, testData:true,
      enrollment:{ qr:<SampleQr />, manualKey:'DEMO ONLY · NOT AN AUTHENTICATOR KEY' },
      recoveryCodes:Array.from({ length:10 }, (_, index)=>`DEMO-${(progress.recoveryVersion.replace('preview-batch-','') || '1').padStart(2,'0')}-${String(index+1).padStart(4,'0')}`),
      resendAvailableAt,
      async register(values) {
        if (!await wait() || scenario === 'request-error') return fail();
        if (scenario === 'existing-account') return fail('existingAccount');
        // Only the email is retained in memory. Password values are never saved.
        commit({ type:'registered', email:values.email.trim() }); return success;
      },
      async checkEmail() {
        if (!await wait() || scenario === 'request-error') return fail('sendError');
        if (scenario === 'email-invalid') return fail('invalidLink');
        if (scenario === 'email-expired') return fail('expiredLink');
        if (scenario === 'email-consumed') return fail('consumedLink');
        if (scenario === 'email-unconfirmed') return fail('unconfirmed');
        commit({ type:'email-verified' }); return success;
      },
      async resendEmail() {
        if (!await wait() || scenario === 'request-error') return fail('sendError');
        publish({...getSnapshot(),resendAvailableAt:Date.now()+30_000}); return success;
      },
      async verifyAuthenticator(code) {
        if (!await wait() || scenario === 'request-error') return fail();
        if (scenario === 'code-expired') return fail('codeExpired');
        if (code !== '123456') return fail('codeInvalid');
        commit({ type:'authenticator-verified', recoveryVersion:'preview-batch-'+getSnapshot().batchCounter }); return success;
      },
      async regenerateRecoveryCodes() {
        if (!await wait() || scenario === 'request-error') return fail('regenerateError');
        replaceBatch(); return success;
      },
      async acknowledgeRecoveryCodes(version) {
        if (!await wait() || scenario === 'request-error') return fail();
        if (scenario === 'batch-changed') replaceBatch();
        if (version !== getSnapshot().progress.recoveryVersion) return fail('batchChanged');
        commit({ type:'recovery-acknowledged', version }); return success;
      },
      async addPasskey() {
        if (!await wait() || scenario === 'request-error') return fail();
        if (scenario === 'passkey-cancelled') return fail('cancelled');
        if (scenario === 'passkey-unavailable') return fail('unavailable');
        if (scenario === 'passkey-duplicate') return fail('alreadyRegistered');
        commit({ type:'passkey-added' }); return success;
      },
      skipPasskey() { commit({ type:'passkey-skipped' }); },
    }}><Fragment key={viewRevision}>{children}</Fragment></AuthenticationFlowContext>
  </PreviewContext>;
}
