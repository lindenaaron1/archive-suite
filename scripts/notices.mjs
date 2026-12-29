// Writes THIRD_PARTY_NOTICES.md from what the last build put into the program. Run it after a package has changed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const functions = 'dist/functions-licences.txt';
const pages = 'dist/web/assets/licences.txt';
for (const file of [functions, pages]) if (!existsSync(path.join(root, file))) throw new Error(`${file} is missing. Run "npm run build" first.`);
// The app's own licence stands first in its list, and it is the one in LICENSE.
const app = read('android/app/src/main/res/raw/licences.txt');
const libraries = app.slice(app.indexOf('The app also holds these libraries'));
if (!libraries.startsWith('The app')) throw new Error('The list of libraries in the Android app looks different now.');

const block = (text) => `\`\`\`text\n${text.trim()}\n\`\`\``;
const text = `# Third-party notices

Archive Suite holds the software below. Each part keeps its own licence. The packages of the functions and of the pages
are not in this repository: npm fetches them when you set the program up. This file is made by \`npm run notices\` after a
build.

- **Pictures of web pages** are made by Chromium, which comes in the package \`@sparticuz/chromium\`. Chromium is under a
  BSD licence and holds many more parts; the browser itself lists them at \`chrome://credits\`.
- **Words in pictures** are read by Tesseract with its English data, both under the Apache License 2.0. **PDF files** are
  read by PDF.js, under the Apache License 2.0.
- **PGP files** are opened by OpenPGP.js, under the GNU Lesser General Public License, version 3 or later. It is used
  unchanged. Its source is at https://github.com/openpgpjs/openpgpjs, and you can put another version in its place: change
  it in \`package.json\` and set the program up again.
- **The helper for a computer** brings Node.js along. The licences of Node.js and of the parts inside it lie beside the
  installed helper, as LICENSE-Node.js.txt. Its installer for Windows was made with NSIS, under the zlib/libpng licence, with
  LZMA compression under the Common Public License 1.0 (https://nsis.sourceforge.io/License).
- **The browser button** holds no software of others.
- **The Gradle wrapper** in \`android/\` (\`gradlew\`, \`gradlew.bat\`, \`gradle/wrapper/gradle-wrapper.jar\`), which builds the
  Android app and isn't inside it, is by the Gradle authors, under the Apache License 2.0. The text stands below, in the
  part about the Android app.

## The functions

${block(read(functions))}

## The pages

${block(read(pages))}

## The Android app

${block(libraries)}
`;
// The design files of the pages are no packages: their notices stand beside them, and have to be here word for word.
const beside = 'web/src/ui/vendor/licences.txt';
if (!text.includes(read(beside).trim())) throw new Error(`The texts of ${beside} are not in the notices word for word.`);
for (const name of ['react', 'react-dom', 'openpgp', '@sparticuz/chromium']) if (!text.includes(`\n${name} `)) throw new Error(`${name} is missing in the notices.`);
writeFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), text);
console.log(`THIRD_PARTY_NOTICES.md: ${text.split('\n').length} lines`);
