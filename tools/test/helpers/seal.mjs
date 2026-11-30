// Seals a login for a pickup link exactly as Contract v1 C1 says the home server will, using Node's
// own WebCrypto (no page code): an ephemeral ECDH P-256 key pair, 256 bits of ECDH with the friend's
// public key, HKDF-SHA-256 (salt = 32 zero bytes, info = "homebknet-ticket-v1") to an AES-256-GCM key,
// a random 12-byte IV, and the request id as additional data.
import { webcrypto } from 'node:crypto';

const { subtle } = webcrypto;
const CURVE = { name: 'ECDH', namedCurve: 'P-256' };
export const b64u = (buf) => Buffer.from(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf).toString('base64url');
const unb64u = (s) => new Uint8Array(Buffer.from(s, 'base64url'));

// pubKey: base64url of the friend's raw 65-byte public key. Returns the `sealed` object of C1.
export async function seal(pubKey, requestId, payload, { iv = webcrypto.getRandomValues(new Uint8Array(12)) } = {}) {
  const friend = await subtle.importKey('raw', unb64u(pubKey), CURVE, false, []);
  const eph = await subtle.generateKey(CURVE, true, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: friend }, eph.privateKey, 256);
  const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode('homebknet-ticket-v1') },
    hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(requestId) },
    key, new TextEncoder().encode(JSON.stringify(payload)));
  const epk = await subtle.exportKey('raw', eph.publicKey);
  return { v: 1, epk: b64u(epk), iv: b64u(iv), ct: b64u(ct) };
}
