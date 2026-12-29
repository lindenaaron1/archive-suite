/** What WhatsApp itself writes into an exported chat, in the main languages, and what can be told without knowing the language. */
import { unmarked } from './lines.js';

/** "<attached: 00000012-PHOTO-2026-03-02-15-05-12.jpg>": iPhone, in small letters. */
const ATTACHED = new Set(['attached', 'anhang', 'adjunto', 'pièce jointe', 'allegato', 'anexado', 'anexo', 'bijgevoegd', 'bijlage', 'bifogad', 'vedhæftet', 'vedlagt', 'liitteenä', 'liite', 'załączono', 'załącznik', 'přiloženo', 'csatolva', 'ekli', 'eklendi', 'вложено', 'прикреплено', 'додано', 'terlampir', 'dilampirkan', 'đính kèm', '附件', '添付ファイル', '첨부됨', '첨부', 'مرفق', 'مصور', 'מצורף', 'συνημμένο', 'atașat', 'संलग्न']);
/** "IMG-20260302-WA0001.jpg (file attached)": Android. */
const FILE_ATTACHED = new Set(['file attached', 'datei angehängt', 'archivo adjunto', 'fichier joint', 'file allegato', 'arquivo anexado', 'ficheiro anexado', 'bestand bijgevoegd', 'fil bifogad', 'fil vedhæftet', 'fil vedlagt', 'tiedosto liitetty', 'plik dołączony', 'plik załączony', 'soubor byl přiložen', 'soubor přiložen', 'fájl csatolva', 'dosya ekli', 'файл добавлен', 'файл приложен', 'файл додано', 'file terlampir', 'fail dilampirkan', 'tệp đính kèm', 'đã đính kèm tệp', '文件附件', '附件', '檔案已附加', '添付ファイル', 'ファイル添付', '파일 첨부됨', '파일이 첨부됨', 'الملف مرفق', 'ملف مرفق', 'קובץ מצורף', 'συνημμένο αρχείο', 'fișier atașat', 'फ़ाइल संलग्न है']);
/** "<Media omitted>": Android, a chat without its media. */
const OMITTED = new Set(['media omitted', 'medien ausgeschlossen', 'medien weggelassen', 'multimedia omitido', 'archivo omitido', 'médias omis', 'fichier omis', 'media omessi', 'media omesso', 'mídia oculta', 'arquivo de mídia oculto', 'ficheiro não revelado', 'multimédia oculto', 'media weggelaten', 'media har utelämnats', 'utelämnad media', 'medier udeladt', 'mediefil utelatt', 'media jätettiin pois', 'pominięto multimedia', 'média vynechána', 'hiányzó médiafájl', 'medya dahil edilmedi', 'без медиафайлов', 'файл пропущен', 'медіа пропущено', 'media tidak disertakan', 'media dikecualikan', 'bỏ qua media', '省略多媒体文件', '忽略多媒體檔', 'メディアは含まれていません', 'メディアなし', '미디어 파일을 생략한 대화내용', '미디어 파일 생략됨', 'تم استبعاد الوسائط', 'המדיה לא נכללה', 'εξαιρέθηκαν τα πολυμέσα', 'fișier media omis', 'मीडिया छोड़ा गया']);
/** "image omitted": iPhone, always behind a mark that no person types. */
const LEFT_OUT = /(omitted|weggelassen|ausgelassen|omitid[oa]|absente?|omis[e]?|omess[oa]|ocultad[oa]|omitid[oa]|weggelaten|utelämnad|udeladt|utelatt|jätetty pois|pominięt[oay]|vynechán[oa]?|kihagyva|dahil edilmedi|пропущен[оа]?|отсутствует|не добавлен[оа]?|tidak disertakan|dikecualikan|bị bỏ qua|已忽略|已省略|を含めていません|省略|생략됨|생략|تم استبعاد|הושמט|παραλείφθηκε|omis[ăa]?|छोड़ा गया)/iu;

export interface Media {
  /** The names of the files as they stand in the chat. */
  readonly names: readonly string[];
  /** Files without a name were left out of the export. */
  readonly omitted: boolean;
  /** The words of the person beside the files. */
  readonly text: string;
}

const low = (s: string): string => unmarked(s).trim().toLowerCase();

/** `there`: whether the package holds a file of this name. Then it needs no known word to be one. */
export function mediaOf(body: string, there: (name: string) => boolean): Media {
  const names: string[] = [];
  // iPhone: the words of the person stand before it.
  let text = body.replace(/(\u200e?)<([^<>:\n]{1,40}): ([^<>\n]{1,300})>/g, (whole, mark: string, word: string, file: string) => {
    const name = unmarked(file).trim();
    if (!there(name) && !(/\.\w{1,8}$/.test(name) && (mark || ATTACHED.has(low(word))))) return whole;
    names.push(name);
    return '';
  });
  if (names.length) return { names, omitted: false, text: unmarked(text).trim() };
  // Android: the first line names the file, the words of the person follow in the next ones.
  const end = body.indexOf('\n');
  const first = unmarked(end < 0 ? body : body.slice(0, end)).trim();
  const open = first.length < 400 && first.endsWith(')') ? first.lastIndexOf(' (') : -1;
  if (open > 0) {
    const name = first.slice(0, open);
    if (there(name) || (/\.\w{1,8}$/.test(name) && FILE_ATTACHED.has(low(first.slice(open + 2, -1))))) return { names: [name], omitted: false, text: end < 0 ? '' : unmarked(body.slice(end + 1)).trim() };
  }
  text = unmarked(body).trim();
  const omitted = (/^<[^<>\n]{1,80}>$/.test(first) && OMITTED.has(low(first.slice(1, -1)))) || (/^\u200e[^\n]{1,60}$/.test(body) && LEFT_OUT.test(body));
  return { names, omitted, text };
}

/** "<This message was edited>" at the end. */
const EDITED = /\s?\u200e?<(?:This message was edited|Diese Nachricht wurde bearbeitet|Se editó este mensaje|Ce message a été modifié|Questo messaggio è stato modificato|Mensagem editada|Esta mensagem foi editada|Dit bericht is bewerkt|Meddelandet har redigerats|Denne meddelelse blev redigeret|Denne meldingen ble redigert|Bu mesaj düzenlendi|Сообщение изменено|Данное сообщение изменено|Pesan ini diedit|此消息已编辑|此訊息已編輯|このメッセージは編集されました|이 메시지는 수정되었습니다)\.?>$/iu;
export const withoutEdited = (body: string): { readonly text: string; readonly edited: boolean } => {
  const tail = body.slice(-120);
  const m = EDITED.exec(tail);
  return m ? { text: body.slice(0, body.length - m[0].length), edited: true } : { text: body, edited: false };
};

/** What stands in the place of a message that was taken back. */
const DELETED = new Set(['this message was deleted', 'you deleted this message', 'diese nachricht wurde gelöscht', 'du hast diese nachricht gelöscht', 'se eliminó este mensaje', 'eliminaste este mensaje', 'este mensaje fue eliminado', 'ce message a été supprimé', 'vous avez supprimé ce message', 'questo messaggio è stato eliminato', 'hai eliminato questo messaggio', 'esta mensagem foi apagada', 'mensagem apagada', 'você apagou esta mensagem', 'apagou esta mensagem', 'dit bericht is verwijderd', 'je hebt dit bericht verwijderd', 'u hebt dit bericht verwijderd', 'это сообщение удалено', 'сообщение удалено', 'вы удалили данное сообщение', 'вы удалили это сообщение', 'bu mesaj silindi', 'bu mesajı sildiniz', 'pesan ini telah dihapus', 'pesan ini dihapus', 'anda telah menghapus pesan ini', '此消息已删除', '您删除了此消息', '此訊息已刪除', '您已刪除此訊息', 'このメッセージは削除されました', '이 메시지는 삭제되었습니다', '삭제된 메시지입니다']);
export const isDeleted = (body: string): boolean => body.length < 100 && DELETED.has(low(body).replace(/[.。]$/, ''));

/** Signs that a text file is a chat of WhatsApp and not the log of some other program. */
export function looksLikeWhatsApp(text: string): boolean {
  if (/whatsapp|\u200e|-WA\d{4}\./i.test(text)) return true;
  for (const m of text.matchAll(/(?:: | \()(<[^<>\n]{1,80}>|[^()\n]{1,40}\))\r?\n/g)) if (OMITTED.has(low(m[1].slice(1, -1))) || FILE_ATTACHED.has(low(m[1].slice(0, -1)))) return true;
  return false;
}
