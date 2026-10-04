import crypto from 'node:crypto';

/**
 * Derives a 32-byte key from a secret string using SHA-256.
 */
const deriveKey = (keySecret: string): Buffer => {
  return crypto.createHash('sha256').update(keySecret, 'utf8').digest();
};

/**
 * Encrypts plaintext using AES-256-GCM with a raw 32-byte key.
 * Output format: `<iv_base64url>.<tag_base64url>.<ciphertext_base64url>`
 */
export const encryptWithKey = (plaintext: string, key: Buffer): string => {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM key must be 32 bytes');
  }
  const iv = crypto.randomBytes(12); // 96-bit standard IV for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
};

/**
 * Decrypts AES-256-GCM payload with a raw 32-byte key and verifies auth tag.
 */
export const decryptWithKey = (encryptedPayload: string, key: Buffer): string => {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM key must be 32 bytes');
  }
  const parts = encryptedPayload.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error('Malformed encrypted payload format');
  }

  const [ivB64, tagB64, ciphertextB64] = parts;
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(ciphertextB64, 'base64url');

  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid AES-256-GCM IV or auth tag length');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
};

/**
 * Encrypts plaintext using AES-256-GCM authenticated encryption.
 */
export const encryptSecret = (plaintext: string, keySecret: string): string => {
  return encryptWithKey(plaintext, deriveKey(keySecret));
};

/**
 * Decrypts AES-256-GCM encrypted payload and verifies authentication tag.
 */
export const decryptSecret = (encryptedPayload: string, keySecret: string): string => {
  return decryptWithKey(encryptedPayload, deriveKey(keySecret));
};
