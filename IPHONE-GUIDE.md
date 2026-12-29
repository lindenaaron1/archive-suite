# iPhone messages: the one-page guide

**Apple lets no app on an iPhone read Messages.** A small helper on your computer reads them where Apple itself puts them: in Messages on a Mac, or in the iPhone's backup on a Windows PC. It only reads, and only while you are signed in. You need macOS 13.5 or newer, or Windows 10 or 11.

## With a Mac (best: a look every 5 minutes)

1. **Mac:** sign in to Messages with your iPhone's Apple Account. **iPhone:** Settings > Apps > Messages > Text Message Forwarding: switch on your Mac (not needed with Messages in iCloud).
2. **Install:** get `archive-suite-helper-mac.sh` from this repository's Releases page. In Terminal type `sh` and a space, drag the file into the window, press Return.
3. **Connect:** the helper's page opens. On the web page of your archive open **Devices** and choose **Add a computer**. It asks whom to leave out, such as a doctor or a lawyer. Enter their numbers now: the helper sends everything else at once, and the archive deletes nothing. Copy the line, paste it into the helper's page, and say yes if it shows your archive's address.
4. **Allow reading:** see the helper's page. The file `node` gets Full Disk Access: it may read all your files, and so may other programs of your account through it. From macOS 27.3 you can try single folders.

## With a Windows PC (as often as the iPhone is backed up)

1. **Install** `Archive-Suite-Helper-Setup.exe` from the Releases page. At "Windows protected your PC" click **More info**, then **Run anyway**. Smart App Control, if it is on, refuses the file.
2. **Connect** as in step 3 above.
3. **Back up:** connect the iPhone by cable, open Apple Devices (or iTunes), select it > General (iTunes: Summary) > "Back up all of the data on your iPhone to this computer" > **Back Up Now**.
4. **Every later backup:** the same. The iPhone asks for its passcode; without it there is none.

**With Messages in iCloud** a backup on a computer leaves out what is already in iCloud, Apple says: the Windows way may then get only part of your messages. The Mac way is the sure one.

**Not kept:** what was deleted for good, or taken back with Undo Send, before the helper saw it; on Windows, everything since the last backup; pictures that are only in iCloud, unless they come to the computer within 14 days; names from your contacts, calls, FaceTime, voicemail and other apps.

**Screenshots:** open your archive in Safari, press Share, then **Add to Home Screen**. Send them under **Upload**.

**Check the download** against the SHA-256 list on the release page: `certutil -hashfile <file> SHA256` (Windows), `shasum -a 256 <file>` (Mac). **Remove:** Windows: Installed apps. Mac: "Remove Archive Suite Helper" in your home folder's Applications. The archive stays.
