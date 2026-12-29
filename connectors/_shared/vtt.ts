/** The words of a VTT file without numbers and times. */
export const spokenWords = (vtt: string): string => vtt.split(/\r?\n/).filter((l) => l.trim() && !/^WEBVTT/.test(l) && !/-->/.test(l) && !/^\d+$/.test(l.trim())).join('\n');
