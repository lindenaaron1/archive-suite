import { appendFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import { LICENCES_FILE } from '../src/ui/build/licences.ts';
import { packageTexts } from '../../scripts/licence-text.mjs';

/** The licences of every package whose code is in the pages go behind those of the design files. Stands after `licences()`. */
export function packageLicences(): Plugin {
  return {
    name: 'package-licences',
    apply: 'build',
    writeBundle({ dir }, bundle) {
      const files = Object.values(bundle).flatMap((part) => (part.type === 'chunk' ? Object.keys(part.modules) : []));
      const texts = [...packageTexts(files).values()];
      appendFileSync(path.join(dir!, LICENCES_FILE), `\n${'-'.repeat(80)}\n\nThe pages also contain these packages.\n\n${texts.join(`\n${'-'.repeat(80)}\n\n`)}`);
    },
  };
}
