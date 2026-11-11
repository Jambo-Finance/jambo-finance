'use client';

import { useId, type ComponentProps } from 'react';

export function MessageField({ label, value, disabled, onChange, id, name = 'body', required = true,
  rows = 5, maxLength = 32768, ...props }: {
  label: string; value: string; disabled: boolean; onChange(value: string): void;
} & Omit<ComponentProps<'textarea'>, 'value' | 'onChange' | 'disabled' | 'children'>) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  return <label className='support-field' htmlFor={fieldId}>{label}<textarea {...props} id={fieldId}
    name={name} required={required} rows={rows} maxLength={maxLength} disabled={disabled} value={value}
    onChange={event => onChange(event.target.value)} /></label>;
}
