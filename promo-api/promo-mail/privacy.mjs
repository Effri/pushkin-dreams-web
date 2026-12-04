import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function campaignPrivacy(keyFile, scope) {
  if (!keyFile) throw new Error('PROMO_KEY_FILE is required');
  const secret = readFileSync(keyFile, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(secret)) throw new Error('PROMO_KEY_FILE must contain 64 hexadecimal characters');
  const root = Buffer.from(secret, 'hex');
  const derive = purpose => Buffer.from(hkdfSync('sha256', root, scope, purpose, 32));
  const identity = derive('pushkin-email-identity-v1');
  const encryption = derive('pushkin-email-encryption-v1');
  root.fill(0);
  const emailKey = value => createHmac('sha256', identity).update(value).digest('hex');
  return {
    fingerprint: emailKey('campaign-key-check'),
    emailKey,
    seal(value, context) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encryption, nonce);
      cipher.setAAD(Buffer.from(context));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    },
    open(envelope, context) {
      const bytes = Buffer.from(envelope);
      const decipher = createDecipheriv('aes-256-gcm', encryption, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
    },
    close() {
      identity.fill(0);
      encryption.fill(0);
    },
  };
}
