// Pont JNI minimal vers le Discord Social SDK : statut (Rich Presence) sans authentification,
// transmis à l'application Discord installée sur le téléphone.
// Toutes les fonctions sont appelées depuis le même fil (DiscordPresencePlugin.worker).
#include <jni.h>
#include <stdbool.h>
#include <string.h>
#include <android/log.h>
#include "cdiscord.h"

#define TAG "WestGoDiscord"

static Discord_Client client;
static bool ready = false;

static void onLog(Discord_String message, Discord_LoggingSeverity severity, void* userData) {
    (void)userData;
    int prio = severity >= Discord_LoggingSeverity_Error ? ANDROID_LOG_ERROR
             : severity >= Discord_LoggingSeverity_Warning ? ANDROID_LOG_WARN : ANDROID_LOG_DEBUG;
    __android_log_print(prio, TAG, "%.*s", (int)message.size, (const char*)message.ptr);
}

static void onPresence(Discord_ClientResult* result, void* userData) {
    (void)userData;
    if (Discord_ClientResult_Successful(result)) {
        __android_log_print(ANDROID_LOG_DEBUG, TAG, "statut mis à jour");
    } else {
        Discord_String err;
        Discord_ClientResult_Error(result, &err);
        __android_log_print(ANDROID_LOG_WARN, TAG, "statut refusé : %.*s", (int)err.size, (const char*)err.ptr);
        Discord_Free(err.ptr);
    }
    Discord_ClientResult_Drop(result);
}

// Copie un byte[] Java (UTF-8) dans un Discord_String alloué par le SDK.
static bool toStr(JNIEnv* env, jbyteArray a, Discord_String* out) {
    if (!a) return false;
    jsize n = (*env)->GetArrayLength(env, a);
    if (n <= 0) return false;
    out->ptr = (uint8_t*)Discord_Alloc((size_t)n);
    out->size = (size_t)n;
    (*env)->GetByteArrayRegion(env, a, 0, n, (jbyte*)out->ptr);
    return true;
}

JNIEXPORT void JNICALL
Java_io_github_spacer3154_westgo_DiscordPresencePlugin_nativeInit(JNIEnv* env, jclass cls, jlong appId) {
    (void)env; (void)cls;
    if (ready) return;
    Discord_Client_Init(&client);
    Discord_Client_AddLogCallback(&client, onLog, NULL, NULL, Discord_LoggingSeverity_Warning);
    Discord_Client_SetApplicationId(&client, (uint64_t)appId);
    ready = true;
}

JNIEXPORT void JNICALL
Java_io_github_spacer3154_westgo_DiscordPresencePlugin_nativeSet(JNIEnv* env, jclass cls,
        jbyteArray name, jbyteArray details, jbyteArray state, jbyteArray image, jbyteArray imageText,
        jlong start, jlong end) {
    (void)cls;
    if (!ready) return;
    Discord_Activity activity;
    Discord_Activity_Init(&activity);
    Discord_Activity_SetType(&activity, Discord_ActivityTypes_Playing);

    Discord_String s;
    if (toStr(env, name, &s)) { Discord_Activity_SetName(&activity, s); Discord_Free(s.ptr); }
    if (toStr(env, details, &s)) { Discord_Activity_SetDetails(&activity, &s); Discord_Free(s.ptr); }
    if (toStr(env, state, &s)) { Discord_Activity_SetState(&activity, &s); Discord_Free(s.ptr); }
    // Le statut court (liste des membres) affiche « details » plutôt que le nom de l'app.
    Discord_StatusDisplayTypes display = Discord_StatusDisplayTypes_Details;
    Discord_Activity_SetStatusDisplayType(&activity, &display);

    Discord_ActivityAssets assets;
    Discord_ActivityAssets_Init(&assets);
    bool hasAssets = false;
    if (toStr(env, image, &s)) { Discord_ActivityAssets_SetLargeImage(&assets, &s); Discord_Free(s.ptr); hasAssets = true; }
    if (toStr(env, imageText, &s)) { Discord_ActivityAssets_SetLargeText(&assets, &s); Discord_Free(s.ptr); }
    if (hasAssets) Discord_Activity_SetAssets(&activity, &assets);
    Discord_ActivityAssets_Drop(&assets);

    if (start > 0 || end > 0) {
        Discord_ActivityTimestamps ts;
        Discord_ActivityTimestamps_Init(&ts);
        if (start > 0) Discord_ActivityTimestamps_SetStart(&ts, (uint64_t)start);
        if (end > 0) Discord_ActivityTimestamps_SetEnd(&ts, (uint64_t)end);
        Discord_Activity_SetTimestamps(&activity, &ts);
        Discord_ActivityTimestamps_Drop(&ts);
    }

    Discord_Client_UpdateRichPresence(&client, &activity, onPresence, NULL, NULL);
    Discord_Activity_Drop(&activity);
}

JNIEXPORT void JNICALL
Java_io_github_spacer3154_westgo_DiscordPresencePlugin_nativeClear(JNIEnv* env, jclass cls) {
    (void)env; (void)cls;
    if (ready) Discord_Client_ClearRichPresence(&client);
}

JNIEXPORT void JNICALL
Java_io_github_spacer3154_westgo_DiscordPresencePlugin_nativeRunCallbacks(JNIEnv* env, jclass cls) {
    (void)env; (void)cls;
    if (ready) Discord_RunCallbacks();
}
