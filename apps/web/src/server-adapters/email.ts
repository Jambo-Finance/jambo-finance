import 'server-only';

import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';

type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  html?: string;
};

function createEmailSender() {
  const region = process.env.AWS_REGION?.trim();
  const fromAddress = process.env.SES_FROM_ADDRESS?.trim();
  const configurationSetName = process.env.SES_CONFIGURATION_SET?.trim();
  const replyToAddress = process.env.SES_REPLY_TO_ADDRESS?.trim();
  const feedbackAddress = process.env.SES_FEEDBACK_ADDRESS?.trim();

  if (!region) {
    throw new Error('AWS_REGION is required for email sending.');
  }

  if (!fromAddress) {
    throw new Error('SES_FROM_ADDRESS is required for email sending.');
  }

  if (!configurationSetName) {
    throw new Error('SES_CONFIGURATION_SET is required for email sending.');
  }

  return {
    client: new SESv2Client({ region }),
    fromAddress,
    configurationSetName,
    replyToAddress,
    feedbackAddress,
  };
}

type EmailSender = ReturnType<typeof createEmailSender>;

let emailSender: EmailSender | undefined;

export async function sendEmail({
  to,
  subject,
  text,
  html,
}: EmailMessage): Promise<string | undefined> {
  emailSender ??= createEmailSender();

  const response = await emailSender.client.send(
    new SendEmailCommand({
      FromEmailAddress: emailSender.fromAddress,
      // Delivery failures/complaints have their own monitored destination;
      // Reply-To continues to own ordinary human replies.
      FeedbackForwardingEmailAddress: emailSender.feedbackAddress,
      Destination: { ToAddresses: [to] },
      ReplyToAddresses: emailSender.replyToAddress
        ? [emailSender.replyToAddress]
        : undefined,
      ConfigurationSetName: emailSender.configurationSetName,
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: text, Charset: 'UTF-8' },
            Html: html ? { Data: html, Charset: 'UTF-8' } : undefined,
          },
        },
      },
      ConfigurationOverrides: {
        Tracking: {
          OpenTrackingEnabled: 'DISABLED',
          ClickTrackingEnabled: 'DISABLED',
        },
      },
    }),
  );

  return response.MessageId;
}
