package com.idbots.world;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.drawable.Drawable;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;
import androidx.activity.ComponentActivity;
import androidx.core.content.ContextCompat;
import androidx.core.view.ViewCompat;

/**
 * Full-bleed native launch splash overlay that renders {@code @drawable/splash_art} from the first
 * frame of {@link MainActivity} until the remote WebView finishes painting its initial document.
 *
 * Android 12+ restricts the OS starting window to a solid color plus a clipped center icon, and
 * Capacitor's BridgeActivity swaps to {@code AppTheme.NoActionBar} before the WebView has loaded,
 * which otherwise flashes an empty WebView surface. Keeping the launch artwork in a decor overlay
 * spanning SystemBars padding eliminates both the system fallback icon and the WebView blank flash.
 */
final class NativeLaunchSplash {
    private static final int MATCH_PARENT = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final float OVERLAY_TRANSLATION_Z = 1000f;

    private final ComponentActivity activity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private FrameLayout overlay;
    private SplashArtImageView artView;
    private long shownAtMs;
    private boolean dismissed;
    private boolean webViewReady;
    private boolean decorClipChanged;
    private boolean decorClipToPadding;
    private boolean barColorsSaved;
    private int previousStatusBarColor;
    private int previousNavigationBarColor;

    private final Runnable fallbackDismiss = this::beginFadeOut;
    private final Runnable scheduledDismiss = this::beginFadeOut;

    NativeLaunchSplash(ComponentActivity activity) {
        this.activity = activity;
    }

    void show() {
        if (overlay != null || dismissed) return;
        Window window = activity.getWindow();
        ViewGroup decor = window != null ? (ViewGroup) window.getDecorView() : null;
        if (decor == null) return;

        int launchColor = ContextCompat.getColor(activity, R.color.idbots_launch);
        if (!decorClipChanged) {
            decorClipToPadding = decor.getClipToPadding();
            decorClipChanged = true;
        }
        decor.setClipToPadding(false);

        if (!barColorsSaved) {
            previousStatusBarColor = window.getStatusBarColor();
            previousNavigationBarColor = window.getNavigationBarColor();
            barColorsSaved = true;
        }
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);

        overlay = new FrameLayout(decor.getContext());
        overlay.setBackgroundColor(launchColor);
        overlay.setClickable(true);
        ViewCompat.setTranslationZ(overlay, OVERLAY_TRANSLATION_Z);

        artView = new SplashArtImageView(decor.getContext());
        artView.setImageResource(R.drawable.splash_art);
        overlay.addView(artView, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        // Follow Capacitor SystemBars decor padding changes without consuming insets meant for WebView.
        overlay.setOnApplyWindowInsetsListener(this::followDecorPadding);
        decor.addView(overlay, layoutSpanningPadding(decor));

        shownAtMs = SystemClock.elapsedRealtime();
        handler.postDelayed(fallbackDismiss, SplashArtPolicy.MAX_DISPLAY_MS);
    }

    void onConfigurationChanged() {
        if (artView != null && !dismissed) {
            artView.setImageResource(R.drawable.splash_art);
            artView.applySplashMatrix();
        }
        if (overlay != null) {
            spanDecorPadding(overlay);
        }
    }

    void notifyWebViewReady() {
        if (dismissed || webViewReady) return;
        webViewReady = true;
        handler.post(() -> {
            if (dismissed || overlay == null) return;
            long remaining = SplashArtPolicy.remainingHoldMs(shownAtMs, SystemClock.elapsedRealtime());
            handler.removeCallbacks(scheduledDismiss);
            if (remaining <= 0L) {
                beginFadeOut();
            } else {
                handler.postDelayed(scheduledDismiss, remaining);
            }
        });
    }

    void destroy() {
        dismissed = true;
        handler.removeCallbacks(fallbackDismiss);
        handler.removeCallbacks(scheduledDismiss);
        detachOverlay();
    }

    private void beginFadeOut() {
        if (dismissed) return;
        dismissed = true;
        handler.removeCallbacks(fallbackDismiss);
        handler.removeCallbacks(scheduledDismiss);
        FrameLayout target = overlay;
        if (target == null) return;
        target.setClickable(false);
        target.animate()
            .alpha(0f)
            .setDuration(SplashArtPolicy.FADE_OUT_MS)
            .setInterpolator(new DecelerateInterpolator())
            .setListener(new AnimatorListenerAdapter() {
                @Override
                public void onAnimationEnd(Animator animation) {
                    detachOverlay();
                }

                @Override
                public void onAnimationCancel(Animator animation) {
                    detachOverlay();
                }
            })
            .start();
    }

    private void detachOverlay() {
        FrameLayout target = overlay;
        overlay = null;
        artView = null;
        if (target != null) {
            target.animate().setListener(null).cancel();
            ViewGroup parent = target.getParent() instanceof ViewGroup ? (ViewGroup) target.getParent() : null;
            if (parent != null) {
                parent.removeView(target);
                if (decorClipChanged) {
                    parent.setClipToPadding(decorClipToPadding);
                    decorClipChanged = false;
                }
            }
            target.removeAllViews();
        }
        if (barColorsSaved) {
            Window window = activity.getWindow();
            if (window != null) {
                window.setStatusBarColor(previousStatusBarColor);
                window.setNavigationBarColor(previousNavigationBarColor);
            }
            barColorsSaved = false;
        }
    }

    private WindowInsets followDecorPadding(View view, WindowInsets insets) {
        spanDecorPadding(view);
        return insets;
    }

    private static FrameLayout.LayoutParams layoutSpanningPadding(ViewGroup decor) {
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT);
        params.setMargins(
            -decor.getPaddingLeft(), -decor.getPaddingTop(), -decor.getPaddingRight(), -decor.getPaddingBottom());
        return params;
    }

    private static void spanDecorPadding(View view) {
        if (!(view.getParent() instanceof ViewGroup)) return;
        ViewGroup decor = (ViewGroup) view.getParent();
        ViewGroup.LayoutParams raw = view.getLayoutParams();
        if (!(raw instanceof FrameLayout.LayoutParams)) return;
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) raw;
        int left = -decor.getPaddingLeft();
        int top = -decor.getPaddingTop();
        int right = -decor.getPaddingRight();
        int bottom = -decor.getPaddingBottom();
        if (params.leftMargin != left || params.topMargin != top
                || params.rightMargin != right || params.bottomMargin != bottom) {
            params.setMargins(left, top, right, bottom);
            view.setLayoutParams(params);
        }
    }

    private static final class SplashArtImageView extends ImageView {
        private final Matrix drawMatrix = new Matrix();

        SplashArtImageView(Context context) {
            super(context);
            setScaleType(ScaleType.MATRIX);
        }

        @Override
        protected boolean setFrame(int l, int t, int r, int b) {
            boolean changed = super.setFrame(l, t, r, b);
            applySplashMatrix();
            return changed;
        }

        @Override
        public void setImageDrawable(Drawable drawable) {
            super.setImageDrawable(drawable);
            applySplashMatrix();
        }

        void applySplashMatrix() {
            Drawable drawable = getDrawable();
            if (drawable == null) return;
            int vw = getWidth();
            int vh = getHeight();
            int dw = drawable.getIntrinsicWidth();
            int dh = drawable.getIntrinsicHeight();
            if (vw <= 0 || vh <= 0 || dw <= 0 || dh <= 0) return;
            SplashArtPolicy.Transform t = SplashArtPolicy.computeTransform(vw, vh, dw, dh);
            drawMatrix.reset();
            drawMatrix.setScale(t.scale, t.scale);
            drawMatrix.postTranslate(t.translateX, t.translateY);
            setImageMatrix(drawMatrix);
        }
    }
}
