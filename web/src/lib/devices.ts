// Words for the phones, computers and browsers that send to the archive.
import type { DeviceType, DeviceView, LeftOut } from '../../../core/client/types.js';
import type { IconName } from '../ui';
import { ago } from './show';

export interface Kind { readonly name: string; readonly add: string; readonly start: string; readonly icon: IconName; readonly guide: 'ANDROID-GUIDE' | 'IPHONE-GUIDE' | 'EXTENSION-GUIDE'; readonly what: string; readonly paste: string }
export const DEVICE_KINDS: Readonly<Record<DeviceType, Kind>> = {
  android: { name: 'Android phone', add: 'Add a phone', start: 'Android phone', icon: 'utility:phone_portrait', guide: 'ANDROID-GUIDE', what: 'Texts of an Android phone, with their pictures.', paste: 'Install the app on the phone, open it, press "Scan the code" and hold the phone over this page. Or paste the line there.' },
  iphone: { name: 'Computer', add: 'Add a computer', start: 'iPhone', icon: 'utility:desktop', guide: 'IPHONE-GUIDE', what: 'iPhone messages, read by a small helper on your Mac or Windows PC.', paste: 'Install the helper on the computer. Its page opens. Paste this line there.' },
  browser: { name: 'Browser', add: 'Add a browser', start: 'Browser', icon: 'utility:touch_action', guide: 'EXTENSION-GUIDE', what: 'A button in Chrome or Edge that saves the page you look at.', paste: 'Install the button in Chrome or Edge, open its settings and paste this line there.' },
};
export const isDeviceType = (t: string | null): t is DeviceType => t === 'android' || t === 'iphone' || t === 'browser';

/** "On", with the reason beside it. */
export function deviceState(d: Pick<DeviceView, 'state' | 'type' | 'seenAt' | 'report'>, zone: string, now = Date.now()): { readonly word: string; readonly tone: 'success' | 'warning' | 'default'; readonly text: string } {
  const seen = ago(d.seenAt, zone, 'Never', now);
  if (d.state === 'new' || !d.seenAt) return { word: 'Not connected yet', tone: d.state === 'silent' ? 'warning' : 'default', text: 'Nothing came from it so far.' };
  if (d.state === 'silent') return { word: 'Silent', tone: 'warning', text: `Last heard from: ${seen}. Open the ${d.type === 'android' ? 'app on the phone' : 'helper on the computer'} and see what it says.` };
  if (d.report?.problems?.length) return { word: 'Has a problem', tone: 'warning', text: `Last heard from: ${seen}.` };
  return { word: 'On', tone: 'success', text: `Last heard from: ${seen}.` };
}
/** Entered for a device that hasn't said a word yet: nothing was left out so far, and taking it back changes nothing. */
export const neverUsed = (d: Pick<DeviceView, 'seenAt' | 'createdAt'>, l: LeftOut): boolean => !d.seenAt && l.since >= d.createdAt;
/** What "Archive again" does. */
export function againWords(d: Pick<DeviceView, 'type' | 'seenAt' | 'createdAt'>, l: LeftOut): string {
  const who = l.name || l.number;
  if (neverUsed(d, l)) return `All messages with ${who} are copied, and the archive never deletes them.`;
  return `New messages with ${who} are copied from now on, and the archive never deletes them.${d.type === 'iphone' ? '' : ' The older ones stay out.'}`;
}
/** An address only this computer knows. */
export function isOnlyHere(address: string): boolean { try { return /^(localhost|127\.|\[?::1)/.test(new URL(address).hostname); } catch { return false; } }
export const leftOutWords = (l: readonly LeftOut[]): string => (l.length === 0 ? 'Nobody' : l.map((x) => x.name || x.number).slice(0, 3).join(', ') + (l.length > 3 ? ` and ${l.length - 3} more` : ''));
