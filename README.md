<p align="center"><img src="web/public/logo.svg" alt="" width="96"></p>

# Archive Suite

**Keeps a copy of your messages in your own AWS account**: e-mail, texts, chats, social media, calls and web pages. You connect a service once. After that the copies come by themselves, and an e-mail tells you when something stops working.

**Set it up:** [one page: AWS guide](AWS-GUIDE.md) · **Texts on Android:** [Android guide](ANDROID-GUIDE.md) · **iPhone messages:** [computer helper](IPHONE-GUIDE.md) · **Pages behind a sign-in:** [browser button](EXTENSION-GUIDE.md) · **Copies by e-mail:** [mail guide](MAIL-GUIDE.md) · **All services:** [CONNECTORS.md](CONNECTORS.md)

![The archive with made-up messages](docs/archive.png)

## What it does

- **Connections:** 43 services are copied directly, 57 more through a file or feed that the service sends or that you export. [CONNECTORS.md](CONNECTORS.md) lists each one, also those that can't be reached, with the reason.
- **Phones:** an app of its own for Android reads the texts on the phone. For an iPhone a small program on your Mac or PC does it, because Apple lets no app on the phone read messages.
- **Web pages:** a picture, a PDF and a copy of any public page, daily or weekly, kept when the page changed. For pages behind a sign-in there is a button for Chrome and Edge.
- **Upload:** any file by hand, up to 5 GB: screenshots, scans, letters, chat exports, recordings.
- **Archive:** search by word, person, service and date, also words inside screenshots. In a very large archive a search for a word looks at the newest items first, says how far back it has looked, and goes on when you ask it to. Download one item, or a ZIP of a result with a list of SHA-256 values. **Check** compares an item with the SHA-256 written down when it came in.
- **Originals:** each item is kept exactly as it arrived. An edit becomes a new version, and a deletion at the service is noted and deletes nothing here.

![Connections](docs/connections.png)

## What it doesn't do

- **By itself it doesn't make a firm meet SEC, FINRA or state recordkeeping rules.** It saves copies, and it can miss some: [CONNECTORS.md](CONNECTORS.md) says which. Unless you choose [the lock](#lock-the-records), whoever has administrator rights in your AWS account can delete records. If a rule tells your firm to keep messages, don't give up your present archive before the person responsible for your records agrees.
- It never sends, changes or deletes anything in your services or on your phone.
- It has no button that deletes a copy. One line in CloudShell [deletes a single item](#update-back-up-remove).
- It has one user. There is no review, no approval and no second sign-in.
- It never signs in for you to take pictures of pages, and it doesn't get around a service's protection.

Connect only accounts that you own or have the right to archive, and tell the people it concerns where the law asks for that.

## What was tested

The connections were tested with made-up answers written after each service's own documentation, not yet with real accounts; CONNECTORS.md says so for each one. The Android app was tested on emulators with Android 8, 10, 16 and 17, not yet on a real phone. The helper was tested with made-up message databases on Windows, on Macs and on Linux. The AWS setup was checked by building its templates. It has not yet been run in a real account. The search was tried on a laptop with 800,000 made-up messages and a stand-in for S3; how quick it is in AWS was not measured.

If something doesn't work for you, please open an issue, without anything private in it.

## What it costs

AWS sends the bill, by use. Estimates for a month, after the first year of copies:

| | 1 person, 5 connections | 10 people, 40 connections | 50 people, 200 connections |
|---|---|---|---|
| Keys in Secrets Manager ($0.40 each) | $2.00 | $16.00 | $80.00 |
| Small programs (Lambda) | $0 to $1 | $3 | $30 |
| Files (S3): 10, 100 and 500 GB | $0.25 | $2.50 | $12.00 |
| Requests, table, logs | $0.50 | $2.50 | $10.00 |
| **About** | **$3 to $4** | **$24** | **$132** |

This counts 100 items a day for each person, a look at each connection every 15 minutes, the free use of Lambda that AWS gives each account every month, and AWS's prices for US East (N. Virginia), read on December 28, 2026: [Lambda](https://aws.amazon.com/lambda/pricing/), [S3](https://aws.amazon.com/s3/pricing/), [Secrets Manager](https://aws.amazon.com/secrets-manager/pricing/), [DynamoDB](https://aws.amazon.com/dynamodb/pricing/on-demand/). Not in the table:

- **Every year costs a little more**, because the archive deletes nothing. Each GB costs about $0.023 a month, so many recordings or videos cost more.
- **Each phone, computer and browser button** has a key of its own: $0.40 a month.
- **Copies by e-mail:** AWS charges [$0.10 for 1,000 mails and $0.09 for 1,000 pieces of 256 KB](https://aws.amazon.com/ses/pricing/).
- **Old messages** that a service hands over at the start cost once: about $2.50 for 100,000 messages, and the time of the small programs, which wasn't measured.

An example: 5 people with 200 e-mails and 50 calls a day, and 100 GB at the start, pay about $8 a month at first and $12 after five years.

Looking less often costs less: open a connection and change **How often to look**. Some services are looked at every 5 or 10 minutes, many once an hour. The time under **Settings** is only for connections without one of their own.

An own SFTP server is off, because AWS bills it by the hour: about $219 a month. X charges for what is read; CONNECTORS.md says where a service costs extra. AWS e-mails you when your account costs more than $25 in a month; you can choose another amount.

Anybody who knows the address of your page can load its sign-in, and nothing more. AWS sends out the first 1,000 GB a month for nothing and charges about $85 for each further 1,000 GB. You get an e-mail when it is more than 20 GB in a day, and it says how to stop it.

## Your data

Everything is in your own AWS account, in a private, encrypted bucket that keeps every version. Keys are kept in AWS Secrets Manager. Nobody else gets anything: there is no tracking and no look for updates. The page has a sign-in with an authenticator app.

## Update, back up, remove

- **Update** and **remove:** one line each, in the [AWS guide](AWS-GUIDE.md). Removing keeps the archive bucket.
- **Back up:** the archive bucket is the archive. The search can be made again from it at any time (**Settings**, **Make the search new**). For a second copy, S3 can [replicate the bucket](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication.html) to another account. That copies only what comes in from then on; for what is there already, run an S3 Batch Replication job too.
- **Restore:** set the archive up again with the same bucket. The [AWS guide](AWS-GUIDE.md) says how.
- **Delete a single item:** paste the line of the AWS guide with ` delete-item` at its end. It asks for the folder that the item's page shows under **Where it lies**, and deletes it with every version of its files. Then choose **Settings**, **Make the search new**. A file that is [locked](#lock-the-records) can't be deleted before its time is over. Until the new search is complete, which can take hours in a large archive, the old one still finds the words. What stays: old search files for about an hour after that, ZIP files you made for up to 14 days, and a line in the catalogue with the service and the times, but no words and no names of others. Some laws give people a right to have their data deleted, and some rules tell a firm to keep records.

## Lock the records

In AWS the archive can lock what it keeps, so that nobody can delete it for a number of years (WORM: write once, read many). It is off unless you choose it: put ` --lock-years 7` at the end of the line of the [AWS guide](AWS-GUIDE.md), at the first setup or later. 1 to 30 years are possible. The setup explains the lock and sets it only after you type `lock for 7 years`.

- **What it uses:** S3 Object Lock in [compliance mode](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html). Until the time is over nobody can delete a locked file or make its time shorter: not you, not the root user, not AWS. Only when the whole AWS account is closed do the files go earlier, so keep paying its bills. S3 also has a weaker lock, governance mode, which an administrator with a special right can get around; the setup doesn't offer it.
- **It can't be undone.** Something private or wrong that got in stays too, ` delete-item` refuses it, and AWS charges for its storage until the end. If people can ask you to delete their data, find out first what the law says.
- **From when:** each file has its own 7 years, from the day it was stored in the archive, not from the date of the message.
- **What is there already:** the setup asks whether to lock it too, each file until 7 years after the day it was stored. AWS charges about $5 for each million files. It is the last step, and with many files it can take an hour or more: press Enter now and then, or CloudShell ends. If it breaks off, or you said no at first, paste the same line again: it goes on where it stopped. As long as older files aren't locked, every setup says so at its end.
- **What is locked:** every file in the archive bucket: messages, attachments, recordings, and the notes about deletions. Not locked are the search, the catalogue, ZIP files you make, and what still waits to be read in. The search and the catalogue can be made again from the locked files (**Settings**, **Make the search new**).
- **What still works:** search, download, updates, and taking the program away. An administrator can still put a newer version or a mark of deletion over a file. The locked one stays below it, but the page and a new search don't show it any more: in the S3 console, **Show versions** shows it, and deleting the mark brings it back.
- **If you replicate the bucket** for a second copy: the second bucket needs Object Lock too, and the replication two more rights ([AWS says which](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-managing.html)). Otherwise new files are no longer copied. Settle that before you set the lock.
- **To end it:** ` --lock-years none` locks no new files any more. What is locked stays locked.

The lock alone doesn't make a firm meet a recordkeeping rule. Such rules also ask for other things, for example that nothing is missing and how records are handed over. Ask the person responsible for your records which time and which way is right for you. The lock was tried with a stand-in for S3 on a computer, not yet in a real AWS account: after you set it, look at one file in the S3 console. Under **Properties**, **Object Lock retention** says **Compliance** and the date.

## Try it on your own computer

With [Node.js](https://nodejs.org/) 22.13 or newer, without AWS and with made-up messages:

```
npm ci
npm run build
npm run local
```

Then open http://127.0.0.1:4630. The archive is empty at first: choose **Connections**, add **Made-up Messages** with the address and the key that the window shows, and press **Test**. This is for looking around. It isn't meant to keep a real archive.

## For developers

`npm run check` runs the type check, all tests and the build; `npm run synth` builds the AWS templates without an AWS account. The parts: [`core`](core) (archive, search, intake), [`connectors`](connectors) (one file for each service), [`functions`](functions) and [`infra`](infra) (AWS), [`web`](web) (the pages), [`android`](android), [`device`](device) (the computer helper), [`extension`](extension) (the browser button). Security: [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE). Other people's work in it: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Styles and icons come in part from a third-party design system.

Android is a trademark of Google LLC. iPhone, iMessage and Mac are trademarks of Apple Inc. Microsoft, Edge, Teams and Windows are trademarks of the Microsoft group of companies. All other names belong to their owners. They stand here only to say what the program works with.

This is an independent open-source project. It isn't affiliated with, endorsed or supported by any company whose service or data it uses.
