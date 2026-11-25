'use client';

import { createContext, useContext, useEffect, useId, useRef, type ComponentPropsWithoutRef } from 'react';
import { ChevronDown } from 'lucide-react';
import { intakeLabels } from './labels';

const DisclosureGroup = createContext<string | undefined>(undefined);

/** Native disclosure groups keep their contents mounted when another row opens. */
export function IntakeDisclosureGroup({ as: Element = 'div', children, ...props }:
  ComponentPropsWithoutRef<'div'> & { as?: 'div' | 'section' }) {
  const name = `intake-disclosure-${useId()}`;
  const root = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if ('name' in document.createElement('details')) return;
    const element = root.current;
    if (!element) return;
    const closeOtherRows = (event: Event) => {
      const current = event.target;
      if (!(current instanceof HTMLDetailsElement) || !current.open || current.getAttribute('name') !== name) return;
      for (const other of element.querySelectorAll<HTMLDetailsElement>('details[open]')) {
        if (other !== current && other.getAttribute('name') === name) other.open = false;
      }
    };
    element.addEventListener('toggle', closeOtherRows, true);
    return () => element.removeEventListener('toggle', closeOtherRows, true);
  }, [name]);

  return <DisclosureGroup.Provider value={name}>
    <Element {...props} ref={element => { root.current = element; }}>{children}</Element>
  </DisclosureGroup.Provider>;
}

export function IntakeDisclosure(props: Omit<ComponentPropsWithoutRef<'details'>, 'name'>) {
  const name = useContext(DisclosureGroup);
  return <details {...props} name={name} data-intake-disclosure />;
}

/** Labels change with the native open state; the whole summary remains one control. */
export function IntakeDisclosureAction({ locale }: { locale: 'en' | 'sw' }) {
  const copy = intakeLabels[locale].Disclosure;
  return <span className='intake-disclosure-action'>
    <span className='intake-disclosure-expand'>{copy.expand}</span>
    <span className='intake-disclosure-collapse'>{copy.collapse}</span>
    <ChevronDown aria-hidden='true' size={22} />
  </span>;
}
