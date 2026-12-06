package com.idbots.world;

import org.junit.Test;

public class MainActivityTest {
    @Test
    public void missingBridgeSkipsWebViewClientInstallation() {
        MainActivity.installNativeWebViewClient(null);
    }

    @Test
    public void missingBridgeOrHostSkipsWebChromeClientInstallation() {
        // Capacitor's stock chrome client stays in place: no fullscreen host, nothing to hand views to.
        MainActivity.installNativeWebChromeClient(null, null);
    }
}
