# How to write a connector

A connector says how one service is asked for its messages. Everything else is there already: storing, versions of an edit, waiting, going on after a failure, secrets, search, pages, e-mail to the owner. A connector is usually 80 to 250 lines.

## The rules

1. Only the service's official interface, documented exports, and files the person has. Never a password of a person, never a page behind a sign-in, never a way around a protection.
2. Read-only rights wherever the service has them. A connector never sends, changes or deletes anything.
3. Read the service's own page first. Put its address and the day into `about.json` (`sure: "A"`). If it didn't open, `sure: "B"`.
4. No secret and no words of a message in an error, a log or `about.json`. The test kit searches for them.
5. Everything made up in tests: `example.com`, 555-01xx numbers, invented people.
6. Plain English, short sentences. A person who has never seen the service's settings has to get through the setup steps.
7. Work only inside your own folder. Code that several connectors of one service share (one sign-in, one way of paging) lies in `connectors/_shared/`; nothing else is outside the connector's own folder. Help that any connector can use is part of the core: see "Many parts, and files that fail" below. The list of connectors is made by a script (`npm run generate`, also run before every test, build and start); nobody edits a shared file.

## The files

```
connectors/<id>/
  index.ts          export default defineConnector({ ... })
  about.json        the row in the list of services
  fixtures/         made-up answers, shaped as in the service's documentation
  <id>.test.ts      describeConnector(...) and tests for what is special
  reader.ts         only if the service has export files too: export default defineReader({ ... })
connectors/_rows/<id>.json   a service without a connector: feeds, files, recording systems, not possible
```

`<id>` has small letters, digits and hyphens. Several ways of one service are several folders or rows with **exactly the same** `service` name; `order` puts them in a row, the most automatic one is 1.

Start with a copy of `connectors/_example`. Then look at `gmail` (many mailboxes, Google sign-in, history), `ringcentral-texts` (sync tokens, attachments, a signed JWT) and `website` (a browser).

## index.ts

```ts
export default defineConnector({
  id, name, group,            // group: email, text, social, chat, voice, web, notes
  fields: [...],              // what the person types in; kind 'secret' or 'secret-file' for every key
  setup: [...],               // numbered steps, with links to the service's own pages
  signIn: {...},              // only for "Sign in with ..." on the service's page
  everyMinutes, quietDays,    // only if 15 minutes and 7 days don't fit
  async test(ctx) {...},      // reads something small and says what it found
  async *pull(ctx, cursor) {...},   // yields items and, after every page, a cursor
  check(ctx, request) {...},        // a webhook at the door: proves the signature, nothing else
  async receive(ctx, request) {...} // the same webhook later, in a run: gives its items
})
```

`core/contract.ts` explains every field. The important parts:

**`pull`** gets the last cursor (or `null` the first time) and yields `Captured` items and `{ cursor }`.
- New items first, then older ones back to `ctx.since` (undefined: all).
- Yield a cursor after every page, never before all items of that page. The program stores the items first and reads the cursor after: `cursor` is looked at only when every item yielded before it is stored. So a cursor may be an object that changes while the items are made, or a getter; a place that lies behind items not yet yielded never belongs in it.
- `{ cursor, done: true }` when everything up to now is copied. Without `done` the program starts the next run at once. Such a run has to store something or move its place: three runs in a row that end as "more" where they began, with nothing copied, are a failure that is told. So never use "more" to wait for the service, and never begin each run with the things that failed in the last one.
- The cursor is any JSON. The whole saved place holds 380 KB (`core/place.ts`); a walk may take 300 KB of it, the rest belongs to the list of things that are tried again. Don't put secrets in it.
- Don't catch errors to go on with the next page: the run ends, and the next one goes on from the last cursor. The one exception is a single thing that is gone (`Problem` of the kind `gone`, 404).
- One part can't be copied, the others can (one mailbox of ten, one channel, the older messages): copy the others, call `ctx.problemWith('kim@example.com', problem)` for the part, and end as usual. The connection then shows "Copied, but one part has a problem" with your sentence, the waits stay as they are, and the owner gets an e-mail after three looks in a row. Throw only when nothing can be copied. The part's name is put in front of the message, so leave it out of the sentence.
- Something stays as it is and is no fault (numbers that send no texts, a limit of the service): `ctx.remark('Texts', sentence)`. It is written down once under the notes of the connection, no part counts as failing, and no e-mail goes out. Say it when it begins or grows, and keep in the saved place that it was said. A lasting state told with `problemWith` would hide later trouble: the owner gets one e-mail until every part works again.
- When the time of a run is over in the middle of a call, the call throws a `Problem` of the kind `limit` with `more.code === 'time'`. Let it through. The run ends as "more" and goes on at once from the last cursor; it is no failure. So yield a cursor often enough that one step fits into a run.

If the service can be asked by time, the whole `pull` is one call:

```ts
pull: (ctx, cursor) => walkTime(ctx, cursor, {
  page: async ({ from, to, next }) => { const r = await api(ctx).json('/messages', { query: { from, to, page: next } }); return { items: r.messages, next: r.next } },
  each: (m) => toItem(m),   // one item, several, or undefined to leave it out
  days: 30,                 // how far one step goes back
  // markRanOut: (problem) => problem.more.code === 'cursor_expired',   only if the service doesn't answer 400, 404 or 410
})
```
A page mark (`next`) that a run saved may have run out when the next run comes. `walkTime` then reads that step again from its start, for new and for older items; known items aren't stored twice.
Ask for the time of the last **change** if the service allows it; then edits come by themselves. For sync tokens, history ids and the like write your own loop, as in `gmail`.

**`Captured`**, one message:
- `sourceId` with `account` is the message's number. It must be the same each time, and an edit keeps it. `account` is the service's own id of the account, workspace or mailbox, never a name a person can change: a new name would make every message new.
- `versionAt`: the service's own time of this version (the edit time), if it has one. Versions are put in this order, whichever arrives first; without it they stay in the order of arrival.
- `version` changes when the message changed: an edit time, a revision, an etag. If the service has none: `versionOf(record, ['readStatus', 'url'])` from `core/ids.ts`, without the parts that change by themselves. Read or unread is not an edit.
- A changed `version` of a known message becomes an "edit" by itself. Yield `kind: 'message'` again.
- A deletion is an item too: `{ kind: 'deletion', sourceId, account, sentAt: <time of the deletion>, original }`. Nothing is deleted in the archive.
- `original` is what the service sent for this one item, `JSON.stringify(record)` or the raw mail. `original.data` may be a function that fetches it, for a new item only. If the service no longer has it (a `Problem` of the kind `gone`), nothing of the item is kept and the run goes on.
- `completes: true` says: the same version as before, fetched again because a file of it couldn't be had then. It is stored beside the first copy and shown as its completion, not as an edit. `careful` sets it; a connector rarely needs it itself.
- `attachments[].data` is a function, so the file is fetched only for a new item, and only when its turn to be stored has come. For files that can be larger than 100 MB use `ctx.http.stream`. A file the service no longer has (`gone`), or one larger than the `maxBytes` of the call, is written down in the item as missing, with the reason; the item is kept all the same.
- `text` and `title` are what the search finds. Plain text; `htmlToText` from `core/text.ts` helps.
- `sender`, `recipients`, `direction`, `conversation`, `sentAt` (ISO 8601): as far as the service says it. `isoDate` in `core/ids.ts` understands seconds, milliseconds and text.
- `emailItem(raw, { account })` from `core/email.ts` makes a complete item out of a raw mail.

**`ctx`** has everything else. Never use `fetch`, `setTimeout`, `Date.now()` or `console` in a connector: tests run on a clock of their own and without the internet.
- `ctx.field('id')`, `ctx.list('id')`
- `ctx.http.with({ base, auth, headers, explain })` gives calls for this service: `.json(url, { query, json, form })`, `.jsonWithHeaders`, `.text`, `.bytes`, `.stream`, `.send`. It waits for `Retry-After`, tries again after faults, and ends the run in time. `timeout` is the time for one whole answer (default 60 seconds); for `.stream` it is only the time until the answer begins, and the file itself may take as long as the run has.
- `explain` turns the service's own error into a `Problem` with a sentence that tells the person what to do. It is asked for good answers of `.json` too, for services that hide errors in them. Kind `limit` is waited for.
- `ctx.keep` keeps small secrets; `ctx.known(item)` says if an item is there already; `ctx.log('event', { count: 3 })` takes numbers only.

**Sign-ins** (`core/oauth.ts`), each used as `auth`:

| The service has | Use |
|---|---|
| a key or token | `auth: { bearer: key }`, `auth: { basic: [id, secret] }`, or `headers: { 'x-api-key': key }` |
| OAuth client credentials | `clientCredentials(ctx, { tokenUrl, id, secret, scope })`; `body: 'json'` and `idName: 'client_key'` for services that want it so |
| a signed JWT | `jwtBearer(ctx, { tokenUrl, assertion })`, `signJwt({ algorithm, key, claims })` with RS256/384/512, PS256/384/512, ES256/384/512, HS256/384/512 or EdDSA |
| a Google service account | `googleServiceAccount(ctx, { key: googleKey(ctx.field('key')), scopes, subject })` |
| a sign-in on its own page | `signIn: { authorizeUrl, tokenUrl, scopes, clientId: 'clientId', clientSecret: 'clientSecret' }` and `accessToken(ctx, connector)`; the return address for the setup steps is `copy: 'return-address'`. `clientIdName: 'client_key'` if the service names the field so, `tokenBody: 'json'` if its token address wants JSON |

**Webhooks** (`core/webhook.ts`) have two parts, and a connector with `receive` needs both.
- `check(ctx, request)` runs at the door and has a few seconds. It only proves that the request is genuine: `checkTime`, `checkHmac`, `checkEd25519`; a wrong one throws `WrongSignature`, and nothing of the request is kept. It also answers the service's own test of the address: `return { reply: { status: 200, body: challenge }, skip: true }`. It reads no messages and fetches none. A fixed key that a service sends in the place of a signature has to be a `secret` field or stand in `ctx.keep`: then it is taken out of the body too when a request can't be read and is kept in the archive.
- The program then keeps the request, answers the service with 200, and calls `receive(ctx, request)` in a run of the connection, with the time of a run. That can be seconds later, or days later if the connection was paused, and twice if a run broke off. So `receive` never looks at the time stamp, never needs the answer to reach the service, and gives the same items each time. `request.receivedAt` is when the request came. The body is as it came. Headers and fields of the address may hold keys, so only those that are known to be harmless have their value there (the content type, and names that end in "event", "type", "topic", "timestamp" and the like); all others say "left out". What `receive` needs has to be in the body.
- `receive` gives `{ items }`, and `lookSoon: true` if the request only says that something changed: `pull` then runs right after it.
- A request `receive` can't read: throw a `Problem` of the kind `format`. It is kept whole in the archive as a file of its own, and the connection shows it as a problem of one part. A fault that isn't the request's own (`service`, `network`, `key`, `permission`) lets this one request wait: it is tried again after 2, 4, 8 minutes, at most an hour, the ones behind it go on, and the connection tells it as a problem of one part. After five in a row the rest waits for the next run. If nothing worked at all, `pull` runs and finds out whether it is the whole service; a connector without `pull` fails. `limit` ends the run.
- If a service has webhooks **and** a list, build `pull` too: a webhook can get lost. Both have to give the same `account`, `sourceId` and `version` for the same message.

**Problems:** `throw new Problem('permission', 'Zoom has to switch archiving on for this account. Ask Zoom Support.')`. Kinds: key, permission, limit, service, network, setup, format, gone. The usual status numbers are done already.

**Many parts, and files that fail.** Two helps of the core, each used as the whole `pull`:

- `walkMany(ctx, cursor, streams)` from `core/many.ts`: several mailboxes, people, channels or tables in one connection. New items of all of them first, then older ones in turns. `timeStream(ctx, key, name, walk)` makes a stream out of a time walk, `inPieces(days, page)` cuts a long time into pieces for services that answer only for a week or so. A stream that is refused (missing right, gone, wrong field) doesn't stop the others: it is told with `ctx.problemWith`, and asked again in the next run. Only if every stream is refused the run fails.
- `careful(ctx, cursor, { walk, again, probe })` from `core/careful/care.ts`, for services whose files or parts fail one by one, and for things that come later, such as the words of a call:

```ts
pull: (ctx, cursor) => careful(ctx, cursor, {
  probe: () => api(ctx).json('/me'),                 // works as long as the service does: tells a broken file from a broken service
  walk: (care, at) => walkMany(ctx, at, tables.map((t) => care.part(stream(t, care)))),
  again: async (id, care) => toItem(care, await api(ctx).json(`/tickets/${id}`)),   // the item as it is now, or undefined: nothing more yet
})
// in toItem:   attachments: [care.file(ticket.id, 'call.mp3', 'audio/mpeg', () => api(ctx).stream(url), size)]
```

  - `care.file(id, name, type, open, size)` is an attachment. If only this file fails, the item is stored without it and says so, with the day until which the file is tried again. It is asked for with growing breaks, at last once a day, for 14 days (`days`). One that lacks a right waits a year (`rightDays`; less for a service that charges for each try). When it comes, the item is stored once more as the completion of the copy before. No file waits for another one of its item: each that comes makes a completion, and what the copy before has is taken from there. A file that is really gone (404) or too large is written down as missing and not asked for again. A connection that breaks off in the middle of a file is taken up again, three times in all with a short wait between them (`sturdy` in `core/careful/sturdy.ts`). If the file breaks off each time and `probe` works, only this file is in trouble: the item is stored without it, and the file waits on the list like the others. `open` is called again for each try, so it has to ask the service anew.
  - `care.later(id, days, firstMs)` puts a thing on the list that will get more later; `again(id)` is then asked for it. `again` may give one item, several, nothing, or an async iterable that gives many one by one, so that they are never all in memory.
  - `care.only(key, name, problem)` tells trouble with one part or one thing and goes on; `care.miss(id, name, problem)` also puts the thing on the list, with the days of a file. Use it when nothing of the thing could be stored, such as an e-mail that can't be read: if it never comes, that is told by `name`. A break or a refused key can belong to one thing alone, such as a transcript on a server that can't be reached: where a connector asks for one thing itself, `await care.own(err)` in its `catch` throws only what concerns the whole service. A thing that was given up doesn't get its days again when the walk comes to it once more. `care.part(stream)` does that for a stream of `walkMany`. `care.works(key)` says that a part answered. Trouble with the whole service (`limit`, or a fault, a break or a refused key while `probe` fails too; without a `probe` each `key` and `network`) is thrown as usual. `probe` is asked at every fault, so a broken service is noticed at the first part. Only a fault of the whole service in its answer stops the run; a probe that is refused itself (400, 403, 404) says that the service works. All the same, let it ask for something every setup may read; without a `probe`, three faults in a row count as the whole service. If parts were in trouble and nothing at all worked in a run, the run fails as a whole; one thing told with `care.miss` never does that while `probe` answers.
  - What is told: files that wait for a missing right, as a problem of the part "Some files" for as long as they wait; files and things that were given up after the days, for three days; files that wait for room, as long as there is none. Nothing is dropped without a word, and none of it is a failed run.
  - The order in a run: the walk first, with everything new, then what is due on the list, the longest waiting first. If the walk breaks off, they are tried all the same, and some of them go before the walk when they have waited more than a day too long or when the list is full. 400 wait at most, and fewer when their numbers are long. A full list stops nothing: the item is stored without its file, the walk goes on with what is new, and the place where that happened is kept. Once a quarter of the list is free, a second walk (`core/careful/behind.ts`) goes on from there, with `ctx.known` saying no, and asks for the files it finds missing. So `walk` must be able to begin at any place it gave before. A thing leaves the list only when it is stored, so a run that breaks off in between forgets nothing. Each try is written down before it is made, so a try that breaks a run off is not the first thing the next run does. With less than a minute and a half left in a run nothing more is tried.
  - `sweep(ctx, care, cursor, { page, id, mark, each, left, one })` from `core/careful/sweep.ts` is a walk for services that have only a full list and no list of changes. `lookAgain` and `newestFirst` in `core/careful/lists.ts` are streams for lists that have to be read again after days, or that can't be asked by time. `ownHost` and `checkHost` in `core/careful/address.ts` take an address a person typed in only if it belongs to the service.

**One file never stops a connection.** `connectors/_shared/calls.ts` holds the rule: when a file can't be had, `probe` is asked, and only if that fails too it is the fault of the service or of the key. `withCalls` is a whole `pull` for phone services, with a list of what is asked for again. Its rules are those of `careful`: 14 days, a year for a missing right, a second walk when the list is full, and what waits or was given up is told by its name. Give the item of `calls.item` on as it is: its `version` changes when a file breaks off while it is stored, so `{ ...item }` would keep a wrong one. For the file of a text that comes by webhook take `streamOfText`, or `fileOfText` if it is read as a whole: they wait three hours for a server with a fault and keep the words then. An item that is nothing without its file, such as a board that is one PDF, throws a `Problem` with the code `LATER` (`core/careful/sturdy.ts`): it is let go for now, and the connector asks for it again itself. Beside `careful`, put `oneFile(ctx, probe)` around the question for each file, and `partOf` from `connectors/_shared/part.ts` around each stream.

**More helpers:** `core/paging.ts` (`walkTime`, `nextLink`, `atOnce`), `core/csv.ts`, `core/xml.ts`, `core/zip.ts`, `core/text.ts`, `core/ids.ts`.

A new package from npm is a last way out. If a service can't be done without one, say so in your report, with its licence.

## about.json

```json
{
  "id": "acme-chat",
  "service": "Acme Chat",
  "group": "chat",
  "way": "Direct connection",
  "order": 1,
  "mark": "automatic",
  "copies": "Messages, edits, deletions and files of all channels the app is in.",
  "misses": "Direct messages between two people.",
  "needs": "Workspace owner; any plan",
  "limits": "Acme keeps messages of the free plan for 90 days.",
  "official": [{ "label": "Messages API", "url": "https://developers.example.com/messages" }],
  "sure": "A",
  "readOn": "2026-12-27",
  "tested": "made-up data",
  "search": ["acme messenger"]
}
```
`mark`: `automatic` (nothing to do after the setup), `one-click` (now and then), `by-hand`. `review: true` if the maker has to review the app; the page then shows screenshots and Upload beside it. `cost` if the service charges for this way.

A row in `_rows/` has these fields too, and:
- `type`: `feed` (the service sends or lays out files), `files` (a person exports a file), `recordings` (audio with call details), `not-possible`.
- `doors`, best first: `email`, `s3`, `sftp`, `webhook`, `upload`, `phone`, `computer`, `browser-button`.
- `readers`: which readers understand the files. Left out: the files are stored as they are.
- `steps`: `[{ "text": "...", "link": { "label": "...", "url": "..." } }]`. What the doors need (mail address, folder, SFTP fields, webhook key) is added by the program.
- `not-possible`: `reason` and `instead`, no doors and no steps.

## Readers

A reader takes files apart: `look` says how sure it is that a file is for it, `read` yields items. It never knows which door the files came through. `core/readers/_reader.ts` is the contract; `core/readers/mail.ts`, `csv.ts`, `json.ts` and `recordings.ts` are there. Yours is `connectors/<id>/reader.ts`, or `core/readers/<id>.ts` if several services share it. `sourceId` has to come out the same when a file is read again, because people upload an export twice: if the file has no numbers, make one from the content (`sha256` of time, sender and text, and a counter for equal ones). Test it with `describeReader`.

- `together: true` if files belong together, such as audio and its call details. All files that came in then arrive in one `read`. Otherwise each file is read by itself.
- A part is still missing? `ctx.wait(file, reason)` offers the file again later. When `ctx.final` is true no more files will come: use what is there.
- For tables and records, `core/readers/_mapping.ts` has the helpers: `guessColumns`, `pick`, `numberer` (numbers for records without one), `peopleOf`, `sameAddress` and `directionOf`.

If an item's picture only shows the words that are already in `text`, as with a saved page, set `extra: { pagePicture: true }`. The program then doesn't read the picture a second time.

## The test

```ts
describeConnector(import.meta.dirname, {
  connector,
  fields: { key: 'made-up-key-1234' },
  world: () => new AcmeWorld(),           // the made-up service
  items: ['1', '2', '3', '4'],            // on two pages or more
  addNew: (w) => w.add('One more'),       // gives its sourceId
  edit: (w) => w.edit('2', 'Changed'),    // or { none: 'Texts can\'t be edited.' }
  remove: (w) => w.delete('3'),           // or { none: '...' }
  attachment: { item: '4', name: 'photo.png', data: PHOTO },   // or { none: '...' }
  real: () => ({ world: new AcmeWorld({ messages: 250, real: true }), items: 250 }),   // or { none: '...' }
  webhook: (w, { now, key }) => ({ request: { headers, body }, items: ['1'] }),
  look: (items) => expect(items.get('1')).toMatchObject({ direction: 'in', text: '...' }),
})
```
In tests of your own: `b.hook(id, request)` is the door, `b.workHooks(id)` the run that follows, `b.hookAndWork(id, request)` both; `b.notDue(id)` keeps `pull` out of it, `b.waiting()` counts the requests that wait.

`world().answer(request)` gets `{ method, at, path, query, headers, json, form }` and gives `answerJson(...)` or `answerFile(...)`; `undefined` for an address the service doesn't have. Build the answers after the service's own documentation, field for field, and keep the shapes in `fixtures/`. The kit then checks the first page, later pages, nothing new, a wrong key (`refused` if it isn't a 401), a limit (`limit` if it isn't a 429), a fault and a broken answer at every single request, the same items twice, an edit, a deletion, an attachment, a run that ends early, and that no secret gets out. For a webhook: that there is a `check`, that nothing is read at the door, that a request is read the same way a day later and only once, that a paused connection takes requests and works them off afterwards, and that a changed body or signature is refused. Add tests of your own for what is special about the service.

`real` is the same service as large as a real account: more entries than one page holds, and pages as large as the real service gives them. So the made-up service has to give as many entries a page as the connector asks for (its own default where nothing is asked, its own most where more is asked), not a fixed two. The kit copies this world from a slow service, four seconds a request: once with all the time of a run, and once with so little that every run has to end early. A connector that needs most of a run to reach its first saved place fails there, and so does one that doesn't go on where it stopped. If a real page with its files takes that long, save a place inside the page.

A context made by hand in a test of your own needs `problemWith` beside `now`: `{ now: () => new Date(at), problemWith: (part, problem) => told.push(part) }`.

```
npx vitest run connectors/acme-chat     your tests
npm run typecheck                       types, and about.json
```

A connector is finished when both pass, `about.json` tells the truth about what is missed, and the setup steps were compared with the service's own page.
