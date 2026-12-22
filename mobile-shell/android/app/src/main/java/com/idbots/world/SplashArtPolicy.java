package com.idbots.world;

/**
 * Pure sizing and timing rules for the full-bleed Android cold-start splash overlay.
 *
 * Portrait splash_art (754x844) and landscape splash_art (844x390) seamlessly extend their radial
 * orange glow to exact #F46A22 at all four edges, with the 3D robot and IDBots wordmark centered
 * inside the middle band. Matching the view height (capped only on ultra-narrow split-screen
 * slivers) reproduces the approved full-screen composition on every phone and tablet ratio without
 * clipping the robot or shrinking it on tall screens.
 */
final class SplashArtPolicy {
    static final long MIN_DISPLAY_MS = 700L;
    static final long MAX_DISPLAY_MS = 4500L;
    static final long FADE_OUT_MS = 220L;
    static final float SAFE_ART_WIDTH_RATIO = 0.44f;

    private SplashArtPolicy() {}

    static final class Transform {
        final float scale;
        final float translateX;
        final float translateY;

        Transform(float scale, float translateX, float translateY) {
            this.scale = scale;
            this.translateX = translateX;
            this.translateY = translateY;
        }
    }

    static Transform computeTransform(int viewWidth, int viewHeight, int drawableWidth, int drawableHeight) {
        if (viewWidth <= 0 || viewHeight <= 0 || drawableWidth <= 0 || drawableHeight <= 0) {
            return new Transform(1f, 0f, 0f);
        }
        float scaleByHeight = (float) viewHeight / (float) drawableHeight;
        float safeArtWidth = drawableWidth * SAFE_ART_WIDTH_RATIO;
        float maxScaleForSafeWidth = (float) viewWidth / safeArtWidth;
        float scale = Math.min(scaleByHeight, maxScaleForSafeWidth);
        float translateX = (viewWidth - drawableWidth * scale) * 0.5f;
        float translateY = (viewHeight - drawableHeight * scale) * 0.5f;
        return new Transform(scale, translateX, translateY);
    }

    static long remainingHoldMs(long shownAtMs, long nowMs) {
        long elapsed = Math.max(0L, nowMs - shownAtMs);
        return Math.max(0L, MIN_DISPLAY_MS - elapsed);
    }
}
