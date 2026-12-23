<p align="center">
  <img src="docs/logo.svg" width="200" alt="A Shiba Inu climbing out of a flower-shaped mirror" />
</p>
<h1 align="center">Kagamiru</h1>
<p align="center"><b>Control the Chrome on your PC from your phone.</b><br />You see it live. Every tap, scroll and key goes to the PC.</p>
<p align="center">
  <img src="docs/demo.gif" width="800" alt="A page opening and scrolling in Chrome on a PC and, next to it, on a phone" />
</p>

- **Stay signed in:** logins and tabs live on the PC, not the phone
- **Browse as your PC:** websites see its IP address, wherever you are
- **Fits the phone:** mobile or desktop sites, pinch to zoom, sound
- **Uploads and downloads:** send photos and files from the phone, save downloads to it
- **Clipboard:** copy on one, paste on the other
- **Speed:** adapts to slow networks, with an optional latency and fps overlay
- **Private:** runs over your own [Tailscale](https://tailscale.com) network

## Install

On a Windows PC with Chrome, Node 24+ and Tailscale (MagicDNS and HTTPS certificates on):

```
npm install
npm run build
npm run service:install
```

Scan the QR code with your Android phone, which needs Tailscale too. Done: it starts with Windows, and Chrome only runs while you use it.

## Commands

| `npm run …` | |
| --- | --- |
| `pair` | Link another phone |
| `status` | What is running |
| `open` | Show the browser on the PC, for example for a passkey (also in the Start menu) |
| `hide` | Put it away again |
| `service:restart` | After a change to the code or settings |
| `service:uninstall` | Remove it. Logins are kept. |

Lost your phone? It can use every account signed in there. Unlink it with `node src/server/cli.ts devices`, then `revoke <id>`.

<details>
<summary>Settings</summary>

Set as Windows user environment variables, then sign out and in.

| Variable | Default |
| --- | --- |
| `KAGAMIRU_IDLE_MINUTES` | `10`, then unused Chrome closes |
| `KAGAMIRU_PORT` | `7717`, on this PC only |
| `KAGAMIRU_SERVE_PORT` | `7443`, on your tailnet |
| `KAGAMIRU_HOME` | `%LOCALAPPDATA%\Kagamiru`: logins, linked phones, log |
| `KAGAMIRU_CHROME` | Installed Google Chrome |

</details>

[How it works](PLAN.md) · Tests: `npm run check`, `npm test`, `npm run test:e2e` · [GPL-3.0-or-later](LICENSE)
