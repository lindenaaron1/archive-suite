/**
 * Journal e-mail: SES has put the mail into the intake bucket under mail/ and names who it was sent to. A mail that
 * could not be stored in three tries comes again from the queue of left mail, every half hour.
 */
import { mailsOf, takeJournalMail, type MailEvent } from '../core/mail-door.js';
import { awsTools, guarded, log } from './_aws.js';

const { deps, services } = awsTools();

export async function handler(e: MailEvent): Promise<void> {
  // An error ends the start: SES's mail is tried three times, a mail from the queue comes back after half an hour.
  await guarded('mail-error', async () => {
    const { mails, unread } = mailsOf(e);
    if (unread) log({ event: 'mail-left-unread', records: unread });
    for (const m of mails) await takeJournalMail(deps, services, m.id, m.recipients, m.checks);
  });
}
