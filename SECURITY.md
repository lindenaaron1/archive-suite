# Security

Please report a security problem privately: open the **Security** tab of this repository on GitHub and choose
**Report a vulnerability**. Don't write about it in a public issue before it is fixed.

Say which version you use, what you did, and what happened. Never put real keys, passwords or people's data in a report.

Only the newest release gets fixes.

## What is known

- Four functions can read the keys of all connections: the one that copies, the one behind the page, the one that takes webhooks
  and what phones send, and the one that takes mail. A fault in one of them could reach all of these keys.
- Seven functions can read every stored message: these four, the one that makes the search, the one that reads the words in
  pictures, and the one that reads uploaded files and makes ZIP files. The last three open files that strangers wrote, and no
  function is cut off from the internet. A fault in one of them could send what is in your archive somewhere else.
- No function can delete a file in the archive bucket, or an older version of one. But five of them could write a new version
  over a stored file, and the page and the search would then show the new one: the four with the keys, and the one that reads
  uploaded files. The bucket keeps the older versions, and with [the lock](README.md#lock-the-records) nobody can delete them.
  The program itself writes a file only where none is yet. AWS isn't told to refuse anything else: that rule
  couldn't be tried without a real account, and a mistake in it would stop the archive from saving.
- The function that takes pictures of web pages holds no key. It can read and change the table with your connections, settings and
  catalogue, though, and a page that broke out of its browser could do harm there. It can't make another connection send its key
  to a wrong address. The keys are bound to the settings they were given for: when those were changed outside your archive's page,
  the connection stops and asks you to check them. The place where a connection goes on carries a seal: when it was changed, the
  connection doesn't use it and looks at everything once more. Such a page could also write over the copies of web pages, of which
  the bucket keeps the older versions, and send you an e-mail with any words. Don't open a link in a notice that surprises you.
- The button in the browser has a key of its own, which lies in that browser. Whoever takes it, for example with a stolen laptop,
  can put pages into your archive, and words about the button on the page Devices. An e-mail then tells you that the button reports
  a problem, but never in its words. The key can read nothing, and it can't leave anybody out of the archive. Remove that browser on
  the same page, and the key stops working at once.
- A phone and the helper on a computer each have a key of their own too. Whoever takes one can put messages into your archive
  under any number it names as its own, and its own words into the e-mail that tells you about a problem of that device. It can
  also give a message of another phone of the same kind a new state with other words, or mark it as deleted, when it names that
  phone's number and the number of the message. The archive can't tell this from your own new phone, which names the same number.
  Nothing is lost by it: the earlier states stay, and each state names the phone or computer it came from. The key reads no
  message. It reads the numbers that are left out on its own device. It can leave out more there, and messages with such a number
  are no longer archived from that device. It can also take back a number that you left out, and messages with it are archived
  from then on. No e-mail tells you of either. The left-out numbers stand on the page Devices, and each change is an item in the
  archive. Remove the device on that page, and the key stops working at once. A phone or computer that you connect later starts
  with the numbers that are left out on the others, also on one that was removed. So look at the left-out numbers of the new one,
  and take back what you didn't leave out yourself.
- Mail is stored as soon as it arrives. When that fails, you get an e-mail within about an hour and a half. A mail that Amazon
  never hands to the archive, or that couldn't be stored for 14 days, stays in the folder `mail/` of the intake bucket, and
  nothing tells you about it. Look there now and then.
- A mail that breaks the reader each time is tried again until those 14 days are over. At most two of them are tried again at a
  time.
- The notice about mail for an address that no connection has shows that address as the sender wrote it. Don't open anything
  because of it.
