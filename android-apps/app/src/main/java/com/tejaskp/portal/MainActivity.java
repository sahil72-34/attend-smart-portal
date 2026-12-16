package com.tejaskp.portal;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.location.Location;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

/**
 * Single secure Android shell supporting 3 distinct role flavors:
 * Employee (com.tejaskp.employee), Admin (com.tejaskp.admin), Manager (com.tejaskp.manager).
 */
public class MainActivity extends Activity {
    private static final int REQ_LOCATION = 1001;
    private static final int REQ_FILE_CHOOSER = 1002;
    private static final String KEY_SERVER_URL = "server_url";

    private WebView webView;
    private SecureTokenVault vault;
    private ValueCallback<Uri[]> filePathCallback;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        vault = new SecureTokenVault(this);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0B1120"));

        // Compact Native Role Bar with HTTPS Status & Secure Server Switcher
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setPadding(24, 18, 24, 18);
        bar.setBackgroundColor(Color.parseColor("#111827"));

        TextView title = new TextView(this);
        title.setText(getString(R.string.app_name) + " • Secure");
        title.setTextColor(Color.WHITE);
        title.setTextSize(14f);
        title.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        bar.addView(title);

        Button btnServer = new Button(this);
        btnServer.setText("Server");
        btnServer.setTextSize(11f);
        btnServer.setOnClickListener(v -> showServerConfigDialog());
        bar.addView(btnServer);

        Button btnLogout = new Button(this);
        btnLogout.setText("Logout");
        btnLogout.setTextSize(11f);
        btnLogout.setOnClickListener(v -> performSecureLogout());
        bar.addView(btnLogout);

        root.addView(bar);

        webView = new WebView(this);
        webView.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
        ));
        root.addView(webView);
        setContentView(root);

        configureWebView();
        ensureLocationPermissions();
        webView.loadUrl(getConfiguredServerUrl());
    }

    private String getConfiguredServerUrl() {
        String saved = vault.getDecrypted(KEY_SERVER_URL, BuildConfig.DEFAULT_SERVER_URL);
        if (saved == null || saved.trim().isEmpty()) {
            return BuildConfig.DEFAULT_SERVER_URL;
        }
        return saved.trim();
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void configureWebView() {
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setGeolocationEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(true);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        ws.setUserAgentString(ws.getUserAgentString() + " TejaskpAndroid/" + BuildConfig.APP_ROLE + "/2.2");

        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new AndroidBridge(), "TejaskpAndroidBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String url = uri.toString();
                if (url.startsWith("https://wa.me/") || url.startsWith("https://www.google.com/maps") || url.startsWith("mailto:")) {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    return true;
                }
                String host = uri.getHost() != null ? uri.getHost() : "";
                boolean isLocalDev = host.equals("10.0.2.2") || host.equals("localhost") || host.equals("127.0.0.1");
                if (!"https".equalsIgnoreCase(uri.getScheme()) && !isLocalDev) {
                    Toast.makeText(MainActivity.this, "Blocked insecure non-HTTPS navigation.", Toast.LENGTH_SHORT).show();
                    return true;
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                injectRoleGuardScript();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                callback.invoke(origin, hasLocationPermission(), false);
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), REQ_FILE_CHOOSER);
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }
        });
    }

    private void injectRoleGuardScript() {
        String appRole = BuildConfig.APP_ROLE;
        String defaultTab = BuildConfig.DEFAULT_TAB;
        String js = "(function(){try{" +
                "window.__TEJASKP_ANDROID_ROLE='" + appRole + "';" +
                "if(window.state && state.user){" +
                "  var r=state.user.role;" +
                "  var ok=('" + appRole + "'==='employee'&&(r==='employee'||r==='remote_employee'))" +
                "    ||('" + appRole + "'==='admin'&&(r==='admin'||r==='super_admin'||r==='hr'))" +
                "    ||('" + appRole + "'==='manager'&&(r==='manager'||r==='admin'||r==='super_admin'||r==='hr'));" +
                "  if(!ok && typeof logout==='function'){alert('Please use the matching TEJASKP ' + r + ' app.');logout();return;}" +
                "  if(state.activeTab==='dashboardTab' && typeof switchTab==='function'){switchTab('" + defaultTab + "');}" +
                "}" +
                "}catch(e){}})();";
        webView.evaluateJavascript(js, null);
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void ensureLocationPermissions() {
        if (!hasLocationPermission()) {
            requestPermissions(new String[]{
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION
            }, REQ_LOCATION);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE_CHOOSER && filePathCallback != null) {
            Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    private void showServerConfigDialog() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(getConfiguredServerUrl());

        new AlertDialog.Builder(this)
                .setTitle("Backend Server URL (HTTPS)")
                .setMessage("Production: https://attend-smart-portal.vercel.app\nEmulator local test: http://10.0.2.2:3001")
                .setView(input)
                .setPositiveButton("Save & Reload", (d, w) -> {
                    String nextUrl = input.getText().toString().trim();
                    if (!nextUrl.startsWith("https://") && !nextUrl.startsWith("http://10.0.2.2:") && !nextUrl.startsWith("http://localhost:")) {
                        Toast.makeText(this, "HTTPS URL is required for security.", Toast.LENGTH_LONG).show();
                        return;
                    }
                    vault.putEncrypted(KEY_SERVER_URL, nextUrl);
                    webView.loadUrl(nextUrl);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void performSecureLogout() {
        CookieManager.getInstance().removeAllCookies(null);
        CookieManager.getInstance().flush();
        webView.clearCache(true);
        webView.loadUrl(getConfiguredServerUrl());
        Toast.makeText(this, "Session cleared securely.", Toast.LENGTH_SHORT).show();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    public class AndroidBridge {
        @JavascriptInterface
        public String getAppRole() {
            return BuildConfig.APP_ROLE;
        }

        @JavascriptInterface
        public String getIntegritySignal() {
            return AppIntegrityChecker.getIntegritySignal(MainActivity.this);
        }

        @JavascriptInterface
        public String getLastKnownJson() {
            JSONObject obj = new JSONObject();
            try {
                if (!hasLocationPermission()) {
                    obj.put("permissionDenied", true);
                    return obj.toString();
                }
                LocationManager lm = (LocationManager) getSystemService(LOCATION_SERVICE);
                Location best = null;
                for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
                    try {
                        @SuppressLint("MissingPermission")
                        Location loc = lm != null ? lm.getLastKnownLocation(provider) : null;
                        if (loc != null && (best == null || loc.getAccuracy() < best.getAccuracy())) {
                            best = loc;
                        }
                    } catch (SecurityException ignored) {}
                }
                if (best != null) {
                    boolean isMock;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        isMock = best.isMock();
                    } else {
                        @SuppressWarnings("deprecation")
                        boolean m = best.isFromMockProvider();
                        isMock = m;
                    }
                    obj.put("latitude", best.getLatitude());
                    obj.put("longitude", best.getLongitude());
                    obj.put("accuracy", best.getAccuracy());
                    obj.put("isMock", isMock);
                    obj.put("integrity", AppIntegrityChecker.getIntegritySignal(MainActivity.this));
                }
            } catch (Exception ignored) {}
            return obj.toString();
        }
    }
}
