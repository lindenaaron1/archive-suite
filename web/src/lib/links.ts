// The project's own pages.
const PROJECT = 'https://github.com/lindenaaron1/archive-suite';
export const RELEASES = `${PROJECT}/releases`;
export const guideAt = (file: 'README' | 'AWS-GUIDE' | 'ANDROID-GUIDE' | 'IPHONE-GUIDE' | 'EXTENSION-GUIDE' | 'MAIL-GUIDE'): string => `${PROJECT}/blob/main/${file}.md`;
