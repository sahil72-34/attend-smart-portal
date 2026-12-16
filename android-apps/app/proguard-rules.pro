-keepclassmembers class com.tejaskp.portal.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-assumenosideeffects class android.util.Log {
    public static int d(...);
    public static int v(...);
}
