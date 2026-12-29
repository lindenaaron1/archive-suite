import { Card, Icon, type IconName } from '../ui';
import { Link } from '../lib/router';
import { PICTURE_WAYS } from '../lib/services';

const WAYS: ReadonlyArray<{ readonly icon: IconName; readonly title: string; readonly text: string; readonly href: string; readonly link: string }> = [
  { icon: 'utility:world', title: 'A page anybody can open', text: 'A full picture, a PDF and the page itself, by themselves each day or week. Kept only when the page changed.', href: `/connections/add/${PICTURE_WAYS.page}`, link: 'Add a public page' },
  { icon: 'utility:touch_action', title: 'A page behind your sign-in', text: 'Open your profile, post or chat in Chrome or Edge and press "Archive this page".', href: '/devices?add=browser', link: 'Add a browser' },
  { icon: 'utility:upload', title: 'Screenshots and files', text: 'Send screenshots, exports or any other file by hand, also from your phone.', href: '/upload', link: 'Open Upload' },
];
/** What always works, for a service without a direct connection. */
export function PictureWays({ title }: { readonly title: string }) {
  return (
    <Card title={title}>
      <ul className="as-ways">{WAYS.map((w) => <li key={w.title}><Icon name={w.icon} size="small" /><div><h3>{w.title}</h3><p>{w.text}</p><Link href={w.href}>{w.link}</Link></div></li>)}</ul>
    </Card>
  );
}
