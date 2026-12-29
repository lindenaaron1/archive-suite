/** Pictures of public pages. core/capture-page.ts takes them with a real browser; tests hand in made-up ones. */

export interface PageFile {
  readonly name: string;
  readonly type: string;
  readonly data: Uint8Array;
}

export interface PagePicture {
  /** The address after all redirects. */
  readonly address: string;
  readonly status: number;
  readonly title: string;
  /** The words a visitor sees. */
  readonly text: string;
  /** The page as the server sent it. */
  readonly html: Uint8Array;
  /** The page as it looked in the browser, for finding links. */
  readonly rendered: string;
  /** Full-length picture, PDF and WARC. */
  readonly picture: PageFile;
  readonly pdf: PageFile;
  readonly warc: PageFile;
  /** Requests for counting visitors that were not let through. */
  readonly blocked: number;
}

export interface BrowserPages {
  /** Opens the page as an ordinary visitor, without a sign-in, and takes everything of it. */
  open(address: string): Promise<PagePicture>;
}
