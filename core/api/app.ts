/**
 * Everything the web page, the phones, the computer helper, the browser button and the services talk to. The same in AWS
 * (functions/api.ts, functions/hook.ts) and in the local mode.
 */
import QRCode from 'qrcode';
import type { Services } from '../connections.js';
import { Problem, type HookReply } from '../contract.js';
import type { DeviceKey, SettingsView } from '../client/types.js';
import { addDevice, askForFiles, deviceSettings, DEVICE_SERVICES, getDevice, leftOutOf, listDevices, newKey, removeDevice, renameDevice, setLeftOut, signedDevice, takeItems, takeReport, viewDevice, type Device } from '../devices.js';
import { takeHook } from '../hooks.js';
import { fileOf } from '../intake.js';
import { keepUpload, viewJob } from '../jobs.js';
import { noticesOff } from '../notices.js';
import type { Reader } from '../readers/_reader.js';
import type { Searcher } from '../search/search.js';
import { changeSettings, getGuide, getSettings, putGuide, zoneIsSet } from '../settings.js';
import type { Deps } from '../store/types.js';
import { dropUpload, finishFile, getUpload, lookAtUpload, partLinks, readChoices, startUpload, type UploadRow } from '../uploads.js';
import { VERSION } from '../version.js';
import { archiveRoutes } from './archive.js';
import { connectionRoutes, signInReturn } from './connections.js';
import { reply, Router, Status, type ApiReply, type ApiRequest, type Call, type Routes } from './router.js';

export interface AppParts {
  readonly deps: Deps;
  readonly services: Services;
  readonly readers: readonly Reader[];
  readonly searcher: Searcher;
}

function ownerRoutes({ deps, services, readers }: AppParts): Routes {
  const settingsView = async (): Promise<SettingsView> => {
    const address = await deps.address();
    const off = await noticesOff(deps);
    return { ...(await getSettings(deps)), timeZoneSet: await zoneIsSet(deps), mode: deps.mode, version: VERSION, address, mailDomain: deps.mailDomain, intakePlace: deps.intakePlace, returnAddress: `${address}/signin/return`, ...(off ? { noticesOff: off } : {}) };
  };
  const readerOf = (id: string): Reader => {
    const r = readers.find((x) => x.id === id);
    if (!r) throw new Problem('gone', 'There is no such reader.');
    return r;
  };
  const uploadOf = async (c: Call): Promise<UploadRow> => {
    const u = await getUpload(deps, c.params.id);
    if (!u) throw new Problem('gone', 'This upload is no longer there.');
    return u;
  };
  const deviceOf = async (c: Call): Promise<Device> => {
    const d = await getDevice(deps, c.params.id);
    if (!d) throw new Problem('gone', 'There is no such device.');
    return d;
  };
  const withKey = async (d: Device, line: string): Promise<DeviceKey> => ({ device: await viewDevice(deps, d), line, qr: await QRCode.toString(line, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 }) });

  return {
    'GET /api/settings': settingsView,
    'PUT /api/settings': async ({ input }) => {
      await changeSettings(deps, input);
      return settingsView();
    },
    'GET /api/guide': () => getGuide(deps),
    'PUT /api/guide': ({ input }) => putGuide(deps, input),
    /** A test notice, so that a person sees that the e-mails arrive. */
    'POST /api/settings/test-notice': async () => {
      const off = await noticesOff(deps);
      if (off) throw new Problem('setup', off);
      await deps.notifier.tell({ subject: 'Archive Suite: this is a test', text: 'This notice was sent by the button on the Settings page. Notices about connections arrive the same way.' });
      return undefined;
    },

    'GET /api/readers': async () => ({ readers: readers.map((r) => ({ id: r.id, name: r.name, endings: r.endings, targets: r.columns ? (r.targets ?? []) : [] })) }),
    /** The columns of a sample file, sent as base64, with a first guess what they mean. */
    'POST /api/readers/:id/columns': async ({ params, input }) => {
      const r = readerOf(params.id);
      if (!r.columns) throw new Problem('setup', 'Files of this kind have no columns to choose.');
      if (typeof input.data !== 'string' || !input.data) throw new Problem('format', 'The sample file is missing.');
      return r.columns(fileOf(String(input.name ?? 'sample.csv').slice(0, 300), Buffer.from(input.data, 'base64')));
    },

    'POST /api/uploads': async ({ input }) => new Status(201, await startUpload(deps, input)),
    'POST /api/uploads/:id/parts': async (c) => ({ parts: await partLinks(deps, await uploadOf(c), c.input) }),
    'POST /api/uploads/:id/finish': async (c) => finishFile(deps, await uploadOf(c), c.input),
    'GET /api/uploads/:id/look': async (c) => ({ files: await lookAtUpload(deps, await uploadOf(c), readers) }),
    'POST /api/uploads/:id/keep': async (c) => {
      const u = await uploadOf(c);
      const read = readChoices(u, c.input.read, readers);
      return new Status(202, await viewJob(deps, await keepUpload(deps, u, read)));
    },
    'DELETE /api/uploads/:id': async (c) => dropUpload(deps, await uploadOf(c)),

    'GET /api/devices': async () => ({ devices: await Promise.all((await listDevices(deps)).map((d) => viewDevice(deps, d))) }),
    'POST /api/devices': async ({ input }) => {
      if (input.allowed !== true) throw new Problem('setup', 'Say first that the account is yours or that you may archive it.');
      const { device, line } = await addDevice(deps, services, input);
      return new Status(201, await withKey(device, line));
    },
    'GET /api/devices/:id': async (c) => viewDevice(deps, await deviceOf(c)),
    'PATCH /api/devices/:id': async (c) => {
      await renameDevice(deps, await deviceOf(c), c.input.name);
      return viewDevice(deps, await deviceOf(c));
    },
    'POST /api/devices/:id/new-key': async (c) => {
      const d = await deviceOf(c);
      return withKey(d, await newKey(deps, d));
    },
    'DELETE /api/devices/:id': async (c) => removeDevice(deps, await deviceOf(c)),
    'PUT /api/devices/:id/left-out': async (c) => {
      const d = await deviceOf(c);
      if (typeof c.input.number !== 'string' || typeof c.input.out !== 'boolean') throw new Problem('format', 'Send a number, and whether it is left out.');
      await setLeftOut(deps, services.get(DEVICE_SERVICES[d.type].service)!, d, { number: c.input.number, name: typeof c.input.name === 'string' ? c.input.name : undefined, out: c.input.out, older: c.input.older === true, at: deps.now().toISOString() });
      return { leftOut: await leftOutOf(deps, d.id) };
    },
  };
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, x-archive-device, x-archive-time, x-archive-signature', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '3600' };

function deviceRoutes({ deps, services }: AppParts): Routes {
  const signed = (f: (d: Device, c: Call) => Promise<unknown>) => async (c: Call) => f(await signedDevice(deps, c.request, c.request.path), c);
  return {
    'GET /device/v1/settings': signed((d) => deviceSettings(deps, d)),
    'POST /device/v1/report': signed((d, c) => takeReport(deps, services, d, c.input)),
    'POST /device/v1/files': signed(async (d, c) => ({ files: await askForFiles(deps, d, c.input.files) })),
    'POST /device/v1/items': signed(async (d, c) => ({ results: await takeItems(deps, services, d, c.input.items), settings: await deviceSettings(deps, d) })),
  };
}

export class App {
  private readonly owner: Router;
  private readonly devices: Router;
  constructor(private readonly parts: AppParts) {
    const { deps, services, searcher } = parts;
    this.owner = new Router(deps, { ...ownerRoutes(parts), ...connectionRoutes(deps, services), ...archiveRoutes(deps, services, searcher) });
    this.devices = new Router(deps, deviceRoutes(parts));
  }

  /** Every address there is: the owner's, and those a device signs for. */
  addresses(): { readonly owner: readonly string[]; readonly devices: readonly string[] } {
    return { owner: this.owner.names(), devices: this.devices.names() };
  }

  /** /api/...: only after the caller has checked that the owner is signed in. */
  forOwner(r: ApiRequest): Promise<ApiReply> {
    return this.owner.handle(r);
  }

  /** Addresses without a sign-in of a person: each checks its own signature or state. Undefined: not one of them. */
  async open(r: ApiRequest): Promise<HookReply | undefined> {
    const { deps, services } = this.parts;
    if (r.path === '/api/health') return reply(200, { ok: true, app: 'archive-suite', version: VERSION, mode: deps.mode });
    if (r.path === '/signin/return' && r.method === 'GET') return signInReturn(deps, services, r.query);
    if (r.path.startsWith('/device/')) {
      if (r.method === 'OPTIONS') return { status: 204, headers: CORS };
      const a = await this.devices.handle(r);
      return { ...a, headers: { ...a.headers, ...CORS } };
    }
    const hook = /^\/hook\/([a-z0-9]{10})(\/.*)?$/.exec(r.path);
    if (hook) return takeHook(deps, services, hook[1], { method: r.method, path: hook[2] ?? '', query: Object.fromEntries(r.query), headers: r.headers, body: r.body });
    return undefined;
  }
}
