'use client';

import { useTranslations } from 'next-intl';
import { useRef } from 'react';
import { Button } from '@/components/controls/button';
import { usePathname, useRouter } from '@/localization/navigation';
import { previewScenarios, useOnboardingPreview, type PreviewScenario } from './onboarding-preview-provider';
import { onboardingRoutes, onboardingScreens, type OnboardingScreen } from './onboarding-state';

export function OnboardingTestNotice() {
  const t = useTranslations('Common');
  return <aside className='authentication-test-banner'><strong>{t('previewTitle')}</strong>{t('previewDescription')}</aside>;
}

export function OnboardingPreviewTools() {
  const t = useTranslations('Common');
  const preview = useOnboardingPreview();
  const router = useRouter();
  const pathname = usePathname();
  const controls = useRef<HTMLDetailsElement>(null);
  function closeControls() {
    if (!controls.current) return;
    controls.current.open = false;
    controls.current.querySelector('summary')?.focus({preventScroll:true});
  }
  const screen = onboardingScreens.find((screen)=>onboardingRoutes[screen] === pathname) ?? 'registration';
  return <details ref={controls} className='authentication-preview-tools'>
    <summary>{t('reviewControls')}</summary>
    <label htmlFor='preview-step'>{t('reviewStep')}</label>
    <select id='preview-step' value={screen} onChange={(event)=>{
      const next = event.target.value as OnboardingScreen;
      preview.jump(next); closeControls(); router.push(onboardingRoutes[next]);
    }}>{onboardingScreens.map((step,index)=><option key={step} value={step}>{t('step',{current:index+1,total:onboardingScreens.length})}</option>)}</select>
    <label htmlFor='preview-scenario'>{t('reviewScenario')}</label>
    <select id='preview-scenario' value={preview.scenario} onChange={(event)=>{preview.setScenario(event.target.value as PreviewScenario);closeControls();}}>
      {previewScenarios.map((scenario)=><option key={scenario} value={scenario}>{t(scenario)}</option>)}
    </select>
    <p>{t('testCodeHint')}</p>
    <Button variant='secondary' onClick={()=>{preview.reset();closeControls();router.push('/register');}}>{t('restart')}</Button>
  </details>;
}
