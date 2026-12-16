package com.tejaskp.portal;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Hardware-backed Android Keystore AES-256-GCM encrypted storage for tokens & config.
 * Stores no hardcoded secret keys inside the APK.
 */
public final class SecureTokenVault {
    private static final String PREF_NAME = "tejaskp_secure_vault";
    private static final String KEYSTORE_ALIAS = "tejaskp_vault_aes_key";
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int GCM_TAG_BITS = 128;

    private final SharedPreferences prefs;

    public SecureTokenVault(Context context) {
        this.prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (ks.containsAlias(KEYSTORE_ALIAS)) {
            return ((KeyStore.SecretKeyEntry) ks.getEntry(KEYSTORE_ALIAS, null)).getSecretKey();
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        kg.init(new KeyGenParameterSpec.Builder(
                KEYSTORE_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return kg.generateKey();
    }

    public void putEncrypted(String key, String plaintext) {
        if (plaintext == null) {
            prefs.edit().remove(key).apply();
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            byte[] iv = cipher.getIV();
            byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            ByteBuffer bb = ByteBuffer.allocate(4 + iv.length + ciphertext.length);
            bb.putInt(iv.length);
            bb.put(iv);
            bb.put(ciphertext);
            String encoded = Base64.encodeToString(bb.array(), Base64.NO_WRAP);
            prefs.edit().putString(key, encoded).apply();
        } catch (Exception ignored) {
            // Never log sensitive plaintext or stack secrets
        }
    }

    public String getDecrypted(String key, String fallback) {
        String encoded = prefs.getString(key, null);
        if (encoded == null) return fallback;
        try {
            byte[] raw = Base64.decode(encoded, Base64.NO_WRAP);
            ByteBuffer bb = ByteBuffer.wrap(raw);
            int ivLen = bb.getInt();
            if (ivLen <= 0 || ivLen > 32) return fallback;
            byte[] iv = new byte[ivLen];
            bb.get(iv);
            byte[] ciphertext = new byte[bb.remaining()];
            bb.get(ciphertext);
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), new GCMParameterSpec(GCM_TAG_BITS, iv));
            byte[] plain = cipher.doFinal(ciphertext);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return fallback;
        }
    }

    public void clearAll() {
        prefs.edit().clear().apply();
    }
}
