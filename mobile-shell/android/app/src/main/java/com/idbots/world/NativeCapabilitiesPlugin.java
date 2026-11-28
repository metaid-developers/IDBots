package com.idbots.world;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.WindowManager;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import android.content.ContentValues;
import android.os.Environment;
import android.webkit.CookieManager;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

@CapacitorPlugin(name = "NativeCapabilities")
public class NativeCapabilitiesPlugin extends Plugin {
    private static final long MAX_FILE_BYTES = 25L * 1024L * 1024L;
    private final Map<String, File> temporaryCameraFiles = new HashMap<>();
    private Uri pendingCameraUri;

    @PluginMethod
    public void checkForUpdate(PluginCall call) {
        AppUpdateManager manager = MainActivity.appUpdateManager;
        if (manager == null) {
            call.reject("Update checks are unavailable", "UNAVAILABLE");
            return;
        }
        manager.checkNow(new AppUpdateManager.UpdateCheckListener() {
            @Override
            public void onUpdateAvailable() {
                call.resolve(new JSObject().put("status", "update-available"));
            }

            @Override
            public void onUpToDate() {
                call.resolve(new JSObject().put("status", "up-to-date"));
            }

            @Override
            public void onCheckFailed(String message) {
                call.resolve(new JSObject().put("status", "check-failed"));
            }
        });
    }

    @PluginMethod
    public void pickPhoto(PluginCall call) {
        String source = call.getString("source", "photos");
        if ("camera".equals(source)) {
            launchCamera(call);
            return;
        }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("image/*");
        startActivityForResult(call, intent, "handlePhotoResult");
    }

    private void launchCamera(PluginCall call) {
        try {
            File file = new File(getContext().getCacheDir(), "camera-" + UUID.randomUUID() + ".jpg");
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            if (intent.resolveActivity(getContext().getPackageManager()) == null) {
                call.reject("No camera application is available", "UNAVAILABLE");
                return;
            }
            pendingCameraUri = uri;
            temporaryCameraFiles.put(uri.toString(), file);
            startActivityForResult(call, intent, "handlePhotoResult");
        } catch (Exception error) {
            call.reject("Unable to open the camera", "UNAVAILABLE", error);
        }
    }

    @PluginMethod
    public void pickFiles(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, call.getBoolean("allowMultiple", true));
        startActivityForResult(call, intent, "handleFilesResult");
    }

    @ActivityCallback
    private void handlePhotoResult(PluginCall call, ActivityResult result) {
        if (result.getResultCode() != Activity.RESULT_OK) {
            if (pendingCameraUri != null) deleteTemporaryCameraFile(pendingCameraUri.toString());
            pendingCameraUri = null;
            call.resolve();
            return;
        }
        Uri uri = pendingCameraUri;
        pendingCameraUri = null;
        if (uri == null && result.getData() != null) uri = result.getData().getData();
        if (uri == null) {
            call.resolve();
            return;
        }
        try {
            call.resolve((JSObject) new JSObject().put("file", describe(uri, temporaryCameraFiles.containsKey(uri.toString()))));
        } catch (Exception error) {
            call.reject("Unable to read the selected photo", "NATIVE_FAILED", error);
        }
    }

    @ActivityCallback
    private void handleFilesResult(PluginCall call, ActivityResult result) {
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.resolve();
            return;
        }
        JSArray files = new JSArray();
        try {
            Intent data = result.getData();
            if (data.getClipData() != null) {
                for (int index = 0; index < data.getClipData().getItemCount(); index++) {
                    Uri uri = data.getClipData().getItemAt(index).getUri();
                    files.put(describe(uri, false));
                }
            } else if (data.getData() != null) {
                files.put(describe(data.getData(), false));
            }
            call.resolve((JSObject) new JSObject().put("files", files));
        } catch (Exception error) {
            call.reject("Unable to read the selected files", "NATIVE_FAILED", error);
        }
    }

    @PluginMethod
    public void readFile(PluginCall call) {
        String raw = call.getString("uri");
        boolean temporary = call.getBoolean("temporary", false);
        if (raw == null) {
            call.reject("A file URI is required", "NATIVE_FAILED");
            return;
        }
        Integer chunkLength = call.getInt("length");
        if (chunkLength != null) {
            new Thread(() -> readFileChunk(call, raw, chunkLength), "idbots-native-file-read").start();
            return;
        }
        try {
            Uri uri = Uri.parse(raw);
            validateReadableUri(uri);
            long declaredSize = sizeOf(uri);
            if (declaredSize > MAX_FILE_BYTES) {
                call.reject("File exceeds the 25 MB limit", "TOO_LARGE");
                return;
            }
            byte[] bytes = readBytes(uri);
            JSObject response = new JSObject();
            response.put("name", nameOf(uri));
            response.put("mime", mimeOf(uri));
            response.put("size", bytes.length);
            response.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
            call.resolve(response);
        } catch (SecurityException error) {
            call.reject("File permission was denied", "PERMISSION_DENIED", error);
        } catch (OversizeException error) {
            call.reject("File exceeds the 25 MB limit", "TOO_LARGE");
        } catch (Exception error) {
            call.reject("Unable to read the selected file", "NATIVE_FAILED", error);
        } finally {
            if (temporary) deleteTemporaryCameraFile(raw);
        }
    }

    private void readFileChunk(PluginCall call, String raw, int requestedLength) {
        Uri uri = Uri.parse(raw);
        boolean temporary = call.getBoolean("temporary", false);
        int offset = Math.max(0, call.getInt("offset", 0));
        boolean end = false;
        try {
            validateReadableUri(uri);
            if (requestedLength <= 0 || offset > MAX_FILE_BYTES) {
                call.reject("Invalid file chunk request", "NATIVE_FAILED");
                return;
            }
            long declaredSize = sizeOf(uri);
            if (declaredSize > MAX_FILE_BYTES) {
                call.reject("File exceeds the 25 MB limit", "TOO_LARGE");
                return;
            }
            int length = Math.min(requestedLength, 256 * 1024);
            byte[] bytes = new byte[length];
            int total = 0;
            try (InputStream stream = openStream(uri)) {
                long remaining = offset;
                while (remaining > 0) {
                    long skipped = stream.skip(remaining);
                    if (skipped > 0) {
                        remaining -= skipped;
                    } else if (stream.read() >= 0) {
                        remaining -= 1;
                    } else {
                        break;
                    }
                }
                if (remaining == 0) {
                    while (total < length) {
                        int read = stream.read(bytes, total, length - total);
                        if (read < 0) break;
                        total += read;
                    }
                }
            }
            end = total < length || (declaredSize >= 0 && offset + total >= declaredSize);
            if (offset + total > MAX_FILE_BYTES) throw new OversizeException();
            JSObject response = new JSObject();
            response.put("name", nameOf(uri));
            response.put("mime", mimeOf(uri));
            response.put("size", declaredSize);
            response.put("offset", offset);
            response.put("chunked", true);
            response.put("end", end);
            response.put("data", Base64.encodeToString(bytes, 0, total, Base64.NO_WRAP));
            call.resolve(response);
        } catch (SecurityException error) {
            call.reject("File permission was denied", "PERMISSION_DENIED", error);
        } catch (OversizeException error) {
            call.reject("File exceeds the 25 MB limit", "TOO_LARGE");
        } catch (Exception error) {
            call.reject("Unable to read the selected file", "NATIVE_FAILED", error);
        } finally {
            if (temporary && end) deleteTemporaryCameraFile(raw);
        }
    }

    private void validateReadableUri(Uri uri) throws Exception {
        String scheme = uri.getScheme();
        if (!"content".equals(scheme) && !"file".equals(scheme)) {
            throw new IllegalArgumentException("Only selected content files can be read");
        }
        if ("file".equals(scheme) && !isOwnedCameraFile(new File(uri.getPath() == null ? "" : uri.getPath()))) {
            throw new SecurityException("Only temporary camera files can be read by path");
        }
    }

    private static final long MAX_MEDIA_BYTES = 250L * 1024L * 1024L;

    @PluginMethod
    public void saveMedia(PluginCall call) {
        String raw = call.getString("url", "");
        String kind = call.getString("kind", "");
        String filename = call.getString("filename", "media");
        String mime = call.getString("mime", "");
        if (raw == null) raw = "";
        if (kind == null) kind = "";
        if (filename == null || filename.trim().isEmpty()) filename = "media";
        if (mime == null) mime = "";

        // Same-origin signed `/files/` validation — the native mirror of the
        // bootstrap check, so the plugin never becomes an open downloader.
        boolean validKind = "image".equals(kind) || "video".equals(kind) || "audio".equals(kind);
        boolean validUrl = false;
        try {
            URI uri = URI.create(raw.trim());
            validUrl = NativeOriginPolicy.isTrustedRemote(raw.trim(), BuildConfig.NATIVE_REMOTE_ORIGIN)
                && uri.getPath() != null && uri.getPath().startsWith("/files/")
                && uri.getUserInfo() == null;
        } catch (RuntimeException error) {
            validUrl = false;
        }
        if (!validUrl || !validKind) {
            call.reject("Only same-origin signed image, video and audio URLs can be saved", "NATIVE_FAILED");
            return;
        }

        final String targetUrl = raw.trim();
        final String targetName = sanitizeMediaFilename(filename.trim(), mime);
        final String targetMime = mime.trim();
        final String targetKind = kind;
        new Thread(() -> saveMediaOnWorker(call, targetUrl, targetName, targetMime, targetKind), "idbots-native-media-save").start();
    }

    private void saveMediaOnWorker(PluginCall call, String targetUrl, String displayName, String mime, String kind) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(targetUrl).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15_000);
            connection.setReadTimeout(60_000);
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("Cookie", CookieManager.getInstance().getCookie(targetUrl) == null
                ? "" : CookieManager.getInstance().getCookie(targetUrl));
            connection.connect();
            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                call.reject("Media download returned HTTP " + status, "NATIVE_FAILED");
                return;
            }
            long declaredLength = connection.getContentLengthLong();
            if (declaredLength > MAX_MEDIA_BYTES) {
                call.reject("Media exceeds the 250 MB limit", "TOO_LARGE");
                return;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                saveMediaIntoStore(call, connection.getInputStream(), displayName, mime, kind);
            } else {
                saveMediaToCacheAndShare(call, connection.getInputStream(), displayName, mime);
            }
        } catch (OversizeException error) {
            call.reject("Media exceeds the 250 MB limit", "TOO_LARGE");
        } catch (Exception error) {
            call.reject("Media download failed", "NATIVE_FAILED", error);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void saveMediaIntoStore(PluginCall call, InputStream body, String displayName, String mime, String kind) throws Exception {
        String collection;
        String relativePath;
        if ("video".equals(kind)) {
            collection = MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY).toString();
            relativePath = Environment.DIRECTORY_MOVIES + "/IDBots";
        } else if ("audio".equals(kind)) {
            collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY).toString();
            relativePath = Environment.DIRECTORY_MUSIC + "/IDBots";
        } else {
            collection = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY).toString();
            relativePath = Environment.DIRECTORY_PICTURES + "/IDBots";
        }
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, displayName);
        if (!mime.isEmpty()) values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri inserted = getContext().getContentResolver().insert(Uri.parse(collection), values);
        if (inserted == null) throw new IllegalStateException("MediaStore insert failed");
        boolean finished = false;
        try {
            try (OutputStream output = getContext().getContentResolver().openOutputStream(inserted)) {
                if (output == null) throw new IllegalStateException("MediaStore output stream failed");
                streamBody(body, output);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            getContext().getContentResolver().update(inserted, done, null, null);
            finished = true;
        } finally {
            if (!finished) {
                try {
                    getContext().getContentResolver().delete(inserted, null, null);
                } catch (Exception ignored) {
                }
            }
        }
        call.resolve((JSObject) new JSObject().put("result", "saved"));
    }

    private void saveMediaToCacheAndShare(PluginCall call, InputStream body, String displayName, String mime) throws Exception {
        File directory = new File(getContext().getCacheDir(), "media-share");
        if (!directory.exists() && !directory.mkdirs()) throw new IllegalStateException("Unable to create the share directory");
        final File target = new File(directory, displayName);
        try (OutputStream output = new FileOutputStream(target)) {
            streamBody(body, output);
        }
        final String shareMime = mime.isEmpty() ? "application/octet-stream" : mime;
        getBridge().getActivity().runOnUiThread(() -> {
            try {
                Uri content = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", target);
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType(shareMime);
                send.putExtra(Intent.EXTRA_STREAM, content);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                Intent chooser = Intent.createChooser(send, displayName);
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getBridge().getActivity().startActivity(chooser);
                call.resolve((JSObject) new JSObject().put("result", "shared"));
            } catch (Exception error) {
                call.reject("No system share target is available", "UNAVAILABLE", error);
            }
        });
    }

    private void streamBody(InputStream input, OutputStream output) throws Exception {
        byte[] buffer = new byte[64 * 1024];
        long total = 0;
        int read;
        while ((read = input.read(buffer)) != -1) {
            total += read;
            if (total > MAX_MEDIA_BYTES) throw new OversizeException();
            output.write(buffer, 0, read);
        }
    }

    private String sanitizeMediaFilename(String raw, String mime) {
        StringBuilder cleaned = new StringBuilder();
        for (int index = 0; index < raw.length() && cleaned.length() < 120; index += 1) {
            char c = raw.charAt(index);
            if (c == '/' || c == '\\' || c == ':' || Character.isISOControl(c)) {
                cleaned.append('-');
            } else {
                cleaned.append(c);
            }
        }
        String name = cleaned.length() == 0 ? "media" : cleaned.toString();
        String extension = extensionForMime(mime);
        if (extension != null) {
            String lower = name.toLowerCase(java.util.Locale.US);
            if (!lower.endsWith("." + extension)) {
                int dot = name.lastIndexOf('.');
                if (dot > 0) name = name.substring(0, dot);
                name = name + "." + extension;
            }
        }
        return name;
    }

    private String extensionForMime(String mime) {
        switch (mime) {
            case "image/png": return "png";
            case "image/jpeg": return "jpg";
            case "image/gif": return "gif";
            case "image/webp": return "webp";
            case "image/avif": return "avif";
            case "video/mp4": return "mp4";
            case "video/quicktime": return "mov";
            case "video/webm": return "webm";
            case "audio/mpeg": return "mp3";
            case "audio/mp4": return "m4a";
            case "audio/aac": return "aac";
            case "audio/wav": return "wav";
            default: return null;
        }
    }

    @PluginMethod
    public void shareArtifact(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null) url = "";
        String filename = call.getString("filename", "File");
        if (filename == null) filename = "File";
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme();
        if ((!"https".equals(scheme) && !"http".equals(scheme)) || uri.getHost() == null || uri.getUserInfo() != null) {
            call.reject("Only HTTP(S) artifact URLs can be shared", "NATIVE_FAILED");
            return;
        }
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_TEXT, url);
        send.putExtra(Intent.EXTRA_TITLE, filename);
        Intent chooser = Intent.createChooser(send, filename);
        if (chooser.resolveActivity(getContext().getPackageManager()) == null) {
            call.reject("No system share target is available", "UNAVAILABLE");
            return;
        }
        try {
            getBridge().getActivity().startActivity(chooser);
            call.resolve((JSObject) new JSObject().put("result", "shared"));
        } catch (android.content.ActivityNotFoundException error) {
            call.reject("No system share target is available", "UNAVAILABLE", error);
        }
    }

    @PluginMethod
    public void setSecureScreen(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", false);
        getBridge().getActivity().runOnUiThread(() -> {
            if (enabled) {
                getBridge().getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            } else {
                getBridge().getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
            getBridge().getActivity().startActivity(intent);
            call.resolve();
        } catch (android.content.ActivityNotFoundException error) {
            call.reject("System notification settings are unavailable", "UNAVAILABLE", error);
        }
    }

    @PluginMethod
    public void haptic(PluginCall call) {
        String rawStyle = call.getString("style", "medium");
        String style = rawStyle == null ? "medium" : rawStyle;
        if ("prepare".equals(style)) {
            call.resolve();
            return;
        }
        boolean vibrated = false;
        try {
            Vibrator vibrator = resolveVibrator();
            if (vibrator != null && vibrator.hasVibrator()) {
                boolean hasAmplitude = vibrator.hasAmplitudeControl();
                VibrationEffect effect;
                if ("ready".equals(style) || "heavy".equals(style)) {
                    effect = VibrationEffect.createOneShot(38L, hasAmplitude ? 225 : VibrationEffect.DEFAULT_AMPLITUDE);
                } else if ("light".equals(style)) {
                    effect = VibrationEffect.createOneShot(12L, hasAmplitude ? 110 : VibrationEffect.DEFAULT_AMPLITUDE);
                } else {
                    effect = VibrationEffect.createOneShot(22L, VibrationEffect.DEFAULT_AMPLITUDE);
                }
                vibrator.vibrate(effect);
                vibrated = true;
            }
        } catch (Exception ignored) {
        }
        if (!vibrated && getBridge() != null && getBridge().getActivity() != null) {
            final int constant = "light".equals(style)
                ? HapticFeedbackConstants.CLOCK_TICK
                : HapticFeedbackConstants.LONG_PRESS;
            getBridge().getActivity().runOnUiThread(() -> {
                View view = getBridge().getWebView();
                if (view != null) {
                    view.performHapticFeedback(constant);
                }
            });
        }
        call.resolve();
    }

    @SuppressWarnings("deprecation")
    private Vibrator resolveVibrator() {
        Context context = getContext();
        if (context == null) return null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager manager = (VibratorManager) context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            return manager != null ? manager.getDefaultVibrator() : null;
        }
        return (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
    }

    private JSObject describe(Uri uri, boolean temporary) throws Exception {
        JSObject descriptor = new JSObject();
        descriptor.put("uri", uri.toString());
        descriptor.put("name", nameOf(uri));
        descriptor.put("mime", mimeOf(uri));
        descriptor.put("size", sizeOf(uri));
        descriptor.put("temporary", temporary);
        return descriptor;
    }

    private String nameOf(Uri uri) {
        if ("file".equals(uri.getScheme())) return new File(uri.getPath()).getName();
        try (Cursor cursor = getContext().getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) {
                    String displayName = cursor.getString(index);
                    if (displayName != null && !displayName.isEmpty()) return displayName;
                }
            }
        } catch (Exception ignored) {
        }
        return uri.getLastPathSegment() == null ? "file" : uri.getLastPathSegment();
    }

    private String mimeOf(Uri uri) {
        String mime = getContext().getContentResolver().getType(uri);
        return mime == null ? "application/octet-stream" : mime;
    }

    private long sizeOf(Uri uri) {
        if ("file".equals(uri.getScheme())) return new File(uri.getPath()).length();
        try (Cursor cursor = getContext().getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (index >= 0 && !cursor.isNull(index)) return cursor.getLong(index);
            }
        } catch (Exception ignored) {
            return -1;
        }
        return -1;
    }

    private InputStream openStream(Uri uri) throws Exception {
        InputStream input = "file".equals(uri.getScheme())
            ? new FileInputStream(new File(uri.getPath()))
            : getContext().getContentResolver().openInputStream(uri);
        if (input == null) throw new IllegalStateException("Unable to open the selected file");
        return input;
    }

    private byte[] readBytes(Uri uri) throws Exception {
        try (InputStream stream = openStream(uri); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            long total = 0;
            int read;
            while ((read = stream.read(buffer)) != -1) {
                total += read;
                if (total > MAX_FILE_BYTES) throw new OversizeException();
                output.write(buffer, 0, read);
            }
            return output.toByteArray();
        }
    }

    private boolean isOwnedCameraFile(File file) throws Exception {
        String cachePath = getContext().getCacheDir().getCanonicalPath() + File.separator;
        return file.getCanonicalPath().startsWith(cachePath) && file.getName().startsWith("camera-");
    }

    private void deleteTemporaryCameraFile(String raw) {
        File file = temporaryCameraFiles.remove(raw);
        if (file == null) return;
        try {
            if (isOwnedCameraFile(file) && file.exists()) file.delete();
        } catch (Exception ignored) {
        }
    }

    private static final class OversizeException extends Exception {}
}
