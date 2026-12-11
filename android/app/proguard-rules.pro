# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# Plugins Capacitor (réflexion sur @CapacitorPlugin / @PluginMethod)
-keep @com.getcapacitor.annotation.CapacitorPlugin public class * { *; }
-keepclassmembers class * { @com.getcapacitor.PluginMethod public <methods>; }

# Discord Social SDK (statut Discord) : classes appelées depuis le code natif
-keep class com.discord.** { *; }
-dontwarn com.discord.**
-keepclasseswithmembernames class io.github.spacer3154.westgo.** { native <methods>; }

# Guidage en arrière-plan : service, suivi natif (GuidanceTracker) et leurs classes internes, gardés tels quels.
-keep class io.github.spacer3154.westgo.Guidance** { *; }
