import { capabilityDigest, newRoomCapability, verifyRoomCapability } from '../lambda/game/room-capability';

describe('host room capability', () => {
  test('generates independent capabilities verified by their stored digests', () => {
    const token = newRoomCapability();
    const other = newRoomCapability();
    expect(token).not.toBe(other);
    expect(verifyRoomCapability(token, capabilityDigest(token))).toBe(true);
    expect(verifyRoomCapability(other, capabilityDigest(token))).toBe(false);
  });

  test('rejects missing and malformed tokens and digests', () => {
    expect(verifyRoomCapability(undefined, capabilityDigest(newRoomCapability()))).toBe(false);
    expect(verifyRoomCapability('not-a-token', 'not-a-digest')).toBe(false);
  });
});
