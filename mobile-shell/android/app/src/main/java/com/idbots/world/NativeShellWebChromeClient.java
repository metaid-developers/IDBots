package com.idbots.world;

import android.view.View;
import android.webkit.WebChromeClient;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

/**
 * Capacitor's chrome client plus a real fullscreen host. The stock
 * implementation answers every onShowCustomView with
 * callback.onCustomViewHidden(), which makes HTML5 fullscreen and video
 * fullscreen silent no-ops.
 */
public class NativeShellWebChromeClient extends BridgeWebChromeClient {
    private final NativeFullscreenHost fullscreen;

    public NativeShellWebChromeClient(Bridge bridge, NativeFullscreenHost fullscreen) {
        super(bridge);
        this.fullscreen = fullscreen;
    }

    @Override
    public void onShowCustomView(View view, CustomViewCallback callback) {
        fullscreen.show(view, callback);
    }

    @Override
    public void onHideCustomView() {
        fullscreen.hide();
    }
}
