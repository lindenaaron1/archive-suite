# Set up Archive Suite in your AWS account

It all happens in your browser and takes about 30 minutes, most of it waiting.

**You need** an [AWS account](https://aws.amazon.com/) on the **Paid plan** ([upgrade](https://console.aws.amazon.com/billing/home?#/freetier/upgrade)): AWS [closes a Free plan account](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) after six months or sooner and later deletes everything in it. And a sign-in with **AdministratorAccess** that isn't the root user ([how to make one](https://docs.aws.amazon.com/IAM/latest/UserGuide/getting-started-emergency-iam-user.html)). **It costs** about $3 a month for one person: see [the estimate](README.md#what-it-costs).

1. Sign in to the [AWS console](https://console.aws.amazon.com/). At the top right choose the **Region** where your archive is to live; you can't change it later. For copies by e-mail take one that [receives mail](MAIL-GUIDE.md), such as N. Virginia, Ohio or Oregon.
2. In the bar at the top choose the **CloudShell** icon ([help](https://docs.aws.amazon.com/cloudshell/latest/userguide/getting-started.html)). Wait until its window is ready.
3. Paste this line and press Enter. If AWS warns about pasted text, choose **Paste**.

   ```
   rm -rf /tmp/archive-suite; git clone --depth 1 https://github.com/lindenaaron1/archive-suite /tmp/archive-suite && bash /tmp/archive-suite/aws/setup.sh
   ```

4. Answer three questions: the Region, your e-mail address, and a short name such as `archive`. Write them down: another Region or name later makes a second, empty archive.
5. Read the list of what will be made, and type `yes`.
6. Wait about 20 minutes. Press a key now and then, or CloudShell [ends](https://docs.aws.amazon.com/cloudshell/latest/userguide/limits.html). If it ends or a step fails, paste the same line again: it goes on where it stopped. If AWS wants to verify a new account for CloudFront, ask [AWS Support](https://support.console.aws.amazon.com/support/home).
7. AWS sends two e-mails. In the one about notices choose **Confirm subscription** within two days. The other holds your first password.
8. Open the address that the window shows. Sign in with your e-mail address and that password, choose your own, and set up the authenticator app on your phone.
9. Choose **Connections**, add your first service, follow its steps, and press **Test**. After a few minutes the first items are under **Archive**.

**Update:** paste the line of step 3 again. **For the rest, put this at its end:** ` remove` takes the programs away, ` --email you@example.com` changes your sign-in, ` --new-sign-in` replaces a lost authenticator app or an old first password, ` --budget 50` moves the cost notice (now at $25 a month), and ` delete-item` [deletes a single item](README.md#update-back-up-remove).

**Lock the records for 7 years (WORM), if you want:** put ` --lock-years 7` at the end of the line, now or later. Nobody can then delete a file until 7 years after it was stored, not even you or AWS. **This can't be undone,** and you pay for the storage all that time: first read [what it does](README.md#lock-the-records).

**After a removal** the bucket with your copies stays, and costs money until you empty and delete it in the S3 console. To use it again, put ` --archive-bucket ` and its name at the end of the line, in the same Region. Then choose **Settings**, **Make the search new**, and add your connections again.

The steps were checked against AWS's own pages, and the scripts tested on a fresh Linux machine, but not yet in a real AWS account.
