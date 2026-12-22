package com.idbots.world;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class SplashArtPolicyTest {
    @Test
    public void portraitPhoneMatchesHeightAndCentersHorizontally() {
        // Huawei ALN-AL10 (1260x2720) with drawable-port-xxxhdpi/splash_art.webp (3016x3376)
        SplashArtPolicy.Transform t = SplashArtPolicy.computeTransform(1260, 2720, 3016, 3376);
        assertEquals(2720f / 3376f, t.scale, 1e-4f);
        assertEquals(0f, t.translateY, 0.5f);
        assertEquals((1260f - 3016f * t.scale) * 0.5f, t.translateX, 0.5f);
        assertTrue(t.translateX < 0f);
    }

    @Test
    public void landscapePhoneMatchesHeightWithoutVerticalClipping() {
        SplashArtPolicy.Transform t = SplashArtPolicy.computeTransform(2720, 1260, 3376, 1560);
        assertEquals(1260f / 1560f, t.scale, 1e-4f);
        assertEquals(0f, t.translateY, 0.5f);
    }

    @Test
    public void tabletPortraitLeavesSeamlessOrangeMarginsWithoutClippingWordmark() {
        SplashArtPolicy.Transform t = SplashArtPolicy.computeTransform(1800, 2000, 2262, 2532);
        assertEquals(2000f / 2532f, t.scale, 1e-4f);
        assertTrue(t.translateX > 0f);
        assertEquals(0f, t.translateY, 0.5f);
    }

    @Test
    public void ultraNarrowSplitScreenCapsScaleToKeepRobotVisible() {
        SplashArtPolicy.Transform t = SplashArtPolicy.computeTransform(320, 1600, 1508, 1688);
        float expectedCap = 320f / (1508f * SplashArtPolicy.SAFE_ART_WIDTH_RATIO);
        assertEquals(expectedCap, t.scale, 1e-4f);
        assertTrue(t.translateY > 0f);
    }

    @Test
    public void zeroDimensionsReturnIdentityTransform() {
        SplashArtPolicy.Transform t = SplashArtPolicy.computeTransform(0, 2720, 3016, 3376);
        assertEquals(1f, t.scale, 1e-4f);
        assertEquals(0f, t.translateX, 1e-4f);
        assertEquals(0f, t.translateY, 1e-4f);
    }

    @Test
    public void remainingHoldRespectsMinimumDisplayDuration() {
        assertEquals(SplashArtPolicy.MIN_DISPLAY_MS, SplashArtPolicy.remainingHoldMs(1000L, 1000L));
        assertEquals(300L, SplashArtPolicy.remainingHoldMs(1000L, 1400L));
        assertEquals(0L, SplashArtPolicy.remainingHoldMs(1000L, 1700L));
        assertEquals(0L, SplashArtPolicy.remainingHoldMs(1000L, 5000L));
        assertEquals(SplashArtPolicy.MIN_DISPLAY_MS, SplashArtPolicy.remainingHoldMs(1000L, 500L));
    }
}
