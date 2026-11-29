import crypto from 'crypto';

const IV_LENGTH = 16;
const KEY_LENGTH = 32;

function resolveKey(key = process.env.STORAGESTATE_ENC_KEY): Buffer {
    if (!key || key.length !== KEY_LENGTH) {
        throw new Error(`Invalid STORAGESTATE_ENC_KEY. Must be ${KEY_LENGTH} bytes string.`);
    }
    return Buffer.from(key);
}

export function encrypt(text: string, key?: string): string {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv('aes-256-gcm', resolveKey(key), iv);

    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

export function decrypt(text: string, key?: string): string {
    const parts = text.split(':');
    if (parts.length !== 3) throw new Error('Invalid encrypted storage state format.');
    const iv = Buffer.from(parts[0] as string, 'hex');
    const authTag = Buffer.from(parts[1] as string, 'hex');
    const encryptedText = parts[2] as string;

    const decipher = crypto.createDecipheriv('aes-256-gcm', resolveKey(key), iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedText, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
}
