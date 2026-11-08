// Test-only software authenticator. It models signed WebAuthn packets, not a
// physical security key, biometric prompt, browser, or hardware attestation.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import path from 'node:path';
import { URL } from 'node:url';

const webRequire = createRequire(path.resolve(import.meta.dirname, '../../package.json'));
const passkeyRequire = createRequire(webRequire.resolve('@better-auth/passkey'));
const webauthnRequire = createRequire(passkeyRequire.resolve('@simplewebauthn/server'));
const { encodeCBOR } = webauthnRequire('@levischuck/tiny-cbor');

function requireCounter(counter) {
  if (!Number.isInteger(counter) || counter < 0 || counter > 0xffff_ffff) {
    throw new TypeError('The software authenticator counter must be a uint32.');
  }
  return counter;
}

function clientData(ceremonyType, options, { origin, challenge }) {
  if (typeof origin !== 'string' || !origin) {
    throw new TypeError('The software authenticator needs an explicit origin.');
  }
  const selectedChallenge = challenge ?? options.challenge;
  if (typeof selectedChallenge !== 'string' || !selectedChallenge) {
    throw new TypeError('The software authenticator needs a challenge.');
  }
  return Buffer.from(JSON.stringify({
    type: ceremonyType,
    challenge: selectedChallenge,
    origin,
    crossOrigin: false,
  }));
}

function authenticatorPrefix(relyingPartyId, flags, counter) {
  if (typeof relyingPartyId !== 'string' || !relyingPartyId) {
    throw new TypeError('The software authenticator needs a relying-party ID.');
  }
  const counterBytes = Buffer.alloc(4);
  counterBytes.writeUInt32BE(requireCounter(counter));
  return Buffer.concat([
    createHash('sha256').update(relyingPartyId).digest(),
    Buffer.from([flags]),
    counterBytes,
  ]);
}

export function createSoftwareAuthenticator({
  credentialId = randomBytes(32).toString('base64url'),
  counter = 0,
  backedUp = false,
} = {}) {
  const credentialBytes = Buffer.from(credentialId, 'base64url');
  if (!credentialBytes.length || credentialBytes.length > 0xffff ||
      credentialBytes.toString('base64url') !== credentialId) {
    throw new TypeError('The software credential ID must be canonical base64url.');
  }
  let currentCounter = requireCounter(counter);
  let registeredUserHandle;
  const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicJwk = keyPair.publicKey.export({ format: 'jwk' });
  const cosePublicKey = Buffer.from(encodeCBOR(new Map([
    [1, 2],       // kty: EC2
    [3, -7],      // alg: ES256
    [-1, 1],      // crv: P-256
    [-2, new Uint8Array(Buffer.from(publicJwk.x, 'base64url'))],
    [-3, new Uint8Array(Buffer.from(publicJwk.y, 'base64url'))],
  ])));
  // BS requires BE. This fixture models either a single-device credential or
  // an eligible credential that is already backed up; it proves no actual sync.
  const backupFlags = backedUp ? 0x08 | 0x10 : 0;

  return {
    credentialId,

    registration(options, {
      origin,
      userVerified = true,
      rpId,
      challenge,
    } = {}) {
      const clientDataBytes = clientData('webauthn.create', options, { origin, challenge });
      const relyingPartyId = rpId ?? options.rp?.id ?? new URL(origin).hostname;
      const credentialLength = Buffer.alloc(2);
      credentialLength.writeUInt16BE(credentialBytes.length);
      const flags = 0x01 | 0x40 | backupFlags | (userVerified ? 0x04 : 0);
      const authenticatorData = Buffer.concat([
        authenticatorPrefix(relyingPartyId, flags, currentCounter),
        Buffer.alloc(16), // Zero AAGUID for the none-attestation fixture.
        credentialLength,
        credentialBytes,
        cosePublicKey,
      ]);
      const attestationObject = Buffer.from(encodeCBOR(new Map([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', new Uint8Array(authenticatorData)],
      ])));
      registeredUserHandle = options.user?.id;
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataBytes.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: ['internal'],
        },
        clientExtensionResults: {},
      };
    },

    authentication(options, {
      origin,
      userVerified = true,
      rpId,
      challenge,
      counter: counterOverride,
      invalidSignature = false,
    } = {}) {
      const assertionCounter = requireCounter(counterOverride ?? currentCounter + 1);
      const clientDataBytes = clientData('webauthn.get', options, { origin, challenge });
      const relyingPartyId = rpId ?? options.rpId ?? new URL(origin).hostname;
      const flags = 0x01 | backupFlags | (userVerified ? 0x04 : 0);
      const authenticatorData = authenticatorPrefix(relyingPartyId, flags, assertionCounter);
      const signature = sign('sha256', Buffer.concat([
        authenticatorData,
        createHash('sha256').update(clientDataBytes).digest(),
      ]), keyPair.privateKey);
      if (invalidSignature) signature[signature.length - 1] ^= 1;
      // A deliberately stale assertion must not rewind the fixture's normal
      // counter. A later default assertion continues its forward progression.
      currentCounter = Math.max(currentCounter, assertionCounter);
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientDataBytes.toString('base64url'),
          authenticatorData: authenticatorData.toString('base64url'),
          signature: signature.toString('base64url'),
          ...(registeredUserHandle ? { userHandle: registeredUserHandle } : {}),
        },
        clientExtensionResults: {},
      };
    },
  };
}
