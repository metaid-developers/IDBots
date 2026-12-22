package com.idbots.world;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.util.Log;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

public class NativeShellWebViewClient extends BridgeWebViewClient {
    private static final long INITIAL_VISUAL_STATE_REQUEST_ID = 1L;
    private final Bridge bridge;
    private final Runnable onFirstVisualReady;
    private boolean firstVisualNotified;

    NativeShellWebViewClient(Bridge bridge) {
        this(bridge, null);
    }

    NativeShellWebViewClient(Bridge bridge, Runnable onFirstVisualReady) {
        super(bridge);
        this.bridge = bridge;
        this.onFirstVisualReady = onFirstVisualReady;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (request == null || request.getUrl() == null) {
            return true;
        }
        String candidate = request.getUrl().toString();
        if (NativeOriginPolicy.isTrustedRemote(candidate, BuildConfig.NATIVE_REMOTE_ORIGIN) || NativeOriginPolicy.isBundledOffline(candidate)) {
            return false;
        }
        // WebView invokes shouldOverrideUrlLoading for iframe navigations too.
        // The Browser surface and MetaApp previews intentionally live in
        // srcdoc/data/blob/web subframes; blocking those leaves iframes blank.
        // Keep exact-origin and external-handoff rules main-frame only.
        if (!request.isForMainFrame()) {
            return !NativeOriginPolicy.isAllowedSubframe(candidate);
        }
        if (NativeOriginPolicy.isApprovedExternal(candidate)) {
            openExternal(candidate);
        }
        return true;
    }

    @Override
    public void onPageFinished(WebView view, String url) {
        super.onPageFinished(view, url);
        notifyFirstVisualReady(view);
        String currentUrl = view.getUrl();
        if (BuildConfig.DEBUG && currentUrl != null && NativeOriginPolicy.isTrustedRemote(currentUrl, BuildConfig.NATIVE_REMOTE_ORIGIN)) {
            String proof = "(function(){var n=window.idbotsNative;var p=window.idbotsNativeProof;var f=window.idbotsMobile;if(!n||location.origin!=='" + BuildConfig.NATIVE_REMOTE_ORIGIN + "')return null;return JSON.stringify({origin:location.origin,nativeBridgeVersion:n&&n.nativeBridgeVersion,nativePhase:n&&n.bootstrap&&n.bootstrap.phase,platform:n&&n.bootstrap&&n.bootstrap.platform,proof:p,capabilities:n&&n.getCapabilities(),shell:f&&f.shell,os:f&&f.os});})()";
            view.evaluateJavascript(proof, value -> {
                if (value != null && !"null".equals(value)) {
                    Log.i("NS0_BOOTSTRAP", value);
                }
            });
        }
    }

    private void notifyFirstVisualReady(WebView view) {
        if (firstVisualNotified || onFirstVisualReady == null) {
            return;
        }
        firstVisualNotified = true;
        Runnable callback = onFirstVisualReady;
        if (view != null) {
            view.postVisualStateCallback(INITIAL_VISUAL_STATE_REQUEST_ID, new WebView.VisualStateCallback() {
                @Override
                public void onComplete(long requestId) {
                    callback.run();
                }
            });
        } else {
            callback.run();
        }
    }

    private void openExternal(String candidate) {
        try {
            Uri uri = Uri.parse(candidate);
            if (BuildConfig.DEBUG) {
                Log.i("NS0_EXTERNAL_HANDOFF", "scheme=" + uri.getScheme() + " host=" + uri.getHost());
            }
            if (bridge.getActivity() != null) {
                bridge.getActivity().startActivity(new Intent(Intent.ACTION_VIEW, uri));
            }
        } catch (ActivityNotFoundException | SecurityException ignored) {
            Log.w("NS0_NAVIGATION", "No system application accepted an approved external link");
        }
    }
}
