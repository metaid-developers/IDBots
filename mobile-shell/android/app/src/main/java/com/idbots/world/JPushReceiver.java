package com.idbots.world;

import android.content.Context;
import cn.jpush.android.api.NotificationMessage;
import cn.jpush.android.service.JPushMessageReceiver;
import org.json.JSONObject;

public class JPushReceiver extends JPushMessageReceiver {
    @Override
    public void onRegister(Context context, String registrationId) {
        super.onRegister(context, registrationId);
        if (registrationId != null && registrationId.length() > 0) {
            JPushNativePlugin.onRegistrationId(registrationId);
        }
    }

    @Override
    public void onNotifyMessageOpened(Context context, NotificationMessage message) {
        super.onNotifyMessageOpened(context, message);
        String eventId = eventIdFrom(message == null ? null : message.notificationExtras);
        if (eventId != null) JPushNativePlugin.onNotificationOpened(context, eventId);
    }

    static String eventIdFrom(String extrasJson) {
        if (extrasJson == null) return null;
        try {
            String eventId = new JSONObject(extrasJson).optString("eventId");
            return eventId.length() > 0 && eventId.length() <= 200 ? eventId : null;
        } catch (Exception ignored) {
            return null;
        }
    }
}
