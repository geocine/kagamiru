<p align="center">
  <img src="docs/logo.svg" width="200" alt="A Shiba Inu climbing out of a flower-shaped mirror" />
</p>
<h1 align="center">Kagamiru</h1>
<p align="center">鏡見る, "looking into the mirror"</p>
<p align="center">
  <img src="docs/demo.gif" width="800" alt="A page opening and scrolling in Chrome on a PC and, next to it, on a phone" />
</p>

**Kagamiru is a remote control for a browser that runs on your PC.** Your phone shows a live picture of it, with sound.
Whatever you do on the phone happens in the browser on the PC: tap, scroll, pinch, type, switch tabs, send a file.

```
your phone  ── taps, typing ──►  Chrome on your PC  ──►  websites
            ◄─ live picture, sound ──
```

It looks and feels like a normal phone browser, but the pages never run on your phone. So, wherever you are:

- **You stay signed in.** Log in once, and your accounts stay on your PC. The phone holds no passwords or cookies for them.
- **Websites see your PC**, with your home IP address, not the phone or the network it is on.
- **Your tabs wait for you.** Close the app, open it later, and carry on where you were.
- **It is private.** Phone and PC talk over your own [Tailscale](https://tailscale.com) network. Nothing is open to the internet.

Unlike remote desktop, it shares only this browser, not your whole screen, and pages are laid out to fit your phone.
You can also switch to the desktop version of a site and pinch to zoom. The browser stays out of sight on the PC and has its
own profile, separate from your everyday Chrome.

It runs on Windows, with Chrome on Android as the phone side. See [PLAN.md](PLAN.md) for how it works.

## Start

Needs Node 24+, Google Chrome, and Tailscale on both devices, with MagicDNS and HTTPS certificates on.

```
npm install
npm run build
npm run service:install
```

Scan the QR code with your phone, tap **Link this phone**, then menu ⋮ → **Install as an app**.

That is all. Kagamiru now runs in the background and starts when you sign in to Windows, so your phone can
connect any time the PC is on and signed in. If it crashes, Windows starts it again within a minute.

Chrome itself only runs while you use it. It opens out of sight when a phone connects, and closes after 10 minutes
without one. Your tabs come back next time. Music playing with the phone's screen off, and downloads, keep it open.

| Command | |
| --- | --- |
| `npm run status` | Is it running, is Chrome open, is a phone connected |
| `npm run open` | Open the browser window on this PC. It stays until you close it. |
| `npm run pair` | QR code for another phone |
| `npm run service:restart` | After changing the code or a setting. Run `npm run build` first for changes in `src/client`. |
| `npm run service:uninstall` | Stop, and no longer start with Windows. Keeps your logins and linked phones. |
| `node src/server/cli.ts devices` | List linked phones |
| `node src/server/cli.ts revoke <id>` | Unlink a phone, for example a lost one |
| `npm start` | Run in this terminal instead of in the background |

There is only ever one copy per Windows user: installing again, even from another folder, replaces it, and `npm start` refuses
while it runs. It runs from this folder, so after moving the folder or updating Node to another path, run
`npm run service:install` again. Two Windows users on one PC cannot both install it.

## Signing in to your accounts

Sign in from the phone, or run `npm run open` and sign in on the PC. Use the PC for passkeys and Windows Hello.
Logins stay in `%LOCALAPPDATA%\Kagamiru\profile`, separate from your everyday Chrome.

**A linked phone can use every account signed in there.** Keep a screen lock on it, and revoke it if you lose it.

## Settings

| Variable | Default |
| --- | --- |
| `KAGAMIRU_PORT` | `7717`, on this PC only |
| `KAGAMIRU_SERVE_PORT` | `7443`, on your tailnet |
| `KAGAMIRU_HOME` | `%LOCALAPPDATA%\Kagamiru` |
| `KAGAMIRU_CHROME` | Installed Google Chrome |
| `KAGAMIRU_IDLE_MINUTES` | `10`, before Chrome closes when unused |

For the background service, set these as Windows user environment variables, sign out and in again, and the log is
`%LOCALAPPDATA%\Kagamiru\kagamiru.log`.

## Develop

`npm run check`, `npm test`, and `npm run test:e2e`, which drives a real Chrome with a temporary profile.
Add `?transport=jpeg` to the address to try the fallback stream.

## License

Copyright (C) 2026 Aivan Monceller. [GPL-3.0-or-later](LICENSE): you may use, change and share Kagamiru, and if you
distribute it, changed or not, you must pass on the source code under the same license.
