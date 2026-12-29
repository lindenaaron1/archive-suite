// The formatted text of an e-mail: cleaned, and shown in a frame that runs nothing, sends nothing and fetches nothing.
import DOMPurify from 'dompurify';

const FORBID_TAGS = ['form', 'input', 'button', 'dialog', 'textarea', 'select', 'option', 'fieldset', 'audio', 'video', 'source', 'track', 'picture', 'map', 'area', 'template', 'slot', 'iframe', 'frame', 'object', 'embed', 'link', 'meta', 'base', 'svg', 'math', 'script'];
const FORBID_ATTR = ['srcset', 'poster', 'usemap', 'formaction', 'autofocus', 'accesskey', 'contenteditable', 'background', 'ping'];
/** Only pictures that lie in the message itself. One from outside would tell its sender when the copy is read. */
export const ownPicture = (src: string): boolean => /^data:image\/(png|jpe?g|gif|webp|bmp);/i.test(src.trim());
/** Style sheets may fetch pictures and fonts from outside. */
export const calmCss = (css: string): string => css.replace(/@import[^;]*;?/gi, '').replace(/url\s*\([^)]*\)/gi, 'none').replace(/position\s*:\s*(fixed|sticky)/gi, 'position:static');

/** A link of an e-mail: its words, and where it would lead. */
export interface MailLink { readonly words: string; readonly address: string }
let links: MailLink[] = [];
let purifier: ReturnType<typeof DOMPurify> | null = null;
function cleanMail(html: string): string {
  if (!purifier) {
    purifier = DOMPurify(window);
    purifier.addHook('afterSanitizeAttributes', (el) => {
      if (el.tagName === 'IMG' && !ownPicture(el.getAttribute('src') ?? '')) { el.removeAttribute('src'); el.setAttribute('alt', el.getAttribute('alt') || 'Picture that isn\'t in the message'); }
      // The link leads nowhere. Its address is told beside the e-mail.
      if (el.tagName === 'A') {
        const address = el.getAttribute('href')?.trim();
        el.removeAttribute('href');
        if (address && !address.startsWith('#')) { el.setAttribute('title', address); links.push({ words: (el.textContent ?? '').replace(/\s+/g, ' ').trim() || el.querySelector('img')?.getAttribute('alt')?.trim() || 'A picture', address }); }
      }
      const style = el.getAttribute('style');
      if (style) el.setAttribute('style', calmCss(style));
      if (el.tagName === 'STYLE') el.textContent = calmCss(el.textContent ?? '');
    });
  }
  return purifier.sanitize(html, { FORBID_TAGS, FORBID_ATTR, WHOLE_DOCUMENT: false, FORCE_BODY: true });
}
/** The page for the frame, and all links of the e-mail, each pair of words and address once. */
export function mailPage(html: string): { readonly page: string; readonly links: readonly MailLink[] } {
  links = [];
  const body = cleanMail(html);
  return { page: pageOf(body), links: [...new Map(links.map((l) => [JSON.stringify(l), l])).values()] };
}
const pageOf = (body: string): string => `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>body{margin:12px;font:14px/1.5 system-ui,sans-serif;color:#181818;overflow-wrap:anywhere}a{color:#0250d9;text-decoration:underline}img{max-width:100%}</style></head><body>${body}</body></html>`;
