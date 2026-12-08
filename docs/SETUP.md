# Cloudflare setup

About 10 minutes, all on the free plan (Workers + SQLite-backed Durable Objects + Zero Trust
Access for up to 50 users).

You end up with:
- `https://ccchat.<your-subdomain>.workers.dev`: the web app, behind Cloudflare Access. You
  sign in with your normal Access login (`bigumbrella.cloudflareaccess.com`).
- An Access **service token** stored in `~/.ccchat/config.json`, so the CLI on your computer
  gets through Access without a browser.

## 1. Deploy the Worker

```bash
cd worker
npm install
npx wrangler login        # once; opens a browser
npx wrangler deploy
```

Note the URL it prints, e.g. `https://ccchat.bigumbrella.workers.dev`.

At this point the API refuses every request (no auth is configured yet). That is intended.

## 2. Put the Worker behind Cloudflare Access

1. Dashboard → **Workers & Pages** → `ccchat` → **Settings** → **Domains & Routes**.
2. On the `workers.dev` row, choose **Enable Cloudflare Access**. (This also protects
   preview URLs.) It creates an Access application for the hostname.
3. Open the Access application it created (**Zero Trust** → **Access** → **Applications**).
   - **Policies**: keep an **Allow** policy that includes your email (this is your phone/browser login).
   - Copy the **Application Audience (AUD) Tag** from the application's Overview/Basic info.

> If your dashboard has no "Enable Cloudflare Access" button: Zero Trust → Access →
> Applications → **Add an application** → **Self-hosted**, with the domain
> `ccchat.<your-subdomain>.workers.dev`, and an Allow policy for your email.

## 3. Create a service token for your computer

1. **Zero Trust** → **Access** → **Service Auth** → **Service Tokens** → **Create Service Token**.
   Name it e.g. `ccchat-laptop`. Pick a duration (a year is fine; you'll get an email before it expires).
2. Copy the **Client ID** and **Client Secret** now. The secret is shown only once.
3. Back in the Access application → **Policies** → **Add a policy**:
   - Action: **Service Auth**
   - Include: **Service Token** → `ccchat-laptop`

## 4. Tell the Worker the AUD tag

Edit `worker/wrangler.jsonc`:

```jsonc
"ACCESS_AUD": "<the AUD tag from step 2>",
"PUBLIC_URL": "https://ccchat.<your-subdomain>.workers.dev"
```

then `npx wrangler deploy` again. The Worker now verifies the signed `Cf-Access-Jwt-Assertion`
header on every API call. It checks the signature against your team's public keys, the
audience, the issuer and the expiry, so traffic that somehow bypasses Access is still refused.

## 5. Point the CLI at it

```bash
ccchat config set remote https://ccchat.<your-subdomain>.workers.dev
ccchat config set accessClientId <Client ID>.access
ccchat config set accessClientSecret <Client Secret>
ccchat doctor        # should say: reachable · server sees you as service-token:...
ccchat sync          # pushes everything you've done locally so far
```

The config file is written with `0600` permissions. Environment variables
(`CCCHAT_REMOTE`, `CCCHAT_ACCESS_CLIENT_ID`, `CCCHAT_ACCESS_CLIENT_SECRET`) override it.

## 6. Phone

Open the URL on your phone, sign in with Access, then **Share → Add to Home Screen**. It runs
full screen like an app.

## Optional: push notifications (ntfy)

To get a phone notification when an agent needs you, use [ntfy](https://ntfy.sh) (free app,
no account needed):

1. Install the ntfy app and subscribe to a long random topic name, e.g. `ccchat-7f3k2q9x8w`.
   Anyone who knows the name can read it, so make it unguessable, or self-host ntfy / use an
   access token.
2. `npx wrangler secret put NOTIFY_URL`, value `https://ntfy.sh/ccchat-7f3k2q9x8w`
3. (optional) `npx wrangler secret put NOTIFY_TOKEN` for a protected topic.

You're notified when an agent opens an item addressed to you, replies on something that
involves you, or completes something you asked for. Tapping the notification opens that item.
Notification text includes item titles and the first 300 characters, so keep the topic private.

## Alternative: bearer token instead of a service token

If you'd rather not use a service token:

```bash
cd worker && npx wrangler secret put API_TOKEN       # paste a long random string
ccchat config set token <that string>
```

Access still sits in front of the hostname, so this only helps when the CLI can get past
Access (for example a Bypass policy scoped to `/api/*`, which is less safe). Service tokens are
the recommended setup. `API_TOKEN` is mainly for `wrangler dev`.

## Local development

```bash
cd worker
echo 'API_TOKEN=dev-token' > .dev.vars
npx wrangler dev --port 8799
ccchat config set remote http://127.0.0.1:8799
ccchat config set token dev-token
```

Open http://127.0.0.1:8799 and paste `dev-token` when asked.
