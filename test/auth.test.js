import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { authenticate, _resetKeyCache } from '../worker/src/auth.js';

const TEAM = 'https://example.cloudflareaccess.com';
const AUD = 'aud-123';
const b64u = (buf) => Buffer.from(buf).toString('base64url');

const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };

async function sign(claims, kid = 'k1', key = privateKey) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const p = b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}
const now = () => Math.floor(Date.now() / 1000);
const good = () => ({ aud: [AUD], iss: TEAM, exp: now() + 300, email: 'me@example.com' });
const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, API_TOKEN: 'secret-token' };
const req = (headers = {}, path = '/api/events') => new Request(`https://ccchat.example.workers.dev${path}`, { headers });

beforeEach(() => {
  _resetKeyCache();
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `${TEAM}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [jwk] }));
  };
});

test('accepts a valid Access JWT (browser user)', async () => {
  const r = await authenticate(req({ 'cf-access-jwt-assertion': await sign(good()) }), env);
  assert.deepEqual(r, { ok: true, identity: 'me@example.com' });
});

test('accepts a service-token JWT', async () => {
  const { email, ...c } = good();
  const r = await authenticate(req({ 'cf-access-jwt-assertion': await sign({ ...c, common_name: 'abc.access' }) }), env);
  assert.deepEqual(r, { ok: true, identity: 'service-token:abc.access' });
});

test('rejects wrong audience, expired, wrong issuer, bad signature, unknown key', async () => {
  const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
  const cases = [
    [await sign({ ...good(), aud: ['someone-else'] }), /audience/],
    [await sign({ ...good(), exp: now() - 10 }), /expired/],
    [await sign({ ...good(), iss: 'https://evil.cloudflareaccess.com' }), /issuer/],
    [await sign(good(), 'k1', other.privateKey), /signature/],
    [await sign(good(), 'nope'), /unknown signing key/],
    ['garbage', /malformed|rejected/],
  ];
  for (const [jwt, re] of cases) {
    const r = await authenticate(req({ 'cf-access-jwt-assertion': jwt }), env);
    assert.equal(r.ok, false);
    assert.match(r.error, re);
  }
});

test('bearer token, websocket ?token=, and fail-closed', async () => {
  assert.equal((await authenticate(req({ authorization: 'Bearer secret-token' }), env)).ok, true);
  assert.equal((await authenticate(req({ authorization: 'Bearer wrong' }), env)).ok, false);
  assert.equal((await authenticate(req({}, '/api/ws?token=secret-token'), env)).ok, true);
  assert.equal((await authenticate(req({}, '/api/events?token=secret-token'), env)).ok, false, 'query token only on /api/ws');
  assert.equal((await authenticate(req({}), env)).ok, false);
  const none = await authenticate(req({ authorization: 'Bearer anything' }), {});
  assert.equal(none.ok, false);
  assert.match(none.error, /no auth configured/);
});
