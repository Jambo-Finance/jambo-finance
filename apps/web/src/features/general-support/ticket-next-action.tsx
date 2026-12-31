import { ReceiptText, AppWindow, CircleHelp, LogIn, MessageSquareText } from 'lucide-react';
import type { GuestSupportLabels } from './guest-labels';
import { useId, type ReactNode } from 'react';
import type { GeneralSupportLabels } from './labels';

/** A reading order shared by customer and Staff tickets. Callers supply only
 * actions already admitted by their current ticket permissions. */
export function TicketNextAction({ labels, title, subject, topic, responsible, detail, children }: {
  labels: GeneralSupportLabels['nextAction']; title?: string; subject: string; topic?: string; responsible: string;
  detail: string; children?: ReactNode;
}) {
  const headingId = useId();
  return <section className='grid min-w-0 gap-3 rounded-xl border border-border p-4' aria-labelledby={headingId}
    data-support-next-action=''>
    <h3 id={headingId}>{title ?? labels.title}</h3>
    {topic && <dl className='support-facts'>
      {topic !== subject && <div><dt>{labels.topic}</dt><dd>{topic}</dd></div>}
      <div><dt>{labels.who}</dt><dd>{responsible}</dd></div>
    </dl>}
    <p>{detail}</p>
    {children}
  </section>;
}

export type SupportTopic = 'signIn' | 'fees' | 'website' | 'new';

/** Website and price questions are editable prompts for the existing general category. */
export function SupportTopics({ labels, value, onChange, disabled, account }: {
  labels: GuestSupportLabels; value: SupportTopic | ''; onChange(value: SupportTopic): void;
  disabled?: boolean; account?: GeneralSupportLabels['guided'];
}) {
  const signIn = { value: 'signIn', Icon: account ? CircleHelp : LogIn, title: account?.account ?? labels.signInHelp, hint: labels.signInHint } as const;
  const website = { value: 'website', Icon: AppWindow, title: labels.website, hint: labels.websiteHint } as const;
  const fees = { value: 'fees', Icon: ReceiptText, title: labels.fees, hint: labels.feesHint } as const;
  const topics = account ? [website, fees, signIn] : [signIn, fees, website];
  return <div className='guided-choices'>
    {[...topics, { value: 'new', Icon: MessageSquareText, title: labels.newTicket, hint: labels.generalQuestion } as const]
      .map(({ value: topic, title, hint, Icon }) =>
        <label className='guided-choice' key={topic}>
          <span className='guided-icon'><Icon size={21} aria-hidden='true' /></span>
          <span>{title}<span className='guided-hint'>{hint}</span></span>
          <input type='radio' name='requestMode' value={topic} required disabled={disabled}
            checked={value === topic} onChange={() => onChange(topic)} />
        </label>)}
  </div>;
}
