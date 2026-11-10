import 'server-only';

import { createSesSender, readSesSettings, type EmailMessage } from '@jambo-finance/mail/transport';

let sender: ReturnType<typeof createSesSender> | undefined;

/** Preserve the existing web call contract and lazy SDK credential resolution. */
export async function sendEmail(message: EmailMessage): Promise<string | undefined> {
  sender ??= createSesSender(readSesSettings(process.env));
  return sender(message);
}
