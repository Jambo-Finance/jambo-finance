import { SendEmailCommand, SESv2Client, type SendEmailCommandInput } from '@aws-sdk/client-sesv2';

export type EmailMessage = Readonly<{ to: string; subject: string; text: string; html?: string }>;
export type SesSettings = Readonly<{
  region: string; fromAddress: string; configurationSetName: string;
  replyToAddress?: string; feedbackAddress?: string;
}>;
export type SesClient = Readonly<{ send(command: SendEmailCommand, options?: { abortSignal?: AbortSignal }): Promise<{ MessageId?: string }> }>;

/** Preserve the web sender's settings and the default SDK credential chain. */
export function readSesSettings(environment: NodeJS.ProcessEnv): SesSettings {
  const region = environment.AWS_REGION?.trim();
  const fromAddress = environment.SES_FROM_ADDRESS?.trim();
  const configurationSetName = environment.SES_CONFIGURATION_SET?.trim();
  if (!region) throw new Error('AWS_REGION is required for email sending.');
  if (!fromAddress) throw new Error('SES_FROM_ADDRESS is required for email sending.');
  if (!configurationSetName) throw new Error('SES_CONFIGURATION_SET is required for email sending.');
  return { region, fromAddress, configurationSetName,
    replyToAddress: environment.SES_REPLY_TO_ADDRESS?.trim(),
    feedbackAddress: environment.SES_FEEDBACK_ADDRESS?.trim() };
}
export function createSesSender(settings: SesSettings, client: SesClient = new SESv2Client({ region: settings.region })) {
  return async ({ to, subject, text, html }: EmailMessage, signal?: AbortSignal): Promise<string | undefined> => {
    const input: SendEmailCommandInput = {
      FromEmailAddress: settings.fromAddress,
      FeedbackForwardingEmailAddress: settings.feedbackAddress,
      Destination: { ToAddresses: [to] },
      ReplyToAddresses: settings.replyToAddress ? [settings.replyToAddress] : undefined,
      ConfigurationSetName: settings.configurationSetName,
      Content: { Simple: { Subject: { Data: subject, Charset: 'UTF-8' }, Body: {
        Text: { Data: text, Charset: 'UTF-8' }, Html: html ? { Data: html, Charset: 'UTF-8' } : undefined,
      } } },
      ConfigurationOverrides: { Tracking: { OpenTrackingEnabled: 'DISABLED', ClickTrackingEnabled: 'DISABLED' } },
    };
    const response = await client.send(new SendEmailCommand(input), signal ? { abortSignal: signal } : undefined);
    // Provider acceptance correlation, not inbox delivery evidence.
    return response.MessageId;
  };
}
