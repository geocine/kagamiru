# Kagamiru (鏡見る, "looking into the mirror")

A real Chrome runs on the PC with its own persistent profile. A paired phone sees
one tab at a time at the phone's own size, and drives it by touch and keyboard.

## Architecture

```
Phone (PWA)                         PC
┌───────────────┐  HTTPS + WSS   ┌──────────────────┐  CDP over a pipe  ┌────────────────┐
│ toolbar, tabs │◄──────────────►│ kagamiru server  │◄─────────────────►│ installed      │
│ touch, IME    │ tailscale serve│ 127.0.0.1 only   │                   │ Chrome         │
│ <video>       │                └────────┬─────────┘                   │ own profile    │
└──────▲────────┘                         │ signalling                  │ capture        │
       │                                  └────────────────────────────►│ extension      │
       └──────────── WebRTC: H.264 video + Opus audio, over the tailnet ┴────────────────┘
```

| Decision | Why |
| --- | --- |
| Installed Chrome, not a container | Neko's server needs Linux, X11 and GStreamer. Installed Chrome keeps logins, codecs and GPU encoding on Windows. |
| Chrome captures its own tab (`tabCapture`) | Video and audio at the phone's exact pixels, even while its window is out of sight. No screen grabber or ffmpeg. |
| JPEG screencast fallback | Still works, without sound, where UDP is blocked. |
| Phone emulation | Sites get a phone viewport, touch and mobile user agent. "Desktop site" switches it off. |
| Debugging pipe, not a port | A debugging port gives any local program every signed-in account. |

### Always on, small when idle

- A scheduled task for the signed-in user starts the server, as T3 Code does. A true Windows service has no desktop,
  so Chrome there would have no window, no GPU and no saved logins.
- A named pipe held by the server allows one per state folder (`src/server/lock.ts`). It is taken before anything else,
  so a copy still waiting for Tailscale counts too, and Windows frees it however the process ends.
- Chrome starts hidden and beyond every screen, and `kagamiru open` brings it back. Minimizing is not enough: when
  Task Scheduler started it, Chrome restores and focuses a minimized window as soon as its capture starts.
- The Node server stays up at about 80 MB. Chrome, at several hundred, runs only while used
  (`src/server/lifecycle.ts`), and `--restore-last-session` brings its tabs back.

### Taken from the references (reimplemented, not copied)

- **T3 Code:** one-time pairing code, 5-minute life, in the URL fragment so it never reaches a log;
  a QR in the terminal; `tailscale serve` for HTTPS; refusing to replace someone else's Serve route.
- **Neko:** WebRTC for media with a separate control channel, server-side ICE address rewriting,
  one controller at a time.

### What sites see

Pages load in Chrome on the PC, so every request comes from the PC's network and IP address, with the
PC's cookies and time zone. The phone only receives video, whichever network it is on.

### Desktop site on a phone

"Desktop site" lays pages out 1280 px wide with Chrome's desktop user agent. Fingers go to the PC as real
multi-touch, so Chrome itself does pinch zoom, panning and flings, and redraws the zoomed part sharply.
Artemis and Moonlight have to magnify the finished video, because they stream a whole desktop.

## Phases

1. **Scaffold (this version).** Pairing, stream, touch, keyboard, tabs, popups, dropdowns,
   dialogs, uploads, fallback, start with Windows, Chrome on demand.
2. **Daily use.** Download to the phone, tab thumbnails, bookmarks and history,
   site permission prompts on the phone, clipboard sync, and a trackpad mode with a visible pointer
   (from Moonlight/Artemis) for desktop sites that need hover or right-click.
3. **Android app.** Thin wrapper around the PWA: share-to-Kagamiru, default-browser links,
   background audio, notifications.
4. **Quality.** Bitrate and codec settings, latency overlay, tablet layout.

## Limits

- Passkey and Windows Hello prompts, and Chrome's own permission bubbles, appear on the PC only.
- DRM video (Netflix and similar) may show black, because Chrome blocks capturing it.
- The PC must be awake and signed in to Windows. Streaming with the window out of sight is tested; streaming from the lock screen is not yet.
- Inside another site's frame, taps are exact but drags start slightly off, because of a Chrome bug (see `#touch`
  in `src/server/browser.ts`). Scrolling works; dragging a slider there may miss.
- Chrome slows background tabs to one frame a second, so the active tab must be brought forward before input
  reaches it. The capture extension does that; anything that drives `Browser` without it will feel stuck.
