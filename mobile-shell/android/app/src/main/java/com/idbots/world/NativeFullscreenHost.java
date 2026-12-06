package com.idbots.world;

import android.graphics.Color;
import android.os.Build;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.widget.FrameLayout;
import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.core.view.WindowCompat;

/**
 * Shows the WebView's fullscreen custom view (HTML5 fullscreen, video) over the whole
 * window — immersive, in the video's orientation — and leaves it on the Android back key.
 *
 * Capacitor's stock {@code BridgeWebChromeClient} dismisses every custom view as soon as
 * it arrives, which is why fullscreen video used to do nothing.
 *
 * The holder is black and spans the whole window; the custom view is inset to the
 * cutout-safe area inside it, so no control can end up under a camera cutout and the strip
 * beside the cutout is black. The window changes shape (immersive mode, orientation,
 * cutout mode) only after the swap to or from the fullscreen view has been drawn once, so
 * the two never land on the compositor in the same frame.
 */
final class NativeFullscreenHost {
    private static final int MATCH_PARENT = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final int SYSTEM_BARS_OR_CUTOUT =
        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout();

    private final ComponentActivity activity;
    private final OnBackPressedCallback backCallback;
    private FrameLayout holder;
    private WebChromeClient.CustomViewCallback customViewCallback;
    /** True while the window is immersive / rotated / laid out into the cutout. */
    private boolean environmentChanged;
    private int previousOrientation;
    private int previousCutoutMode;
    /** The decor's clip-to-padding as found before a custom view was first shown. */
    private boolean decorClipChanged;
    private boolean decorClipToPadding;
    private volatile String pendingOrientation;
    private volatile long pendingOrientationAtMs;

    NativeFullscreenHost(ComponentActivity activity) {
        this.activity = activity;
        backCallback = new OnBackPressedCallback(false) {
            @Override
            public void handleOnBackPressed() {
                exit();
            }
        };
    }

    /** Registers the back handler; it only intercepts while a custom view is showing. */
    void install() {
        activity.getOnBackPressedDispatcher().addCallback(activity, backCallback);
    }

    /** Orientation hint from the page for the fullscreen it is about to request. */
    void prepare(String orientation) {
        pendingOrientation = VideoFullscreenPolicy.normalizeOrientation(orientation);
        pendingOrientationAtMs = SystemClock.elapsedRealtime();
    }

    /** WebView callback: the page entered fullscreen. Always on the main thread. */
    void show(View view, WebChromeClient.CustomViewCallback callback) {
        Window window = activity.getWindow();
        ViewGroup decor = window != null ? (ViewGroup) window.getDecorView() : null;
        if (holder != null || decor == null) {
            callback.onCustomViewHidden();
            return;
        }
        if (!decorClipChanged) {
            decorClipToPadding = decor.getClipToPadding();
            decorClipChanged = true;
        }
        // Capacitor's SystemBars listener keeps the decor padded by the system bars and the
        // display cutout; the holder has to be drawn there too.
        decor.setClipToPadding(false);
        customViewCallback = callback;
        holder = new FrameLayout(decor.getContext());
        holder.setBackgroundColor(Color.BLACK);
        holder.addView(view, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        holder.setOnApplyWindowInsetsListener(this::fullscreenInsets);
        applySafeAreaMargin(ViewCompat.getRootWindowInsets(decor));
        decor.addView(holder, layoutSpanningPadding(decor));
        backCallback.setEnabled(true);
        afterNextDraw(this::enterImmersiveMode);
    }

    /** WebView callback: the page left fullscreen on its own (the controls' exit button). */
    void hide() {
        if (holder == null) return;
        FrameLayout target = holder;
        ViewGroup decor = target.getParent() instanceof ViewGroup ? (ViewGroup) target.getParent() : null;
        holder = null;
        customViewCallback = null;
        backCallback.setEnabled(false);
        if (decor != null) {
            decor.removeView(target);
            if (decorClipChanged) {
                decor.setClipToPadding(decorClipToPadding);
                decorClipChanged = false;
            }
        }
        target.removeAllViews();
        if (environmentChanged) afterNextDraw(this::leaveImmersiveMode);
    }

    /** Host-initiated exit (back key): the page learns it is no longer fullscreen. */
    void exit() {
        WebChromeClient.CustomViewCallback callback = customViewCallback;
        hide();
        if (callback != null) callback.onCustomViewHidden();
    }

    /**
     * Insets dispatched to the holder: the decor padding may have changed just before, and
     * the safe area is re-read on every dispatch because the rotation moves the cutout to
     * another edge. The custom view already keeps clear of the system bars and the cutout,
     * so those types are hidden from the page, which must not inset its fullscreen content
     * a second time.
     */
    private WindowInsets fullscreenInsets(View view, WindowInsets insets) {
        spanDecorPadding(view);
        applySafeAreaMargin(ViewCompat.getRootWindowInsets(view));
        WindowInsets stripped = new WindowInsetsCompat.Builder(WindowInsetsCompat.toWindowInsetsCompat(insets))
            .setInsets(SYSTEM_BARS_OR_CUTOUT, Insets.NONE)
            .build()
            .toWindowInsets();
        return stripped != null ? stripped : insets;
    }

    private void enterImmersiveMode() {
        if (holder == null) return;
        Window window = activity.getWindow();
        if (!environmentChanged) {
            environmentChanged = true;
            previousOrientation = activity.getRequestedOrientation();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                previousCutoutMode = window.getAttributes().layoutInDisplayCutoutMode;
                WindowManager.LayoutParams attributes = window.getAttributes();
                // Let the holder reach every screen edge past a camera cutout.
                attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
                window.setAttributes(attributes);
            }
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsetsCompat.Type.systemBars());
        }
        // Re-evaluated for every fullscreen: a back-to-back one may keep the immersive window.
        int orientation = VideoFullscreenPolicy.requestedOrientation(consumeOrientationHint());
        if (orientation != VideoFullscreenPolicy.KEEP_ORIENTATION) activity.setRequestedOrientation(orientation);
    }

    private void leaveImmersiveMode() {
        if (holder != null || !environmentChanged) return;
        environmentChanged = false;
        Window window = activity.getWindow();
        activity.setRequestedOrientation(previousOrientation);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams attributes = window.getAttributes();
            attributes.layoutInDisplayCutoutMode = previousCutoutMode;
            window.setAttributes(attributes);
        }
        WindowCompat.getInsetsController(window, window.getDecorView()).show(WindowInsetsCompat.Type.systemBars());
    }

    private static FrameLayout.LayoutParams layoutSpanningPadding(ViewGroup decor) {
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT);
        params.setMargins(
            -decor.getPaddingLeft(), -decor.getPaddingTop(), -decor.getPaddingRight(), -decor.getPaddingBottom());
        return params;
    }

    /** Follows the decor's current padding with matching negative margins. */
    private static void spanDecorPadding(View holder) {
        if (!(holder.getParent() instanceof ViewGroup)) return;
        ViewGroup decor = (ViewGroup) holder.getParent();
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) holder.getLayoutParams();
        int left = -decor.getPaddingLeft();
        int top = -decor.getPaddingTop();
        int right = -decor.getPaddingRight();
        int bottom = -decor.getPaddingBottom();
        if (params.leftMargin != left || params.topMargin != top
                || params.rightMargin != right || params.bottomMargin != bottom) {
            params.setMargins(left, top, right, bottom);
            holder.setLayoutParams(params);
        }
    }

    /** Insets the custom view to the cutout-safe area; {@code rootInsets} may be unknown yet. */
    private void applySafeAreaMargin(WindowInsetsCompat rootInsets) {
        Insets safe = rootInsets != null ? rootInsets.getInsets(SYSTEM_BARS_OR_CUTOUT) : Insets.NONE;
        if (holder == null || holder.getChildCount() == 0) return;
        View customView = holder.getChildAt(0);
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) customView.getLayoutParams();
        if (params.leftMargin == safe.left && params.topMargin == safe.top
                && params.rightMargin == safe.right && params.bottomMargin == safe.bottom) {
            return;
        }
        params.setMargins(safe.left, safe.top, safe.right, safe.bottom);
        customView.setLayoutParams(params);
    }

    /**
     * Runs {@code action} once the first frame that reflects the current view tree has been
     * drawn. A pre-draw listener may remove itself inside its callback; an on-draw listener
     * may not, and the action is posted so it lands after that frame's draw.
     */
    private void afterNextDraw(Runnable action) {
        View decor = activity.getWindow().getDecorView();
        ViewTreeObserver observer = decor.getViewTreeObserver();
        final ViewTreeObserver.OnPreDrawListener[] listener = new ViewTreeObserver.OnPreDrawListener[1];
        listener[0] = () -> {
            observer.removeOnPreDrawListener(listener[0]);
            decor.post(action);
            return true;
        };
        observer.addOnPreDrawListener(listener[0]);
    }

    private String consumeOrientationHint() {
        String hint = pendingOrientation;
        pendingOrientation = null;
        return VideoFullscreenPolicy.hintIsFresh(pendingOrientationAtMs, SystemClock.elapsedRealtime()) ? hint : "auto";
    }
}
