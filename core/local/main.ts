/** `npm run local`: the program on this computer, with a made-up service to try it with. */
import path from 'node:path';
import { startMadeUp } from './made-up.js';
import { startLocal } from './server.js';

const { LOCAL_FOLDER = 'local-data', LOCAL_PORT = '4630', LOCAL_PASSWORD, LOCAL_HOSTS = '', LOCAL_ADDRESS, LOCAL_TICK, LOCAL_WEB = 'dist/web' } = process.env;

const madeUp = await startMadeUp(Number(process.env.LOCAL_MADE_UP_PORT ?? 4631));
const local = await startLocal({
  folder: LOCAL_FOLDER,
  port: Number(LOCAL_PORT),
  web: LOCAL_WEB,
  password: LOCAL_PASSWORD,
  hosts: LOCAL_HOSTS.split(',').map((h) => h.trim()).filter(Boolean),
  address: LOCAL_ADDRESS,
  tick: LOCAL_TICK ? Number(LOCAL_TICK) : undefined,
});
console.log(`Archive Suite runs at ${local.address}
Everything lies in ${path.resolve(LOCAL_FOLDER)}
This is for trying the program out. A real archive belongs in your own AWS account: npm run setup

To try a connection, add "Made-up Messages" with the address ${madeUp.address} and the key made-up-key-1234
Stop with Ctrl+C.`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) process.exit(1);
    stopping = true;
    void Promise.all([local.close(), madeUp.close()]).then(() => process.exit(0));
  });
}
