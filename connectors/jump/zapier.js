// For a step "Code by Zapier" with JavaScript. It sends one note or meeting to the archive and signs it.
// Copy all of it. Under "Input Data" of the step, give these names, each with its value from the step before:
//   address  the webhook address that the archive shows
//   key      the key for the signature that the archive shows
//   kind     what it is, typed in by hand: meeting, note or task
//   id       its number in Jump or Zocks
//   time     when the meeting took place, or when the note was made (may stay empty)
//   from     whose meeting or note it is
//   to       who took part (may stay empty)
//   title    the title
//   text     the summary, the note or the task. For more than one field put them one below the other.
const crypto = require('crypto');

// A blank that came along when it was pasted would make the signature or the address wrong.
const address = String(inputData.address || '').trim();
const key = String(inputData.key || '').trim();
for (const name of ['address', 'key', 'kind', 'id']) {
  if (!String(inputData[name] || '').trim()) throw new Error(`"${name}" is empty. Fill it in under Input Data.`);
}
const body = JSON.stringify({
  id: `${inputData.kind} ${inputData.id}`,
  // Nothing is made up here: with the time of this moment, a step that runs again would send another note.
  sentAt: inputData.time || '',
  from: inputData.from || '',
  to: inputData.to || '',
  title: inputData.title || inputData.kind,
  text: inputData.text || inputData.title || '',
});
const time = String(Math.floor(Date.now() / 1000));
const signature = `sha256=${crypto.createHmac('sha256', key).update(`${time}.${body}`).digest('hex')}`;
const answer = await fetch(address, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-archive-time': time, 'x-archive-signature': signature },
  body,
});
// Zapier shows a failed step and can run it again. So nothing gets lost in silence.
if (!answer.ok) throw new Error(`The archive answered with ${answer.status}. Check the address and the key.`);
return { stored: true };
