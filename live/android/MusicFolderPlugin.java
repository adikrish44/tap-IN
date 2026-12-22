package com.tapin.live;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayDeque;
import java.util.Deque;

/**
 * Lets the admin grant access to one music folder on the phone
 * (Android Storage Access Framework). The grant is persisted, so the
 * folder survives app restarts. Files are never copied into the app:
 * only the track being played is streamed to the tap-IN server.
 */
@CapacitorPlugin(name = "MusicFolder")
public class MusicFolderPlugin extends Plugin {
    private static final String PREFS = "tapin_music_folder";
    private static final String KEY_TREE_URI = "tree_uri";
    private static final String DIR_MIME = "vnd.android.document/directory";

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "folderPicked");
    }

    @ActivityCallback
    private void folderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null
                || result.getData().getData() == null) {
            call.reject("Folder picking was cancelled");
            return;
        }
        Uri treeUri = result.getData().getData();
        try {
            getContext().getContentResolver().takePersistableUriPermission(
                    treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (SecurityException ignored) { /* grant still works this session */ }
        prefs().edit().putString(KEY_TREE_URI, treeUri.toString()).apply();
        resolveFolder(call, treeUri);
    }

    @PluginMethod
    public void getSavedFolder(PluginCall call) {
        String saved = prefs().getString(KEY_TREE_URI, null);
        if (saved == null) {
            JSObject empty = new JSObject();
            empty.put("folderName", "");
            empty.put("tracks", new JSArray());
            call.resolve(empty);
            return;
        }
        resolveFolder(call, Uri.parse(saved));
    }

    /** Streams one track file straight to the server (no base64, no copy). */
    @PluginMethod
    public void uploadTrack(PluginCall call) {
        String uriStr = call.getString("uri");
        String urlStr = call.getString("url");
        String token = call.getString("token", "");
        if (uriStr == null || urlStr == null) {
            call.reject("uri and url are required");
            return;
        }
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                Uri uri = Uri.parse(uriStr);
                String mime = getContext().getContentResolver().getType(uri);
                long size = querySize(uri);
                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(120000);
                conn.setRequestProperty("X-Member-Token", token);
                conn.setRequestProperty("Content-Type", mime != null ? mime : "audio/mpeg");
                if (size > 0) conn.setFixedLengthStreamingMode(size);
                else conn.setChunkedStreamingMode(64 * 1024);
                try (InputStream in = getContext().getContentResolver().openInputStream(uri);
                     OutputStream out = conn.getOutputStream()) {
                    if (in == null) throw new IllegalStateException("Cannot open track file");
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                }
                int code = conn.getResponseCode();
                if (code >= 200 && code < 300) {
                    JSObject res = new JSObject();
                    res.put("ok", true);
                    call.resolve(res);
                } else {
                    call.reject("Server rejected upload (HTTP " + code + ")");
                }
            } catch (Exception e) {
                call.reject("Upload failed: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Activity.MODE_PRIVATE);
    }

    private long querySize(Uri uri) {
        try (Cursor c = getContext().getContentResolver()
                .query(uri, new String[]{OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getLong(0);
        } catch (Exception ignored) { }
        return -1;
    }

    private void resolveFolder(PluginCall call, Uri treeUri) {
        new Thread(() -> {
            try {
                JSObject result = listFolder(treeUri);
                call.resolve(result);
            } catch (Exception e) {
                call.reject("Could not read that folder: " + e.getMessage());
            }
        }).start();
    }

    private JSObject listFolder(Uri treeUri) {
        JSArray tracks = new JSArray();
        String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
        String folderName = queryName(
                DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId));

        // Breadth-first walk: (documentId, relative path prefix)
        Deque<String[]> stack = new ArrayDeque<>();
        stack.push(new String[]{rootDocId, ""});
        String[] projection = {
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
        };
        while (!stack.isEmpty() && tracks.length() < 5000) {
            String[] item = stack.pop();
            Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, item[0]);
            try (Cursor c = getContext().getContentResolver()
                    .query(childrenUri, projection, null, null, null)) {
                if (c == null) continue;
                while (c.moveToNext()) {
                    String docId = c.getString(0);
                    String name = c.getString(1);
                    String mime = c.getString(2);
                    long size = c.isNull(3) ? 0 : c.getLong(3);
                    if (name == null) continue;
                    if (DIR_MIME.equals(mime)) {
                        stack.push(new String[]{docId, item[1] + name + "/"});
                    } else if (isAudio(name, mime)) {
                        Uri docUri = DocumentsContract
                                .buildDocumentUriUsingTree(treeUri, docId);
                        JSObject track = new JSObject();
                        track.put("uri", docUri.toString());
                        track.put("name", name);
                        track.put("size", size);
                        track.put("mime", mime != null ? mime : "");
                        track.put("relPath", item[1] + name);
                        addTagMetadata(track, docUri);
                        tracks.put(track);
                    }
                }
            }
        }
        JSObject result = new JSObject();
        result.put("folderName", folderName != null ? folderName : "Music folder");
        result.put("tracks", tracks);
        return result;
    }

    /** Real title/artist/album/duration from the file's tags, when present. */
    private void addTagMetadata(JSObject track, Uri docUri) {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(getContext(), docUri);
            putIfPresent(track, "title",
                    retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE));
            putIfPresent(track, "artist",
                    retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST));
            putIfPresent(track, "album",
                    retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM));
            String durationMs = retriever.extractMetadata(
                    MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (durationMs != null) {
                track.put("durationSec", Math.round(Long.parseLong(durationMs) / 1000.0));
            }
        } catch (Exception ignored) {
            // Filename fallback happens in the web UI.
        } finally {
            try { retriever.release(); } catch (Exception ignored) { }
        }
    }

    private void putIfPresent(JSObject obj, String key, String value) {
        if (value != null && !value.trim().isEmpty()) obj.put(key, value.trim());
    }

    private String queryName(Uri docUri) {
        try (Cursor c = getContext().getContentResolver().query(docUri,
                new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME},
                null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) { }
        return null;
    }

    private boolean isAudio(String name, String mime) {
        if (mime != null && mime.startsWith("audio/")) return true;
        String lower = name.toLowerCase();
        return lower.endsWith(".mp3") || lower.endsWith(".m4a") || lower.endsWith(".aac")
                || lower.endsWith(".wav") || lower.endsWith(".ogg") || lower.endsWith(".opus")
                || lower.endsWith(".flac") || lower.endsWith(".webm");
    }
}
