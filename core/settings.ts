/** Settings of the archive and the answers of the setup guide. */
import { Problem } from './contract.js';
import { isTimeZone } from './time.js';
import type { Deps } from './store/types.js';

export interface Settings {
  /** Where notices go. In AWS it is changed with `npm run setup`. */
  readonly ownerEmail: string;
  /** Used for connections without their own number. */
  readonly everyMinutes: number;
  readonly quietDays: number;
  readonly timeZone: string;
  /** Read words in pictures. */
  readonly readPictures: boolean;
}

export const FIRST_SETTINGS: Settings = { ownerEmail: '', everyMinutes: 15, quietDays: 7, timeZone: 'UTC', readPictures: true };

export async function getSettings(deps: Pick<Deps, 'table'>): Promise<Settings> {
  const r = (await deps.table.get<Partial<Settings>>('SETTINGS', 'META')) ?? {};
  return Object.fromEntries(Object.entries(FIRST_SETTINGS).map(([k, v]) => [k, r[k as keyof Settings] ?? v])) as unknown as Settings;
}

/** False until the time zone was set once, by the page or by the person. Until then "UTC" is only what stands in for it. */
export const zoneIsSet = async (deps: Pick<Deps, 'table'>): Promise<boolean> => (await deps.table.get<Partial<Settings>>('SETTINGS', 'META'))?.timeZone !== undefined;

export async function changeSettings(deps: Pick<Deps, 'table'>, input: Partial<Record<keyof Settings, unknown>>): Promise<Settings> {
  const set: Record<string, unknown> = {};
  const wrong = (text: string) => new Problem('setup', text);
  if (input.everyMinutes !== undefined) {
    const n = Number(input.everyMinutes);
    if (!(n >= 5 && n <= 1440)) throw wrong('How often to look: between 5 minutes and one day.');
    set.everyMinutes = Math.round(n);
  }
  if (input.quietDays !== undefined) {
    const n = Number(input.quietDays);
    if (!(n >= 0 && n <= 365)) throw wrong('Silence: between 0 and 365 days.');
    set.quietDays = Math.round(n);
  }
  if (input.timeZone !== undefined) {
    if (typeof input.timeZone !== 'string' || !isTimeZone(input.timeZone)) throw wrong('This is not the name of a time zone.');
    set.timeZone = input.timeZone;
  }
  if (input.readPictures !== undefined) set.readPictures = input.readPictures === true;
  await deps.table.change('SETTINGS', 'META', { set });
  return getSettings(deps);
}

/** What the person uses, from the setup guide: free answers of the page, kept as they are. */
export interface Guide {
  readonly answers: Readonly<Record<string, unknown>>;
  readonly finished: boolean;
}

export async function getGuide(deps: Pick<Deps, 'table'>): Promise<Guide> {
  const g = await deps.table.get<Guide>('SETTINGS', 'GUIDE');
  return { answers: g?.answers ?? {}, finished: g?.finished === true };
}

export async function putGuide(deps: Pick<Deps, 'table'>, input: { answers?: unknown; finished?: unknown }): Promise<Guide> {
  const answers = input.answers && typeof input.answers === 'object' && !Array.isArray(input.answers) ? input.answers : {};
  if (JSON.stringify(answers).length > 50_000) throw new Problem('setup', 'These answers are too long.');
  const g: Guide = { answers: answers as Record<string, unknown>, finished: input.finished === true };
  await deps.table.put({ pk: 'SETTINGS', sk: 'GUIDE', ...g });
  return g;
}
