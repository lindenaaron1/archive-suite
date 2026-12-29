/** Internet domains as they stand behind the "@" of an address. */

/** The domain of an address, or a domain alone, in small letters; undefined if there is none. */
export const domainOf = (address: unknown): string | undefined => {
  const d = typeof address === 'string' ? address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase().replace(/[>.\s]+$/, '') : '';
  return /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,10}$/.test(d) ? d : undefined;
};
/** The same domain, or one above it: example.com for mail.example.com. */
export const isAbove = (above: string, d: string): boolean => d === above || d.endsWith(`.${above}`);

/** Domains of mail services where anybody can open a mailbox, and the one above all customers of Microsoft 365. No such list is ever complete. */
const SHARED = /^(gmail|googlemail|outlook|hotmail|live|msn|passport|yahoo|ymail|rocketmail|aol|icloud|me|mac|gmx|web|mail|email|proton|protonmail|pm|zoho|zohomail|yandex|fastmail|hey|tutanota|tuta|t-online|freenet)\.(com?\.)?[a-z]{2,4}$|^onmicrosoft\.com$/;
export const isShared = (domain: string): boolean => SHARED.test(domain);

/** Services that sign what all their customers send, and more providers of mailboxes. Domains below them are theirs too. */
const FOR_MANY = new Set(
  (
    'amazonses.com sendgrid.net sendgrid.info mailgun.org mailgun.net mcsv.net mcdlv.net rsgsv.net mandrillapp.com sparkpostmail.com postmarkapp.com mtasv.net mailjet.com sendinblue.com brevosend.com smtp.com smtp2go.com ' +
    'elasticemail.com socketlabs.com exacttarget.com hubspotemail.net zendesk.com freshdesk.com constantcontact.com ccsend.com klaviyomail.com createsend.com mimecast.com messagelabs.com pphosted.com ppe-hosted.com ' +
    'emailsrvr.com secureserver.net privateemail.com hostinger.com ovh.net mailbox.org posteo.de runbox.com duck.com mozmail.com groups.io googlegroups.com google.com gmail.com googlemail.com outlook.com hotmail.com yahoo.com ' +
    'microsoft.com sharepointonline.com comcast.net att.net sbcglobal.net bellsouth.net verizon.net cox.net charter.net earthlink.net qq.com 163.com 126.com naver.com libero.it orange.fr free.fr laposte.net btinternet.com'
  ).split(' '),
);
/** Right above the customers of Microsoft 365 and Google Workspace: firm.onmicrosoft.com is one of them. */
const ABOVE_CUSTOMERS = /^(?:(?:mail|partner)\.)?(?:onmicrosoft\.(?:com|us|de|cn)|onmschina\.cn)$|^(?:\d+\.)?gappssmtp\.com$/;
/** A signature of this domain says nothing about whose a mail is. No such list is ever complete. */
export const signsForMany = (domain: string): boolean => isShared(domain) || ABOVE_CUSTOMERS.test(domain) || domain.split('.').some((_, i, all) => FOR_MANY.has(all.slice(i).join('.')));

/** One customer of Microsoft 365. Each has such a domain, and it signs what that customer sends unless another is set up. */
export const isTenant = (domain: string): boolean => /^[a-z0-9-]{1,63}\.(?:onmicrosoft\.(?:com|us|de|cn)|partner\.onmschina\.cn)$/.test(domain);
/**
 * A domain for which only Microsoft's own mail servers may send (SPF): that of one customer, or the name such a server
 * gives itself. Every customer of Microsoft 365 sends through these servers, so it doesn't say which of them it was.
 */
export const isMicrosofts = (domain: string): boolean => isTenant(domain) || /^[a-z0-9-]{1,63}\.outbound\.protection\.(?:outlook\.com|office365\.us|partner\.outlook\.cn)$/.test(domain);
