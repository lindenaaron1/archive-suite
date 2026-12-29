/** Watches how much the address of the page sends out. */
import type { Deps, Row } from './store/types.js';

const DAY = 86_400_000;
const GB = 1e9;
/**
 * The owner hears of more than this in a day. The files of the page have no limit of their own: whoever knows the address
 * can load them again and again. They hold nothing of the archive, but AWS counts what it sends out. It sends 1,000 GB a
 * month for nothing, which is 33 GB a day, so the word comes before anything has to be paid.
 */
const MUCH = 20 * GB;

/** Tells the owner, once a day at most, that far more is loaded from the page's address than an owner needs. True: told. */
export async function checkPageTraffic(deps: Pick<Deps, 'pageTraffic' | 'table' | 'notifier' | 'now' | 'address'>): Promise<boolean> {
  const sent = await deps.pageTraffic?.();
  if (sent === undefined || sent <= MUCH) return false;
  const now = deps.now();
  const last = await deps.table.get<Row & { toldAt: string }>('SETTINGS', 'TRAFFIC');
  if (last && now.getTime() - Date.parse(last.toldAt) < DAY) return false;
  const address = await deps.address();
  await deps.notifier.tell({
    subject: 'Archive Suite: far more than usual is loaded from your page',
    text: `In the last 24 hours the address of your page sent out ${Math.round(sent / GB)} GB. You alone use far less than 1 GB in a day.\n\nIf that wasn't you, somebody unknown loads the page again and again. They see only the sign-in; nothing of the archive is open to them.\n\nAWS sends out 1,000 GB a month for nothing. After that it charges about $85 for each further 1,000 GB.\n\nTo stop it, open CloudFront in the AWS console, choose the distribution with the domain name ${address.replace(/^https:\/\//, '')} and press Disable. Your services are still copied. The page, webhooks and phones rest until you press Enable.\n\nWhile it goes on, you get this e-mail once a day.`,
  });
  // Told first, then written down: a notice that couldn't be sent comes with the next look.
  await deps.table.put({ pk: 'SETTINGS', sk: 'TRAFFIC', toldAt: now.toISOString() });
  return true;
}
