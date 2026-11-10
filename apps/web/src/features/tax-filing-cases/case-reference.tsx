/** A display abbreviation only; authorization and links always use the full ID. */
export function shortCaseReference(value: string): string {
  return value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

export function CaseReference({ value }: { value: string }) {
  return <><span aria-hidden='true'>{shortCaseReference(value)}</span><span className='filing-case-visually-hidden'>{value}</span></>;
}
import './case-reference.css';
