package io.github.lindenaaron1.archivesuite;

import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Telephony;

import java.io.OutputStream;
import java.util.Collections;

/**
 * Writes one made-up picture message into the phone's store: first the message, then its people, then its parts, and the
 * bytes of the picture some seconds after its part. Android's own code writes the parts first, but other apps write in an
 * order like this one, and the app must not take the empty picture for the real one.
 * android/emulator/run.ts calls it while the app lives, so that the app has to notice the message by itself.
 *
 * It belongs to the test file only and runs outside the app. That is why it is plain Java: the test file brings no Kotlin
 * of its own.
 */
public class Writer extends BroadcastReceiver {
    private static final String FROM = "+15555550102";
    private static final String TO = "+15555550199";
    private static final int PICTURE = 700_000;
    /** The app looks 3 seconds after a change of the store, so it looks while the picture is still empty. */
    private static final long PAUSE = 5000;

    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            ContentResolver r = context.getContentResolver();
            long at = System.currentTimeMillis() / 1000;
            Long talk = talk(context);
            ContentValues message = new ContentValues();
            if (talk != null) message.put("thread_id", talk);
            message.put("date", at);
            message.put("date_sent", at);
            message.put("m_type", 132);
            message.put("v", 18);
            message.put("ct_t", "application/vnd.wap.multipart.related");
            message.put("read", 1);
            message.put("m_id", "made-up-" + at);
            Uri made = write(r, message);
            if (made == null) throw new IllegalStateException("The message store did not take the message.");
            long id = ContentUris.parseId(made);
            address(r, id, FROM, 137);
            address(r, id, TO, 151);

            ContentValues text = new ContentValues();
            text.put("mid", id);
            text.put("seq", 0);
            text.put("ct", "text/plain");
            text.put("chset", 106);
            text.put("cl", "text_0.txt");
            text.put("text", "New picture");
            if (r.insert(Uri.parse("content://mms/" + id + "/part"), text) == null) throw new IllegalStateException("The message store did not take the text.");

            ContentValues picture = new ContentValues();
            picture.put("mid", id);
            picture.put("seq", 1);
            picture.put("ct", "image/jpeg");
            picture.put("name", "photo.jpg");
            picture.put("cl", "photo.jpg");
            Uri part = r.insert(Uri.parse("content://mms/" + id + "/part"), picture);
            if (part == null) throw new IllegalStateException("The message store did not take the picture.");
            // The same made-up picture as in run.ts, which compares its bytes.
            byte[] bytes = new byte[PICTURE];
            for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) (i * 31 % 251);
            Thread.sleep(PAUSE);
            try (OutputStream out = r.openOutputStream(part)) {
                if (out == null) throw new IllegalStateException("The picture can't be written.");
                out.write(bytes);
            }
            setResultCode(1);
            setResultData("written as message " + id + (talk == null ? ", without a talk" : ""));
        } catch (Exception e) {
            setResultCode(2);
            setResultData(String.valueOf(e));
        }
    }

    /**
     * Android 17 hides a message from other apps if another program than the phone's own messages app wrote it, unless the
     * writer says that it is an ordinary one. Older versions don't know that word.
     */
    private static Uri write(ContentResolver r, ContentValues message) {
        Uri inbox = Uri.parse("content://mms/inbox");
        if (Build.VERSION.SDK_INT >= 37) {
            ContentValues ordinary = new ContentValues(message);
            ordinary.put("restricted", false);
            try {
                Uri made = r.insert(inbox, ordinary);
                if (made != null) return made;
            } catch (RuntimeException e) {
                // This Android doesn't take the word.
            }
        }
        return r.insert(inbox, message);
    }

    /** The talk the message belongs to. Where Android gives none to a program that is not the phone's own messages app: none. */
    private static Long talk(Context context) {
        try {
            return Telephony.Threads.getOrCreateThreadId(context, Collections.singleton(FROM));
        } catch (RuntimeException e) {
            return null;
        }
    }

    private static void address(ContentResolver r, long message, String address, int type) {
        ContentValues v = new ContentValues();
        v.put("address", address);
        v.put("type", type);
        v.put("charset", 106);
        if (r.insert(Uri.parse("content://mms/" + message + "/addr"), v) == null) throw new IllegalStateException("The message store did not take an address.");
    }
}
