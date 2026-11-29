/*
 * crypto.js — Crypto module: Web Crypto wrapper for session encryption (AES-256-GCM + PBKDF2-SHA256), zero dependencies.
 *
 * Key derivation: PBKDF2-SHA256(password, per-session random salt, fixed iteration count) → raw AES-256 key.
 * Record encryption: each record is JSON-serialized and then AES-GCM encrypted (random 12-byte IV, 128-bit tag);
 * the ciphertext is stored as base64.
 * Password check: a fixed sentinel plaintext is encrypted with the session key and stored in the session record;
 * unlocking re-decrypts it and compares (GCM authentication failure or a mismatch means a wrong password, so no
 * separate password hash needs to be stored).
 * This module only performs pure cryptographic operations and encoding/decoding; it never touches IndexedDB, the DOM
 * or UI strings.
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var ITERATIONS = 210000;   /* PBKDF2 iteration count (OWASP 2024 baseline recommendation for PBKDF2-SHA256) */
  var SALT_LEN = 16;         /* random salt length (bytes) */
  var IV_LEN = 12;           /* standard AES-GCM IV length (bytes) */
  var SENTINEL = 'ssc-locked-v1'; /* fixed sentinel plaintext used for the password check */

  var Crypto = {};

  /**
   * Get the SubtleCrypto instance (returns null when unavailable).
   * Note: crypto.subtle is only available in secure contexts (https / localhost); it is undefined on plain
   * http remote pages.
   * @returns {SubtleCrypto|null}
   */
  function subtle() {
    return window.crypto && window.crypto.subtle ? window.crypto.subtle : null;
  }

  /**
   * Whether the current browser supports all crypto capabilities this module needs (PBKDF2 + AES-GCM in a
   * secure context).
   * @returns {boolean} true = available (encryption features should be enabled); false = unavailable (the UI
   * should report that it is unavailable)
   */
  Crypto.supported = function () {
    var s = subtle();
    return !!(s && s.deriveKey && s.encrypt && s.decrypt);
  };

  /**
   * Convert a byte array to a base64 string.
   * @param {Uint8Array} bytes byte array
   * @returns {string} base64 string
   */
  Crypto.bytesToB64 = function (bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  };

  /**
   * Convert a base64 string to a byte array.
   * @param {string} s base64 string
   * @returns {Uint8Array} decoded byte array
   */
  Crypto.b64ToBytes = function (s) {
    var bin = atob(s);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };

  /**
   * Generate a random salt (16 bytes via crypto.getRandomValues).
   * @returns {Promise<string>} base64 representation of the salt
   */
  Crypto.randomSalt = function () {
    return new Promise(function (resolve, reject) {
      try {
        var b = new Uint8Array(SALT_LEN);
        window.crypto.getRandomValues(b);
        resolve(Crypto.bytesToB64(b));
      } catch (e) { reject(e); }
    });
  };

  /**
   * Derive a raw AES-256-GCM key from a password and a salt (PBKDF2-SHA256, fixed iteration count; the same
   * password + salt always yields the same key).
   * @param {string} password user password
   * @param {string} saltB64 salt (output of randomSalt)
   * @returns {Promise<CryptoKey>} AES-GCM 256 key (usable for encrypt / decrypt)
   * @throws rejects when the browser lacks Web Crypto support or derivation fails
   */
  Crypto.deriveKey = async function (password, saltB64) {
    var s = subtle();
    if (!s) throw new Error('Web Crypto not available');
    var base = await s.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return s.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt: Crypto.b64ToBytes(saltB64), iterations: ITERATIONS },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  };

  /**
   * Encrypt any JSON-serializable value: JSON serialize → AES-GCM (random IV).
   * @param {CryptoKey} key AES-GCM key
   * @param {*} obj value to encrypt (JSON-serialized first)
   * @returns {Promise<{iv: string, ct: string}>} both iv and ct are base64 strings
   */
  Crypto.seal = async function (key, obj) {
    var s = subtle();
    var iv = new Uint8Array(IV_LEN);
    window.crypto.getRandomValues(iv);
    var ct = await s.encrypt(
      { name: 'AES-GCM', iv: iv, tagLength: 128 },
      key,
      new TextEncoder().encode(JSON.stringify(obj))
    );
    return { iv: Crypto.bytesToB64(iv), ct: Crypto.bytesToB64(new Uint8Array(ct)) };
  };

  /**
   * Decrypt the output of seal (GCM authentication: decryption fails when the key does not match or the data
   * has been tampered with).
   * @param {CryptoKey} key AES-GCM key
   * @param {{iv: string, ct: string}} env encryption envelope (output of seal)
   * @returns {Promise<*>} original value after decryption and JSON parsing
   * @throws rejects on authentication failure (wrong key), corrupted data or invalid JSON
   */
  Crypto.open = async function (key, env) {
    var s = subtle();
    var plain = await s.decrypt(
      { name: 'AES-GCM', iv: Crypto.b64ToBytes(env.iv), tagLength: 128 },
      key,
      Crypto.b64ToBytes(env.ct)
    );
    return JSON.parse(new TextDecoder().decode(plain));
  };

  /**
   * Create the sentinel ciphertext (password verification credential): encrypt the fixed sentinel plaintext.
   * Format: base64(iv) + ':' + base64(ct).
   * @param {CryptoKey} key AES-GCM key
   * @returns {Promise<string>} sentinel ciphertext string
   */
  Crypto.makeSentinel = async function (key) {
    var r = await Crypto.seal(key, SENTINEL);
    return r.iv + ':' + r.ct;
  };

  /**
   * Verify the sentinel ciphertext (equivalent to verifying the password): decrypt it with the key and compare
   * it against the fixed sentinel plaintext.
   * Decryption failure (GCM authentication failure) or a mismatch always returns false; it never throws.
   * @param {CryptoKey} key AES-GCM key derived from the password to verify
   * @param {string} sentinel output of makeSentinel ('iv:ct' format)
   * @returns {Promise<boolean>} true = correct password
   */
  Crypto.verifySentinel = async function (key, sentinel) {
    var p = String(sentinel || '').indexOf(':');
    if (p < 0) return false;
    try {
      return await Crypto.open(key, { iv: sentinel.slice(0, p), ct: sentinel.slice(p + 1) }) === SENTINEL;
    } catch (e) {
      return false;
    }
  };

  SSC.Crypto = Crypto;
})();
