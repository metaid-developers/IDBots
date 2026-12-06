package com.idbots.world;

import android.content.pm.ActivityInfo;

/**
 * Pure decisions for the WebView fullscreen host, kept free of Android
 * runtime calls so the JVM unit tests cover them.
 */
final class VideoFullscreenPolicy {
    /** No orientation request: keep whatever the activity already has. */
    static final int KEEP_ORIENTATION = -2;
    /** A hint older than this never applies to a later, unrelated fullscreen request. */
    static final long HINT_TTL_MS = 5_000L;

    private VideoFullscreenPolicy() {}

    /** landscape and portrait pass through; anything else is auto. */
    static String normalizeOrientation(String raw) {
        if ("landscape".equals(raw) || "portrait".equals(raw)) return raw;
        return "auto";
    }

    static boolean hintIsFresh(long hintedAtMs, long nowMs) {
        return hintedAtMs > 0L && nowMs >= hintedAtMs && nowMs - hintedAtMs <= HINT_TTL_MS;
    }

    /**
     * A landscape clip goes landscape even under rotation lock (the norm for
     * video apps); auto keeps the current orientation.
     */
    static int requestedOrientation(String orientation) {
        if ("landscape".equals(orientation)) return ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
        if ("portrait".equals(orientation)) return ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
        return KEEP_ORIENTATION;
    }
}
