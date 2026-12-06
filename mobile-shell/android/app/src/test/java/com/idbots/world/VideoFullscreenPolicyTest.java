package com.idbots.world;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class VideoFullscreenPolicyTest {
    @Test
    public void orientationHintPassesOnlyLandscapeAndPortrait() {
        assertEquals("landscape", VideoFullscreenPolicy.normalizeOrientation("landscape"));
        assertEquals("portrait", VideoFullscreenPolicy.normalizeOrientation("portrait"));
        assertEquals("auto", VideoFullscreenPolicy.normalizeOrientation("auto"));
        assertEquals("auto", VideoFullscreenPolicy.normalizeOrientation("upside-down"));
        assertEquals("auto", VideoFullscreenPolicy.normalizeOrientation(""));
        assertEquals("auto", VideoFullscreenPolicy.normalizeOrientation(null));
    }

    @Test
    public void landscapeAndPortraitClipsForceTheirOrientationAndAutoKeepsTheCurrentOne() {
        // Compile-time constants: inlined by javac, so the android.jar stub is never executed.
        assertEquals(
            android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE,
            VideoFullscreenPolicy.requestedOrientation("landscape"));
        assertEquals(
            android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT,
            VideoFullscreenPolicy.requestedOrientation("portrait"));
        assertEquals(VideoFullscreenPolicy.KEEP_ORIENTATION, VideoFullscreenPolicy.requestedOrientation("auto"));
        assertEquals(VideoFullscreenPolicy.KEEP_ORIENTATION, VideoFullscreenPolicy.requestedOrientation(null));
    }

    @Test
    public void keepOrientationNeverCollidesWithARealActivityInfoConstant() {
        // ActivityInfo orientations are -1 (unspecified) and non-negative.
        assertEquals(-2, VideoFullscreenPolicy.KEEP_ORIENTATION);
    }

    @Test
    public void aHintOnlyAppliesToTheFullscreenAskedForRightAfterIt() {
        long hintedAt = 10_000L;
        assertTrue(VideoFullscreenPolicy.hintIsFresh(hintedAt, hintedAt));
        assertTrue(VideoFullscreenPolicy.hintIsFresh(hintedAt, hintedAt + VideoFullscreenPolicy.HINT_TTL_MS));
        assertFalse(VideoFullscreenPolicy.hintIsFresh(hintedAt, hintedAt + VideoFullscreenPolicy.HINT_TTL_MS + 1));
        // No hint was ever given, or the clock went backwards: never apply a stale orientation.
        assertFalse(VideoFullscreenPolicy.hintIsFresh(0L, hintedAt));
        assertFalse(VideoFullscreenPolicy.hintIsFresh(hintedAt, hintedAt - 1));
    }
}
