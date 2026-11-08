import type { ReactNode } from 'react';
import { AuthenticationBackground } from './background';
import './layout.css';

type AuthenticationLayoutProps = {
  header: ReactNode;
  children: ReactNode;
  introductionHeading: ReactNode;
  introductionDescription: ReactNode;
  skipToContentLabel: string;
  contentLabel: string;
  footer?: ReactNode;
};

export function AuthenticationLayout({
  header,
  children,
  introductionHeading,
  introductionDescription,
  skipToContentLabel,
  contentLabel,
  footer,
}: AuthenticationLayoutProps) {
  return (
    <div className='authentication-layout'>
      <a className='authentication-skip' href='#authentication-content'>
        {skipToContentLabel}
      </a>

      {header}

      <main className='authentication-main'>
        <aside className='authentication-introduction'>
          <div className='authentication-welcome'>
            <h2>{introductionHeading}</h2>
            <p>{introductionDescription}</p>
          </div>
        </aside>

        <section
          id='authentication-content'
          className='authentication-panel'
          tabIndex={-1}
          aria-label={contentLabel}
        >
          {children}
        </section>
      </main>

      {footer}

      <AuthenticationBackground />
    </div>
  );
}
