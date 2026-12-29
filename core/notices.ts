/** Whether the notices reach the owner. AWS sends none before they are confirmed, and one press on the link in a notice ends them. */
import { logError } from './context.js';
import { getSettings } from './settings.js';
import type { Deps } from './store/types.js';

/** Why no notice reaches the owner, and what to do. Undefined: they do, or it isn't known. */
export async function noticesOff(deps: Pick<Deps, 'notifier' | 'table' | 'log'>): Promise<string | undefined> {
  const { ownerEmail } = await getSettings(deps);
  if (!deps.notifier.state || !ownerEmail) return undefined;
  try {
    const state = await deps.notifier.state(ownerEmail);
    if (state === 'waits') return `You get no notices yet. AWS sent an e-mail to ${ownerEmail}: press "Confirm subscription" in it, then load this page again. If the e-mail is older than two days or you can't find it, run the setup again: paste the line of the AWS guide into AWS CloudShell. AWS then sends a new one.`;
    if (state === 'off') return `You get no notices: they were ended, or never confirmed. Run the setup again: paste the line of the AWS guide into AWS CloudShell. AWS then sends an e-mail to ${ownerEmail}: press "Confirm subscription" in it within two days.`;
  } catch (err) {
    // The page works without this answer.
    deps.log({ event: 'notices-unknown', ...logError(err) });
  }
  return undefined;
}
