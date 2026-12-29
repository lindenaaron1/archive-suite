/**
 * Files that somebody made to keep the archive busy: 2 MB each, in the shapes that make a reader look at the same signs
 * again and again. Each has to be through within a few seconds of the processor's time, whatever comes out of it. What
 * else the computer does at the same time doesn't count.
 */
import { expect, it } from 'vitest';
import { Problem } from '../../core/contract.js';
import type { InFile, Mapping, Reader } from '../../core/readers/_reader.js';
import csv from '../../core/readers/csv.js';
import json from '../../core/readers/json.js';
import mail from '../../core/readers/mail.js';
import recordings from '../../core/readers/recordings.js';
import { fixture, madeUpFile, readerCtx } from '../../core/testkit.js';
import bloomberg from '../bloomberg/reader.js';
import { readers } from '../generated.js';
import calabrio from '../calabrio/reader.js';
import cisco from '../cisco-cucm/reader.js';
import cloud9 from '../cloud9/reader.js';
import googleChat from '../google-chat/reader.js';
import ice from '../ice-chat/reader.js';
import lseg from '../lseg-messenger/reader.js';
import meta from '../meta-export/reader.js';
import skype from '../skype-export/reader.js';
import slack from '../slack/reader.js';
import sms from '../sms-backup/reader.js';
import telegram from '../telegram-export/reader.js';
import tiktok from '../tiktok-export/reader.js';
import verba from '../verint-verba/reader.js';
import wecom from '../wecom/reader.js';
import whatsapp from '../whatsapp-export/reader.js';
import x from '../x/reader.js';

const SIZE = 2 * 1024 * 1024;
/** How long one step may take on an ordinary computer. */
const SECONDS = 5;
/** What `fixedWork` takes on an ordinary computer that has nothing else to do. */
const FIXED_WORK_MS = 400;

/** Always the same work, a little like a reader's: it only tells how fast this computer is right now. */
function fixedWork(): number {
  const from = performance.now();
  let n = 0;
  for (let i = 0; i < 400_000; i++) n += `From: Pat ${i} <pat${i}@example.com>`.replace(/<([^>]+)>/, '$1').split(' ').length;
  if (n < 400_000) throw new Error('never');
  return performance.now() - from;
}

/** The limit on this computer, now: on a slow or busy one all steps take longer, a good reader's too. At most four times. */
const limit = (): number => SECONDS * Math.min(4, Math.max(1, fixedWork() / FIXED_WORK_MS));

const times = (s: string, size = SIZE): string => s.repeat(Math.ceil(size / s.length));
const at = (folder: string, name: string) => fixture(`connectors/${folder}`, name).toString('utf8');

const TABLE = 'id,start,from,to,caller,called,duration,file,date,text\n1,2026-03-02 10:00:00,pat@example.com,"Kim Muster <kim@example.net>",5555550100,5555550101,3:05,a.wav,2026-03-02,Hello\n';
const RECORD = '{"id":"1","sentAt":"2026-03-02T10:00:00Z","from":"pat@example.com","to":["Kim Muster <kim@example.net>"],"text":"Hello","files":[{"name":"a.txt","type":"text/plain","data":"aGVsbG8="}]}\n';
const MAIL = 'From: Pat Example <pat@example.com>\r\nTo: "Muster, Kim" <kim@example.net>, lee@example.org\r\nSubject: =?utf-8?q?Hello?=\r\nDate: Mon, 2 Mar 2026 10:00:00 -0500\r\nMessage-ID: <1@example.com>\r\nReferences: <0@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset="utf-8"\r\n\r\nHello\r\n';
const CALLS: Mapping = { columns: { id: 'id', start: 'start', caller: 'caller', called: 'called', length: 'duration', file: 'file' } };
const TEXTS: Mapping = { columns: { id: 'id', sentAt: 'date', from: 'from', to: 'to', text: 'text' } };
const CONTACTS = 'scheduled-Service calls-20260302-0615/contacts.csv';

const lines = (n: number, line: (i: number) => string): string => Array.from({ length: n }, (_x, i) => line(i)).join('');
const chats = (i: number): string => `13/02/2026, 10:${String(i % 60).padStart(2, '0')} - Kim: Hello ${i}\n`;
const chatsApple = (i: number): string => `[13.02.26, 10:05:${String(i % 60).padStart(2, '0')}] Kim: Hello ${i}\n`;

const CLOUD9 = (JSON.parse(at('cloud9', 'cloud9.json')) as { callRecords: ReadonlyArray<Record<string, unknown>> }).callRecords.map((c) => `${JSON.stringify(c)}\n`);
const WECOM = (i: number, more: object = { msgtype: 'text', text: { content: 'Hello' } }) => `${JSON.stringify({ msgid: `${i}`, action: 'send', from: 'pat', tolist: ['kim'], msgtime: 1772442060000 + i, ...more })}\n`;
const DAY = 'export/garden/2026-03-01.json';
const slacks = (i: number, more: object = {}) => `${JSON.stringify({ type: 'message', user: 'U1', ts: `17723592${String(i % 100).padStart(2, '0')}.${String(i).padStart(6, '0')}`, text: `Hello ${i}`, ...more })},`;
const FACEBOOK = 'your_facebook_activity/messages/inbox/kim_1/message_1.json';
const facebook = (messages: string) => `{"participants":[{"name":"Kim Example"},{"name":"Pat Example"}],"messages":[${messages}{}],"thread_path":"inbox/kim_1"}`;
const writes = (i: number, more = '') => `{"sender_name":"Kim Example","timestamp_ms":${1772449300000 + i},"content":"Hello ${i}"${more}},`;
const TWEETS = (tweets: string) => `window.YTD.tweets.part0 = [${tweets}{}]`;
const tweet = (i: number, more = '') => `{"tweet":{"id_str":"${50300000000 + i}","full_text":"Hello ${i}","created_at":"Fri Feb 27 09:00:00 +0000 2026"${more}}},`;
const DIRECT = (messages: string) => `window.YTD.direct_messages.part0 = [{"dmConversation":{"conversationId":"20-31","messages":[${messages}{}]}}]`;
const TIKTOK = (inside: string) => `{"Profile And Settings":{"Profile Info":{"ProfileMap":{"userName":"pat"}}},"Direct Message":{"Direct Messages":{"ChatHistory":{${inside}"Chat History with lee:":[]}}},"Your Activity":{}}`;
const VAULT = 'case-1-pat@example.com-PrDhfQ.mbox';
const LETTER = `From 123 Mon Mar  2 10:00:00 +0000 2026\r\n${MAIL}\r\n`;

/** Each reader, with good files of its own: name, content, and the columns if a person chooses them. */
const READERS: ReadonlyArray<readonly [Reader, ReadonlyArray<readonly [string, string]>, Mapping?]> = [
  [bloomberg, ['f123.ib19.260302.xml', 'f123.msg.260302.xml', 'f123.dscl.260302.xml', 'older.ib.260302.xml'].map((n) => [n, at('bloomberg', n)] as const)],
  [ice, [['ice.20260301.xml', at('ice-chat', 'ice.xml')]]],
  [lseg, [['feed.jsonl', at('lseg-messenger', 'feed.jsonl')]]],
  [calabrio, [[CONTACTS, at('calabrio', 'contacts.csv')], [CONTACTS.replace('contacts.csv', '2000101.json'), at('calabrio', 'transcript.json')], [CONTACTS.replace('contacts.csv', '2000101.xml'), '<transcript><turn speaker="Sam">Is the shop open?</turn></transcript>']]],
  [verba, [['day/c1.xml', at('verint-verba', 'call.xml')], ['day/c2.xml', at('verint-verba', 'sms.xml')], ['day/c3.xml', at('verint-verba', 'conference.xml')], ['day/c4.im', at('verint-verba', 'chat.im')]]],
  [cisco, [['cdr_StandAloneCluster_01_202603021412_1', at('cisco-cucm', 'cdr_StandAloneCluster_01_202603021412_1')]]],
  [recordings, [['calls.csv', TABLE], ['calls.json', RECORD.replace('"from"', '"caller"').replace('"to"', '"called"')], ['calls.xml', '<calls><call><start>2026-03-02 10:00:00</start><caller>5555550100</caller><called>5555550101</called><duration>60</duration><file>a.wav</file></call></calls>']], CALLS],
  [csv, [['texts.csv', TABLE]], TEXTS],
  [json, [['texts.jsonl', RECORD], ['texts.json', `[${RECORD.trim()},${RECORD.trim()}]`]]],
  [sms, [['sms-20260302.xml', at('sms-backup', 'sms.xml')], ['calls-20260302.xml', at('sms-backup', 'calls.xml')]]],
  [whatsapp, [['WhatsApp Chat with Kim.txt', lines(3, chats)], ['_chat.txt', lines(3, chatsApple)]]],
  [telegram, [['result.json', at('telegram-export', 'result.json')]]],
  [skype, [['messages.json', at('skype-export', 'messages.json')]]],
  [meta, [[FACEBOOK, facebook(writes(1, ',"photos":[{"uri":"your_facebook_activity/messages/inbox/kim_1/photos/1.jpg"}]'))], ['your_facebook_activity/posts/your_posts_1.json', JSON.stringify([{ timestamp: 1772000000, attachments: [{ data: [{ media: { uri: 'your_facebook_activity/posts/media/2.jpg' } }] }], data: [{ post: 'Spring' }] }])], ['Kim_4.json', at('meta-export', 'chat.json')]]],
  [x, [['data/tweets.js', TWEETS(tweet(1))], ['data/direct-messages.js', DIRECT('{"messageCreate":{"id":"902","senderId":"20","recipientId":"31","text":"The list","createdAt":"2026-02-28T12:01:00.000Z","mediaUrls":[]}},')], ['data/account.js', 'window.YTD.account.part0 = [{"account":{"username":"gardenshop","accountId":"20"}}]']]],
  [tiktok, [['user_data_tiktok.json', at('tiktok-export', 'user_data_tiktok.json')]]],
  [slack, [[DAY, `[${slacks(1)}${slacks(2, { files: [{ id: 'F1', name: 'plan.txt' }] })}{}]`], ['export/users.json', '[{"id":"U1","name":"pat","profile":{"real_name":"Pat Example","email":"pat@example.com"}}]']]],
  [googleChat, [[VAULT, LETTER], ['case-1-metadata.csv', 'Rfc822MessageId,Account,Labels\n<1@example.com>,pat@example.com,"^INBOX"\n']]],
  [cloud9, [['calls.jsonl', CLOUD9.join('')], ['recordings.jsonl', CLOUD9[0]], ['missing.jsonl', '{"file":"a.opus","reason":"Cloud9 no longer has it."}\n'], [`transcripts/${'a1'.repeat(16)}`, at('cloud9', 'cloud9.json')]]],
  [wecom, [['messages.jsonl', (JSON.parse(at('wecom', 'messages.json')) as object[]).map((m) => `${JSON.stringify(m)}\n`).join('')], ['names.json', '{"pat":"Pat Example"}'], ['missing.jsonl', '{"file":"media/a","reason":"WeCom no longer has it."}\n']]],
  [mail, [['one.eml', MAIL], ['all.mbox', `From pat@example.com Mon Mar  2 10:00:00 2026\r\n${MAIL}\r\n`]]],
];

it('no reader is missing here', () => {
  expect(READERS.map(([reader]) => reader.id).sort()).toEqual(readers.map((r) => r.id).sort());
});

/** What the shapes are made of. */
const BITS = ['<?', '<!--', '<!DOCTYPE ', '<![CDATA[', '</', '<a ', '<a>', '<a/>', '<a b="', '&', '&amp;', ' ', '\n', '\r\n ', '\t', '"', '""', "'", ',', ';', '{', '[', '{"a":', '\\', '\\"', '1', '-', '.', '@', 'a@', '<', '>', '(', ':', '=?', '=?utf-8?q?a?= ', 'a', 'a ', 'From ', '\nFrom ', '\n>', 'é', '\u0000', '|', '#'];

const ROOM = (inside: string) => `<?xml version="1.0"?><FileDump><Version>IB19</Version><Conversation><RoomID>R</RoomID><StartTimeUTC>1772373600</StartTimeUTC>${inside}</Conversation></FileDump>`;
const enters = (i: number) => `<ParticipantEntered><User><LoginName>P${i}</LoginName></User><DateTimeUTC>1772373600</DateTimeUTC></ParticipantEntered>`;
const speaks = (i: number) => `<Message><User><LoginName>P${i}</LoginName></User><DateTimeUTC>${1772373600 + i}</DateTimeUTC><Content>Hello ${i}</Content></Message>`;
const ICE = (inside: string) => `<?xml version="1.0"?><chats><chat id="1">${inside}</chat></chats>`;
const says = (i: number, more = '') => `<message><time>2026-03-02T10:00:00Z</time><from>p${i}@example.com</from><text>Hello ${i}</text>${more}</message>`;

const SMS = (inside: string) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><smses count="1">${inside}</smses>`;
const MMS = (parts: string, people: string) => `<mms date="1770995100000" msg_box="1" address="555-0101" m_type="132" m_id="a"><parts>${parts}</parts><addrs>${people}</addrs></mms>`;
const TELEGRAM = (messages: string) => `{"name":"Kim","type":"personal_chat","id":5,"messages":[${messages}{}]}`;
const SKYPE = (messages: string) => `{"userId":"8:pat","exportDate":"a","conversations":[{"id":"8:kim","MessageList":[${messages}{}]}]}`;

/** Objects in each other, as many as go into the file. */
const DEEP = `${'{"a":'.repeat(150_000)}1${'}'.repeat(150_000)}`;

/** Files that are right in their form and have very much of one thing. */
const MUCH: ReadonlyArray<readonly [reader: Reader, what: string, name: string, data: (size: number) => string, mapping?: Mapping]> = [
  [bloomberg, 'many people and many messages in one room', 'f123.ib19.260302.xml', () => ROOM(lines(8000, enters) + lines(8000, speaks))],
  [bloomberg, 'many rooms', 'f123.ib19.260302.xml', () => `<FileDump><Version>IB19</Version>${lines(8000, (i) => `<Conversation><RoomID>R${i}</RoomID><StartTimeUTC>1772373600</StartTimeUTC>${speaks(i)}</Conversation>`)}</FileDump>`],
  [bloomberg, 'many files in one room', 'f123.ib19.260302.xml', () => ROOM(lines(9000, (i) => `<Attachment><User><LoginName>P1</LoginName></User><DateTimeUTC>1772373600</DateTimeUTC><FileName>a.pdf</FileName><FileID>${i}</FileID></Attachment>`))],
  [bloomberg, 'different words between many different parts', 'f123.ib19.260302.xml', () => ROOM(speaks(1).replace('</Message>', `${lines(40_000, (i) => `word ${i} <p${i}>part ${i}</p${i}> `)}</Message>`))],
  [ice, 'one message with many parts', 'ice.xml', () => ICE(says(1, lines(100_000, () => '<part>abcdef</part>')) + says(2))],
  [ice, 'one message with many different parts', 'ice.xml', () => ICE(says(1, lines(90_000, (i) => `<p${i}>a</p${i}>`)) + says(2))],
  [ice, 'very much around the messages', 'ice.xml', () => ICE(lines(20_000, (i) => `<name${i}>abc</name${i}>`) + lines(10_000, (i) => says(i)))],
  [ice, 'many people before many messages', 'ice.xml', () => ICE(lines(20_000, (i) => `<person><name>${i}</name></person>`) + lines(10_000, (i) => says(i)))],
  [ice, 'an element with many attributes', 'ice.xml', () => ICE(`<message ${lines(100_000, (i) => `a${i}="b" `)}><time>2026-03-02T10:00:00Z</time><from>a</from><text>b</text></message>`)],
  [ice, 'words between many parts', 'ice.xml', () => ICE(says(1, lines(150_000, () => 'ab<b>c</b> ')) + says(2))],
  [verba, 'a chat with many people and messages', 'day/c4.im', () => `<im><cdr_id>1</cdr_id><participants>${lines(8000, (i) => `<participant><id>${i}</id><name>P${i}</name></participant>`)}</participants><messages>${lines(12_000, (i) => `<message><id>${i}</id><from>${i}</from><timestamp>2026-03-02 10:00:00</timestamp><text>Hello</text></message>`)}</messages></im>`],
  [verba, 'details with many fields', 'day/c1.xml', () => `<verbacdr>${lines(100_000, (i) => `<f${i}>a</f${i}>`)}</verbacdr>`],
  [calabrio, 'many contacts', CONTACTS, () => { const [head, line] = at('calabrio', 'contacts.csv').split('\n'); return `${head}\n${lines(9000, (i) => `${line.replace('2000101', String(3_000_000 + i))}\n`)}`; }],
  [calabrio, 'a transcript with many turns', CONTACTS.replace('contacts.csv', '2000101.json'), () => `{"phrases":[${lines(40_000, (i) => `{"speaker":"P${i}","text":"Hello ${i}"},`)}{}]}`],
  // A quarter of the size: a reader that looks at them again and again needs a minute or more for it, not hours.
  ...['<?', '<!--'].flatMap((bit): Array<readonly [Reader, string, string, () => string, Mapping?]> => [
    [calabrio, `a transcript behind many ${bit}`, CONTACTS.replace('contacts.csv', '2000101.xml'), () => `${times(bit, SIZE / 4)}<transcript><turn speaker="Sam">Is the shop open?</turn></transcript>`],
    [recordings, `calls behind many ${bit}`, 'calls.xml', () => `${times(bit, SIZE / 4)}<calls><call><start>2026-03-02 10:00:00</start><caller>1</caller><called>2</called><file>a.wav</file></call></calls>`, CALLS],
  ]),
  [cisco, 'many calls', 'cdr_StandAloneCluster_01_202603021412_1', () => { const [head, types, line] = at('cisco-cucm', 'cdr_StandAloneCluster_01_202603021412_1').split('\n'); return `${head}\n${types}\n${lines(8000, () => `${line}\n`)}`; }],
  [cisco, 'many fields', 'cdr_StandAloneCluster_01_202603021412_1', () => { const [head, types, line] = at('cisco-cucm', 'cdr_StandAloneCluster_01_202603021412_1').split('\n'); return `${head}${lines(1900, (i) => `,"f${i}"`)}\n${types}\n${lines(800, () => `${line}${','.repeat(1900)}\n`)}`; }],
  [lseg, 'many messages', 'feed.jsonl', () => times(at('lseg-messenger', 'feed.jsonl'))],
  [lseg, 'one message with many files', 'feed.jsonl', () => at('lseg-messenger', 'feed.jsonl').split('\n')[0].replace('"attachments":[]', `"attachments":[${lines(100_000, () => '{"name":"a.pdf"},')}{}]`)],
  ...([[csv, TEXTS, 'texts.csv'], [recordings, CALLS, 'calls.csv']] as const).flatMap(([reader, mapping, name]): Array<readonly [Reader, string, string, () => string, Mapping]> => [
    [reader, 'many lines', name, () => TABLE + times(TABLE.split('\n')[1] + '\n'), mapping],
    [reader, 'many short lines', name, () => TABLE + times('a,b\n'), mapping],
    [reader, 'many columns', name, () => `${TABLE.split('\n')[0]},${lines(200_000, (i) => `c${i},`)}\n1,2\n`, mapping],
    [reader, 'the most columns and many lines', name, () => `${TABLE.split('\n')[0]},${lines(1980, (i) => `c${i},`)}\n${times(`${TABLE.split('\n')[1]}${','.repeat(1980)}\n`)}`, mapping],
    [reader, 'columns of the same name', name, () => `${TABLE.split('\n')[0]},${'text,'.repeat(1980)}\n${times(`${TABLE.split('\n')[1]}${',a'.repeat(1980)}\n`)}`, mapping],
  ]),
  [recordings, 'one call with many details', 'calls.xml', () => `<calls><call><start>2026-03-02 10:00:00</start><caller>1</caller><called>2</called><file>a.wav</file>${lines(90_000, (i) => `<d${i}>a</d${i}>`)}</call></calls>`, CALLS],
  [recordings, 'many calls', 'calls.xml', () => `<calls>${lines(14_000, (i) => `<call><start>2026-03-02 10:00:00</start><caller>${i}</caller><called>2</called><duration>60</duration><file>a${i}.wav</file></call>`)}</calls>`, CALLS],
  [recordings, 'one call with many details in JSON', 'calls.json', () => `[{"start":"2026-03-02 10:00:00","caller":"1","called":"2","file":"a.wav",${lines(100_000, (i) => `"d${i}":"a",`)}"z":1}]`, CALLS],
  [json, 'many records', 'texts.jsonl', () => times(RECORD)],
  [json, 'a record with many fields', 'texts.json', () => `[{"sentAt":"2026-03-02T10:00:00Z","from":"a","text":"b",${lines(100_000, (i) => `"d${i}":"a",`)}"z":1}]`],
  [json, 'many records with many fields', 'texts.json', () => `[${lines(200, (n) => `{"sentAt":"2026-03-02T10:00:00Z","from":"a","text":"b",${lines(800, (i) => `"d${n}x${i}":"a",`)}"z":1},`)}{}]`],
  [json, 'a record as deep as it goes', 'texts.json', () => `[${'{"a":'.repeat(150_000)}1${'}'.repeat(150_000)}]`],
  [json, 'lists as deep as they go', 'texts.json', () => '['.repeat(SIZE / 2) + ']'.repeat(SIZE / 2)],
  [json, 'a message to very many people', 'texts.json', () => `[{"sentAt":"2026-03-02T10:00:00Z","from":"a","text":"b","to":[${lines(80_000, (i) => `"p${i}@example.com",`)}"z"]}]`],
  [sms, 'many messages', 'sms.xml', () => SMS(lines(14_000, (i) => `<sms address="555-0101" date="${1770995100000 + i}" type="1" body="Hello ${i}" />`))],
  [sms, 'the same message very often', 'sms.xml', () => SMS('<sms address="555-0101" date="1770995100000" type="1" body="Hello" />'.repeat(30_000))],
  [sms, 'one message with many parts', 'sms.xml', () => SMS(MMS(lines(40_000, (i) => `<part seq="${i}" ct="text/plain" text="a" />`), ''))],
  [sms, 'one message to many people', 'sms.xml', () => SMS(MMS('', lines(40_000, (i) => `<addr address="${i}" type="151" />`)))],
  [sms, 'one number made of many', 'sms.xml', () => SMS(`<sms address="${lines(200_000, (i) => `${i}~`)}" date="1770995100000" type="1" body="Hello" />`)],
  [sms, 'half letters without an end', 'sms.xml', () => SMS(`<sms address="1" date="1770995100000" type="1" body="${'&#55357;'.repeat(250_000)}" />`)],
  [whatsapp, 'many messages', 'WhatsApp Chat with Kim.txt', () => lines(50_000, chats)],
  [whatsapp, 'the same message very often', 'WhatsApp Chat with Kim.txt', () => chats(1).repeat(50_000)],
  [whatsapp, 'one message of very many lines', 'WhatsApp Chat with Kim.txt', () => chats(1) + times('a\n')],
  [whatsapp, 'dates that never tell the day from the month', 'WhatsApp Chat with Kim.txt', () => times('02/02/2026, 10:00 - Kim: Hello\n')],
  [whatsapp, 'one very long line', 'WhatsApp Chat with Kim.txt', () => chats(1) + times('13/02/2026, 10:00 - ')],
  [telegram, 'many messages', 'result.json', () => TELEGRAM(lines(18_000, (i) => `{"id":${i},"type":"message","date_unixtime":"1770995100","from":"Kim","from_id":"user5","text":"a"},`))],
  [telegram, 'a message of many pieces', 'result.json', () => TELEGRAM(`{"id":1,"type":"message","text":[${lines(60_000, () => '{"type":"bold","text":"a"},')}"b"]},`)],
  [telegram, 'a message as deep as it goes', 'result.json', () => TELEGRAM(`{"id":1,"type":"message","text":${'{"text":'.repeat(150_000)}1${'}'.repeat(150_000)}},`)],
  [telegram, 'many chats', 'result.json', () => `{"about":"a","chats":{"list":[${lines(25_000, (i) => `{"name":"P","type":"personal_chat","id":${i},"messages":[{"id":1,"text":"a"}]},`)}{}]}}`],
  [telegram, 'much that is no message', 'result.json', () => `{"about":"a","chats":{${lines(100_000, (i) => `"d${i}":{"a":1},`)}"list":[]}}`],
  [skype, 'many messages', 'messages.json', () => SKYPE(lines(14_000, (i) => `{"id":"${i}","messagetype":"RichText","content":"a <b>b</b>","from":"8:kim","originalarrivaltime":"2026-02-13T10:00:00Z"},`))],
  ...['<legacyquote>', '<e_m ', '<e_m a="', '<OriginalName v="', '<duration>1</duration>', '<duration>', '<duration ', '<target>8:a</target>', '&lt;', '<', 'uri="', 'uri  '].flatMap((bit): Array<readonly [Reader, string, string, () => string]> =>
    [['RichText', ''], ['RichText/UriObject', '<URIObject '], ['Event/Call', ''], ['ThreadActivity/AddMember', '']].map(([type, first]) => [skype, `${type} with very many ${bit}`, 'messages.json', () => SKYPE(`{"id":"1","from":"8:kim","messagetype":"${type}","content":${JSON.stringify(first + times(bit, SIZE / 2))}},`)] as const)),
  [lseg, 'a message as deep as it goes', 'feed.jsonl', () => at('lseg-messenger', 'feed.jsonl').split('\n')[0].replace('{', `{"a":${DEEP},`)],
  [json, 'a message with a part as deep as it goes', 'texts.jsonl', () => RECORD.replace('{', `{"a":${DEEP},`)],
  [recordings, 'a call as deep as it goes', 'calls.json', () => `[{"start":"2026-03-02 10:00:00","caller":"1","called":"2","file":"a.wav","a":${DEEP}}]`, CALLS],
  [meta, 'many messages', FACEBOOK, () => facebook(lines(20_000, (i) => writes(i)))],
  [meta, 'the same message very often', FACEBOOK, () => facebook(writes(1).repeat(20_000))],
  [meta, 'one message with many pictures that aren\'t there', FACEBOOK, () => facebook(writes(1, `,"photos":[${lines(40_000, (i) => `{"uri":"your_facebook_activity/photos/${i}.jpg"},`)}{}]`))],
  [meta, 'many people', FACEBOOK, (size) => `{"participants":[${lines(size === SIZE ? 80_000 : 40_000, (i) => `{"name":"P${i}"},`)}{"name":"Kim"}],"messages":[${lines(200, (i) => writes(i))}{}]}`],
  [meta, 'a message as deep as it goes', FACEBOOK, () => facebook(`{"sender_name":"Kim","timestamp_ms":1772449300000,"share":${'{"a":'.repeat(150_000)}1${'}'.repeat(150_000)}},`)],
  [meta, 'a post as deep as it goes', 'your_facebook_activity/posts/your_posts_1.json', () => `[{"timestamp":1772000000,"attachments":${'[{"data":'.repeat(100_000)}1${'}]'.repeat(100_000)}}]`],
  [x, 'many posts', 'data/tweets.js', () => TWEETS(lines(15_000, (i) => tweet(i)))],
  [x, 'a post with many links', 'data/tweets.js', () => TWEETS(tweet(1, `,"entities":{"urls":[${lines(25_000, (i) => `{"url":"https://t.co/${i}","expanded_url":"https://www.example.com/${i}"},`)}{}]}`).replace('Hello 1', lines(25_000, (i) => `https://t.co/${i} `)))],
  [x, 'a post with many pictures that aren\'t there', 'data/tweets.js', () => TWEETS(tweet(1, `,"extended_entities":{"media":[${lines(60_000, (i) => `{"id_str":"${i}"},`)}{}]}`))],
  [x, 'many edits of one post', 'data/tweets.js', () => TWEETS(lines(12_000, (i) => tweet(i, `,"edit_info":{"edit":{"initialTweetId":"${50300000000 + Math.max(0, i - 1)}"}}`)))],
  [x, 'many direct messages', 'data/direct-messages.js', () => DIRECT(lines(12_000, (i) => `{"messageCreate":{"id":"${i}","senderId":"20","recipientId":"31","text":"Hello","createdAt":"2026-02-28T12:01:00.000Z","mediaUrls":[]}},`))],
  [x, 'a post as deep as it goes', 'data/tweets.js', () => TWEETS(tweet(1, `,"a":${DEEP}`))],
  [tiktok, 'many chats', 'user_data_tiktok.json', () => TIKTOK(lines(15_000, (i) => `"Chat History with p${i}:":[{"Date":"2026-02-27 09:00:00","From":"p${i}","Content":"a"}],`))],
  [tiktok, 'the same message very often', 'user_data_tiktok.json', () => TIKTOK(`"Chat History with kim:":[${'{"Date":"2026-02-27 09:00:00","From":"kim","Content":"a"},'.repeat(30_000)}{}],`)],
  [tiktok, 'objects as deep as they go', 'user_data_tiktok.json', () => TIKTOK(`"a":${'{"a":'.repeat(150_000)}1${'}'.repeat(150_000)},`)],
  [tiktok, 'lists as deep as they go', 'user_data_tiktok.json', () => `{"Your Activity":{},"Profile And Settings":${'['.repeat(SIZE / 2)}${']'.repeat(SIZE / 2)}}`],
  [slack, 'many messages', DAY, () => `[${lines(20_000, (i) => slacks(i))}{}]`],
  [slack, 'one message with many files', DAY, () => `[${slacks(1, { files: Array.from({ length: 50_000 }, (_x, i) => ({ id: `F${i}`, name: `${i}.txt` })) })}{}]`],
  [slack, 'one message naming very many people', DAY, () => `[${slacks(1, { text: lines(150_000, (i) => `<@U${i}> `) })}{}]`],
  [slack, 'one message of open signs', DAY, () => `[${slacks(1, { text: '<'.repeat(SIZE / 2) })}${slacks(2, { text: '<@'.repeat(SIZE / 4) })}${slacks(3, { text: '<http://a|'.repeat(SIZE / 20) })}{}]`],
  [slack, 'a message as deep as it goes', DAY, () => `[{"ts":"1772359200.000100","type":"message","blocks":${'[{"elements":'.repeat(80_000)}1${'}]'.repeat(80_000)}}]`],
  [googleChat, 'a mailbox of very many mails', VAULT, (size) => times(LETTER, size)],
  [googleChat, 'very many lines in the table', 'case-1-metadata.csv', () => `Rfc822MessageId,Account,Labels\n${lines(40_000, (i) => `<${i}@example.com>,pat@example.com,"^INBOX"\n`)}`],
  [cloud9, 'many calls', 'calls.jsonl', () => times(CLOUD9.join(''))],
  [cloud9, 'the same words very often', `transcripts/${'a1'.repeat(16)}`, () => `{"transcriptions":[${lines(30_000, (i) => `{"transcriptionFileName":"${i}","a":"b"},`)}{}]}`],
  [cloud9, 'a call as deep as it goes', 'calls.jsonl', () => `{"universalCallId":"1","nearEnd":${'{"a":'.repeat(150_000)}1${'}'.repeat(150_000)}}\n`],
  [cloud9, 'a recording as deep as it goes', 'recordings.jsonl', () => CLOUD9[0].replace('"nearEnd":{', `"nearEnd":{"a":${DEEP},`)],
  [cloud9, 'one line without an end', 'calls.jsonl', () => `{"universalCallId":"${'a'.repeat(SIZE)}`],
  [wecom, 'many messages', 'messages.jsonl', () => lines(15_000, (i) => WECOM(i))],
  [wecom, 'one message with many parts', 'messages.jsonl', () => WECOM(1, { msgtype: 'mixed', mixed: { item: Array.from({ length: 30_000 }, (_x, i) => ({ type: 'text', content: JSON.stringify({ content: `a ${i}` }) })) } })],
  [wecom, 'chats passed on in chats, as deep as they go', 'messages.jsonl', () => WECOM(1, { msgtype: 'chatrecord', chatrecord: 1 }).replace('"chatrecord":1', `"chatrecord":${'{"title":"a","item":[{"type":"ChatRecordMixed","content":'.repeat(30_000)}1${'}]}'.repeat(30_000)}`)],
  [wecom, 'to very many people', 'messages.jsonl', () => WECOM(1, { tolist: Array.from({ length: 150_000 }, (_x, i) => `p${i}`) })],
  [mail, 'to very many people', 'one.eml', () => MAIL.replace('lee@example.org', lines(70_000, (i) => `p${i}@example.org, `) + 'lee@example.org')],
  [mail, 'to very many people, one a line', 'one.eml', () => MAIL.replace('lee@example.org', lines(70_000, (i) => `p${i}@example.org,\r\n `) + 'lee@example.org')],
  [mail, 'very many headers', 'one.eml', () => lines(100_000, (i) => `X-H${i}: a\r\n`) + MAIL],
  [mail, 'the same header very often', 'one.eml', () => 'References: <0@example.com>\r\n'.repeat(70_000) + MAIL],
  [mail, 'a header of very many lines', 'one.eml', () => MAIL.replace('Hello?=', `Hello?=${'\r\n a'.repeat(500_000)}`)],
  [mail, 'very many parts', 'one.eml', () => `${MAIL.replace('text/plain; charset="utf-8"', 'multipart/mixed; boundary="b"')}${'--b\r\nContent-Type: text/plain\r\n\r\na\r\n'.repeat(45_000)}--b--\r\n`],
  [mail, 'parts as deep as they go', 'one.eml', () => `${MAIL.replace('text/plain; charset="utf-8"', 'multipart/mixed; boundary="b0"')}${lines(30_000, (i) => `--b${i}\r\nContent-Type: multipart/mixed; boundary="b${i + 1}"\r\n\r\n`)}`],
  [mail, 'mails in mails as deep as they go', 'one.eml', () => 'Subject: a\r\nFrom: a@example.com\r\nContent-Type: message/rfc822\r\n\r\n'.repeat(30_000)],
  [mail, 'a web page of open marks', 'one.eml', () => MAIL.replace('text/plain', 'text/html') + '<div><!-- '.repeat(200_000)],
  [mail, 'a mailbox of very many mails', 'all.mbox', (size) => times(`From pat@example.com Mon Mar  2 10:00:00 2026\r\n${MAIL}\r\n`, size)],
  [mail, 'a mailbox of very many empty mails', 'all.mbox', (size) => times('From a\n\n', size)],
];

/** Looks at the file, asks for its columns and reads it, the way a run does. Gives the processor's seconds for the slowest step. */
async function through(reader: Reader, file: InFile, mapping?: Mapping): Promise<number> {
  let slowest = 0;
  const own = async (what: () => unknown): Promise<void> => {
    const from = performance.now();
    const cpu = process.cpuUsage();
    try {
      await what();
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
    }
    const { user, system } = process.cpuUsage(cpu);
    // Cleaning up memory runs beside the reader and counts twice in the processor's time: so never more than the clock.
    slowest = Math.max(slowest, Math.min((user + system) / 1000, performance.now() - from));
  };
  await own(async () => reader.look(file, await file.random.read(0, Math.min(file.size, 65_536))));
  if (reader.columns) await own(() => reader.columns!(file));
  for (const m of mapping ? [undefined, mapping] : [undefined]) {
    await own(async () => {
      for await (const _c of reader.read(readerCtx({ mapping: m }), [file]));
    });
  }
  return slowest / 1000;
}

/**
 * Tries them all, and names the slow ones. A mailbox of thousands of mails is honest work, and takes a slow computer
 * longer than the limit. So where `half` gives the same file at half the size, one over the limit has to show that the
 * time grows evenly with the size: twice the size takes twice as long. Signs that are looked at again and again take
 * four times as long.
 */
async function all(reader: Reader, files: Iterable<readonly [what: string, name: string, data: string | Buffer, half?: string]>, mapping?: Mapping): Promise<void> {
  const slow: string[] = [];
  for (const [what, name, data, half] of files) {
    let seconds = await through(reader, madeUpFile(name, data), mapping);
    // A shared computer can be slow for a moment: one over the limit is measured once more.
    if (seconds > SECONDS && seconds > limit()) seconds = Math.min(seconds, await through(reader, madeUpFile(name, data), mapping));
    if (seconds <= SECONDS || seconds <= limit()) continue;
    const ofHalf = half !== undefined && half.length < data.length * 0.6 ? await through(reader, madeUpFile(name, half), mapping) : undefined;
    if (ofHalf === undefined || seconds > SECONDS * 4 || seconds > ofHalf * 3) slow.push(`${what}: ${seconds.toFixed(1)} seconds${ofHalf === undefined ? '' : `, and ${ofHalf.toFixed(1)} for half of it`}`);
  }
  expect(slow).toEqual([]);
}

it.each(MUCH.map(([reader, what, name, data, mapping]) => ({ title: `${reader.id}: ${what}`, reader, what, name, data, mapping })))('$title', { timeout: 120_000 }, async ({ reader, what, name, data, mapping }) => {
  await all(reader, [[what, name, data(SIZE), data.length ? data(SIZE / 2) : undefined]], mapping);
});

/** Where the signs stand in a file: alone, or before, in the middle of or behind a good one. */
const PLACES: ReadonlyArray<readonly [string, (good: string, bit: string) => string]> = [
  ['alone', (_good, bit) => times(bit)],
  ['before', (good, bit) => times(bit) + good],
  ['in the middle', (good, bit) => good.slice(0, good.length / 2) + times(bit) + good.slice(good.length / 2)],
  ['behind', (good, bit) => good + times(bit)],
];
/** All of them take many minutes: `ALL_SHAPES=1`. Without it each file meets every fourth sign, at one place each. */
const ALL = process.env.ALL_SHAPES === '1';

it.each(READERS.map(([reader, files, mapping]) => ({ id: reader.id, reader, files, mapping })))('$id: the same signs again and again', { timeout: 1_800_000 }, async ({ reader, files, mapping }) => {
  await all(reader, (function* () {
    for (const [f, [name, good]] of files.entries()) {
      for (const [b, bit] of BITS.entries()) {
        for (const [p, [where, make]] of PLACES.entries()) {
          if (ALL || ((b + f) % 4 === 0 && ((b + f) / 4) % PLACES.length === p)) yield [`${name}, ${where}: ${JSON.stringify(bit)}`, name, make(good, bit)] as const;
        }
      }
    }
  })(), mapping);
});
