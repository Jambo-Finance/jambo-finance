import 'server-only';

import { createZeptoMailSender, readZeptoMailSettings, type EmailMessage } from '@jambo-finance/mail/transport';

let sender: ReturnType<typeof createZeptoMailSender> | undefined;

export async function sendEmail(message: EmailMessage): Promise<string | undefined> {
  sender ??= createZeptoMailSender(readZeptoMailSettings(process.env));
  return sender(message);
}
