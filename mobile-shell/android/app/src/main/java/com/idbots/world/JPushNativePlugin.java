package com.idbots.world;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.ContextCompat;
import cn.jiguang.api.utils.JCollectionAuth;
import cn.jpush.android.api.JPushInterface;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "NativePush",
    permissions = @Permission(strings = {Manifest.permission.POST_NOTIFICATIONS}, alias = JPushNativePlugin.RECEIVE)
)
public class JPushNativePlugin extends Plugin {
    static final String RECEIVE = "receive";
    private static final String PREFS = "idbots_jpush";
    private static final String CONSENT_KEY = "collection_consent";
    static final String EXTRA_EVENT_ID = "com.idbots.world.push.EVENT_ID";
    private static volatile JPushNativePlugin active;
    private static volatile String pendingRegistrationId;
    private static volatile String pendingEventId;

    @Override
    public void load() {
        active = this;
        deliverActivityEvent(getBridge() == null || getBridge().getActivity() == null ? null : getBridge().getActivity().getIntent());
        flushPending();
    }

    @Override
    protected void handleOnDestroy() {
        if (active == this) active = null;
        super.handleOnDestroy();
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        deliverActivityEvent(intent);
    }

    static void onRegistrationId(String registrationId) {
        pendingRegistrationId = registrationId;
        flushPending();
    }

    static void onNotificationOpened(Context context, String eventId) {
        pendingEventId = eventId;
        if (context != null) {
            Intent launch = new Intent(context, MainActivity.class);
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            launch.putExtra(EXTRA_EVENT_ID, eventId);
            context.startActivity(launch);
        }
        flushPending();
    }

    private void deliverActivityEvent(Intent intent) {
        if (intent == null) return;
        String eventId = intent.getStringExtra(EXTRA_EVENT_ID);
        if (eventId != null && eventId.length() > 0 && eventId.length() <= 200) {
            pendingEventId = eventId;
            intent.removeExtra(EXTRA_EVENT_ID);
        }
    }

    private static synchronized void flushPending() {
        JPushNativePlugin plugin = active;
        if (plugin == null) return;
        if (pendingRegistrationId != null) {
            JSObject event = new JSObject().put("value", pendingRegistrationId);
            plugin.notifyListeners("registration", event, true);
            pendingRegistrationId = null;
        }
        if (pendingEventId != null) {
            JSObject data = new JSObject().put("eventId", pendingEventId);
            JSObject notification = new JSObject().put("data", data);
            JSObject event = new JSObject().put("actionId", "tap").put("notification", notification);
            plugin.notifyListeners("pushNotificationActionPerformed", event, true);
            pendingEventId = null;
        }
    }

    @PluginMethod
    public void checkPermissions(PluginCall call) {
        call.resolve(new JSObject().put("receive", notificationPermissionGranted() ? "granted" : permissionWasDenied() ? "denied" : "prompt"));
    }

    @PluginMethod
    public void requestPermissions(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || notificationPermissionGranted()) {
            markConsent();
            call.resolve(new JSObject().put("receive", "granted"));
            return;
        }
        requestPermissionForAlias(RECEIVE, call, "permissionsCallback");
    }

    @PermissionCallback
    private void permissionsCallback(PluginCall call) {
        boolean granted = notificationPermissionGranted();
        if (granted) markConsent();
        call.resolve(new JSObject().put("receive", granted ? "granted" : "denied"));
    }

    @PluginMethod
    public void register(PluginCall call) {
        if (!BuildConfig.JPUSH_CONFIGURED) {
            call.reject("JPush is not configured in this build", "UNAVAILABLE");
            return;
        }
        if (!hasConsent()) {
            call.reject("Push notifications have not been enabled by the user", "UNAVAILABLE");
            return;
        }
        try {
            Context context = getContext().getApplicationContext();
            JCollectionAuth.setAuth(context, true);
            JPushInterface.init(context);
            String registrationId = JPushInterface.getRegistrationID(context);
            if (registrationId != null && registrationId.length() > 0) onRegistrationId(registrationId);
            call.resolve();
        } catch (RuntimeException error) {
            call.reject("JPush registration failed", "UNAVAILABLE", error);
        }
    }

    @PluginMethod
    public void openNotificationSettings(PluginCall call) {
        try {
            Context context = getContext();
            Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
            getActivity().startActivity(intent);
            call.resolve();
        } catch (android.content.ActivityNotFoundException | NullPointerException error) {
            call.reject("System notification settings are unavailable", "UNAVAILABLE", error);
        }
    }

    private boolean notificationPermissionGranted() {
        Context context = getContext();
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean permissionWasDenied() {
        return getPermissionState(RECEIVE) == PermissionState.DENIED;
    }

    private SharedPreferences preferences() {
        return getContext().getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private boolean hasConsent() {
        return preferences().getBoolean(CONSENT_KEY, false);
    }

    private void markConsent() {
        preferences().edit().putBoolean(CONSENT_KEY, true).apply();
    }
}
