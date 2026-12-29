# Services

Every service Archive Suite knows, how a copy is made, what is copied and what is missed. The page under **Connections** shows the same, with the steps for setting each one up.

**43** services are copied directly. **57** more come in as files or feeds, which the service sends or you export. **17** can't be reached; they are at the end, with the reason.

- **Automatic:** after the setup nothing has to be done again. **One click now and then:** you start it. **By hand:** you export and upload a file.
- **Tested:** the connections were tested with made-up answers, written after the official pages linked here, and not yet with real accounts, unless it says so. The AWS setup was checked by building its templates, and has not yet been run in a real account.
- Anything else can be kept by picture (a public page by itself, any open page with the browser button) or with **Upload**.
- Connect only accounts that you own or have the right to archive.

## E-mail

### Any e-mail service: journal copy

**Copy by e-mail** (Automatic)

- Copied: Every e-mail the service sends a copy of, with attachments, and hidden recipients where the service names them.
- Missed: E-mails from before the copy was switched on.
- Needed: A mail service with journaling or a rule that sends a copy of each e-mail; a domain of your own for the archive's mail address
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Microsoft 365: journaling](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/journaling), [Google Workspace: third-party archiving](https://knowledge.workspace.google.com/admin/gmail/advanced/integrate-gmail-with-a-3rd-party-archiving-solution)

### Gmail (Google Workspace)

**Direct connection** (Automatic)

- Copied: Every e-mail sent and received in the mailboxes you name, old and new, with its attachments, exactly as Google keeps it.
- Missed: Spam (unless you switch it on), drafts, mailboxes that aren't on the list, and mail that is deleted for ever before the next look, a few minutes later.
- Needed: Google Workspace and its super administrator. It doesn't work with a private @gmail.com address.
- Limits: Google allows about 100 e-mails a minute for each mailbox, so the first copy of a large mailbox takes hours or days. New mail comes first. This is free: leave the project in Google's Standard Tier.
- Tested with made-up data only. Sources (read on 2026-12-27): [Gmail API: keep a copy up to date](https://developers.google.com/workspace/gmail/api/guides/sync), [Gmail API: history.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list), [Gmail API: limits](https://developers.google.com/workspace/gmail/api/guides/quotas), [Service accounts and domain-wide delegation](https://developers.google.com/identity/protocols/oauth2/service-account)

**Third-party archiving: copy by e-mail** (Automatic)

- Copied: Every e-mail from the moment it is sent or received, with attachments, also when somebody deletes it at once.
- Missed: E-mails from before the copy was switched on, later deletions and labels, and e-mails that Gmail refuses or keeps in quarantine.
- Needed: Google Workspace Frontline Plus, Enterprise Standard, Enterprise Plus or Education Plus, an administrator, and a mail domain of your own for the archive's address
- Limits: Google tries for 8 days when the archive can't be reached.
- Tested with made-up data only. Sources (read on 2026-12-27): [Integrate Gmail with a third-party archiving solution](https://knowledge.workspace.google.com/admin/gmail/advanced/integrate-gmail-with-a-3rd-party-archiving-solution)

**Google Vault export** (By hand)

- Copied: E-mails with attachments and labels, deleted ones too as long as Vault keeps them.
- Missed: What Vault no longer keeps, and everything after the export: make a new one from time to time.
- Needed: Google Workspace with Google Vault and an administrator
- Limits: Google deletes an export 15 days after you started it, and stops one that takes longer than 24 hours. If your organization asks for multi-party approval, a second administrator has to agree before the export starts.
- Tested with made-up data only. Sources (read on 2026-12-28): [What is in a Vault export](https://knowledge.workspace.google.com/vault/exports/vault-export-contents), [How to export from Vault](https://knowledge.workspace.google.com/vault/exports/export-data-from-vault)

### GroupWise (OpenText, Micro Focus, Novell)

**Copy by e-mail, or e-mail files** (Automatic)

- Copied: The e-mails that your mail gateway or a rule in GroupWise sends on to the archive, and e-mails that you export as .eml files.
- Missed: GroupWise has no journal function of its own. So whatever goes around the gateway and the rules is missing: mostly e-mails inside the firm, appointments and tasks, and hidden recipients. A person can switch a rule of their own off.
- Needed: An administrator of GroupWise and of the mail gateway in front of it, and a mail domain of your own for the archive's address
- Tested with made-up data only. Sources (partly read on 2026-12-27): [GroupWise 18: administration guide](https://www.novell.com/documentation/groupwise18/pdfdoc/gw18_guide_admin/gw18_guide_admin.pdf), [GroupWise 25: rules](https://www.novell.com/documentation/groupwise25/gw_guide_userwin/data/rules_creating.html), [GroupWise: what a rule can do](https://www.novell.com/documentation/groupwise2012/gw2012_guide_userwin/data/aai3nb8.html)

### HCL Notes and Domino

**Mail journaling: copy by e-mail** (Automatic)

- Copied: Every e-mail that a Domino server carries, inside the firm and to the outside, with attachments, at the moment it is sent.
- Missed: E-mails from before the rule was switched on, and later deletions. Hidden recipients (Bcc) stand only in the header lines of the original e-mail, and only if you do step 5. E-mails that a person encrypted in Notes stay encrypted.
- Needed: An administrator of Domino whose server can send to the internet, and a mail domain of your own for the archive's address
- Tested with made-up data only. Sources (read on 2026-12-28): [HCL Domino: mail journaling](https://help.hcl-software.com/domino/14.5.0/admin/conf_mailjournaling_c.html), [HCL Domino: setting up journaling](https://help.hcl-software.com/domino/14.5.0/admin/conf_settingupthemailjournalingdatabase_t.html), [IBM: journal rule with an internet address](https://www.ibm.com/docs/api/v1/content/SSAE9L_4.0.1/com.ibm.content.collector.doc/connectors/t_afu_smtp_ld_journal.htm)

### Microsoft 365 mail (Outlook, Exchange Online)

**Direct connection** (Automatic)

- Copied: Every e-mail sent and received in the mailboxes you choose, in all folders, old and new, with its attachments, exactly as it was sent; also a note when an e-mail is deleted for ever.
- Missed: Drafts, junk mail (unless you switch it on), the separate archive mailbox, and mail that is deleted for ever before the next look, about ten minutes later.
- Needed: Microsoft 365 for business or school and an administrator. It doesn't work with a private outlook.com address.
- Limits: Microsoft allows 10,000 requests in 10 minutes for each mailbox, so the first copy of a large mailbox can take hours. New mail comes first. One connection holds roughly 30 to 60 mailboxes, fewer if people have made many folders of their own. Test says when there are more. Then make several connections, each with some of the people.
- Tested with made-up data only. Sources (read on 2026-12-27): [Changes of messages in a folder](https://learn.microsoft.com/en-us/graph/api/message-delta?view=graph-rest-1.0), [Changes of mail folders](https://learn.microsoft.com/en-us/graph/api/mailfolder-delta?view=graph-rest-1.0), [The original of a message (MIME)](https://learn.microsoft.com/en-us/graph/outlook-get-mime-message), [Numbers that stay the same](https://learn.microsoft.com/en-us/graph/outlook-immutable-id), [Limits](https://learn.microsoft.com/en-us/graph/throttling-limits)

**Journal rule: copy by e-mail** (Automatic)

- Copied: Every e-mail from the moment it is sent or received, with attachments and hidden recipients, also when somebody deletes it at once.
- Missed: E-mails from before the rule was switched on, and later deletions and folders.
- Needed: A Microsoft 365 administrator, and a mail domain of your own for the archive's address
- Limits: It isn't known whether Microsoft 365 signs its journal reports. If it doesn't, they stay unopened, each with its e-mail as an attachment, until you choose to open them. Each e-mail then says that nothing proves its sender. This way was never tried with a real report. Microsoft tries for up to 24 hours when the archive can't be reached, and then sends the copy to the address for undeliverable reports. If the address stays unreachable, Microsoft writes to you, and switches the rule off if nothing has changed two days later. No copies come then until you switch it on again. If you also run Exchange servers of your own (hybrid), make the same rule there too, or some e-mails are missing.
- Tested with made-up data only. Sources (read on 2026-12-27): [Journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/journaling), [Configure journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/configure-journaling), [Manage journaling in Exchange Online](https://learn.microsoft.com/en-us/exchange/security-and-compliance/journaling/manage-journaling)

### Outlook data file (.pst)

**Stored as it is** (By hand)

- Copied: The file itself, exactly as it is, as one entry. The e-mails in it aren't taken apart, so the search doesn't find them one by one.
- Missed: Each e-mail as an entry of its own. The ways below bring that.
- Needed: The file, and Outlook if you want its e-mails one by one
- Limits: No free package was found that reads every such file without leaving something out, so the archive doesn't pretend to. By Upload a file may have up to 5 GB.
- Tested with made-up data only. Sources (read on 2026-12-28): [Microsoft: import a .pst file into Outlook](https://support.microsoft.com/en-us/outlook/import-email-contacts-and-calendar-from-an-outlook-pst-file), [Microsoft: save a message as a file](https://support.microsoft.com/en-US/Outlook/mail/save-an-outlook-message-as-a-eml-file-a-pdf-file-or-as-a-draft)

### Redtail e-mail

**Journal copy by e-mail** (Automatic)

- Copied: Every e-mail that Redtail sends to the journal address, with attachments, from the moment it is switched on.
- Missed: E-mails from before. Hidden recipients, if Redtail's copy doesn't name them.
- Needed: Mailboxes at Redtail (Redtail Email, a paid add-on), Redtail's support to switch the journal copy on, and a mail domain of your own for the archive's address
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Redtail Email](https://redtailtechnology.com/email)

## Texts

### Android phone: SMS and MMS

**Android app** (Automatic)

- Copied: SMS and MMS with pictures, sent and received, older ones too.
- Missed: RCS chats, unless they are switched off on the phone, so that they come as SMS and MMS. Above all the encrypted ones are missing: they show a small lock on the send button. Messages deleted before the app saw them.
- Needed: An Android phone and the app of this program
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Android: Telephony provider](https://developer.android.com/reference/android/provider/Telephony)

**SMS Backup & Restore file** (By hand)

- Copied: SMS and MMS with their pictures and files, group texts, and the list of calls, as far back as the phone has them. RCS chats of Samsung Messages and Google Messages too, if the app could read them.
- Missed: Drafts, what was deleted before the backup, and everything after it. Calls are a list with times, without sound. Encrypted RCS messages on Android 16 and later, unless the app makes the backup as the default SMS app. The RCS messages you sent with Google Messages can be missing too, because of a fault in that app.
- Needed: An Android phone and the app SMS Backup & Restore by SyncTech
- Limits: The app can make backups on a schedule, but it saves them only on the phone, in Google Drive, Dropbox, OneDrive, in an e-mail or, with the paid Pro version, on a WebDAV server. It can't lay them into the archive's own folder, so that step stays with you. Only the Pro version packs its backups into a ZIP file or sets a password. A backup with a password can't be read. If more than one person brings such exports, use one connection for each, or by Upload one account name for each. For a copy that runs by itself, use the Android app of this program.
- Tested with made-up data only. Sources (read on 2026-12-28): [The app](https://www.synctech.com.au/sms-backup-restore/), [Fields in its files](https://www.synctech.com.au/sms-backup-restore/fields-in-xml-backup-files/), [Questions and answers](https://synctech.com.au/sms-backup-restore/sms-faqs/)

### AT&T Message Archiving

**AT&T sends each text** (Automatic)

- Copied: New SMS and MMS of the AT&T lines, sent and received, with pictures and files.
- Missed: Texts from before the service was switched on, iMessage, RCS and other apps, and calls. The words and the files of an MMS come as two entries.
- Needed: Business lines at AT&T with the paid service AT&T Message Archiving. Ask AT&T whether they still set up the transfer to your own server
- Limits: If the archive can't take a text, AT&T tries again every hour for five days and then deletes it. If your lines can't get this service, take the texts from the phones: "iPhone: iMessage and texts" or "Android phone: SMS and MMS".
- Tested with made-up data only. Sources (read on 2026-12-27): [Interface setup guide](https://asecare.att.com/tutorials/att-message-archiving-interface-setup-guide/?product=AT), [AT&T Message Archiving](https://asecare.att.com/product/care-support-for-att-message-archiving/)

### CellTrust SL2

**Copy of each message** (Automatic)

- Copied: The texts and chats of the SL2 numbers of your firm, as CellTrust hands them to an archive.
- Missed: Everything from before it was switched on. CellTrust doesn't publish what its messages look like, so please look closely at the first ones. Its own connection to an archive signs its messages in another way than this archive asks for. It needs a small program in between.
- Needed: CellTrust SL2 with the connection to an archive ("Archiving Data Connector"), and CellTrust's support. For copies by e-mail, a mail domain of your own.
- Tested with made-up data only. Sources (read on 2026-12-28): [CellTrust SL2: what each plan has](https://www.celltrust.com/connect/sl2-enterprise/), [How CellTrust connects to an archive (Microsoft)](https://learn.microsoft.com/en-us/purview/archive-data-from-celltrustsl2)

**Recorded calls as files** (Automatic)

- Copied: Recorded calls of the SL2 numbers as audio, with caller, called number, start and length, if a CSV, JSON or XML file with the call details lies beside them.
- Missed: Calls that SL2 doesn't record. No reader made for CellTrust's files exists. A recording without call details is kept as a file of its own after a day.
- Needed: CellTrust SL2 in the plan "Messaging + Voice", which has "Voice Archiving", and CellTrust's support to deliver the files
- Tested with made-up data only. Sources (partly read on 2026-12-28): [CellTrust SL2: what each plan has](https://www.celltrust.com/connect/sl2-enterprise/)

### CurrentClient

**Its "Email Archive"** (Automatic)

- Copied: Every text, sent and received, with its pictures, and a record of every call. CurrentClient sends an e-mail for each as it happens, with sender, recipient, time, number of the message and whether it was delivered.
- Missed: Everything from before it was switched on. A call comes as a record, not as audio. Faxes, team chat and shared files: CurrentClient's pages on archiving don't mention them.
- Needed: An administrator of the CurrentClient account, and a mail domain of your own for the archive's address
- Tested with made-up data only. Sources (read on 2026-12-28): [CurrentClient: archiving](https://www.currentclient.com/learn/archiving/overview), [CurrentClient: Email Archive](https://www.currentclient.com/learn/archiving/email-archive), [CurrentClient: the e-mails of the archive](https://www.currentclient.com/learn/archiving/inbox-filters), [CurrentClient: what an archive gets](https://www.currentclient.com/learn/compliance/current-client-compliance-documentation)

### Dialpad

**Direct connection** (Automatic)

- Copied: New texts with pictures of all employees, departments and call centers, and all calls with their recordings, voicemail and transcripts.
- Missed: Texts from before the connection, a picture whose address at Dialpad has run out before it was fetched (its text is kept and says so), deletions, screen recordings, faxes and chat messages between employees that aren't texts.
- Needed: Company administrator of Dialpad, on a plan with API keys. For the words of texts Dialpad has to allow the scope "Message content export"
- Limits: A text reaches the archive only by Dialpad's message to it. If the archive answers with an error, Dialpad tries again for about four hours. If it can't reach the archive at all, it tries only twice more, at once. A text missed for longer is lost. For recordings that only administrators may hear, the archive makes a link at Dialpad that opens for administrators only.
- Tested with made-up data only. Sources (read on 2026-12-28): [API key](https://developers.dialpad.com/docs/api-key-generation), [List of calls](https://developers.dialpad.com/reference/calllist), [Downloading recordings](https://developers.dialpad.com/docs/downloading-call-recordings), [Text events](https://developers.dialpad.com/docs/sms-events), [How often Dialpad tries again](https://developers.dialpad.com/docs/webhook-delivery-failures)

### Hearsay (Yext)

**Its export, as files** (Automatic)

- Copied: The files that Hearsay delivers to an archive: texts, WhatsApp messages, calls and posts of your advisers. Every file is kept as it comes. E-mail files, tables and lists of records are taken apart into single messages.
- Missed: Everything that Hearsay's export leaves out. Hearsay, which now belongs to Yext, doesn't publish what its files look like. So it may be that they are only kept whole.
- Needed: Hearsay (now Yext Relate and Yext Social) with the delivery to an archive. Yext's support sets it up.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Hearsay Relate, by Yext](https://www.yext.com/platform/relate)

### iPhone: iMessage and texts

**Computer helper** (Automatic)

- Copied: iMessage, SMS, MMS and RCS with pictures, on a Mac within minutes. On a Windows PC only with each backup you make by cable.
- Missed: Messages deleted before the helper saw them.
- Needed: A Mac with the same Apple account. For a Windows PC see the other way of this service
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Apple: texts from your iPhone on your Mac](https://support.apple.com/en-us/102545)

**Computer helper on a Windows PC** (One click now and then)

- Copied: iMessage, SMS, MMS and RCS with pictures, each time you back the iPhone up to the PC by cable.
- Missed: Messages deleted before a backup, and everything since the last one. With Messages in iCloud a backup may hold only part of the messages.
- Needed: A PC with Windows 10 or 11, and a backup of the iPhone by cable each time: the iPhone asks for its passcode
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Apple: back up your iPhone with a computer](https://support.apple.com/en-us/118426), [Apple: back up your iPhone with Windows](https://support.apple.com/en-us/108967), [Apple: what a backup leaves out](https://support.apple.com/en-us/108771)

### MyRepChat

**Its "Archive to email"** (Automatic)

- Copied: The texts and picture messages of your MyRepChat numbers, as e-mails: one for each contact, or one for each hour or day, as you set it. Each e-mail is kept as it comes, with its pictures.
- Missed: Everything from before the schedule was switched on. One e-mail holds all texts since the last one, so they stand together in one entry and not one by one. Pictures, if your layout has "Linked" or "Metadata" for them: a link works only until MyRepChat clears the picture away.
- Needed: An administrator of the MyRepChat account, and a mail domain of your own for the archive's address
- Limits: MyRepChat sends once a day at first, and every hour at the most. After 10 failed tries it tells the administrator.
- Tested with made-up data only. Sources (read on 2026-12-28): [MyRepChat: archive to my email](https://help.fmgsuite.com/myrepchat/how-do-i-archive-to-my-email), [MyRepChat: the schedule](https://help.fmgsuite.com/myrepchat/how-do-i-configure-the-schedule-for-when-i-send-archives), [MyRepChat: the layout of the archives](https://help.fmgsuite.com/myrepchat/how-do-i-change-the-layout-of-the-archives-i-send), [MyRepChat: is everything archived?](https://help.fmgsuite.com/myrepchat/how-do-i-know-all-my-messages-are-being-archived)

### O2 calls and texts

**Copy of each text by e-mail** (Automatic)

- Copied: Each text of the recorded numbers as an e-mail of its own, with both numbers and the time. Recorded calls only if you save them from O2's portal and upload them, as the last step says.
- Missed: Texts from before the copy was switched on, and recorded calls, unless you upload them.
- Needed: Business lines at O2 (United Kingdom) with its mobile recording, an administrator of its recording portal, and a mail domain of your own for the archive's address
- Limits: O2 writes the people of the text as sender and receiver of the e-mail, although O2 sends it. The archive keeps it all the same, and may note that nothing proves who sent it.
- Tested with made-up data only. Sources (read on 2026-12-28): [O2 recording: integrations](https://help.recording.virginmediao2.co.uk/docs/focus/admin/admin-account/integrations), [O2 recording: SMS to Email](https://help.recording.virginmediao2.co.uk/docs/focus-api/legacy/sms-email), [Virgin Media O2 Business: unified recording](https://www.virginmediao2business.co.uk/voice-solutions/unified-communications-recording/)

### Quo (formerly OpenPhone)

**Direct connection** (Automatic)

- Copied: Texts with pictures, and all calls with their recordings, transcripts, summaries and voicemail, of all phone numbers of the workspace.
- Missed: Deletions, reactions, comments of the team, and a recording or transcript that Quo finishes more than a day after the call.
- Needed: Owner or administrator of the workspace. The plan decides what there is to copy: on Starter you record by hand, and only voicemail and calls taken by Sona get a transcript. Business and Scale can record every call, and transcribe them all
- Limits: The first copy of many calls can take some hours: every call with a recording needs several requests.
- Tested with made-up data only. Sources (read on 2026-12-28): [API key](https://www.quo.com/docs/2026-03-30/authentication), [Messages](https://www.quo.com/docs/2026-03-30/messages/list-messages), [Calls](https://www.quo.com/docs/2026-03-30/calls/list-calls), [Recordings of a call](https://www.quo.com/docs/2026-03-30/calls/list-recordings-for-a-call)

### Redtail Speak

**Its messages as e-mail files** (Automatic)

- Copied: The texts and chats of Redtail Speak. Redtail delivers them as e-mail files (.eml), and each becomes an entry here.
- Missed: Everything from before the delivery was switched on. Changes and deletions, if Redtail's files don't show them.
- Needed: Redtail Speak with the delivery to an archive. Redtail's support sets it up.
- Limits: Redtail names a rolling retention of 30 days for Speak. So ask for the delivery early, and ask whether older messages can still be delivered.
- Tested with made-up data only. Sources (read on 2026-12-28): [Redtail Speak](https://redtailtechnology.com/speak), [How Redtail Speak delivers its messages (Arctera)](https://docs.arctera.com/us/en/arctera-capture/importers/redtail-speak.html)

### RingCentral

**Texts, faxes and voicemail** (Automatic)

- Copied: Text messages with their pictures, messages between extensions, faxes, and voicemail with its written words, for every extension of the account.
- Missed: What was deleted for good before the next look, a few minutes later. Calls, recordings and team messages are connections of their own.
- Needed: An administrator of the RingCentral account and a free app in its developer console
- Limits: RingCentral keeps up to 200 received faxes and voicemails (in accounts with HIPAA switched on for 30 days only, and never longer than your account is set to), sent faxes for 30 days, and up to 5,000 texts in each folder of a person. What is older is gone there and can't be copied.
- Tested with made-up data only. Sources (read on 2026-12-28): [Message store export](https://developers.ringcentral.com/guide/messaging/message-store/message-exports-report), [Message sync](https://developers.ringcentral.com/guide/messaging/message-store/message-sync), [Make a JWT credential](https://developers.ringcentral.com/guide/getting-started/create-credential), [Rate limits](https://developers.ringcentral.com/guide/basics/rate-limits)

**Calls and call recordings** (Automatic)

- Copied: Every call of the account with its legs, times, numbers and result, and every recording RingCentral still has.
- Missed: Calls nobody recorded come without sound. RingCentral keeps no recording shorter than 30 seconds, and what it has deleted before the first look is gone. Faxes and voicemail come with the connection for texts.
- Needed: An administrator of the RingCentral account and a free app in its developer console
- Limits: RingCentral deletes recordings after 90 days, and the oldest ones above 100,000 in an account, unless yours is set differently. So connect early. It allows about 10 requests a minute, and each recording is one: at most about 14,000 recordings a day the first time. The oldest ones of the last 90 days come first.
- Tested with made-up data only. Sources (read on 2026-12-28): [Call log synchronization](https://developers.ringcentral.com/guide/voice/call-log/sync), [Call recordings](https://developers.ringcentral.com/guide/voice/call-log/recordings), [Archiving your data](https://developers.ringcentral.com/guide/voice/call-log/archival), [Rate limits](https://developers.ringcentral.com/guide/basics/rate-limits)

**Team messages** (Automatic)

- Copied: Every message in every team, group and direct chat of the account, with its files, plus notes, tasks and events. Changed and deleted messages are found within an hour for three days, and once a day for 30 days.
- Missed: A file that couldn't be had: it is tried for 14 days, and only once if the message is older than 30 days. Also what RingCentral deleted by its own rule (after 30, 60 or 90 days) before the first look, reactions, and the wording of a message that was changed twice between two looks. A new message can take an hour or a little more to arrive.
- Needed: An administrator of the RingCentral account, Compliance Exports switched on, and a free app in its developer console
- Limits: RingCentral makes at most 2 exports of a company at the same time, each over six months at most. If it can't make the export of a certain hour, everything around is copied, the connection names the hour, and it is tried again once a day.
- Tested with made-up data only. Sources (read on 2026-12-28): [Compliance export](https://developers.ringcentral.com/guide/team-messaging/manual/compliance-export), [Files of an export](https://developers.ringcentral.com/guide/team-messaging/manual/compliance-export-structure), [The limits of an export, in RingCentral's API description](https://netstorage.ringcentral.com/dpw/api-reference/specs/rc-platform.yml), [Make a JWT credential](https://developers.ringcentral.com/guide/getting-started/create-credential)

### T-Mobile: Mystic Message Archival

**Copy by e-mail or into a folder** (Automatic)

- Copied: The texts and MMS that Mystic Message Archival sends or saves. How its e-mails and files look isn't published: each is kept as it comes, and e-mails and tables are read into single messages where possible.
- Missed: Texts from before the service was switched on, iMessage, RCS and other apps, and what the service leaves out.
- Needed: Business lines at T-Mobile with the service Mystic Message Archival. T-Mobile offers it to authorities first, and to firms
- Tested with made-up data only. Sources (read on 2026-12-27): [T-Mobile: Mystic Message Archival](https://www.t-mobile.com/business/solutions/productivity/message-archiving-platform)

### Twilio

**Direct connection** (Automatic)

- Copied: Messages of the account by text, MMS, WhatsApp, RCS and Facebook Messenger with their files, all calls, and all recordings. The words of a recording come along if Twilio's older transcription made them: that is for voicemail-like recordings of up to two minutes.
- Missed: Messages and calls older than 13 months, messages Twilio never sent, deletions, a text that is blanked later, transcripts of Conversational Intelligence and of Twilio's other newer services, recordings kept in a storage of your own, and sound that Twilio encrypted: it is copied as it is, still encrypted.
- Needed: Your own Twilio account and an API key that may read messages and voice
- Limits: Twilio gives out messages and calls of the last 13 months only. Older ones are only in its own Bulk Export (region United States), without pictures. An older recording is copied without the numbers of its call. Each region of Twilio needs a connection of its own: Ireland has calls and SMS, Australia calls only.
- Tested with made-up data only. Sources (read on 2026-12-28): [Messages](https://www.twilio.com/docs/messaging/api/message-resource), [Media of messages](https://www.twilio.com/docs/messaging/api/media-resource), [Calls](https://www.twilio.com/docs/voice/api/call-resource), [Recordings](https://www.twilio.com/docs/voice/api/recording), [How long messages are given out](https://www.twilio.com/en-us/changelog/messaging-data-availability-updated-to-13-months), [What each region has](https://www.twilio.com/docs/global-infrastructure/regional-product-and-feature-availability), [Restricted API keys](https://www.twilio.com/docs/iam/api-keys/restricted-api-keys)

### WhatsApp Business

**Direct connection** (Automatic)

- Copied: Every message people write to your number, with pictures, sound and files. If several programs answer on the number: also what the others get and send, once your firm allows it in Meta Business Suite. For a number a Meta partner connected with the app: also changes, deletions and what is written in the app.
- Missed: Everything from before the connection. The words of messages that another program sends, unless your firm allows it (step 7). Files that such a program keeps at an address of its own: they are only named. For a number that isn't connected with the app, Meta doesn't pass on changes and deletions. For one that is: group chats, and some messages written with WhatsApp for Windows or on a watch.
- Needed: A number in the WhatsApp Business Platform, a Meta business portfolio and a free app of your own
- Limits: Meta sends a message again for up to 7 days when the archive can't be reached, and keeps files for 7 days: a file that can't be fetched at once is tried again for so long.
- Tested with made-up data only. Sources (read on 2026-12-28): [Webhooks of WhatsApp](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview), [Proof of the address and signature](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint), [Messages written in the app](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_message_echoes), [Several programs on one number](https://developers.facebook.com/documentation/business-messaging/whatsapp/conversation-routing/standby-partners), [Media](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media), [Tokens](https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens)

### Zoom Phone

**Direct connection** (Automatic)

- Copied: Texts with pictures of all people and lines of the account, recorded calls and voicemail, with the words Zoom wrote down of them.
- Missed: Calls nobody recorded, words that Zoom writes down more than 2 days after the call, voicemail in the trash or older than six months at the first copy, faxes, and deletions.
- Needed: Zoom Phone and an administrator. Texts: a paid account. Voicemail, and the sound of recordings: a Business or Enterprise account
- Tested with made-up data only. Sources (read on 2026-12-28): [Texts](https://developers.zoom.us/docs/api/phone/#tag/sms), [Recordings](https://developers.zoom.us/docs/api/phone/#tag/recordings), [Voicemails](https://developers.zoom.us/docs/api/phone/#tag/voicemails)

## Chat and meetings

### Bloomberg (Instant Bloomberg and Bloomberg Message)

**Its daily files, through a computer of your firm** (Automatic)

- Copied: Each chat message of Instant Bloomberg with its room, its time and who was there, each Bloomberg Message with sender, recipients and subject, and the files sent with both. Every daily file is kept whole as well.
- Missed: Everything from before Bloomberg switched the daily files on. Files that Bloomberg delivers more than a day after their message: they are kept, but as files of their own. Who came into a chat and who left it, invitations, earlier messages that are shown again, notes of the system and the words of the disclaimers stand only in the daily files that are kept whole. Bloomberg doesn't publish the inside of its files. If it has changed, the files are kept whole and this page says so.
- Needed: A Bloomberg Anywhere licence, and Bloomberg has to switch the daily files on for your firm. A computer of your firm that is always on and has a fixed internet address: Bloomberg lets only such an address in.
- Limits: The files stay on Bloomberg's server for about 21 to 30 days. If nothing new comes for 5 days, this archive warns you. It doesn't notice a single missing day in the middle of a week. Bloomberg takes an SSH key for two years at most: note the day, and give Bloomberg a new one before it. If Bloomberg gave you a password too, it ends after about 18 months.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [What to ask Bloomberg for, step by step (Comma Compliance)](https://docs.commacompliance.com/guides/bloomberg-chat-setup/), [The files Bloomberg delivers (Enterprise Vault)](https://supportenterprisevault.cloud.com/external/article/100059153/enterprise-vault-capture-bloomberg-confi.html)

### Google Chat

**Direct connection** (Automatic)

- Copied: Messages of spaces, group chats and direct messages of the people you name, with uploaded files, edits and deletions.
- Missed: Chats in which none of the named people takes part. Messages written while the history of a chat was off. Messages deleted before the first copy. The archive looks every 10 minutes: of several edits in between only the last one comes, and a message that is written and deleted in between leaves nothing. Files from Google Drive are only named. Reactions.
- Needed: Google Workspace and its super administrator
- Limits: One connection holds about 3,000 chats. Google allows 3,000 requests a minute for a project.
- Tested with made-up data only. Sources (read on 2026-12-28): [List messages](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/list), [Events of a space](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.spaceEvents/list), [Limits](https://developers.google.com/workspace/chat/limits)

**Google Vault export** (By hand)

- Copied: Chats with people, times, words and files, and the name of the space.
- Missed: What Vault no longer keeps. Messages written while the history of a chat was off. Messages in spaces that belong to another organization. And everything after the export: make a new one from time to time.
- Needed: Google Workspace with Google Vault and an administrator
- Limits: Google deletes an export 15 days after you started it, and stops one that takes longer than 24 hours. If your organization asks for multi-party approval, a second administrator has to agree before the export starts.
- Tested with made-up data only. Sources (read on 2026-12-28): [What is in a Vault export](https://knowledge.workspace.google.com/vault/exports/vault-export-contents), [How to export from Vault](https://knowledge.workspace.google.com/vault/exports/export-data-from-vault)

### HCL Sametime

**Its chat log, as files** (Automatic)

- Copied: The chat log that your Sametime server keeps, as files that your IT exports from it. Every file is kept as it comes. Lists of records (JSON) and tables (CSV) are taken apart into single messages.
- Missed: Everything from before chat logging was switched on, and what the server deleted before the export: it keeps chats for 90 days if nobody changes that. Calls and meetings. What a person deletes: people can delete a message for a day after writing it, and HCL doesn't say whether its words stay in the database. HCL doesn't describe the inside of the chat log, so it may be that the files are only kept whole.
- Needed: A Sametime server of your own with chat logging switched on, and somebody in your IT who may read its database (MongoDB)
- Limits: The server keeps chats for 90 days if nobody changes that.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [HCL Sametime: chat logging](https://help.hcl-software.com/sametime/11.5/admin/configuring_chat_logging_mongodb.html), [HCL Sametime: its database](https://help.hcl-software.com/sametime/latest/admin/mongodb.html), [HCL Sametime: how long it keeps chats](https://help.hcl-software.com/sametime/latest/admin/update_ttl_index.html)

### ICE Chat

**Its daily files, through a computer of your firm** (Automatic)

- Copied: The daily files that ICE makes of your firm's chats, whole, exactly as they come. Each message in them with its time, sender, recipients and chat also becomes an entry of its own.
- Missed: Everything from before ICE switched the files on. ICE doesn't publish what its files look like inside. This archive finds the messages by the names of their fields. If it doesn't, the files wait until you have said on this page which field is what.
- Needed: A contract with ICE for its data services, and ICE has to switch the daily files on. A computer of your firm that is always on and has a fixed internet address: ICE lets only such an address in.
- The service charges: ICE charges a fee for it.
- Limits: ICE makes the files once every 24 hours. If nothing new comes for 5 days, this archive warns you. It doesn't notice a single missing day in the middle of a week.
- Tested with made-up data only. Sources (read on 2026-12-28): [ICE Chat and ICE Voice: what ICE says about archives](https://www.ice.com/publicdocs/ICE_Voice_and_ICE_Chat.pdf), [Setting up the delivery, step by step (Microsoft)](https://learn.microsoft.com/en-us/purview/archive-icechat-data)

### Jive

**Records Retention by e-mail** (Automatic)

- Copied: Each new, changed and deleted document, blog post, discussion, comment, status, event, file and direct message of the community. Jive makes an e-mail of each, and the archive keeps it as an e-mail.
- Missed: What was written before it was switched on. Jive leaves deletions out until you switch them on, and says little about what was deleted. Edits and deletions come as e-mails of their own. Jive's list names no edits for comments on documents and posts.
- Needed: Administrator of Jive Cloud, or of Jive 8.0 or later
- Tested with made-up data only. Sources (read on 2026-12-28): [Jive: understanding Records Retention](https://docs.jivesoftware.com/legal_and_compliance/data_retention_policies/UnderstandingRR), [Jive: what is retained](https://docs.jivesoftware.com/legal_and_compliance/data_retention_policies/RecordsRetentionRetainedEvents), [Jive: settings](https://docs.jivesoftware.com/administering_your_community/configuring_system_properties/ConfiguringRRforSMTP_and_ConfiguringRRforXML)

### LSEG Messenger (Refinitiv, Eikon, Workspace)

**Its compliance files** (Automatic)

- Copied: The compliance files that LSEG makes of your firm's chats, whole, exactly as they come. Where a file holds plain records or a table, each message becomes an entry of its own.
- Missed: LSEG doesn't publish what these files look like inside. So it may be that this archive can't take them apart into single messages and only keeps them whole. Changes and deletions, unless a file names them in a way this archive finds.
- Needed: The compliance feed of LSEG Messenger for your firm, which LSEG switches on
- Limits: Since April 28, 2024 LSEG offers the files as JSON through its Client File Store. The way before that was one XML file a day by FTP.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [LSEG: fetching files from the Client File Store](https://developers.lseg.com/en/article-catalog/article/a-step-by-step-workflow-guide-for-rdp-client-file-store--cfs--ap), [What the export of LSEG Messenger holds (Arctera)](https://docs.arctera.com/us/en/arctera-capture/importers/lseg-messenger.html)

**User Message Feed, by files** (One click now and then)

- Copied: Each message of the people LSEG watches for you, with its time, sender and chat room, also what others write to them, from the moment the feed runs.
- Missed: Everything from before the feed was started, and from the times it stood still. The files sent in a chat: the feed only names them. Who else was in the room. LSEG's own page doesn't say whether changed or deleted messages come too.
- Needed: A service account with the licence for the User Message Feed, an add-on for each person, and a computer of your firm with Java 17 or newer, on which LSEG's program runs all the time. All these accounts have to belong to the same LSEG account (A-Number). Somebody who writes a small Java plugin. It works only for people who use LSEG Messenger over the internet, not over a private line.
- Tested with made-up data only. Sources (read on 2026-12-28): [LSEG: User Message Feed, technical overview](https://www.lseg.com/content/dam/data-analytics/en_us/documents/support/workspace/user-message-feed-tech-overview.pdf), [LSEG: starting and running the feed](https://developers.lseg.com/en/api-catalog/lseg-messenger/lseg-messenger)

### Microsoft Teams chats and channels

**Direct connection** (Automatic)

- Copied: Messages of one-to-one, group and meeting chats of the people you choose, and of all public, private and shared channels, with edits, reactions, deletions, pictures and files.
- Missed: Messages deleted more than 21 days before the first copy, and several edits made between two looks (unless a retention policy keeps them and you switch earlier versions on). Messages of a bot that only one person in the chat can see. Who is in a chat is written down as it is at the time of the copy.
- Needed: An administrator and a Microsoft Teams licence for each person whose messages are copied. It works with Microsoft's ordinary cloud, not with its US Government clouds
- The service charges: Microsoft names no price for these interfaces any more, only the Teams licence.
- Limits: Microsoft keeps the messages of deleted people and teams for 30 days; they are copied as long as they are there. The names of the channels of a deleted team are no longer known.
- Tested with made-up data only. Sources (read on 2026-12-27): [Export content with the Teams export APIs](https://learn.microsoft.com/en-us/microsoftteams/export-teams-content), [Chats: getAllMessages](https://learn.microsoft.com/en-us/graph/api/chats-getallmessages?view=graph-rest-1.0), [Channels: getAllMessages](https://learn.microsoft.com/en-us/graph/api/channel-getallmessages?view=graph-rest-1.0), [Channels: getAllRetainedMessages](https://learn.microsoft.com/en-us/graph/api/channel-getallretainedmessages?view=graph-rest-1.0)

### Skype for Business Server

**Export of its archiving database** (One click now and then)

- Copied: The chats and the chat parts of meetings that the server's own archiving has kept, also from the past. The server exports them as e-mail files (.eml), and each becomes an entry here.
- Missed: Calls, video and shared screens. Persons and times for which archiving was switched off on the server. Chats in Skype for Business Online: Microsoft has ended that service.
- Needed: A Skype for Business Server or Lync Server of your own with archiving switched on, and somebody in the group RTCUniversalServerAdmins
- Limits: If your server clears its archive by itself, it keeps chats for only 14 days, unless somebody changed that. Microsoft now supports only the Subscription Edition of this server.
- Tested with made-up data only. Sources (read on 2026-12-28): [Microsoft: Export-CsArchivingData](https://learn.microsoft.com/en-us/powershell/module/skypeforbusiness/export-csarchivingdata?view=skype-ps), [Microsoft: how long the server keeps chats](https://learn.microsoft.com/en-us/powershell/module/skypeforbusiness/set-csarchivingconfiguration?view=skype-ps)

### Skype, private

**An export you already have** (By hand)

- Copied: The messages of all chats and groups, sent and received, with edits, the list of calls with their length, and the pictures and files if they are in the same export.
- Missed: Everything that isn't in your export. Of an edited or deleted message, the words from before. The sound of calls that weren't recorded.
- Needed: An export that you saved. Microsoft closed Skype in May 2025.
- Limits: Microsoft's page gave the time until June 2026 to ask for an export, so a new one is most likely no longer possible. It never described the layout of the file, so the original is always kept too. If you exported conversations and files apart from each other, put both packages in together: then the files stand with their messages. Without the package with the files, the messages only name them. If more than one person brings such exports, use one connection for each, or by Upload one account name for each.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Microsoft: export your Skype data](https://support.microsoft.com/en-us/skype/how-do-i-export-or-delete-my-skype-data-84546e00-2fef-4c45-8ef6-3a27f83242cc)

### Slack

**Direct connection** (Automatic)

- Copied: Messages of all public channels, and of the private channels, group chats and direct messages of the person who installs the app, with answers in threads, files and edits. Deletions too, if the signing secret is given.
- Missed: Private channels and direct messages in which this person doesn't take part. An edit older than 2 days, a new answer in a thread older than 30 days, and deletions, if the signing secret isn't given. Reactions.
- Needed: A workspace in which you may install an app of your own
- Limits: One connection holds about 3,000 channels and chats. Slack answers about 50 questions a minute, and each look asks for every channel: with 1,000 channels a look takes about 20 minutes. On the free plan Slack hides messages and files older than 90 days and deletes them after one year.
- Tested with made-up data only. Sources (read on 2026-12-27): [conversations.history](https://docs.slack.dev/reference/methods/conversations.history/), [conversations.replies](https://docs.slack.dev/reference/methods/conversations.replies/), [Limits](https://docs.slack.dev/apis/web-api/rate-limits/), [Checking the signature](https://docs.slack.dev/authentication/verifying-requests-from-slack/)

**Slack's export file** (By hand)

- Copied: All messages in the export with people, times and threads. An export of all channels and conversations also holds private channels and direct messages.
- Missed: The files and canvases themselves: the export holds only links to them, which are kept as text. On the free plan everything older than 90 days. Everything after the export.
- Needed: An owner or administrator. For private channels and direct messages the Business+ or Enterprise plan, and Slack has to agree first (see the steps)
- Tested with made-up data only. Sources (read on 2026-12-27): [Export your workspace data](https://slack.com/help/articles/201658943-Export-your-workspace-data), [How to read Slack data exports](https://slack.com/help/articles/220556107-How-to-read-Slack-data-exports)

### Symphony

**Direct connection** (Automatic)

- Copied: Every file of the content export, as Symphony made it: all messages, rooms and files of the company. With the PGP key of the export, files that hold up to 250 MB are opened too. Messages in the EML format then stand by themselves; of the other formats each file can be searched by its words.
- Missed: Messages of a day before Symphony has made its export. What your company left out of the export. Without the PGP key nothing can be searched, and larger files stay locked in any case, and say so. Edits and deletions only as far as the export shows them.
- Needed: Symphony of a company, with the content export turned on, and an administrator
- Limits: Symphony names no limit for these requests. It doesn't describe in public what its own two formats (Symphony and Actiance) look like inside.
- Tested with made-up data only. Sources (read on 2026-12-27): [Content export files](https://rest-api.symphony.com/main/content-export-files), [List of the files](https://rest-api.symphony.com/main/content-export-files/list-files), [Sign-in with a key](https://docs.developers.symphony.com/bots/authentication/rsa-authentication)

### Telegram

**Telegram Desktop's export** (By hand)

- Copied: The messages of all chats you choose, or of a single one, with answers, forwards, polls and calls as a list, and the pictures, films and files you tick.
- Missed: In public groups and channels Telegram's page promises only your own messages. Secret chats, what was deleted, and everything after the export. Contacts, stories and the list of devices aren't taken apart; they stay in the original file.
- Needed: Your own Telegram account and the program Telegram Desktop
- Limits: Only the format JSON is read, not HTML. Export the whole account each time, or single chats each time: the file of a single chat doesn't say whose account it is, so the same message is stored once for each way.
- Tested with made-up data only. Sources (read on 2026-12-28): [Telegram: fields of the export](https://core.telegram.org/import-export), [Telegram: export of chats](https://telegram.org/blog/export-and-more)

### Webex

**Messages** (Automatic)

- Copied: Every message of the organization's people in spaces, direct chats and meetings, with its files, each change and each deletion, and texts sent with Webex Calling.
- Missed: A file that Webex found harmful or doesn't give out in 14 days of trying is named as missing. What happened more than 90 days ago, unless the organization has the Pro Pack for Control Hub, and messages that other organizations' people wrote in their own spaces.
- Needed: A person with the role Compliance Officer, and a free integration on the Webex developer page
- Limits: Files that Webex can't check for viruses, such as locked ones, are copied too: open them with care. Webex allows about 300 requests a minute.
- Tested with made-up data only. Sources (read on 2026-12-27): [Events and archiving](https://developer.webex.com/compliance/docs/compliance-events), [Compliance officer](https://developer.webex.com/compliance/docs/compliance-officer), [List of events](https://developer.webex.com/admin/docs/api/v1/events), [Integrations](https://developer.webex.com/admin/docs/integrations)

**Recordings and calls** (Automatic)

- Copied: Cloud recordings of meetings and of calls with their transcripts, also those a person threw away as long as Webex still has them, and the record of every Webex Calling call.
- Missed: Meetings and calls nobody recorded, a transcript that is ready more than 2 days after the recording, recordings on a person's own computer, recordings that Webex has deleted already (by default after 360 days, and 30 days after somebody threw them away), and call records older than 90 days without the Pro Pack for Control Hub.
- Needed: A person with the role Compliance Officer, and a free integration on the Webex developer page
- Limits: Webex allows about 300 requests a minute.
- Tested with made-up data only. Sources (read on 2026-12-27): [Recordings](https://developer.webex.com/admin/docs/api/v1/recordings), [Recordings of calls](https://developer.webex.com/calling/docs/api/v1/converged-recordings), [Compliance officer](https://developer.webex.com/compliance/docs/compliance-officer), [Scopes for meetings](https://developer.webex.com/docs/meetings)

### WeCom

**WeCom's chat archive, with a small program on your own server** (Automatic)

- Copied: Chats of the people you chose in WeCom with others in your company and with their WeChat contacts: words, pictures, voice messages, files, withdrawn messages, and recorded calls.
- Missed: Chats from before you switched on WeCom's chat archive, and everything older than five days when the program first runs. Chats of customers who haven't agreed to it. The names of people, unless you write them into a file.
- Needed: WeCom's chat archive (会话内容存档), an administrator of WeCom, and a server of your own with a fixed internet address
- The service charges: WeCom may charge for its chat archive. Its pages for developers name no price, so ask WeCom
- Limits: WeCom gives out only the last five days, so the program has to run every hour. WeCom allows its use only through its own SDK, which you download from WeCom; this program doesn't contain it.
- Tested with made-up data only. Sources (read on 2026-12-27): [WeCom: get chat content](https://developer.work.weixin.qq.com/document/path/91774), [WeCom: before you start](https://developer.work.weixin.qq.com/document/path/91361)

### WhatsApp, private

**Export chat** (By hand)

- Copied: One chat or group for each file: the messages with names and times, and the pictures, films, voice messages and documents that WhatsApp puts beside them.
- Missed: All chats you don't export, older messages and files that WhatsApp leaves out of a long chat, reactions, messages to be seen only once, and everything after the export. Words that were deleted or replaced before the export.
- Needed: The WhatsApp app on your phone
- Limits: WhatsApp doesn't describe the layout of the file, and it differs with the language of the phone, so the original file is always kept too. The messages have no numbers: a message that was edited, or a chat that was renamed since the last export, is stored once more. Times are those of the phone, on many phones only to the minute; the archive reads them in the time zone of its settings. If a file doesn't show which number is the day and which is the month, it isn't guessed: the page Upload asks you, and in the other ways the archive tells you what to do. A text file that was cut off can't be recognized as such, so send the ZIP file where you can: damage to a ZIP file is noticed. A chat may have up to 1,000,000 messages. If more than one person brings such exports, use one connection for each, or by Upload one account name for each. Otherwise two people's chats with the same contact become one.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [WhatsApp: export a chat on Android](https://faq.whatsapp.com/1180414079177245/?cms_platform=android), [WhatsApp: export a chat on iPhone](https://faq.whatsapp.com/1180414079177245/?cms_platform=iphone), [WhatsApp: restricted chat](https://faq.whatsapp.com/715385484388016/)

### Zendesk

**Direct connection** (Automatic)

- Copied: All tickets with every reply and internal note, their files, and calls of Zendesk Talk that are in a ticket with their recording, and a note when a ticket is deleted.
- Missed: Files and recordings on the server of another company that asks for a sign-in of its own, side conversations, the help center, chats that never became a ticket, what a reply said before it was blacked out between two looks, and tickets that were deleted before the first copy.
- Needed: Zendesk Support or Suite and an administrator
- Limits: Zendesk shows changes after one minute and lets the list be asked for 10 times a minute, so the first copy of a large account takes a while.
- Tested with made-up data only. Sources (read on 2026-12-27): [Changed tickets](https://developer.zendesk.com/api-reference/ticketing/ticket-management/incremental_exports/), [Comments](https://developer.zendesk.com/api-reference/ticketing/tickets/ticket_comments/), [Files](https://developer.zendesk.com/api-reference/ticketing/tickets/ticket-attachments/), [Sign-in of an app](https://developer.zendesk.com/api-reference/ticketing/oauth/grant_type_tokens/), [Limits](https://developer.zendesk.com/api-reference/introduction/rate-limits/)

## Social media

### BombBomb

**Direct connection** (Automatic)

- Copied: The videos of the person whose key it is with title and description, the video files, the words of the videos, the e-mail templates with their content, and the list of the e-mails with name and subject. A note when a video is deleted.
- Missed: The content of an e-mail that was made without a template, to whom and when an e-mail was sent, answers and comments of viewers, who watched a video, forms and lists of contacts, and the videos of colleagues, who each need a connection of their own. Keep the sent e-mails through your mailbox.
- Needed: BombBomb with the API key for integrations. The price page names integrations only from the plan Pro on; ask BombBomb if you have Core
- Limits: BombBomb's description names all requests but shows no whole answers, and doesn't say how the key of the profile is sent. The archive sends it the usual way, as a bearer token. If BombBomb refuses it, or an answer looks different than expected, the test and the connection say so.
- Tested with made-up data only. Sources (partly read on 2026-12-27): [Description of the interface](https://api.bombbomb.com/v2/spec), [BombBomb for developers](https://developer.bombbomb.com/)

### Facebook Page and Messenger

**Direct connection** (Automatic)

- Copied: Everything written on your Page: posts with pictures and videos, comments and answers. And the chats of the Page in Messenger, both sides, with files.
- Missed: The words of older chats: Meta gives only the newest 20 messages of each chat, and all new ones from the connection on. If more than 20 new ones come in one chat while the webhook is off, the archive keeps a note for each one whose words are lost. Also chats in the folder Requests in which nobody wrote for 30 days, reactions, and what was deleted before the archive saw it. That a chat message was deleted is told only by the webhook.
- Needed: A Page you manage and a free app of your own. For chats with people who have no role in your app, Meta has to review the app first.
- The service has to review your app first. Until then, keep it by picture or upload.
- Limits: Meta gives about 600 posts a year. Changed messages, and changes and new comments on posts older than 14 days, come in only by the webhook of steps 4 and 5. Meta switches that webhook off when the archive doesn't answer for an hour; the archive switches it on again at its next look, once an hour.
- Tested with made-up data only. Sources (read on 2026-12-27): [Posts of a Page](https://developers.facebook.com/docs/graph-api/reference/page/feed/), [Comments](https://developers.facebook.com/docs/graph-api/reference/object/comments), [Conversations](https://developers.facebook.com/docs/graph-api/reference/page/conversations/), [Webhooks of a Page](https://developers.facebook.com/docs/graph-api/webhooks/reference/page/), [Webhooks of Messenger](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks), [Long-lived tokens](https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived/)

**Meta's export file** (By hand)

- Copied: Posts, comments and stories of your profile with pictures and videos, and the chats of Messenger that aren't end-to-end encrypted, since they began, also those with people who have no part in your app.
- Missed: Everything after the export. Chats with end-to-end encryption, unless you add their own export (see the steps).
- Needed: Your own profile at Facebook. For a Page, switch to the Page first.
- Limits: Meta keeps a finished export for 4 days. It doesn't describe the layout of its files, so the original files are always kept too. A message whose picture is in a ZIP file you didn't put in only names it; it gets the picture when you put in all of them together. If you enter an account by Upload, enter the same one for all of them. If more than one person brings such exports, use one connection for each, or by Upload one account name for each. The posts have no numbers, so the posts of two people would be mixed. Two posts of the same second that lie in two ZIP files can stand in the archive as two versions of one post.
- Tested with made-up data only. Sources (not read, or it did not open): [Export your Facebook information](https://www.facebook.com/help/212802592074644), [Export your Messenger data](https://www.facebook.com/help/messenger-app/713635396288741)

### Instagram

**Direct connection** (Automatic)

- Copied: Everything on a business or creator account: posts, reels and stories with pictures and videos, comments and answers, and the messages (Direct) with one person each, both sides, with files.
- Missed: The words of older chats: Meta gives only the newest 20 messages of each chat, and all new ones from the connection on. If more than 20 new ones come in one chat while the webhook is off, the archive keeps a note for each one whose words are lost. Also group chats, message requests that have been quiet for 30 days, live videos, stories you reshared, videos with music from Instagram's library, stories older than a day, reactions, and what was deleted before the archive saw it. That a chat message was deleted is told only by the webhook.
- Needed: A public business or creator account and a free app of your own. For new comments at once, and for messages if some are missing, Meta has to review the app first. For the webhook, a business that Meta has checked (Business Verification).
- The service has to review your app first. Until then, keep it by picture or upload.
- Limits: Meta gives the newest 10,000 posts. New comments on posts older than 14 days come in only by webhook, and Meta sends those only after its review of the app. Meta switches the webhook off when the archive doesn't answer for an hour; the archive switches it on again at its next look, once an hour. After a pause of 60 days the token has to be made anew.
- Tested with made-up data only. Sources (read on 2026-12-27): [Access levels](https://developers.facebook.com/documentation/instagram-platform/overview), [Token and account](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/get-started), [Posts](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media), [Comments](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-media/comments), [Conversations](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/conversations-api), [Webhooks](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup)

**Meta's export file** (By hand)

- Copied: Posts, reels, stories and your own comments with pictures and videos, and all chats since they began. It works with a personal account too.
- Missed: Comments that others wrote on your posts, and everything after the export.
- Needed: Your own account at Instagram
- Limits: Meta keeps a finished export for 4 days. It doesn't describe the layout of its files, so the original files are always kept too. A message whose picture is in a ZIP file you didn't put in only names it; it gets the picture when you put in all of them together. If you enter an account by Upload, enter the same one for all of them. If more than one person brings such exports, use one connection for each, or by Upload one account name for each. The posts have no numbers, so the posts of two people would be mixed. Two posts of the same second that lie in two ZIP files can stand in the archive as two versions of one post.
- Tested with made-up data only. Sources (not read, or it did not open): [Export your information from Instagram](https://help.instagram.com/181231772500920), [Export your information from Meta](https://www.facebook.com/help/212802592074644)

### TikTok

**Direct connection** (Automatic)

- Copied: The public videos of your own profile with title, words, preview picture and address, a new version when the words change, and a note when a video is deleted or no longer public.
- Missed: The video files, comments, direct messages, private videos, and photo posts if TikTok doesn't list them. Direct messages, your own comments and the links to your files come with TikTok's export file.
- Needed: Your own TikTok account, and an app of your own at TikTok for Developers, in its test mode or reviewed by TikTok
- The service has to review your app first. Until then, keep it by picture or upload.
- Limits: The steps use TikTok's test mode, the sandbox. It is made for trying out an app, works for up to 10 accounts, and TikTok doesn't promise that it stays. If it ends, TikTok has to review your app, and the videos are then copied once more, because TikTok names a profile differently for each app. TikTok's export file and the browser button need no app. The sign-in renews itself as long as the archive runs at least once in 180 days. TikTok's other interface, which hands over whole accounts, is only for approved apps and for people in Europe.
- Tested with made-up data only. Sources (read on 2026-12-27): [List of videos](https://developers.tiktok.com/docs/en/tiktok-api-v2-video-list), [Sign-in](https://developers.tiktok.com/docs/en/oauth-user-access-token-management), [The test mode (sandbox)](https://developers.tiktok.com/docs/en/add-a-sandbox), [Limits](https://developers.tiktok.com/docs/en/tiktok-api-v2-rate-limit)

**TikTok's export file** (By hand)

- Copied: Your direct messages from both sides, your own comments, and the list of your posts with title and time. It costs nothing.
- Missed: Pictures and videos: the export has only links to your own posts, and these run out. Comments of others, and everything after the export.
- Needed: Your own TikTok account
- Limits: TikTok can need some days to make the file, and keeps it for a short time only. It names its parts but doesn't describe the layout of the file, so the original file is always kept too. The names of the buttons can differ a little. If more than one person brings such exports, use one connection for each, or by Upload one account name for each.
- Tested with made-up data only. Sources (not read, or it did not open): [Request your data](https://www.tiktok.com/support/faq_detail?id=7543597460594285112), [What is in the export](https://developers.tiktok.com/docs/en/data-portability-data-types)

### Vidyard

**Direct connection** (Automatic)

- Copied: All videos of the account with title, description and notes, the video files, and captions with their words. A note when a video is deleted.
- Missed: Who watched a video, comments and answers of viewers, to whom a video was sent, the pages around a video, and what a title said before it was changed between two looks.
- Needed: Vidyard with the plan Enterprise, and an administrator whose team may edit integrations and API tokens
- Tested with made-up data only. Sources (read on 2026-12-27): [Videos](https://developer.vidyard.com/apidoc/api_videos.html), [Video files](https://developer.vidyard.com/apidoc/api_video_files/files.html), [Captions](https://developer.vidyard.com/apidoc/api_video_captions/index.html), [Make a token](https://knowledge.vidyard.com/hc/en-us/articles/360009875814)

### Vimeo

**Direct connection** (Automatic)

- Copied: All videos of the account with title, description and who may see them, the video files, all comments with their answers, and captions with their words. A note when a video is deleted.
- Missed: What a title or a comment said before it was changed between two looks, live chats, preview pictures, folders and showcases, versions of a video file from before the first copy, and files of videos that Vimeo has put into cold storage.
- Needed: A Vimeo account and its owner. Vimeo gives the video files only with the plans Professional, Studio or Enterprise, and of the older plans with Standard or higher. Titles, comments and captions come with every plan
- Limits: Comments of a new video are read each day, those of an older one each week, and at once when their number changes.
- Tested with made-up data only. Sources (read on 2026-12-27): [Videos](https://developer.vimeo.com/api/reference/videos), [Access token](https://developer.vimeo.com/api/authentication), [Limits](https://developer.vimeo.com/guidelines/rate-limiting)

### Viva Engage

**Direct connection** (Automatic)

- Copied: Posts, answers and private messages of the whole network, each version of an edited message, deletions, and files that Viva Engage itself stores.
- Missed: Files kept in SharePoint, as in all networks in native mode: the connection for SharePoint copies them. Files of an hour in which more than 500 MB were uploaded are named as missing. Drafts, reactions, and external networks, which need their own connection.
- Needed: Microsoft 365 and a verified administrator of the network
- Limits: Copied once a day, because the export is made for that.
- Tested with made-up data only. Sources (read on 2026-12-27): [Network data export](https://learn.microsoft.com/en-us/rest/api/yammer/network-data-export), [Registering an app](https://learn.microsoft.com/en-us/rest/api/yammer/app-registration), [Limits](https://learn.microsoft.com/en-us/rest/api/yammer/rest-api-rate-limits)

### X

**Direct connection** (Automatic)

- Copied: Your own posts, replies and reposts with pictures and videos, posts that mention you, and direct messages, both sides (until January 1, 2027 for chats that X upgrades).
- Missed: Chats that X encrypts from end to end: from January 1, 2027 that is every chat between two people who set up X Chat. This program can't read them: X hands them out only encrypted, and opening them needs the keys of your account. Also your likes, deleted posts, and the full words of long posts you repost.
- Needed: A free developer account at X with credit on it, and an app of your own
- The service has to review your app first. Until then, keep it by picture or upload.
- The service charges: X charges for what is read: $0.001 for each of your posts and each mention, $0.005 for each picture or video in them and in messages, $0.010 for each direct message and for each person whose name is looked up. Example for a month with 100 posts, 100 mentions by 50 people and 200 messages: about $3, and 50 cents more for every 100 pictures. The first copy of 3,200 posts costs about $3 without pictures, and about $19 if each has one. The price of $0.001 holds only if the account you copy also owns the app; otherwise a post or mention costs $0.005. Set a spending limit in X's Developer Console.
- Limits: If the copy of older messages is interrupted for so long that X has forgotten the place, it begins again with the newest message, and X can charge for the messages of the last 30 days once more. X gives the newest 3,200 posts, the newest 800 mentions and the direct messages of the last 30 days. For everything before, use X's data archive once. X's rules ask you to delete or change your copy when a post or message is deleted or changed at X. The archive doesn't do that by itself. X's data archive doesn't use this way.
- Tested with made-up data only. Sources (read on 2026-12-27): [Prices](https://docs.x.com/x-api/getting-started/pricing), [Your posts](https://docs.x.com/x-api/users/get-posts), [Mentions](https://docs.x.com/x-api/users/get-mentions), [Direct messages](https://docs.x.com/x-api/direct-messages/lookup/introduction), [End of unencrypted chats](https://docs.x.com/xchat/migrate-from-legacy-dms), [Sign-in](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code), [X's rules for programs](https://docs.x.com/developer-terms/policy)

**X's data archive** (By hand)

- Copied: All your posts since the account began, with pictures and videos, and your direct messages. It costs nothing.
- Missed: Posts of others that mention you, chats that are encrypted from end to end, and everything after the day you asked for the archive.
- Needed: Your own account at X
- Limits: X can take some days to make the archive, and makes a new one only after some time. If the archive comes in several ZIP files, put all of them in together. If you enter an account by Upload, enter the same one for all of them.
- Tested with made-up data only. Sources (not read, or it did not open): [How to download your X archive](https://help.x.com/en/managing-your-account/how-to-download-your-x-archive)

### YouTube

**Direct connection** (Automatic)

- Copied: The videos of your own channel with title, description, preview picture and who may see them, a new version when these change, and all comments and answers on your public videos, with their pictures.
- Missed: The video files, which Google gives only through Google Takeout. Comments on unlisted, private and members-only videos, because Google gives them only with a right that could also write. Comments waiting for approval, chats during live videos, subtitles, deletions, and posts on the Posts tab. An answer to an old comment is found within a week.
- Needed: A Google account with a channel, and a free project in the Google Cloud console
- Limits: Google allows 10,000 units a day. A look costs one unit for 50 videos or 100 comments. YouTube's rules let a program keep most of what it reads this way for only 30 days; then it has to be deleted or read anew. The archive keeps old versions and deletes nothing, so this may not fit those rules. Google Takeout doesn't use this way.
- Tested with made-up data only. Sources (read on 2026-12-27): [Videos](https://developers.google.com/youtube/data/reference/rest/v3/videos/list), [Comments](https://developers.google.com/youtube/data/reference/rest/v3/commentThreads/list), [Daily limits](https://developers.google.com/youtube/data/determine_quota_cost), [YouTube's rules for programs](https://developers.google.com/youtube/terms/developer-policies)

**Google Takeout** (By hand)

- Copied: The video files as you uploaded them, and the tables Google puts beside them. They are stored as they are.
- Missed: Everything after the day you made the export.
- Needed: A Google account with a channel
- Tested with made-up data only. Sources (not read, or it did not open): [How to download your Google data](https://support.google.com/accounts/answer/3024190)

## Calls and recordings

Archive Suite records no calls itself. It copies recordings that another service made. In some states everyone on the call has to agree before it is recorded. Check that your phone or meeting service tells people.

### 8x8

**Direct connection** (Automatic)

- Copied: Recordings of calls and meetings, screen recordings, voicemail, transcripts, summaries, and surveys after calls, of 8x8 Work and the Contact Center.
- Missed: Texts and chats, because 8x8 offers no interface for them: a super administrator can export them by hand in the Admin Console, under Audit Management with Generate Archive. Also faxes, calls nobody recorded, recordings in cold storage until you restore them, and deletions.
- Needed: 8x8 Work or Contact Center with recording, and a super administrator
- Limits: 8x8 deletes recordings after the time in the storage policy of the Admin Console, 30 days or less unless more storage was bought. The first copy brings only what is still there, so don't pause this connection for longer than that. 8x8 doesn't describe the layout of its transcripts, so the original files are always kept too.
- Tested with made-up data only. Sources (read on 2026-12-27): [Files of the Cloud Storage Service](https://developer.8x8.com/analytics/docs/cloud-storage-service-objects), [Regions](https://developer.8x8.com/analytics/docs/cloud-storage-service-regions), [Sign-in of an app](https://developer.8x8.com/analytics/docs/oauth-authentication-for-8x8-xcaas-apis), [How to get API keys](https://developer.8x8.com/analytics/docs/how-to-get-api-keys), [Export of chats and texts by hand](https://help.8x8.com/docs/audit-user-conversations-in-8x8-admin-console), [How long recordings are kept](https://help.8x8.com/documentation/docs/8x8-storage-policy-types)

### Airbus critical communications (Tactilon, Agnet)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Airbus exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out. Position reports and status messages of the radios.
- Needed: A recording system beside it that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-27): [Airbus: critical communications](https://www.criticalcommunications.airbus.com/en)

### Aircall

**Direct connection** (Automatic)

- Copied: All calls of the last six months and all new ones, with recordings, voicemail, transcripts, notes and tags. New texts, group texts and WhatsApp messages with their files.
- Missed: Texts from before the connection, a file of a text whose address at Aircall has run out before it was fetched (the text is kept and says so), calls older than six months, deletions, and texts that Aircall couldn't deliver to the archive.
- Needed: Administrator of Aircall. Transcripts need a plan that has them
- Limits: If the archive can't be reached, Aircall tries a text up to 50 times and then switches the webhook off; the archive switches it on again at its next look. Aircall keeps trying the texts that failed for 12 more hours; what comes in a longer outage is lost. Aircall doesn't sign its messages: it puts a secret word into each, which proves the sender but not that nothing was changed on the way. Aircall hands out calls of the last six months only. For older ones, ask Aircall's support for a one-time export. Its key has all rights; keys with fewer rights don't exist.
- Tested with made-up data only. Sources (read on 2026-12-27): [Aircall API](https://developers.aircall.io/api-references)

### Alcatel-Lucent Enterprise

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Alcatel-Lucent exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: OmniPCX RECORD Suite or another recorder that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Alcatel-Lucent: OmniPCX RECORD Suite](https://www.al-enterprise.com/en/products/applications/omnipcx-record-suite), [Alcatel-Lucent: data sheet of OmniPCX RECORD Suite](https://www.al-enterprise.com/-/media/assets/internet/documents/omnipcx-record-suite-datasheet-en.pdf)

### Any phone system: recordings

**Audio files with call details** (Automatic)

- Copied: The audio files and the call details beside them: caller, called number, start, length.
- Missed: What the phone system doesn't write into its files.
- Needed: A phone system that can export recordings with a CSV, JSON or XML file
- Tested with made-up data only. Sources (read on 2026-12-28): [Amazon S3: uploading objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/upload-objects.html)

### ASC (Recording Insights, Neo)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of ASC exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: ASC Recording Insights with one of its packages for the export ("Data Export Public"), or ASC's own system in your house
- The service charges: ASC sells the export in packages of 500 GB a month.
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (read on 2026-12-27): [ASC Recording Insights: service description](https://www.asctechnologies.com/fileadmin/downloads/rechtliches-partner-eu/recording_insights/10_Service_Description_Recording_Insights.pdf)

### Auronix

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Auronix exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out. WhatsApp chats, SMS and e-mails that run through Auronix. Its site no longer names any recording of calls.
- Needed: Auronix's support to export the recordings with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Auronix](https://www.auronix.com/)

### Avaya (Aura, IP Office)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Avaya exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out. The call details of Avaya Session Manager alone say who called whom, but hold no audio.
- Needed: Avaya IP Office with Voicemail Pro and Media Manager, or for Avaya Aura a recording system that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there. IP Office Media Manager deletes recordings after 180 days if nobody changes it, and earlier when its disk is full.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Avaya Session Manager: call details as files](https://support.avaya.com/css/public/documents/101087731), [Avaya IP Office: Media Manager](https://documentation.avaya.com/en-us/home/bundle/ip-office/ipofficemediamanager/ip-office-media-manager.html), [Avaya IP Office: how long recordings are kept](https://documentation.avaya.com/en-us/home/bundle/ip-office/ipofficemediamanager/media-manager-settings/media-manager-configuration-settings.html)

### Avtec Scout (Motorola Solutions)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Avtec Scout exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A recording system beside it that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Motorola Solutions: Avtec Scout](https://www.motorolasolutions.com/en_us/products/dispatch/dispatch-consoles/avtec-scout.html), [Motorola Solutions: brochure of Avtec Scout, with the recorders](https://www.motorolasolutions.com/content/dam/msi/docs/products/command-center-software/avtec-scout-brochure.pdf)

### Calabrio ONE

**Bulk Contact Export** (Automatic)

- Copied: The contacts you choose in Calabrio ONE: recorded calls and screens, with caller, called number, agent, team, time and length, and the transcripts if you switch them on.
- Missed: Root recordings, which Calabrio's export doesn't take. Everything in a recycled contact except its number. The words of chats, texts and e-mails, unless they stand in a transcript. Contacts without a recording: Calabrio counts them as invalid and doesn't export them. That can be all chats, texts and e-mails. How Calabrio names the files isn't published: a file whose name doesn't hold the number of its contact is kept without the details. A transcript whose contact isn't in the list, in a ZIP file without folders, stays inside that file, and its words can't be searched.
- Needed: The right Bulk Contact Export in Calabrio ONE, and somebody who may make an S3 bucket in the AWS account of this archive
- The service charges: AWS charges a little for the second bucket and for each GB that AWS DataSync copies
- Limits: Up to 1,000 contacts a day. For more, Calabrio asks for its Advanced Bulk Contact Export license. With its level Performance: up to 10,000 an export and 40,000 a day. With more than 10,000 contacts a day, make several exports at different times. A scheduled export runs weekly or monthly, on the days you choose. This archive reads up to 20,000 waiting files in one go; if there are more, it stops and tells you. An export of 1,000 contacts has about 2,000. The recordings and their list have to arrive within a day of each other.
- Tested with made-up data only. Sources (read on 2026-12-28): [Calabrio ONE: export contacts in bulk](https://help.calabrio.com/doc/Content/user-guides/recordings/exporting-bulk-contacts.htm), [Calabrio ONE: external storage](https://help.calabrio.com/doc/Content/user-guides/application-management/external-storage.htm), [Calabrio ONE: find contacts](https://help.calabrio.com/doc/Content/user-guides/recordings/recordings.htm), [Calabrio ONE: which contacts were exported](https://help.calabrio.com/doc/Content/user-guides/application-management/bulk-contacts-export-monitoring.htm)

### Cisco BroadWorks (BroadSoft)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of BroadWorks exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A recorder that your phone provider connects to BroadWorks, and that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-27): [Cisco BroadWorks](https://www.cisco.com/c/en/us/products/unified-communications/broadworks/index.html)

### Cisco Unified Communications Manager

**Call details (CDR files) by SFTP** (Automatic)

- Copied: Each call: caller, dialled number, number reached, devices, start, length, and why it wasn't answered. A call that was transferred or forwarded has one entry for each part, and they stand together. Files about the sound quality (CMR) are kept as they are.
- Missed: The sound of the calls: see the way "Recordings". Jabber chats: see the way "Jabber chats". Calls from before the call details were switched on. Unanswered calls, unless you switch them on.
- Needed: An administrator of Cisco Unified Communications Manager, and an SFTP server of your firm with a user name and a password
- Limits: Cisco sends the files every minute if you don't change it, to up to eight servers (three in older releases). That can be up to 2,880 files a day for each of your Cisco servers that handles calls. If there are more than 20,000 files in the folder on your server, this archive stops and tells you. If no file comes for 4 days, it warns you. Cisco supports release 14 only until April 30, 2027. When you change to release 15, look afterwards whether files still arrive.
- Tested with made-up data only. Sources (read on 2026-12-28): [Cisco: settings for call details](https://www.cisco.com/c/en/us/td/docs/voice_ip_comm/cucm/callReportingBillingAdmin/15/cucm_b_reporting-billing-administration-guide-15/cucm_b_reporting-and-billing-administration-guide_chapter_01011.html), [Cisco: CDR Management, billing servers](https://www.cisco.com/c/en/us/td/docs/voice_ip_comm/cucm/admin/12_5_1SU1/cucm_b_serviceability-admin-guide-1251su1/cucm_b_serviceability-admin-guide-1251su1_chapter_0110.html), [Cisco: CDR on Demand and billing servers](https://developer.cisco.com/site/sxml/discover/overview/cdr/), [Cisco: maintenance guides, with the Call Reporting and Billing Administration Guide](https://www.cisco.com/c/en/us/support/unified-communications/unified-communications-manager-callmanager/products-maintenance-guides-list.html)

**Recordings from your recording system** (Automatic)

- Copied: The audio files your recording system exports, with the call details beside them: caller, called number, start, length.
- Missed: What your recording system doesn't record or doesn't write into its files. Cisco Unified Communications Manager sends the sound of a call to a recording system, but keeps no recordings itself.
- Needed: A recording system for your Cisco phones that can export the audio with a CSV, JSON or XML file
- Limits: Cisco supports release 14 only until April 30, 2027. When you change to release 15, look afterwards whether recordings still arrive.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Cisco: maintenance guides](https://www.cisco.com/c/en/us/support/unified-communications/unified-communications-manager-callmanager/products-maintenance-guides-list.html)

**Jabber chats from your own compliance database** (Automatic)

- Copied: Each chat message in the files you export from the database: time, sender, recipient, words, conversation.
- Missed: Chats from before Cisco wrote them into the database, and everything the export leaves out. Files sent in Jabber, unless they are exported too: then they are kept as files of their own.
- Needed: Cisco IM and Presence with its Message Archiver and a database of your firm (PostgreSQL, Oracle or, in newer releases, Microsoft SQL Server), and somebody who looks after this database
- Limits: Cisco supports release 14 only until April 30, 2027. When you change to release 15, look afterwards whether new messages still arrive.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Cisco: Message Archiver](https://www.cisco.com/c/en/us/td/docs/voice_ip_comm/cucm/im_presence/im_compliance/12_5_1/cup0_b_im-compliance-guide/cup0_b_im-compliance-guide-1251_chapter_01.html), [Cisco: the tables of the database](https://www.cisco.com/c/en/us/td/docs/voice_ip_comm/cucm/im_presence/database_setup/15/cup0_b_database-setup-guide-15/cup0_b_database-setup-guide-1401_chapter_0101.html), [Cisco: guides for IM and Presence, with the ones about compliance and the database](https://www.cisco.com/c/en/us/support/unified-communications/unified-presence/products-installation-and-configuration-guides-list.html)

### Cloud9 (Symphony)

**Cloud9's Call Data API, with a small program on a computer of your firm** (Automatic)

- Copied: Every call on trader lines and dial tone lines with who spoke, when and how long, its recording, and the transcript if your firm has Cloud9's transcription.
- Missed: Recordings that your firm keeps on its own recording system instead of at Cloud9. For those use the row "Any phone system: recordings". Calls that Cloud9 has already deleted, and deletions. New calls can take some hours, because Cloud9 lists them late.
- Needed: Firm Admin of Cloud9 with the right to make API keys, and a computer of your firm that is always on and has a fixed internet address. Cloud9 has to have version 2.0 of the Call Data API switched on for your firm, and all users need C9 Trader 3.17.0 or newer
- The service charges: Ask Cloud9 if the Call Data API is part of your contract
- Limits: Cloud9 answers only to internet addresses on your list. The archive in AWS has no fixed one, so a program on your own computer asks Cloud9. Cloud9 allows about 20 questions a minute, so the first copy of many recordings takes days.
- Tested with made-up data only. Sources (read on 2026-12-28): [Call Data API](https://app.swaggerhub.com/apis-docs/C9-Technologies/CallData/2.0.GA), [How requests are signed](https://symphony-1.gitbook.io/cloud9/api-reference-2.0/hmac-generation), [Limits](https://symphony-1.gitbook.io/cloud9/api-reference-2.0/rate-limits), [New API key](https://support.symphony.com/hc/en-us/articles/42265486075156), [Changes to security in 2027](https://symphony-1.gitbook.io/cloud9/api-reference-2.0/security-upgrades), [How Cloud9 switches on a new version](https://symphony-1.gitbook.io/cloud9/api-reference-2.0/upgrades)

### Dictaphone recorders

**Old recordings as audio files** (One click now and then)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Dictaphone exists. You say once on this page which column is what. What the old recorder can't give out any more. Tapes have to be turned into audio files first.
- Needed: A recorder that still runs, and somebody who can export its recordings
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (not read, or it did not open): No official page was found

### Dubber

**Direct connection** (Automatic)

- Copied: All recordings of an account with their details, and the transcripts that Dubber's AI makes.
- Missed: Deletions, tags and notes that are added later, and recordings that Dubber couldn't assign to anybody.
- Needed: Administrator of a Dubber account whose plan includes the API (Premium), and a key from Dubber's developer portal, which Dubber has to approve
- Limits: Dubber deletes recordings after the retention period of your account. Dubber lists recordings only from the newest to the oldest. It limits how many questions a key may ask in a second and in a day, and tells the numbers only on request.
- Tested with made-up data only. Sources (read on 2026-12-27): [List of recordings](https://developer.dubber.net/docs/read/end_point_samples/Get_Account_Recordings), [Signing in](https://developer.dubber.net/docs/read/end_point_samples/Authorization_by_Password), [Getting started](https://support.dubber.net/hc/en-us/articles/6848053489551-Dubber-API-Getting-Started-Guide)

### EUROCAE ED-137 voice systems (air traffic control)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of recorders for ED-137 exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A recorder for ED-137 that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [EUROCAE: ED-137, part 4, recording](https://www.eurocae.net/product/ed-137c4-change-2-interoperability-standard-for-voip-atm-components-volume-4-recording-change-2/)

### eurofunk Kappacher (control centres)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of eurofunk exists. You say once on this page which column is what. Chats and texts that eComRec keeps. What wasn't recorded, and whatever the export leaves out.
- Needed: The recorder of your control centre (eComRec of eurofunk or another), with an export of audio and a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [eurofunk](https://www.eurofunk.com/), [eurofunk: eComRec](https://www.eurofunk.com/en/products/communications/ecomrec/)

### FreePBX

**SFTP** (Automatic)

- Copied: The recordings of your calls with the numbers, the direction and the time. If the PBX writes its call list into a file, also every call without a recording.
- Missed: Voicemail, faxes and chats. Recordings that were deleted before the archive could fetch them. Deletions at the PBX aren't noticed.
- Needed: Your own PBX that can be reached by SFTP, and a person who may make a user on it
- Limits: FreePBX 16 gets no more security repairs after April 1, 2027; the connection works on. A folder with more than 20,000 files can't be listed; the connection then says which one. If the PBX can't be reached from where the archive runs, let the PBX send its files: see "Any phone system: recordings".
- Tested with made-up data only. Sources (read on 2026-12-27): [Asterisk: call records](https://docs.asterisk.org/Configuration/Reporting/Call-Detail-Records-CDR/CDR-Specification/), [FreePBX: names and folders of recordings](https://github.com/FreePBX/callrecording), [FreePBX: call list as a file](https://github.com/FreePBX/cdr)

### Genesys Cloud

**Direct connection** (Automatic)

- Copied: All conversations of the organization with their details: calls with sound and screen recordings, e-mails, chats and messages with their files.
- Missed: Voicemail, and recordings that a person starts by hand on a call outside a queue: Genesys shows those only to that person. Transcripts that Genesys makes of calls, recordings already in its long-term archive or deleted, and what its rules hide from the client. A conversation without a recording is copied with its details only.
- Needed: Administrator of Genesys Cloud. Recording has to be switched on there
- Limits: Genesys allows 120 requests for recordings a minute, so the first copy of a large contact centre takes days. What ended after the connection was made is looked at a second time one to two days later. A recording that Genesys is still converting is asked for again for three days. Genesys can also write recordings in bulk to an S3 bucket of your own; this connection doesn't need that. Genesys deletes screen recordings after 365 days at the latest, and other recordings when the rules of your organization say so. The requests count against your monthly allowance at Genesys; what goes beyond it costs 0.0001 US dollars each.
- Tested with made-up data only. Sources (read on 2026-12-27): [List of conversations](https://developer.genesys.cloud/analyticsdatamanagement/analytics/detail/conversation-query), [Older conversations](https://developer.genesys.cloud/analyticsdatamanagement/analytics/jobs/conversation-details-job), [Downloading recordings](https://developer.genesys.cloud/analyticsdatamanagement/recording/recordings-downloader), [Create an OAuth client](https://help.genesys.cloud/articles/create-an-oauth-client/)

### GoTo Connect

**Direct connection** (Automatic)

- Copied: Texts with pictures of the numbers for which a person has the texting right, all calls with their recordings, transcripts and summaries, voicemail with its words, and faxes.
- Missed: Texts of numbers that belong to a shared inbox, and WhatsApp, Facebook Messenger, Instagram, e-mail and web chat in GoTo's inbox: GoTo gives other programs no list of them. Chats between colleagues and meetings, texts that were deleted before the first copy, and the deletion of a voicemail, a recording or a fax.
- Needed: GoTo Connect and a super administrator. Recordings, transcripts and stored faxes have to be switched on in GoTo Connect. Texts: only numbers of the US and Canada
- Limits: GoTo keeps recordings in its own storage for up to 13 months and faxes for at most 90 days. What is older can't be copied any more. One connection has room for the texts of about 1,000 numbers; a second connection takes more. A text that is deleted more than a week after it was sent is no longer noticed as deleted; the copy stays anyway.
- Tested with made-up data only. Sources (read on 2026-12-27): [Interface of GoTo Connect](https://developer.goto.com/GoToConnect), [Sign-in](https://developer.goto.com/Authentication)

### Grasshopper

**Downloaded by hand** (By hand)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Grasshopper exists. You say once on this page which column is what. What wasn't recorded. Texts: Grasshopper can't export them and has no report of them.
- Needed: An administrator of the Grasshopper account. Call recording has to be switched on there: Call management, Call recording, Enable call recording
- Limits: Grasshopper deletes recordings and voicemails after 30 days. Download them at least every three weeks. A report covers at most 90 days, and calls older than two years are gone.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Grasshopper: recordings](https://support.grasshopper.com/help/access-call-recordings-and-transcripts), [Grasshopper: reports](https://support.grasshopper.com/help/how-do-i-run-a-report), [Grasshopper: voicemail](https://support.grasshopper.com/help/what-happens-to-my-voicemails-stored-on-the-grasshopper-platform), [Grasshopper: texts](https://support.grasshopper.com/help/send-text-messages)

### IP Trade (BT)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of IP Trade exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A recording system beside it that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-27): [How a recorder is connected to BT IP Trade (Verba)](https://verbalabs.atlassian.net/wiki/spaces/v97/pages/18608708/BT+IP+Trade)

### IPC (Unigy)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of IPC exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A recording system beside it that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-27): [IPC](https://www.ipc.com/), [How a recorder is connected to IPC Unigy (Verba)](https://verbalabs.atlassian.net/wiki/spaces/v97/pages/18608790/IPC+Unigy)

### Microsoft Teams meetings and calls

**Direct connection** (Automatic)

- Copied: The list of all calls and meetings with people, start and length; the recordings and transcripts of meetings that the chosen people organized, and of calls in which they themselves started the recording or the transcript.
- Missed: Calls from more than 30 days before the first copy. Recordings of meetings in which transcription wasn't on: Microsoft's list leaves them out. Recordings and transcripts that have expired, those of meetings held in a channel, and anything said in a meeting that nobody recorded or transcribed.
- Needed: An administrator, a Microsoft Teams licence, an application access policy for meetings (step 5), and the switch for transcripts in the Teams admin center (step 6)
- Limits: Connect early. Microsoft keeps call records for 30 days. Recordings and transcripts expire after 120 days unless your organization has set another time, and may no longer be given out once the meeting itself has expired, 60 days after it for a single one. The video of a meeting of 30 to 60 minutes is about 350 MB.
- Tested with made-up data only. Sources (read on 2026-12-28): [List of call records](https://learn.microsoft.com/en-us/graph/api/callrecords-cloudcommunications-list-callrecords?view=graph-rest-1.0), [People of a call](https://learn.microsoft.com/en-us/graph/api/callrecords-callrecord-list-participants_v2?view=graph-rest-1.0), [Meetings: getAllRecordings](https://learn.microsoft.com/en-us/graph/api/onlinemeeting-getallrecordings?view=graph-rest-1.0), [Meetings: getAllTranscripts](https://learn.microsoft.com/en-us/graph/api/onlinemeeting-getalltranscripts?view=graph-rest-1.0), [Calls: getAllTranscripts](https://learn.microsoft.com/en-us/graph/api/adhoccall-getalltranscripts?view=graph-rest-1.0), [Application access policy](https://learn.microsoft.com/en-us/graph/cloud-communication-online-meeting-application-access-policy), [Transcript API access](https://learn.microsoft.com/en-us/microsoftteams/meeting-transcript-api-access), [When recordings expire](https://learn.microsoft.com/en-us/microsoftteams/manage-teams-recording-expiration-policy), [When meetings expire](https://learn.microsoft.com/en-us/microsoftteams/limits-specifications-teams), [Known issues of Microsoft Graph](https://learn.microsoft.com/en-us/graph/known-issues)

### Mitel

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Mitel exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: Mitel Interaction Recording, or another recorder that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (read on 2026-12-28): [Mitel Interaction Recording: export of recordings (PDF)](https://www.mitel.com/sites/default/files/s3_imports/Applications/Contact%20Center/Call%20Recording/Mitel%20Interaction%20Recording%20powered%20by%20ASC/Administration%20and%20Configuration/7.3/EN/Export_of_recordings_T_us.pdf)

### Nextiva

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Nextiva exists. You say once on this page which column is what. Calls that weren't recorded. Texts, chats and faxes at Nextiva. Nextiva's page doesn't say whether a file with the call details comes along. Without one, each recording is kept under its file name.
- Needed: A Nextiva licence with call recording (Call Recording, Call Center Professional or Call Center Enterprise), and Nextiva's support to set up the transfer. With Nextiva Contact Center, its administrator
- Limits: Nextiva keeps recordings for 6 months. More time can be bought, up to 3 years.
- Tested with made-up data only. Sources (read on 2026-12-28): [Nextiva: the recorder portal](https://help.nextiva.com/article/call-recording-using-the-recorder-portal), [Nextiva Contact Center: recordings into Amazon S3](https://help.nextiva.com/article/nextiva-contact-center-aws-s3-file-server-setup), [Nextiva Contact Center: file server](https://help.nextiva.com/article/nextiva-contact-center-file-server)

### NICE CXone

**Direct connection** (Automatic)

- Copied: All finished contacts of the contact center with their details and notes, recordings of voice and screen, and the words of chats and emails of the older channels (legacy chat and email).
- Missed: The words of Digital Experience: its chat, email and SMS, WhatsApp and social media. Each such contact is kept with its details and says that its words are missing. NICE gives them out through another interface, the Digital Engagement API, which this connection doesn't use: NICE's page doesn't say how its lists are read to the end. Files attached to emails, recordings from before December 13, 2018 or in long-term storage, transcripts of calls, and deletions.
- Needed: Administrator of CXone, an application registered with NICE, and the Media Playback API in your contract with NICE (for recordings, chats and emails)
- The service charges: NICE charges for the Media Playback API. Without it in the contract, NICE can bill its use afterwards. Ask your contact at NICE before you connect.
- Limits: NICE allows 150 questions for recordings in five minutes, so the first copy of many recordings takes a while. NICE ends the older email, chat and SMS on December 31, 2027. After your move to Digital Experience their words are no longer copied here. Look in CXone at the rules of Life Cycle Management: recordings that are deleted or moved to long-term storage before the first copy don't come. The sovereign clouds of the UK and the EU can be chosen, but nobody has tried them yet. This is for CXone in the cloud. For older NICE systems in your own house, export the recordings and use "Any phone system: recordings".
- Tested with made-up data only. Sources (read on 2026-12-28): [Getting started](https://developer.nicecxone.com/documentation/getting-started), [Media Playback API](https://developer.nicecxone.com/api/media-playback), [Reporting API](https://developer.nicecxone.com/api/reporting), [Rights for recordings](https://help.nicecxone.com/content/recording/mediaplaybacksapis.htm), [When the older channels end](https://help.nicecxone.com/content/releasenotes/lifecyclestatus.htm)

### NICE Trading Recording (NTR)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of NICE NTR exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: An administrator of NTR who may export recordings
- Limits: NTR is the older system. NICE offers NTR-X in its place, and the trade press writes that support for NTR has ended. Ask NICE until when yours is supported, and export the old recordings while it still runs. The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [NICE: from NTR to NTR-X (PDF)](https://info.nice.com/rs/338-EJP-431/images/NICE_Makes_Upgrading_to_NTR-X_Easy.pdf), [NICE Actimize: recording for trading floors](https://www.niceactimize.com/financial-markets-compliance/communication-compliance)

### Ooma Office

**Downloaded by hand** (By hand)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Ooma Office exists. You say once on this page which column is what. Calls that weren't recorded, and recordings that Ooma has deleted already. Without the recordings, only the list of calls is kept: who called whom, when and how long.
- Needed: An administrator of Ooma Office, the plan Ooma Office Pro, and call recording switched on for the extensions
- Limits: Ooma deletes recordings after 90 days. This is by hand, so do it on the same day each week. A recording is 3 hours long at most.
- Tested with made-up data only. Sources (read on 2026-12-28): [Ooma: the company's call logs](https://www.ooma.com/small-business-phone-systems/how-to/how-to-review-the-companys-call-logs/), [Ooma: how to download recorded calls](https://www.ooma.com/small-business-phone-systems/how-to/how-to-download-a-recorded-call/), [Ooma: about call recording](https://www.ooma.com/small-business-phone-systems/features-support/call-recording-overview/)

### Red Box (Uniphore)

**Audio files with call details** (By hand)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Red Box exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A Red Box recorder (Quantify) with the Quantify Call Archiver, or Uniphore's Communication Recording Agent, and an administrator who may export
- Limits: With Quantify each export is started by hand for a range of dates. Communication Recording Agent, the newer system, can export by itself at the end of each call. The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (read on 2026-12-28): [Quantify Call Archiver: what it does](https://support-rb.uniphore.com/quantify/QuantifyCallStorage/QuantifyCallStorageV2.2/QuantifyCallArchiver/Features___Functions.htm), [Quantify Call Archiver: how to use it](https://support-rb.uniphore.com/quantify/QuantifyCallStorage/QuantifyCallStorageV2.2/QuantifyCallArchiver/Using_the_Call_Archiver.htm), [Uniphore: Communication Recording Agent](https://help.uniphore.com/page/en/welcome-to-communication-recording-agent.html)

### Sparkassen (German savings banks)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of a savings bank exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: The IT of the savings bank, which has to allow and set up the export
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (not read, or it did not open): No official page was found

### Speakerbus

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Speakerbus exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A recording system beside it that can export audio with a CSV, JSON or XML file
- Limits: Speakerbus Limited went through a liquidation. comitFS Limited took over the assets, not the contracts. It runs the website now and names there whom to ask. Export your recordings while your system still runs.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Speakerbus: notice about the firm](https://www.speakerbus.com/), [How a recorder is connected to Speakerbus (Verba)](https://verbalabs.atlassian.net/wiki/spaces/docs/pages/6817764/Configuring+Speakerbus+recording)

### Tango Networks (Tango Extend)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Tango Networks exists. You say once on this page which column is what. Texts (SMS and MMS) that Tango records. What wasn't recorded, and whatever the export leaves out.
- Needed: A recorder for your phone system, into which Tango brings the mobile calls
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Tango Networks: recording](https://tango-networks.com/solutions/recording)

### Unify (OpenScape, now Mitel)

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Unify exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: A recording system beside it that can export audio with a CSV, JSON or XML file
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (not read, or it did not open): No official page was found

### Verint Impact 360

**Audio files with call details** (Automatic)

- Copied: The recorded calls as audio, each with its caller, called number, start and length, when a CSV, JSON or XML file with the call details comes with them.
- Missed: No reader made for the files of Impact 360 exists. You say once on this page which column is what. What wasn't recorded, and whatever the export leaves out.
- Needed: An administrator of Impact 360 who may export recordings
- Limits: The audio and its call details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (partly read on 2026-12-28): [Verint](https://www.verint.com/)

### Verint Verba (Verint Financial Compliance)

**Its export, by SFTP** (Automatic)

- Copied: Recorded calls, video and screens with who called whom, when, how long and how the call ended. Each message of recorded chats, with edits and deletions. Texts, and transcripts where Verba made some.
- Missed: Everything Verba itself didn't record. Chats for which Verba has written no chat file: its export doesn't make one afterwards. A recording without an XML file at Verba comes without its details. Labels, comments and notes in Verba. A transcript that Verba writes after its call was copied is kept, but as an entry of its own and not with the call. Files sent in a chat are kept, but as files of their own and not with their message. Recordings that Verba exports still encrypted are kept, but nobody can play them.
- Needed: An administrator of Verba, and an SFTP server that Verba can write to and this archive can read from
- Limits: A recording and its details have to arrive within a day of each other. After that, the archive keeps what is there.
- Tested with made-up data only. Sources (read on 2026-12-28): [Verba: export policy](https://verbalabs.atlassian.net/wiki/spaces/docs/pages/6816699/Export+policy), [Verba: SFTP as a storage target](https://verbalabs.atlassian.net/wiki/spaces/docs/pages/6818055/SFTP), [Verba: fields of the details](https://verbalabs.atlassian.net/wiki/spaces/docs/pages/6818843/Metadata+XML+fields), [Verba: chat files](https://verbalabs.atlassian.net/wiki/spaces/docs/pages/6816933/IM+conversation+fields)

### Vonage Business Communications

**Direct connection** (Automatic)

- Copied: The list of all calls, company call recordings with their transcripts, and recordings that employees start themselves.
- Missed: Texts, team chat, faxes and voicemail: Vonage has no official way to them. Deletions, and transcripts of recordings that employees start themselves.
- Needed: Administrator of Vonage Business Communications, and a developer account that Vonage gives on request. Recordings need Vonage's call recording
- Limits: Vonage doesn't say how long it keeps the list of calls. A recording that an employee starts and deletes again within an hour or two is missed.
- Tested with made-up data only. Sources (read on 2026-12-27): [Call Recording API](https://developer.vonage.com/en/api/vonage-business-cloud/call-recording), [Reports API](https://developer.vonage.com/en/api/vonage-business-cloud/reports), [Signing in](https://developer.vonage.com/en/vonage-business-cloud/getting-started/create-an-access-token)

### Zoom

**Zoom's archiving** (Automatic)

- Copied: Every archived meeting and webinar of the account: video, sound, chat, captions, transcript, and the files people send in the chat. Polls and questions where Zoom archives them, and breakout rooms if Zoom Support has switched them on.
- Missed: Meetings from before archiving was switched on, meetings without a person for whom it is on, and end-to-end encrypted meetings. Meetings of other companies, and edited or deleted chat messages, unless Zoom Support has switched them on. Chats outside of meetings.
- Needed: Zoom Support has to switch on Meeting and Webinar Archiving; an administrator
- Limits: Zoom deletes archived files after the number of days set in the account, 1 to 30 as a rule. Set the longest time. Files that Zoom has deleted before this connection reads them can't be copied.
- Tested with made-up data only. Sources (read on 2026-12-28): [Archiving](https://developers.zoom.us/docs/api/meetings/#tag/archiving), [How archiving works](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0068489), [Server-to-Server OAuth](https://developers.zoom.us/docs/internal-apps/s2s-oauth/)

**Cloud recordings** (Automatic)

- Copied: Every cloud recording of the account that isn't in the trash: video, sound, transcript, captions and chat, also recordings made with Zoom's My Notes, and those of people who have left.
- Missed: Meetings nobody recorded, recordings on a person's own computer, and deletions. A transcript that is ready more than 4 days after the meeting.
- Needed: A paid plan with cloud recording, and an administrator
- Limits: One connection holds about 1,500 people. For more, add a second one and name the people.
- Tested with made-up data only. Sources (read on 2026-12-27): [List a person's recordings](https://developers.zoom.us/docs/api/meetings/#tag/cloud-recording), [Server-to-Server OAuth](https://developers.zoom.us/docs/internal-apps/s2s-oauth/)

## Websites and files

### Any page behind a sign-in

**Browser button** (One click now and then)

- Copied: A full-length picture of the page you have open, its words, address and time.
- Missed: Pages on which you don't press the button.
- Needed: Chrome or Edge with the browser button of this program
- Tested with made-up data only. Sources (read on 2026-12-28): [Chrome: activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)

### Any service: files

**Files in a folder or on an SFTP server** (Automatic)

- Copied: Every file. E-mails, tables and records are also read into single messages.
- Missed: What the service doesn't put into its files.
- Needed: A service that writes files to a folder in S3 or to an SFTP server
- Tested with made-up data only. Sources (read on 2026-12-28): [Amazon S3: uploading objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/upload-objects.html)

### Any service: webhook

**Signed webhook** (Automatic)

- Copied: Every message that is sent to the address of the connection.
- Missed: What was sent before, and what the other side doesn't send.
- Needed: A program or automation service that can send a signed request
- Tested with made-up data only. Sources (read on 2026-12-27): No official page was found

### Google Drive

**Direct connection** (Automatic)

- Copied: Every file in the folders you choose and in the folders inside them, a new copy each time a file changes, and a note when a file is deleted. Google documents, tables and slides are saved as Word, Excel and PowerPoint files.
- Missed: The files of a folder get no note when the folder is deleted for good before the next look, or moved out of the chosen ones. Versions from before the first copy, versions that are replaced between two looks, and comments. Google forms, sites and videos made in Google Vids, Google documents larger than 10 MB, files whose owner has switched off downloads, and files that Google has marked as harmful are only noted.
- Needed: Google Workspace and its super administrator
- Limits: Google allows about 1,600 downloads a minute for each person. That is free. If Google offers the Scaled Tier in the Cloud console, leave it off: only that one costs money.
- Tested with made-up data only. Sources (read on 2026-12-27): [Track changes](https://developers.google.com/workspace/drive/api/guides/manage-changes), [Download and export files](https://developers.google.com/workspace/drive/api/guides/manage-downloads), [Export formats](https://developers.google.com/workspace/drive/api/guides/ref-export-formats)

### ShareFile (Progress, formerly Citrix)

**Direct connection** (Automatic)

- Copied: All files, notes and links in the shared folders, and in the personal folder and the File Box of the person who signs in, with all versions that ShareFile still has, a new copy each time a file changes, and a note when a file is deleted.
- Missed: Folders this person can't open, other people's File Boxes, files on a file server or in SharePoint that ShareFile only shows, messages sent with a file, who has downloaded a file, the new name or place of a file that was only renamed or moved, and the deletion of a whole folder at the top.
- Needed: ShareFile, and an administrator who asks ShareFile for a key
- Limits: ShareFile says for each folder when something in it changed last. Only such folders are read each hour; once a day all of them are. A folder that ShareFile can't open three times in a row is tried once a day. ShareFile keeps a deleted file for 45 days, and clears the File Box after the time set in the account, 180 days as a rule. How many old versions it keeps is set in the account too.
- Tested with made-up data only. Sources (read on 2026-12-27): [Files and folders](https://api.sharefile.com/html/docs/Items.html), [Sign-in](https://api.sharefile.com/gettingstarted/oauth2), [Errors and limits](https://api.sharefile.com/guides/troubleshooting)

### SharePoint and OneDrive

**Direct connection** (Automatic)

- Copied: Every file in the document libraries of the sites and in the OneDrive of the people you choose, a new copy each time a file changes, and a note when a file is deleted.
- Missed: Versions from before the first copy, versions that are replaced between two looks, deletions while the connection was off for a long time, comments, lists, site pages and OneNote notebooks as a whole.
- Needed: Microsoft 365 for business or school and an administrator
- Limits: Files larger than the limit you set are only noted with their name and address.
- Tested with made-up data only. Sources (read on 2026-12-27): [Changes in a library](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0), [Content of a file](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0), [Find a site by its address](https://learn.microsoft.com/en-us/graph/api/site-getbypath?view=graph-rest-1.0), [Permission for chosen sites](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)

### Website or public page

**Automatic picture of a public page** (Automatic)

- Copied: A full-length picture, a PDF, the words, the page as it was sent, and a WARC file of each public page. A new copy is made only when the words or pictures changed.
- Missed: Pages behind a sign-in, pages that neither another page nor the sitemap of the site names, what opens only after a click, and a change of the layout alone.
- Needed: A page that everybody can open without a sign-in
- Limits: 50 pages of a site unless you choose another number, and up to 200 for each connection. If a site has more, the connection says so. A page longer than 60,000 dots is cut in the picture; its words and the WARC file are complete.
- Tested with made-up data only. Sources (not read, or it did not open): [RFC 9309: robots.txt](https://www.rfc-editor.org/rfc/rfc9309.html), [The WARC format](https://iipc.github.io/warc-specifications/specifications/warc-format/warc-1.1/)

## Notes, CRM and AI

### ChatGPT Enterprise and Edu

**Direct connection** (Automatic)

- Copied: What people in the workspace ask ChatGPT and what it answers, with the name of the chat, the model and the tools it used. Temporary and locked chats too.
- Missed: Everything older than 30 days before the first copy, because OpenAI keeps these logs only so long. Uploaded files and made pictures, deletions, and what workspace agents, connected apps and Codex did: OpenAI keeps logs of their own for these, which this archive doesn't read yet. A line of a log that can't be read is kept as it is, as an item of its own.
- Needed: ChatGPT Enterprise, Edu or Healthcare, and an owner of the workspace to make the key
- Limits: OpenAI's description of the single records didn't open for us, so their layout comes from a published example.
- Tested with made-up data only. Sources (partly read on 2026-12-27): [OpenAI Compliance Platform for Enterprise and Edu customers](https://help.openai.com/en/articles/9261474-openai-compliance-platform-for-enterprise-and-edu-customers), [Compliance Logs Platform quickstart](https://developers.openai.com/cookbook/examples/chatgpt/compliance_api/logs_platform), [Managing Admin keys in Admin Console](https://help.openai.com/en/articles/20001407-managing-admin-keys-in-admin-console)

### Claude Enterprise

**Direct connection** (Automatic)

- Copied: Chats of everybody in the organization with their files and artifacts, sessions of Cowork, Claude Code, Claude Tag and the Claude add-ins, and projects with their instructions and files.
- Missed: Claude's thinking, chats deleted before the first copy, code artifacts and Claude Docs, pictures in sessions, that a session was deleted, Claude Code sessions in the cloud, and some sessions of projects from before November 13, 2026. Claude keeps some Word, PowerPoint and PDF files only as text, so only the text is copied. Long answers of tools are cut after 100,000 characters. Claude doesn't give out the end of some very long sessions: the archive then keeps the beginning and says in the conversation that it is incomplete.
- Needed: A Claude Enterprise plan, and an owner of the organization to make the key
- Limits: The number of requests a minute is limited for the whole organization, and shared with every other program that uses the Compliance API. Claude keeps sessions on people's computers for 6 years or as long as your organization has set, only 30 days with HIPAA readiness, and not at all with zero data retention. Work of a chat that goes on in the cloud is there twice, in the chat and in the session.
- Tested with made-up data only. Sources (read on 2026-12-27): [Compliance API: access and setup](https://platform.claude.com/docs/en/manage-claude/compliance-api-access), [Compliance API: chats, files and projects](https://platform.claude.com/docs/en/manage-claude/compliance-content-data), [Compliance API: session transcripts](https://platform.claude.com/docs/en/manage-claude/compliance-sessions)

### Jump

**Through Zapier** (Automatic)

- Copied: Each meeting as soon as Jump has worked through it, each new note and each new task: the fields that Jump hands to Zapier and that you choose there, such as title, time, people and summary.
- Missed: Everything from before the Zaps were switched on. Later changes to a meeting, note or task, and deletions. Planned meetings and the preparation for them, unless you make Zaps for these too. The recording of the meeting. Whether the whole transcript comes along depends on what Jump hands to Zapier.
- Needed: Jump, and a Zapier plan with Zaps that have a code step
- The service charges: Zapier counts each run as a task of your plan.
- Limits: Zapier's code step handles up to 6 MB at a time.
- Tested with made-up data only. Sources (read on 2026-12-27): [Jump on Zapier: what can start a Zap](https://zapier.com/apps/jump/integrations), [Zapier: use JavaScript code in a Classic Zap](https://help.zapier.com/hc/en-us/articles/8496310939021-Use-JavaScript-code-in-Classic-Zaps)

### Microsoft 365 Copilot

**Direct connection** (Automatic)

- Copied: The questions people ask Copilot in Teams, Word, Outlook and Copilot Chat, its answers, and the names of the sources it used.
- Missed: Conversations with agents made in Copilot Studio, what people ask with a private Microsoft account, AI programs that don't write to Microsoft's history, and the content of the files Copilot looked at.
- Needed: An administrator, and for most kinds of Copilot a Microsoft 365 Copilot licence for each person
- Tested with made-up data only. Sources (read on 2026-12-27): [aiInteractionHistory: getAllEnterpriseInteractions](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/api/ai-services/interaction-export/aiinteractionhistory-getallenterpriseinteractions)

### Microsoft Dynamics 365

**Direct connection** (Automatic)

- Copied: E-mail with attachments, phone calls, appointments and notes with their files, for the whole organization, with changes and deletions, and other tables you name.
- Missed: Recordings of calls, chats and Teams messages, files in SharePoint, what an e-mail or note said before a change that was replaced between two looks, and deletions while the connection was off for more than 7 days (or as long as your Dynamics 365 is set to keep changes).
- Needed: An online Dynamics 365 (address ending in dynamics.com) and an administrator of Microsoft Entra and of the Power Platform
- Limits: Only addresses that end in dynamics.com can be used. The clouds GCC High and China have others, and so have Dynamics on your own servers. Phone calls are copied only if somebody or a phone system wrote them down in Dynamics 365.
- Tested with made-up data only. Sources (read on 2026-12-27): [Changes in a table](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/use-change-tracking-synchronize-data-external-systems), [Attachments and notes](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/attachment-annotation-files), [Table email](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/email), [Limits](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/api-limits), [Application users](https://learn.microsoft.com/en-us/power-platform/admin/manage-application-users)

### Miro

**Direct connection** (Automatic)

- Copied: Every change of every item on all boards of the company with its words, all comments, what was deleted, and once a day each changed board, that the person who signed in can open, as a file, with a list of who viewed or changed it. The talks with Miro's own AI too, if you choose it.
- Missed: Files of boards that the person who signed in can't open (their changes are copied all the same), changes from before the time for which Miro keeps its logs, talks with Miro's own AI from before its logs were switched on and those through outside AI programs, what Miro's logs of its AI leave out (pictures, files and blocked questions), and pictures and files on a board as files of their own.
- Needed: Miro with the Enterprise plan, and a Company Admin. Miro's list of permissions gives the logs of changes and comments only with the add-on Enterprise Guard, so ask Miro whether your plan has them. The talks with Miro's AI need this add-on too. Whole boards need eDiscovery switched on, and private boards the permissions of a Content Admin
- Limits: Miro keeps the logs for 30 days unless a Company Admin chooses 90, 180 or 365 days. If its list of boards ends too early, the boards behind the end aren't copied as files, and the connection says so. Without Enterprise Guard Miro makes the files of one job at a time, so the first copy of many boards takes long. The changes and comments of all boards are copied.
- Tested with made-up data only. Sources (read on 2026-12-28): [Permissions and plans](https://developers.miro.com/reference/scopes), [Content logs](https://developers.miro.com/reference/enterprise-board-content-item-logs-fetch), [Whole boards](https://developers.miro.com/reference/enterprise-create-board-export), [Talks with Miro's AI](https://developers.miro.com/reference/enterprise-get-ai-interaction-logs), [Limits](https://developers.miro.com/reference/rate-limiting)

### Zocks

**Copy by Zapier** (Automatic)

- Copied: The summary of each meeting, tasks and meeting preparation, as far as Zocks hands them to Zapier.
- Missed: Meetings from before the start, changes made to a summary later, and the word-for-word transcript, which Zocks doesn't promise to Zapier.
- Needed: Zocks Ultimate, an account owner or administrator of Zocks, and a Zapier account. The archive's own mail address needs an own domain, the signed webhook a Zapier plan with code steps
- The service charges: Zapier charges by the number of steps it runs.
- Limits: Zocks also has an interface for programmers, from the Professional plan on. Its description can only be read after signing in, so this archive has no direct connection to it yet.
- Tested with made-up data only. Sources (read on 2026-12-27): [Zapier integration](https://help.zocks.io/en/articles/13428173-zapier-integration), [Own apps for Zocks](https://help.zocks.io/en/articles/15694197)

## Not possible

| Service | Reason | What to do instead | Official page |
|---|---|---|---|
| Bell texts | Bell says that it keeps no copies of texts. Firms get them archived only through a partner that Bell sends them to, and no way in for a customer is described. | Take the texts from the phone itself: "iPhone: iMessage and texts" or "Android phone: SMS and MMS". The carrier doesn't matter there. If your archiving partner can send a copy of each text by e-mail or as files, "Any e-mail service: journal copy" and "Any service: files" take them. | [Bell: questions about privacy](https://www.bell.ca/Security_and_privacy/Privacy_FAQ), [Microsoft: Bell network data, through a partner](https://learn.microsoft.com/en-us/purview/archive-bell-network-data) |
| Captivated | Captivated describes an interface that sends texts, and webhooks for automation events, as an add-on to the plan. An export, or a way to fetch all messages, isn't described. | If the service can give you a file with the messages, such as CSV or e-mails, upload it: the archive reads single messages out of it where it can, and keeps the file as it is. If it can send a copy of each message by e-mail, use "Any e-mail service: journal copy". | [Captivated: API connectors](https://captivated.works/features/api-connectors/) |
| Fin.Link | Fin.Link's terms name exports and the archiving of messages for firms with an enterprise or white-label contract. How that works isn't described in public, so ask Fin.Link for it. | If the service can give you a file with the messages, such as CSV or e-mails, upload it: the archive reads single messages out of it where it can, and keeps the file as it is. If it can send a copy of each message by e-mail, use "Any e-mail service: journal copy". | [Fin.Link: terms, sections 19 and 27](https://fin.link/terms) |
| HCL Connections | HCL describes interfaces for programmers, but this archive has no connection to them, and HCL has no regular export for an archive. Its toolkits for administrators save the content found for one person as PDF or CSV, and single wikis, blogs and activities as PDF. The form of these files isn't described. | Save the reports of the Data Privacy Toolkit as CSV or PDF, and upload them now and then. The archive keeps every file as it is, and reads tables where it can. Notices that Connections sends by e-mail can come in through "Any e-mail service: journal copy". | [HCL: Data Privacy Toolkit](https://help.hcl-software.com/connections/api/assets/dptk/index.html), [HCL: Connections Extension Toolkit](https://help.hcl-software.com/connections/api/icxt/index.html) |
| QQ | No public description of an interface for the chats of an account was found, and no official one of an export. | If the service can give you a file with the messages, such as CSV or e-mails, upload it: the archive reads single messages out of it where it can, and keeps the file as it is. If it can send a copy of each message by e-mail, use "Any e-mail service: journal copy". Pictures of single chats can be uploaded too. | [QQ](https://im.qq.com/) |
| Rogers texts | Rogers doesn't give out the words of texts, only when and with which number they were exchanged, for the last 13 months. No way in for a customer is described. | Take the texts from the phone itself: "iPhone: iMessage and texts" or "Android phone: SMS and MMS". The carrier doesn't matter there. If your archiving partner can send a copy of each text by e-mail or as files, "Any e-mail service: journal copy" and "Any service: files" take them. | [Rogers: access to your information](https://www.rogers.com/support/cyber-security/privacy/access-to-information) |
| Slack Enterprise: Discovery API | Slack opens this interface only to apps of partners it has approved, and doesn't publish how it works. | Use the direct connection, which reaches all public channels and the chats of the person who installs it, and Slack's own export of all channels and conversations as a second way. | [A guide to Slack's Discovery APIs](https://slack.com/help/articles/360002079527-A-guide-to-Slacks-Discovery-APIs) |
| Stocktwits | Stocktwits takes no new registrations for its interface. Businesses get one only with the Enterprise plan, on request, and it isn't described in public. | Posts are public: add the address of your profile under "Website or public page". The archive then takes a picture of it regularly. | [Stocktwits for developers](https://api.stocktwits.com/developers), [Stocktwits: plans](https://help.stocktwits.com/c/stocktwits-edge/stocktwits-edge/plans-compared) |
| Summitas | Summitas says that it has more than 400 API services, but their description isn't public. Ask Summitas for it, and for an export of the messages. | If the service can give you a file with the messages, such as CSV or e-mails, upload it: the archive reads single messages out of it where it can, and keeps the file as it is. If it can send a copy of each message by e-mail, use "Any e-mail service: journal copy". | [Summitas: technology](https://www.summitas.com/technology/) |
| TELUS texts | Texts of TELUS lines are archived through a partner that TELUS sends them to. No way in for a customer was found. | Take the texts from the phone itself: "iPhone: iMessage and texts" or "Android phone: SMS and MMS". The carrier doesn't matter there. If your archiving partner can send a copy of each text by e-mail or as files, "Any e-mail service: journal copy" and "Any service: files" take them. | [Microsoft: TELUS network data, through a partner](https://learn.microsoft.com/en-us/purview/archive-telus-network-data) |
| Three (Hutchison 3G) calls and texts | Three Ireland keeps the recorded calls and texts of a firm in a web portal of its own, where people fetch them by hand. No interface for a customer is described. When the service ends, they can be fetched for one more month. For Three in other countries nothing was found. | Take the texts from the phone itself: "iPhone: iMessage and texts" or "Android phone: SMS and MMS". The carrier doesn't matter there. Recordings you save from Three's portal can be uploaded as "Any phone system: recordings". | [Three Ireland: rules of business mobile call recording](https://www.three.ie/web/uploads/pdfs/terms/business/Business_Mobile_Call_Recording_Rules.pdf) |
| Truphone (now 1GLOBAL) calls and texts | 1GLOBAL sends calls to a firm's own archive by SIPREC. That needs a recording server that runs all day and answers each call at once, and this program has none. The interface of 1GLOBAL for programmers gives out only the details of recorded calls, not the sound or the texts. | Ask 1GLOBAL to write the files to a folder in S3 or to an SFTP server. "Any phone system: recordings" and "Any service: files" take them. Texts can also come from the phone: "iPhone: iMessage and texts" or "Android phone: SMS and MMS". | [1GLOBAL: recording for regulated firms](https://www.1global.com/compliance), [1GLOBAL: interfaces](https://docs.1global.com/api) |
| US Cellular texts | No description of a way to fetch texts was found. The business pages of US Cellular now lead to T-Mobile. | Take the texts from the phone itself: "iPhone: iMessage and texts" or "Android phone: SMS and MMS". The carrier doesn't matter there. Or ask whether your lines can get T-Mobile's Mystic Message Archival, which has a row of its own here. | [T-Mobile for business, where the pages of US Cellular lead now](https://www.t-mobile.com/business) |
| Verizon texts | Verizon sells its Message Archive through archiving partners. It describes no way for a customer to fetch the texts. | Take the texts from the phone itself: "iPhone: iMessage and texts" or "Android phone: SMS and MMS". The carrier doesn't matter there. If your archiving partner can send a copy of each text by e-mail or as files, "Any e-mail service: journal copy" and "Any service: files" take them. | [Verizon: business messaging, Message Archive](https://www.verizon.com/business/products/voice-collaboration/business-sms-solutions/) |
| WeChat, private | WeChat has no interface for the chats of a private account and says that it doesn't keep them on its servers. Only the app on the phone and on the computer can copy them, in a form of its own. | If the firm uses WeCom (WeChat Work), use "WeCom": it also has the chats of employees with customers who use WeChat. | [WeChat: help](https://cs.help.wechat.com/hc) |
| Workchat | No public description of an export or an interface was found under this name. | If the service can give you a file with the messages, such as CSV or e-mails, upload it: the archive reads single messages out of it where it can, and keeps the file as it is. If it can send a copy of each message by e-mail, use "Any e-mail service: journal copy". If you mean the chat of Workplace from Meta, see that row. | No official page was found |
| Workplace from Meta | Meta closed Workplace. Its content could be read and exported until May 31, 2026, and was deleted after that. | If you saved an export before that, upload it. The archive keeps every file as it is, and reads tables where it can. | [Workplace from Meta](https://forwork.meta.com/meta-workplace/) |
