/** The page of the helper as three texts: the frame, its look, and the script that fills it from /api/state. */
import { NAME } from './places.js';

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${NAME}</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<header>
  <h1>${NAME}</h1>
  <p>Keeps a copy of your iPhone messages in your own archive. <span id="version"></span></p>
</header>
<main id="main" aria-live="polite"><p>One moment…</p></main>
<script src="/app.js"></script>
</body>
</html>
`;

export const STYLE = `
:root { color-scheme: light dark; --line: #c9ccd1; --soft: #f3f4f6; --ink: #16181d; --quiet: #5c6370; --good: #1a7f37; --bad: #b42318; --wait: #8a6100; --blue: #0b5cab; }
@media (prefers-color-scheme: dark) { :root { --line: #3b4048; --soft: #22262c; --ink: #eceef1; --quiet: #a3aab5; --good: #57c373; --bad: #ff8a80; --wait: #e3b341; --blue: #7ab7ff; } body { background: #16181d; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 46rem; padding: 1.5rem 1rem 3rem; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); }
h1 { font-size: 1.5rem; margin: 0; }
header p { margin: .25rem 0 1.25rem; color: var(--quiet); }
section { border: 1px solid var(--line); border-radius: .5rem; padding: 1rem 1.1rem; margin: 0 0 1rem; }
h2 { font-size: 1.1rem; margin: 0 0 .5rem; display: flex; gap: .6rem; align-items: baseline; flex-wrap: wrap; }
.mark { font-size: .8rem; font-weight: 600; padding: .05rem .5rem; border-radius: 1rem; border: 1px solid currentColor; white-space: nowrap; }
.done { color: var(--good); } .todo { color: var(--wait); } .problem { color: var(--bad); }
ol, ul { margin: .4rem 0 .6rem; padding-left: 1.3rem; } li { margin: .2rem 0; }
p { margin: .4rem 0; }
.quiet { color: var(--quiet); font-size: .92rem; }
textarea, input[type=password], input[type=text] { width: 100%; font: inherit; padding: .5rem; border: 1px solid var(--line); border-radius: .35rem; background: transparent; color: inherit; }
textarea { min-height: 4.5rem; font-family: ui-monospace, Consolas, monospace; font-size: .85rem; word-break: break-all; }
button { font: inherit; padding: .45rem .9rem; border-radius: .35rem; border: 1px solid var(--blue); background: var(--blue); color: #fff; cursor: pointer; margin: .5rem .5rem 0 0; }
button.plain { background: transparent; color: var(--blue); }
button:disabled { opacity: .55; cursor: default; }
button:focus-visible, textarea:focus-visible, input:focus-visible { outline: 3px solid var(--blue); outline-offset: 2px; }
.error { color: var(--bad); font-weight: 600; }
.box { background: var(--soft); border-radius: .35rem; padding: .6rem .75rem; margin: .5rem 0; }
label { display: block; margin: .5rem 0 .2rem; font-weight: 600; }
label.check { font-weight: 400; display: flex; gap: .5rem; align-items: baseline; }
code { font-family: ui-monospace, Consolas, monospace; font-size: .9em; word-break: break-all; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .2rem 1rem; margin: .4rem 0; } dt { color: var(--quiet); } dd { margin: 0; }
`;

/** Plain script for the browser, without a build step. It only ever shows what /api/state says, as text. */
export const SCRIPT = `'use strict';
(function () {
  var main = document.getElementById('main');
  // The key of this session comes once, with the first page. It stays in this tab, for this port only.
  var given = document.querySelector('meta[name=helper]');
  if (given) { sessionStorage.setItem('helper', given.content); given.remove(); history.replaceState(null, '', '/'); }
  var KEY = sessionStorage.getItem('helper') || '';
  var state = null, last = '', busy = '', said = {}, typed = {}, lost = false;
  var NEW_KEY = 'On the web page of your archive open Devices, and in the menu beside this computer choose "Make a new key". Paste the new line here. Don\\'t add the computer a second time: the numbers you left out belong to the one that is there.';

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] === true) e.setAttribute(k, '');
      else if (attrs[k] !== false && attrs[k] != null) e.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (k) { if (k) e.appendChild(typeof k === 'string' ? document.createTextNode(k) : k); });
    return e;
  }
  function when(iso) {
    if (!iso) return 'never';
    var d = new Date(iso);
    return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  function call(action, input, key) {
    busy = key || action; said[key || action] = ''; draw();
    return fetch('/api/' + action, { method: 'POST', headers: { 'content-type': 'application/json', 'x-helper': KEY }, body: JSON.stringify(input || {}) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.error || 'That did not work.'); e.own = true; throw e; } return j; }); })
      .then(function (j) {
        busy = '';
        // What was typed is forgotten as soon as the helper has taken it.
        if (action === 'connect') { typed.line = ''; typed.newLine = false; typed.ask = ''; }
        if (action === 'password') typed['pw-' + input.id] = '';
        return load(true).then(function () { return j; });
      })
      // Only the helper's own words are shown. What the browser says about a request that got no answer helps nobody.
      .catch(function (e) { busy = ''; if (e.own) said[key || action] = e.message; else lost = true; draw(); });
  }
  function load(always) {
    return fetch('/api/state', { headers: { 'x-helper': KEY } }).then(function (r) { if (!r.ok) throw new Error(); return r.text(); }).then(function (t) {
      // Drawn again only when something changed, so that nothing jumps while a person types.
      if (t === last && !always && !lost) return;
      last = t; lost = false; state = JSON.parse(t); draw();
    })
      .catch(function () { lost = true; if (state) draw(); else main.replaceChildren(el('p', { text: 'The helper did not answer. Open Archive Suite Helper again.' })); });
  }
  function mark(kind, text) { return el('span', { class: 'mark ' + kind, text: text }); }
  function error(key) { return said[key] ? el('p', { class: 'error', role: 'alert', text: said[key] }) : null; }
  function button(text, action, input, o) {
    o = o || {};
    return el('button', { type: 'button', class: o.plain ? 'plain' : null, disabled: busy !== '' || lost, text: busy === (o.key || action) ? 'One moment…' : text, onclick: function () { var done = call(action, typeof input === 'function' ? input() : input, o.key); if (o.then) done.then(function (j) { if (j) o.then(j); }); } });
  }
  function steps(list) { return el('ol', {}, list.map(function (t) { return el('li', { text: t }); })); }

  function connectStep(s) {
    var open = !s.connection || typed.newLine;
    var again = s.key === 'refused' || s.key === 'unreadable' || s.lostNotes;
    var area = el('textarea', { id: 'line', 'aria-label': 'The line from the web page of your archive', placeholder: 'AS1.…', oninput: function (e) { typed.line = e.target.value; } });
    area.value = typed.line || '';
    // Nothing is connected before the person has read where the line leads and said that it is their own archive.
    var ask = typed.ask ? el('div', { class: 'box', role: 'group', 'aria-label': 'Where your messages go' }, [
      el('p', {}, ['This line leads to the archive at ', el('code', { text: typed.ask }), '.']),
      el('p', { text: 'All messages that this computer holds, and all that come later, are sent to that address and stay there. Is it the address of your own archive? It stands in the address bar of your browser when the web page of your archive is open.' }),
      button('Yes, send my messages there', 'connect', function () { return { line: typed.line || '', address: typed.ask }; }),
      el('button', { type: 'button', class: 'plain', disabled: busy !== '', text: 'No, that is not my archive', onclick: function () { typed.ask = ''; typed.line = ''; draw(); } })
    ]) : null;
    return el('section', {}, [
      el('h2', {}, ['1. Connect this computer with your archive', s.connection ? mark('done', 'Done') : again ? mark('problem', 'Needs a new line') : mark('todo', 'To do')]),
      s.connection ? el('p', {}, ['Connected with ', el('code', { text: s.connection.address }), '.']) : null,
      again ? el('p', { class: 'problem', text: (s.lostNotes ? 'The helper\\'s notes on this computer were lost. It has to be connected again. ' : s.key === 'refused' ? 'The archive doesn\\'t take the key of this computer any more. ' : 'The key of this computer can\\'t be read from the protected store of ' + (s.system === 'mac' ? 'this Mac' : 'Windows') + ' any more. ') + NEW_KEY }) : null,
      open ? el('div', {}, [
        again ? null : steps([
          'Open the web page of your archive and sign in.',
          'Open Devices and press Add a computer. Give it a name, say that the messages are yours, and press Go on.',
          'The web page asks whether there is anybody to leave out, such as a doctor or a lawyer. Enter their numbers there now, before the next step. The helper sends everything else as soon as it is connected, and the archive deletes nothing.',
          'Copy the line it shows. It starts with AS1.',
          'Paste it here and press Connect. The helper then shows the address in the line and asks before it sends anything.'
        ]),
        ask ? null : area,
        ask || button('Connect', 'check', function () { return { line: typed.line || '' }; }, { key: 'connect', then: function (j) {
          // The same archive as before, with a new key: there is nothing new to agree to.
          if (j.same) call('connect', { line: typed.line || '', address: j.address });
          else { typed.ask = j.address; draw(); }
        } }),
        el('p', { class: 'quiet', text: 'The line holds a key for this computer only. The helper keeps it in the protected store of ' + (s.system === 'mac' ? 'this Mac (the keychain). When it is connected, macOS shows the notice "Background Items Added": that is the helper, which looks for new messages every 5 minutes.' : 'Windows, for your user account.') }),
        error('connect')
      ]) : el('button', { type: 'button', class: 'plain', text: 'Paste a new line', onclick: function () { typed.newLine = true; draw(); } })
    ]);
  }

  function macSteps(s) {
    var ok = s.access === 'yes';
    return [
      el('section', {}, [
        el('h2', {}, ['2. Let the helper read Messages', ok ? mark('done', 'Done') : s.access === 'no' ? mark('problem', 'Not allowed yet') : mark('todo', 'To do')]),
        el('p', { text: 'Apple protects your messages. A program may read them only after you allow it once, in System Settings.' }),
        el('p', { text: 'Know what you give. The right is called Full Disk Access, and it is the widest a Mac has: the file named node may then read every file of yours, not only your messages. The helper uses it for one thing, to read the folder of Messages. But any other program that runs under your user account could start the same file with a script of its own, and read your files through it. Give the right only on a Mac whose programs you trust.' }),
        steps([
          'Press Open System Settings below. It shows Privacy & Security, Full Disk Access.',
          'Press Show the file. A Finder window shows a file named node: this is the program that runs the helper. It is Node.js as its makers signed it. The helper changes nothing in it, so the right stays when the helper is updated.',
          'Drag that file into the list in System Settings. Or click the Add button (+) and choose it.',
          'If your Mac asks what the program may read (macOS 27.3 and newer): Apple advises to choose single folders where that is enough. You can click Choose Folder and choose the folder Messages inside Library in your home folder. The helper was not tried out that way. If this step doesn\\'t turn to Done, click Bypass System Protections, then Turn On Full Disk Access, type your password and click Modify Settings.',
          'Come back here and press Check again. On some systems the file doesn\\'t show in the list although it was taken. Press Check again all the same.'
        ]),
        el('div', { class: 'box' }, [el('span', { class: 'quiet', text: 'The file: ' }), el('code', { text: s.program })]),
        button('Open System Settings', 'show', { what: 'settings' }, { key: 'settings', plain: true }),
        button('Show the file', 'show', { what: 'file' }, { key: 'file', plain: true }),
        button('Check again', 'look', {}, { key: 'check' }),
        el('p', { class: 'quiet', text: 'The helper only reads. It never changes, sends or deletes a message. The permission stays when the helper is updated.' })
      ]),
      el('section', {}, [
        el('h2', {}, ['3. Bring all your texts to this Mac']),
        el('p', { text: 'iMessages arrive on a Mac by themselves. Green texts (SMS, MMS, RCS) arrive only after you switch this on, once, on the iPhone:' }),
        steps([
          'On this Mac open Messages and sign in with the same Apple Account as on your iPhone.',
          'On the iPhone open Settings, tap Apps, then Messages, then Text Message Forwarding.',
          'Switch on this Mac. If a code appears on the Mac, type it on the iPhone. A code comes only if one of the two doesn\\'t use two-factor authentication.'
        ]),
        el('p', { class: 'quiet', text: 'If your iPhone and this Mac both use Messages in iCloud, this step isn\\'t needed. The helper can\\'t see this setting, so it can\\'t tick it off for you.' })
      ])
    ];
  }

  function windowsSteps(s) {
    var mine = s.backups.filter(function (b) { return b.chosen; });
    var have = s.backups.length > 0;
    var out = [];
    out.push(el('section', {}, [
      el('h2', {}, ['2. Back up the iPhone to this computer', !have ? mark('todo', 'To do') : mine.length ? mark('done', 'Backup found') : mark('problem', 'No iPhone chosen')]),
      el('p', { text: 'Apple lets no program read the messages on an iPhone. The helper reads them from the backup that Apple\\'s own program makes on this computer.' }),
      steps([
        'Open the Apple Devices app. If this computer doesn\\'t have it, open iTunes.',
        'Connect the iPhone with its cable. If the iPhone asks, tap Trust and type its passcode.',
        'Select the iPhone. Click General (in iTunes: Summary).',
        'Choose "Back up all of the data on your iPhone to this computer" and click Back Up Now.',
        'For every later backup do the same again: cable, Back Up Now. The iPhone asks for its passcode at each backup. Until you type it, there is no backup.'
      ]),
      el('p', { class: 'quiet', text: 'The cable is the sure way. Apple\\'s program can also back up over Wi-Fi (tick "Show this iPhone when on Wi-Fi", in iTunes "Sync with this iPhone over Wi-Fi"), but not by itself: the iPhone asks for its passcode there too, and with some versions of iOS the Wi-Fi way doesn\\'t work. Messages are kept as often as there is a new backup. If none comes for two days, the helper reminds you.' }),
      el('p', { class: 'quiet', text: 'If the iPhone uses Messages in iCloud: Apple says that a backup on a computer leaves out what is already stored in iCloud. The backup may then hold only part of your messages. The way with a Mac is the sure one.' }),
      have && !mine.length ? el('p', { class: 'problem', text: 'No iPhone is ticked below, so no message is kept.' }) : null,
      have ? el('div', {}, s.backups.map(function (b) {
        return el('div', { class: 'box' }, [
          el('label', { class: 'check' }, [
            el('input', { type: 'checkbox', checked: b.chosen, disabled: busy !== '', onchange: function (e) {
              var ids = s.backups.filter(function (x) { return x.id === b.id ? e.target.checked : x.chosen; }).map(function (x) { return x.id; });
              call('choose', { ids: ids }, 'choose');
            } }),
            el('span', {}, [el('strong', { text: b.name }), ' · last backup ' + when(b.date) + (b.encrypted ? ' · encrypted' : '') + (b.finished ? '' : ' · Apple\\'s program is still writing it') + (b.tooOld ? ' · made by a system too old for the helper' : '')])
          ])
        ]);
      })) : el('p', { class: 'box', text: 'No backup was found yet. This page looks again by itself.' }),
      error('choose'),
      el('details', { open: typed.folderOpen === true, ontoggle: function (e) { typed.folderOpen = e.target.open; } }, [
        el('summary', { text: 'My backups are in another folder' }),
        el('p', { class: 'quiet', text: s.ownFolder ? 'The helper looks in: ' + s.folders.join(', ') : 'The helper looks in the two folders Apple uses. Give another one only if you moved your backups.' }),
        (function () { var i = el('input', { type: 'text', 'aria-label': 'Folder with the backups', placeholder: 'D:\\\\Backups\\\\MobileSync\\\\Backup', oninput: function (e) { typed.folder = e.target.value; } }); i.value = typed.folder || ''; return i; })(),
        button('Use this folder', 'folder', function () { return { folder: typed.folder || '' }; }, { key: 'folder', plain: true }),
        s.ownFolder ? button('Use Apple\\'s folders again', 'folder', { folder: '' }, { key: 'folder', plain: true }) : null,
        error('folder')
      ])
    ]));
    var locked = mine.filter(function (b) { return b.encrypted; });
    if (locked.length) out.push(el('section', {}, [
      el('h2', {}, ['3. The backup password', locked.every(function (b) { return b.password === 'kept'; }) ? mark('done', 'Done') : mark('todo', 'To do')]),
      el('p', { text: 'You switched on "Encrypt local backup". The helper needs that password once. It is the password you set in Apple Devices or iTunes, not the passcode of the iPhone.' }),
      el('div', {}, locked.map(function (b) {
        var input = el('input', { type: 'password', id: 'pw-' + b.id, autocomplete: 'off', oninput: function (e) { typed['pw-' + b.id] = e.target.value; } });
        input.value = typed['pw-' + b.id] || '';
        return el('div', {}, [
          el('label', { for: 'pw-' + b.id, text: 'Backup password for ' + b.name + (b.password === 'kept' ? ' (kept; type it again only if you changed it)' : '') }),
          input,
          button(b.password === 'kept' ? 'Change' : 'Keep', 'password', function () { return { id: b.id, password: typed['pw-' + b.id] || '' }; }, { key: 'pw-' + b.id, plain: b.password === 'kept' }),
          error('pw-' + b.id)
        ]);
      })),
      el('p', { class: 'quiet', text: 'Checking the password takes some seconds. The helper keeps it only in the protected store of Windows for your user account, and uses it only to read backups on this computer.' })
    ]));
    return out;
  }

  function nowBox(s) {
    var st = s.status;
    var problems = st ? st.problems : [];
    var toDo = st && st.toDo ? st.toDo : [];
    var mac = s.system === 'mac';
    // Connected, but nothing starts the helper: then it looks only when somebody presses the button.
    var noJob = !!s.connection && !s.background;
    var needs = toDo.length > 0 || noJob || s.key === 'refused' || s.key === 'unreadable' || s.lostNotes;
    // A look that could not read Apple's messages says nothing about them: the page then doesn't say that all is well.
    var later = st && (st.ended === 'offline' || st.ended === 'trouble' || st.ended === 'failed' || st.notRead);
    var text = s.lostNotes ? 'Nothing is sent now: this computer has to be connected again. See step 1.' : s.key === 'none' ? 'Not connected yet.' : !s.connection ? 'Nothing is sent now: this computer needs a new line. See step 1.' : s.running ? 'The helper is looking now.' : !st ? 'The helper hasn\\'t looked yet.' :
      st.ended === 'offline' ? 'The archive could not be reached at the last look. Everything waits and is sent later.' :
      st.ended === 'trouble' ? 'The archive answered with a fault at the last look. Everything waits and is sent later.' :
      st.ended === 'failed' ? 'Something went wrong inside the helper at the last look. It tries again by itself.' :
      st.ended === 'paused' ? 'Paused on the web page of your archive.' :
      st.waiting > 0 ? st.waiting + (st.waiting === 1 ? ' message still waits' : ' messages still wait') + ' to be sent. The helper goes on by itself.' :
      needs ? 'The helper ran, but something needs you.' :
      st.notRead ? 'The helper could not read Apple\\'s messages at the last look. It tries again by itself.' :
      problems.length ? 'The helper ran. Read what it noted below; there is nothing for you to do.' : 'Everything is in the archive.';
    return el('section', {}, [
      el('h2', {}, ['Now', s.key === 'none' && !s.lostNotes ? mark('todo', 'Not set up') : needs ? mark('problem', 'Needs you') : !st ? mark('todo', 'No look yet') : later ? mark('todo', 'Waiting') : mark('done', 'Works')]),
      el('p', { text: text }),
      el('dl', {}, [
        el('dt', { text: 'Last look' }), el('dd', { text: st ? when(st.at) : 'never' }),
        el('dt', { text: 'Newest message kept' }), el('dd', { text: st && st.lastItemAt ? 'sent ' + when(st.lastItemAt) : 'none yet' }),
        el('dt', { text: 'Messages kept in all' }), el('dd', { text: String(s.kept) }),
        el('dt', { text: 'Runs in the background' }), el('dd', { text: s.background ? (mac ? 'yes, every 5 minutes while you are signed in to this Mac' : 'yes, every 30 minutes while you are signed in to Windows') : s.connection ? 'no' : 'not yet: it starts when this computer is connected' })
      ]),
      noJob ? el('p', { class: 'problem', text: (mac ? 'This Mac doesn\\'t start the helper by itself: its background job is missing or switched off.' : 'Windows doesn\\'t start the helper by itself: its scheduled task is missing.') + ' Until it is back, messages are kept only when you press Look now.' }) : null,
      noJob ? button('Start it again', 'job', {}, { key: 'job' }) : null,
      error('job'),
      problems.length ? el('ul', {}, problems.map(function (p) { return el('li', { class: toDo.indexOf(p) >= 0 ? 'problem' : 'quiet', text: p }); })) : null,
      s.connection ? button(s.running ? 'Looking…' : 'Look now', 'look', {}, { key: 'look' }) : null,
      error('look')
    ]);
  }

  function removeBox(s) {
    return el('section', {}, [
      el('h2', {}, ['Stop or remove']),
      el('p', { text: 'What is in your archive stays there. The helper never changes or deletes a message, on the iPhone or on this computer.' }),
      el('p', { class: 'quiet', text: s.system === 'mac' ? 'To remove the helper, open the folder Applications in your home folder, then Archive Suite Helper, and double-click "Remove Archive Suite Helper". Then open System Settings, Privacy & Security, Full Disk Access, and take "node" out of the list, if your system shows it there.' : 'To remove the helper, open Windows Settings, Apps, Installed apps, find Archive Suite Helper and choose Uninstall. Its task, its notes and the kept password go with it.' }),
      s.connection || s.key !== 'none' ? el('button', { type: 'button', class: 'plain', disabled: busy !== '' || lost, text: 'Disconnect this computer', onclick: function () { if (window.confirm('Disconnect this computer from the archive? Nothing is sent any more until you paste a new line.')) call('disconnect', {}, 'disconnect'); } }) : null,
      error('disconnect')
    ]);
  }

  function draw() {
    if (!state) return;
    var active = document.activeElement && document.activeElement.id;
    document.getElementById('version').textContent = 'Version ' + state.version + '.';
    var gone = lost ? el('section', { role: 'alert' }, [el('p', { class: 'error', text: 'This page has lost the helper. The helper\\'s page closes itself when it was not looked at for 20 minutes. Open Archive Suite Helper again.' })]) : null;
    var parts = [gone, connectStep(state)].concat(state.system === 'mac' ? macSteps(state) : windowsSteps(state)).concat([nowBox(state), removeBox(state)]).filter(Boolean);
    main.replaceChildren.apply(main, parts);
    if (active) { var again = document.getElementById(active); if (again) again.focus(); }
  }

  load();
  setInterval(function () { if (!busy && !document.hidden) load(); }, 5000);
  window.addEventListener('pagehide', function () { navigator.sendBeacon && fetch('/api/bye', { method: 'POST', headers: { 'content-type': 'application/json', 'x-helper': KEY }, body: '{}', keepalive: true }); });
})();
`;
