package com.tejaskp.portal;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;

import java.security.MessageDigest;

/**
 * Verifies APK signing certificate digest and debug status at runtime.
 */
public final class AppIntegrityChecker {
    private AppIntegrityChecker() {}

    @SuppressWarnings("deprecation")
    public static String getIntegritySignal(Context context) {
        try {
            boolean isDebug = (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            PackageManager pm = context.getPackageManager();
            Signature[] sigs = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                PackageInfo info = pm.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
                if (info.signingInfo != null) {
                    sigs = info.signingInfo.hasMultipleSigners()
                            ? info.signingInfo.getApkContentsSigners()
                            : info.signingInfo.getSigningCertificateHistory();
                }
            } else {
                PackageInfo info = pm.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNATURES);
                sigs = info.signatures;
            }
            if (sigs != null && sigs.length > 0) {
                byte[] digest = MessageDigest.getInstance("SHA-256").digest(sigs[0].toByteArray());
                StringBuilder hex = new StringBuilder();
                for (int i = 0; i < Math.min(8, digest.length); i++) {
                    hex.append(String.format("%02x", digest[i]));
                }
                return (isDebug ? "debug_" : "signed_") + BuildConfig.APP_ROLE + "_" + hex;
            }
            return isDebug ? "debug_unsigned" : "signed_unknown";
        } catch (Exception e) {
            return "integrity_check_fallback";
        }
    }
}
