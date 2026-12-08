// Authentication for the Worker API. No Cloudflare-only imports so it can be unit tested in Node.

export async function authenticate(request, env) {
  const jwt = request.headers.get('cf-access-jwt-assertion');
  if (jwt && env.ACCESS_AUD && env.ACCESS_TEAM_DOMAIN) {
    try {
      const claims = await verifyAccessJwt(jwt, env);
      return { ok: true, identity: claims.email || (claims.common_name ? `service-token:${claims.common_name}` : 'access') };
    } catch (err) {
      return { ok: false, error: `Cloudflare Access token rejected: ${err.message}` };
    }
  }
  const m = (request.headers.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  // Browsers can't set headers on a WebSocket, so /api/ws also accepts ?token=
  const url = new URL(request.url);
  const presented = m?.[1] || (url.pathname === '/api/ws' ? url.searchParams.get('token') : null);
  if (presented && env.API_TOKEN && (await safeEqual(presented, env.API_TOKEN))) return { ok: true, identity: 'api-token' };
  if (!env.ACCESS_AUD && !env.API_TOKEN) return { ok: false, error: 'server has no auth configured: set ACCESS_AUD (Cloudflare Access) and/or the API_TOKEN secret' };
  return { ok: false, error: 'unauthorized' };
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
let jwks = { keys: [], at: 0 };

export function _resetKeyCache() {
  jwks = { keys: [], at: 0 };
}

async function accessKeys(team, force) {
  if (!force && jwks.keys.length && Date.now() - jwks.at < 3600_000) return jwks.keys;
  const res = await fetch(`${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`cannot fetch Access certs (${res.status})`);
  jwks = { keys: (await res.json()).keys || [], at: Date.now() };
  return jwks.keys;
}

export async function verifyAccessJwt(token, env) {
  const team = env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, '');
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('malformed');
  const header = JSON.parse(new TextDecoder().decode(b64url(h)));
  const claims = JSON.parse(new TextDecoder().decode(b64url(p)));
  let jwk = (await accessKeys(team)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await accessKeys(team, true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown signing key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!valid) throw new Error('bad signature');
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp && claims.exp < now) throw new Error('expired');
  if (claims.nbf && claims.nbf > now + 60) throw new Error('not yet valid');
  if (claims.iss && claims.iss !== team) throw new Error('wrong issuer');
  const auds = [].concat(claims.aud || []);
  const allowed = env.ACCESS_AUD.split(',').map((x) => x.trim()).filter(Boolean);
  if (!auds.some((a) => allowed.includes(a))) throw new Error('wrong audience');
  return claims;
}
