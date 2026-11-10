import { Fragment, type CSSProperties } from 'react';
import { Body, Button, Head, Heading, Html, Link, Preview, Text } from 'react-email';
import type { EmailTemplateProps, EmailVerificationCodeTemplateProps } from '../types.js';

const fontFamily = "'Outfit',Arial,sans-serif";
const colors = {
  light: {
    canvas: '#F8F5FC', paper: '#FFFFFF', ink: '#2E1A47', muted: '#675B75',
    action: '#4B0082', actionInk: '#FFFFFF', divider: '#DED5E7',
    rail: '#CDB8FF', inset: '#F2EDF8', attention: '#92400E',
  },
  dark: {
    canvas: '#050409', paper: '#17141C', ink: '#F8F5FC', muted: '#D8D0E1',
    action: '#CDB8FF', actionInk: '#160D21', divider: '#8F78BC',
    rail: '#8F78BC', inset: '#25202D', attention: '#FBBF24',
  },
} as const;

const progressiveStyles = `
@media only screen and (max-width:480px){
  .mail-outer{padding:16px 10px!important}
  .mail-padding{padding:28px 22px!important}
  .mail-action{padding:14px 20px!important}
}
@media (prefers-color-scheme:dark){
  .mail-canvas{background-color:${colors.dark.canvas}!important}
  .mail-paper{background-color:${colors.dark.paper}!important;border-color:${colors.dark.divider}!important}
  .mail-ink{color:${colors.dark.ink}!important}
  .mail-muted{color:${colors.dark.muted}!important}
  .mail-rule{border-color:${colors.dark.divider}!important}
  .mail-rail{border-left-color:${colors.dark.rail}!important}
  .mail-inset{background-color:${colors.dark.inset}!important}
  .mail-action{background-color:${colors.dark.action}!important;color:${colors.dark.actionInk}!important;border-color:${colors.dark.action}!important}
  .mail-link{color:${colors.dark.action}!important}
  .mail-category-attention{color:${colors.dark.attention}!important}
}`;

const paragraphStyle: CSSProperties = {
  margin: '0 0 18px', fontFamily, fontSize: '16px', lineHeight: '1.65',
  fontWeight: 400, color: colors.light.ink, overflowWrap: 'break-word',
};
const insetStyle: CSSProperties = {
  margin: '24px 0', padding: '18px 20px', borderRadius: '9px',
  backgroundColor: colors.light.inset,
};

/** Real text and explicit breaks keep message markup escaped by React. */
function Lines({ value }: { value: string }) {
  return value.split(/\r\n|\r|\n/).map((line, index) => (
    <Fragment key={index}>{index > 0 && <br />}{line}</Fragment>
  ));
}

function Paragraphs({ value, muted = false, margin = '0 0 18px' }: {
  value: string;
  muted?: boolean;
  margin?: string;
}) {
  return <Text className={muted ? 'mail-muted' : 'mail-ink'} style={{
    ...paragraphStyle, margin, color: muted ? colors.light.muted : colors.light.ink,
  }}><Lines value={value} /></Text>;
}

export function GuidingThreadEmail(props: (EmailTemplateProps | EmailVerificationCodeTemplateProps) & { attention?: boolean }) {
  const { locale, content, copyrightText, attention = false } = props;
  const codeMessage = 'verificationCode' in props ? props : undefined;
  const linkMessage = 'actionUrl' in props ? props : undefined;
  return (
    <Html lang={locale === 'sw' ? 'sw-TZ' : 'en'} style={{ colorScheme: 'light dark' }}>
      <Head>
        <meta name='viewport' content='width=device-width,initial-scale=1' />
        <meta name='color-scheme' content='light dark' />
        <meta name='supported-color-schemes' content='light dark' />
        <title>{content.subject}</title>
        <style>{progressiveStyles}</style>
      </Head>
      <Body lang={locale === 'sw' ? 'sw-TZ' : 'en'} className='mail-canvas' style={{
        margin: 0, padding: 0, width: '100%', backgroundColor: colors.light.canvas,
        fontFamily, color: colors.light.ink, WebkitTextSizeAdjust: '100%',
      }}>
        <Preview useTitleTag={false} aria-hidden='true'>{content.preheader}</Preview>
        <table role='presentation' width='100%' cellPadding='0' cellSpacing='0' border={0}
          className='mail-canvas' style={{ width: '100%', borderCollapse: 'collapse',
            backgroundColor: colors.light.canvas }}>
          <tbody><tr><td className='mail-outer' align='center' style={{ padding: '36px 16px' }}>
            <table role='presentation' width='100%' cellPadding='0' cellSpacing='0' border={0}
              className='mail-paper' style={{ width: '100%', maxWidth: '600px',
                borderCollapse: 'separate', borderSpacing: 0, backgroundColor: colors.light.paper,
                border: `1px solid ${colors.light.divider}`, borderRadius: '14px' }}>
              <tbody><tr><td className='mail-padding' style={{ padding: '36px 36px 32px' }}>
                <Text className='mail-ink' style={{ margin: '0 0 30px', fontFamily,
                  fontSize: '23px', lineHeight: '1.2', letterSpacing: '-0.5px',
                  fontWeight: 700, color: colors.light.ink }}>Jambo Finance</Text>
                <div className='mail-rail' style={{
                  borderLeft: `3px solid ${colors.light.rail}`, paddingLeft: '20px',
                }}>
                  <Text className={attention ? 'mail-category-attention' : 'mail-muted'} style={{
                    margin: '0 0 10px', fontFamily, fontSize: '13px', lineHeight: '1.5',
                    fontWeight: 600, color: attention ? colors.light.attention : colors.light.muted,
                  }}>{content.category}</Text>
                  <Heading as='h1' className='mail-ink mail-heading' style={{
                    margin: '0 0 18px', fontFamily, fontSize: '30px', lineHeight: '1.2',
                    letterSpacing: '-0.6px', fontWeight: 600, color: colors.light.ink,
                    overflowWrap: 'break-word',
                  }}>{content.heading}</Heading>
                  <Paragraphs value={content.intro} />
                  {codeMessage && <div className='mail-inset' style={insetStyle}>
                    <Text className='mail-muted' style={{ ...paragraphStyle, margin: '0 0 8px',
                      fontSize: '13px', color: colors.light.muted }}>{codeMessage.content.codeLabel}</Text>
                    <Text className='mail-ink mail-verification-code' style={{ margin: '0 0 14px',
                      fontFamily: 'ui-monospace,SFMono-Regular,Consolas,monospace', fontSize: '32px',
                      lineHeight: '1.4', fontWeight: 700, letterSpacing: '4px', color: colors.light.ink,
                      whiteSpace: 'nowrap' }}>{codeMessage.verificationCode}</Text>
                    <Paragraphs value={codeMessage.content.expiry} muted margin='0' />
                  </div>}
                  {content.details.length > 0 && <div className='mail-inset' style={insetStyle}>
                    {content.details.map((detail, index) => <Text key={index} className='mail-ink' style={{
                      ...paragraphStyle, margin: index === content.details.length - 1 ? '0' : '0 0 14px',
                    }}>
                      <strong className='mail-muted' style={{ fontSize: '13px',
                        lineHeight: '1.5', fontWeight: 600, color: colors.light.muted }}>
                        {detail.label}
                      </strong><br /><Lines value={detail.value} />
                    </Text>)}
                  </div>}
                  {content.message !== undefined && <div className='mail-inset mail-message' style={insetStyle}>
                    <Text className='mail-ink mail-message-body' style={{ ...paragraphStyle,
                      margin: 0, whiteSpace: 'pre-wrap' }}><Lines value={content.message} /></Text>
                  </div>}
                  {linkMessage && <>
                  <Text style={{ margin: '26px 0 20px' }}>
                    <Button className='mail-action' href={linkMessage.actionUrl} style={{
                      boxSizing: 'border-box', maxWidth: '100%', minHeight: '48px',
                      padding: '14px 24px', border: `1px solid ${colors.light.action}`,
                      borderRadius: '9px', backgroundColor: colors.light.action,
                      fontFamily, fontSize: '16px', lineHeight: '1.5', fontWeight: 600,
                      textAlign: 'center', textDecoration: 'none', color: colors.light.actionInk,
                      overflowWrap: 'break-word',
                    }}>{linkMessage.content.cta}</Button>
                  </Text>
                  <Paragraphs value={linkMessage.content.fallback} muted margin='0 0 6px' />
                  <Text style={{ margin: '0 0 24px', fontFamily, fontSize: '13px',
                    lineHeight: '1.65', overflowWrap: 'anywhere', wordBreak: 'break-all' }}>
                    <Link className='mail-link' href={linkMessage.actionUrl} style={{
                      color: colors.light.action, textDecoration: 'underline',
                      wordBreak: 'break-all', overflowWrap: 'anywhere',
                    }}>{linkMessage.actionUrl}</Link>
                  </Text>
                  </>}
                  <div className='mail-rule' style={{ paddingTop: '20px',
                    borderTop: `1px solid ${colors.light.divider}` }}>
                    <Paragraphs value={content.advisory} muted margin='0 0 20px' />
                  </div>
                  <Paragraphs value={content.footer} muted margin='0' />
                  <Text className='mail-muted' style={{ margin: '16px 0 0', fontFamily,
                    fontSize: '13px', lineHeight: '1.6', fontWeight: 400,
                    color: colors.light.muted }}>{copyrightText}</Text>
                </div>
              </td></tr></tbody>
            </table>
          </td></tr></tbody>
        </table>
      </Body>
    </Html>
  );
}
