import { Card, Illustration } from '../ui';
import { useTitle } from '../lib/hooks';
import { Link } from '../lib/router';

export function NotFound({ what = 'page', back = '/connections' }: { readonly what?: string; readonly back?: string }) {
  useTitle('Not found');
  return <div className="as-page"><h1 className="slds-assistive-text">Not found</h1><Card><Illustration title={`There is no such ${what}`} action={<Link href={back}>Go back</Link>}>It may have been removed, or the address is not complete.</Illustration></Card></div>;
}
