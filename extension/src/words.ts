/** The visible words of a page, gathered while it is scrolled. */

/** As much text as the archive takes for one item. */
export const MOST_WORDS = 1_000_000;

/**
 * Lines that are new are put behind the ones that are there. Long feeds take away what has left the screen, so no single
 * look at the page holds all of its words. A line that comes once more can't be told from one that was seen before, so a
 * list that draws only the rows on the screen may show the same words more often than the text here does.
 */
export class Words {
  private readonly lines: string[] = [];
  private readonly seen = new Set<string>();
  private last = '';
  private size = 0;
  /** True if there were more words than the archive takes. */
  full = false;

  add(text: string): void {
    if (text === this.last) return;
    this.last = text;
    // The first look is taken as it is, with lines that stand there twice. Later only lines that were never seen are added.
    const first = this.lines.length === 0;
    for (const raw of text.split('\n')) {
      const line = raw.replace(/[ \t\u00a0]+/g, ' ').trim();
      if (!line) {
        if (first && this.lines.length && this.lines.at(-1) !== '') this.push('');
        continue;
      }
      if (!first && this.seen.has(line)) continue;
      this.seen.add(line);
      this.push(line);
    }
  }

  private push(line: string): void {
    if (this.size + line.length + 1 > MOST_WORDS) {
      this.full = true;
      return;
    }
    this.size += line.length + 1;
    this.lines.push(line);
  }

  all(): string {
    return this.lines.join('\n').trim();
  }
}
