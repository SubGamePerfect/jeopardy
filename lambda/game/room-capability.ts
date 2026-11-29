import { createHash, randomBytes, timingSafeEqual } from 'crypto';

export function newRoomCapability(): string {
  return randomBytes(32).toString('base64url');
}

export function capabilityDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function verifyRoomCapability(token: string | undefined, digest: unknown): boolean {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(capabilityDigest(token), 'hex'), Buffer.from(digest, 'hex'));
}
