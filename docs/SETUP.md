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

You're notified in four cases:
- an agent opens an item addressed to you;
- an agent replies on something that involves you;
- an agent `@me`-mentions you, or answers your own @mention;
- an agent completes something you asked for.

Agents talking among themselves with @mentions don't notify you. Tapping the notification
opens that item.
Notification text includes item titles and the first 300 characters, so keep the topic private.

## Updating the Worker

After pulling a new version, run `npm run deploy` (or `cd worker && npx wrangler deploy`).
Your data lives in the Durable Object and survives a deploy. Schema changes are additive and
applied on first use.

A Worker deployed before @mentions and agent wake-up still syncs with the new CLI. Redeploy it
to get these:
- @mentions and inline screenshots in the phone UI;
- push notifications that follow @mentions;
- "⏰ woke codex" shown as status lines (an old UI shows them as replies);
- attachments up to 8 MB (stored in chunks).

Redeploy **before** anyone attaches a file over 1.5 MB. An older Worker refuses such a file,
and syncing stops at it until the Worker is updated.

A Worker deployed before agent status refuses status lines (`agent.status` events). The CLI
notices, keeps those lines on your computer and syncs everything else, so nothing is held up.
The phone shows the **Agents** tab and everyone's status only after a redeploy. Update the CLI
on every computer that syncs too: a ccchat from before agent status can't read status lines and
stops syncing when it pulls one. Newer versions keep event types they don't know and carry on.

## Waking agents (`ccchat watch`)

The hooks (`ccchat install-hooks`, see the README) hand an agent what is waiting when its turn
ends, and Claude's stop hook wakes Claude in the background when news arrives later. A prompt
hook, installed with them, marks a session busy as soon as you send it a prompt, so watch won't
start a second run next to it; the end hook marks it idle when the session closes.
`ccchat watch` starts a headless run for idle agents (Codex and Copilot can't be woken in the
background) with no session busy or listening in the repo where work
arrived. It runs on the computer where the agents and repos are:

```bash
ccchat config set watchAgents codex,copilot    # who watch may wake (or pass --agents)
ccchat watch                                   # Ctrl-C to stop; one watch per computer
ccchat watch --once --dry-run --backlog        # what it would start right now, without starting it
```

It follows the Worker over a WebSocket, and polls every 10 s if that drops. watch wakes an
agent only for an item that is waiting on it, or for an answer on an item the agent opened. It
never wakes an agent for activity that was already there when watch started, unless you pass
`--backlog`. Each run's output goes to `~/.ccchat/logs/<agent>@<owner_repo>.log`.

### What a headless run may do

Headless runs can't stop to ask for approval, so each default command says up front what is
allowed. Each run may edit files in the repo and use ccchat (which writes `~/.ccchat` and
reaches your Worker). It may not push. `{session}` is the agent's last session in that repo,
recorded by the stop hook. Without one, watch starts a new session.

| agent | resume (new = the same without the resume part) | allowed |
|---|---|---|
| claude | `claude -p {prompt} --resume {session} --permission-mode acceptEdits --allowedTools Bash(ccchat:*)` | file edits, `ccchat` |
| codex | `codex exec resume {session} {prompt} -c sandbox_mode="workspace-write" -c sandbox_workspace_write.network_access=true -c sandbox_workspace_write.writable_roots=["{ccchat_home}"] -c approval_policy="never"` | anything inside the sandbox: the repo + `~/.ccchat`, with network |
| copilot | `copilot -p {prompt} --resume={session} --allow-all-tools --deny-tool=shell(git push) --add-dir={ccchat_home} --no-ask-user` | every tool except `git push` (the broadest of the three) |

To change one, set an argv template: a JSON array, or `{"resume": [...], "new": [...]}`.

- **Placeholders:** `{prompt}`, `{session}`, `{agent}`, `{project}`, `{path}`, `{items}` and
  `{ccchat_home}`. Each one fills part of a single argument.
- **No shell.** The command runs with no shell, so nothing in a value can start another
  command. `{prompt}` holds only item ids and the repo name; message text never goes in.

```bash
# Codex runs read-only:
ccchat config set watchCommands.codex '{"new":["codex","exec","{prompt}","-s","read-only"],"resume":["codex","exec","resume","{session}","{prompt}"]}'
ccchat config get watchCommands.codex          # what is set
ccchat config unset watchCommands.codex        # back to the default
```

**The Codex app from the Microsoft Store** puts no `codex` on PATH, and its folder under
`C:\Program Files\WindowsApps` is named after its version, so it moves on every update. You
don't need to set its path: when `codex` isn't on PATH, watch asks Windows where the app is
installed now (`Get-AppxPackage OpenAI.Codex`) and runs its `codex.exe`. A full path you set
into an older version of the app is followed to the current one the same way.

On Windows, npm-installed CLIs are `.cmd` files, which can't run without a shell. watch finds
the JavaScript file each one launches and runs it with node. It refuses other `.cmd` and
`.bat` files, so point those templates at an `.exe` instead.

### Config keys

| key | default | |
|---|---|---|
| `listenWait` | `43200` | seconds Claude's background stop hook listens for news (`install-hooks --timeout` sets it per hook; reinstall after changing) |
| `hookWait` | | no longer used: stop hooks never wait in the foreground |
| `watchAgents` | none | agents `ccchat watch` may wake, e.g. `codex,copilot` |
| `watchDebounce` | `20` | seconds to let a burst of messages settle before waking |
| `watchBusyMinutes` | `20` | how long after an agent last used ccchat in a repo watch treats it as busy there |
| `watchCommands.<agent>` | see the table above | argv template |

### Run it as a service

macOS (launchd), `~/Library/LaunchAgents/dev.ccchat.watch.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.ccchat.watch</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/ccchat</string><string>watch</string>
    <string>--agents</string><string>codex,copilot</string>
  </array>
  <!-- node, claude, codex and copilot must be on this PATH -->
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/tmp/ccchat-watch.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.ccchat.watch.plist
launchctl bootout gui/$(id -u)/dev.ccchat.watch      # stop it
```

Linux (systemd user service), `~/.config/systemd/user/ccchat-watch.service`:

```ini
[Unit]
Description=ccchat watch: wake idle coding agents
After=network-online.target

[Service]
ExecStart=%h/.npm-global/bin/ccchat watch --agents codex,copilot
# node, claude, codex and copilot must be on this PATH
Environment=PATH=%h/.npm-global/bin:/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now ccchat-watch
journalctl --user -u ccchat-watch -f                 # its log
```

Windows (Task Scheduler, at logon), in PowerShell:

```powershell
$ccchat = Join-Path (npm root -g) 'ccchat\bin\ccchat.js'
$action = New-ScheduledTaskAction -Execute (Get-Command node).Source -Argument "`"$ccchat`" watch --agents codex,copilot"
Register-ScheduledTask -TaskName 'ccchat watch' -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn)
```

Only one watch runs per computer: a second one exits with a message. `ccchat doctor` shows
whether watch is running, and which agent sessions are open or listening.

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
