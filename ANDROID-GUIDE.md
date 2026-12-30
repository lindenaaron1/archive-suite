# Archive the texts of your firm's Android phones

The app is for firms that keep a record of their business texts. It copies the SMS and MMS of a phone, with pictures, to the firm's own archive: older ones first, new ones within minutes while Android lets it run. It can't send, change or delete a message.

**Only on phones used for the firm's work, and never in secret.** Tell the person who uses the phone in writing first and, if the phone is their own, get their written yes. Copying somebody's texts in secret is a crime in many places. Tell those you write with where the law asks for it. What the app collects stands in its [privacy policy](ANDROID-PRIVACY.md).

**Android will warn you, and that is right.** This app isn't from the Play Store and wants to read all your messages. Go on only if the file comes from this project's release page and nobody pushed you.

## Install on Android 8 or newer

1. On the web page of your firm's archive open **Devices > Add a phone**, confirm that the firm may archive these messages, press **Go on**, enter whom to leave out, such as family, and press **Go on** again. Leave the square code open.
2. On the phone, open this project's **Releases** page in Chrome, press `archive-suite.apk`, keep the file, and press **Open**.
3. **Samsung:** if the phone blocks the app, switch off **Settings > Security and privacy > Auto Blocker**. If Android asks about apps from this source, press **Only this time**; on older phones **Settings**, **Allow from this source**, and go back. Press **Install**.
4. If Play Protect recommends a scan, press **Scan app**. Read every warning.
5. Open **Archive Suite**, press **Scan the code** and hold the phone over the web page. Press **Yes, connect** if the address shown is that of your firm's archive.
6. Read what the app collects, press **I agree, allow messages**, and allow what Android asks. If it says **Restricted setting**: open **Settings > Apps > Archive Suite**, press the three dots at the top right and **Allow restricted settings**. Then press **Permissions > SMS > Allow** and go back to the app.
7. Leave out numbers if you want, press **Start copying**, then **Let it run in the background** and **Allow**. Samsung: also add it under **Settings > Battery > Background usage limits > Never sleeping apps**.
8. If the app shows **Open that setting**, press it and switch off what the app names (Android 15 and newer may call it **Manage app if unused**). Otherwise an app nobody opens for months is stopped.
9. Under **Please look at this** press **Check it now**: the test says whether RCS chats are copied. Do it in a chat with a small lock on the send button. If no chat uses RCS yet, say so there: the app asks again in a month.

Then switch **Allow from this source** off and **Auto Blocker** on again. **Force stop** ends archiving until you open the app. A few picture messages can be archived twice.

## If the phone refuses to install it

- **"Unverified developer":** from January 2027, country by country, Android refuses apps that aren't registered with Google. If this one isn't: under **Settings > About phone** (Samsung: then **Software information**) press **Build number** seven times. In **Settings > System > Developer options** (or at the end of **Settings**) switch on **Allow apps from unverified developers**, restart, wait 24 hours, confirm, choose seven days or for good, and press **Install anyway**. [Google's steps](https://support.google.com/android/answer/17588095)
- **Play Protect gives no choice:** in most countries it blocks downloaded apps that read messages. Then use a computer and a cable: switch on **USB debugging** in **Developer options**, type `adb install archive-suite.apk`, press **Allow** on the phone, and switch it off again. [How to get adb](https://developer.android.com/tools/adb)
- **Advanced Protection**, while it is on, blocks every downloaded app and its updates.

## Check, update and remove

- **Check the file:** its SHA-256 must be the one on the release page. PowerShell: `Get-FileHash archive-suite.apk`. Mac or Linux: `shasum -a 256 archive-suite.apk`.
- **Update:** install the newer file over the old one, with **Auto Blocker** off and, for an unregistered app, **Allow apps from unverified developers** on. Everything stays set up.
- **Remove:** press **Disconnect this phone** in the app and uninstall it. If you connect again, check the left-out numbers. On the web page remove the phone under **Devices**, so that its key stops working. The copies stay in the archive.
