const params = new URLSearchParams(location.hash.slice(1));
let socket;
const send = (message) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));

const MAX_BITRATE = 20_000_000;
const CAPTURE_ATTEMPTS = 8;
const PACE_MS = 250;
/** Each change makes the encoder start over, so not between two swipes. */
const SETTLE_MS = 1_200;
/** Below this many bits per second, sharp pictures of a page that scrolls would come too seldom. */
const SLOW_LINK = 4_000_000;
/** Up to how many bits per second, how much smaller the picture of a page that scrolls is, and how many a second. */
const STEPS = [
  { below: 500_000, shrink: 4, fps: 15 },
  { below: 1_000_000, shrink: 3, fps: 25 },
  { below: 2_000_000, shrink: 2.5, fps: 60 },
  { below: SLOW_LINK, shrink: 1.5, fps: 60 },
  { below: Infinity, shrink: 1, fps: 60 },
];
/** Room there must be beyond a step to take the one above it, so that it does not go up and down. */
const MARGIN = 1.25;
/** How soon to see whether a link that got much slower has recovered. Each time that it has not, twice as long. */
const PROBE_MS = 3_000;
const SETTLED_MS = 5_000;
/** Until then the first guess, which is often far too low, is tried as well. */
const YOUNG_MS = 15_000;
const MAX_PROBE_MS = 8_000;
let peer = null;
let peerId = 0;
/** What the phone answered, to be able to ask WebRTC to look for more room. */
let answer = null;
/** Whether the phone still waits for a new connection. Outlives a start that another one overtakes. */
let restart = false;
let stream = null;
let generation = 0;
let queue = Promise.resolve();

const stopStream = () => {
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
};

function stop() {
  restart = false;
  stopStream();
  peer?.close();
  peer = null;
}

async function capture({ targetId, width, height }) {
  const { streamId, error } = await chrome.runtime.sendMessage({ targetId, capture: true });
  if (error) throw new Error(error);
  send({ type: "shown", targetId });
  const source = { chromeMediaSource: "tab", chromeMediaSourceId: streamId };
  return navigator.mediaDevices.getUserMedia({
    audio: { mandatory: source },
    video: { mandatory: { ...source, maxWidth: width, maxHeight: height, maxFrameRate: 60 } },
  });
}

async function start(command, mine) {
  restart ||= command.restart;
  if (mine !== generation) return;
  // A tab can be captured only once, so the old capture ends before the new one starts.
  stopStream();
  let next;
  // Chrome refuses a tab that is still being created, as a popup is when it first appears.
  for (let attempt = 1; !next; attempt++) {
    try {
      next = await capture(command);
    } catch (error) {
      if (mine !== generation) return;
      if (attempt === CAPTURE_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (mine !== generation) return next?.getTracks().forEach((track) => track.stop());
  }
  stream = next;
  const [video] = stream.getVideoTracks();
  const [audio] = stream.getAudioTracks();
  // Keeps sharpening a page after it stops moving. "motion" leaves it smeared until the next change.
  video.contentHint = "detail";

  // Chrome ended it, rather than stopStream. Unless the server moves on to another tab meanwhile, take it up again.
  video.onended = () => setTimeout(() => stream === next && run({ ...command, restart: false }), 500);

  if (peer && !restart) {
    for (const transceiver of peer.getTransceivers())
      await transceiver.sender.replaceTrack(transceiver.receiver.track.kind === "video" ? video : audio);
    return;
  }

  peer?.close();
  answer = null;
  const current = (peer = new RTCPeerConnection());
  const id = ++peerId;
  current.onicecandidate = ({ candidate }) =>
    candidate && send({ type: "signal", peer: id, signal: { candidate: candidate.toJSON() } });
  const sender = current.addTransceiver(video, { direction: "sendonly", streams: [stream] });
  current.addTransceiver(audio, { direction: "sendonly", streams: [stream] });
  // Phones decode H.264 in hardware; VP8 stays as the backup.
  const codecs = RTCRtpSender.getCapabilities("video").codecs;
  const rank = ({ mimeType }) => ["video/H264", "video/VP8"].indexOf(mimeType) + 1 || 9;
  sender.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
  const parameters = sender.sender.getParameters();
  parameters.degradationPreference = "maintain-resolution";
  parameters.encodings[0].maxBitrate = MAX_BITRATE;
  await sender.sender.setParameters(parameters);
  pace(current, sender.sender);
  await current.setLocalDescription();
  restart = false;
  send({ type: "signal", peer: id, signal: { description: current.localDescription.toJSON() } });
}

/** On a slow link a page that moves becomes softer rather than jerky, and sharp again once it stops. */
function pace(current, sender) {
  let frames = 0;
  let step = STEPS.at(-1);
  let movedAt = 0;
  const startedAt = Date.now();
  let limit = MAX_BITRATE / 1_000;
  /** The most this connection has carried, once past its first guesses. */
  let best = 0;
  let rate = 0;
  let probed = { at: Date.now(), rate: 0, wait: PROBE_MS };
  const timer = setInterval(async () => {
    if (current !== peer) return clearInterval(timer);
    for (const report of (await sender.getStats()).values()) {
      if (report.type === "media-source") {
        if (report.frames - frames >= 3) movedAt = Date.now();
        frames = report.frames;
      } else if (report.type === "outbound-rtp") rate = report.targetBitrate;
    }
    const slow = rate < SLOW_LINK;
    if (Date.now() - startedAt > SETTLED_MS) best = Math.max(best, rate);
    const young = Date.now() - startedAt < YOUNG_MS;
    if (slow && (young || rate < best / 2) && answer && Date.now() - probed.at > probed.wait) {
      const helped = rate > probed.rate * 1.2;
      probed = { at: Date.now(), rate, wait: helped ? PROBE_MS : Math.min(probed.wait * 2, MAX_PROBE_MS) };
      queue = queue.then(() => current === peer && probe(current, ++limit)).catch(() => {});
    }
    const moving = Date.now() - movedAt < SETTLE_MS;
    const fitting = (room) => STEPS.find(({ below }) => room < below);
    let next = moving ? fitting(rate) : STEPS.at(-1);
    if (moving && next.shrink < step.shrink) next = [step, fitting(rate / MARGIN)].sort((a, b) => a.shrink - b.shrink)[0];
    if (next === step || !sender.track) return;
    step = next;
    sender.track.contentHint = step.shrink > 1 ? "motion" : "detail";
    // Never left to WebRTC (degradationPreference): it asks the capture for a smaller picture, and Chrome then draws
    // the page itself at another scale, back and forth many times a second.
    const parameters = sender.getParameters();
    parameters.encodings[0].scaleResolutionDownBy = step.shrink;
    parameters.encodings[0].maxFramerate = step.fps;
    await sender.setParameters(parameters).catch(() => {});
  }, PACE_MS);
}

/**
 * After a dip WebRTC finds its way back up very slowly, and the picture stays small for a minute. Being allowed more
 * than before makes it try out at once how much gets through. The phone does not take part in this.
 */
async function probe(current, limit) {
  await current.setLocalDescription();
  const sdp = answer.sdp.replace(/^(m=video .*\r\n(?:c=.*\r\n)?)/m, `$1b=AS:${limit}\r\n`);
  await current.setRemoteDescription({ type: "answer", sdp });
}

async function signal(id, { description, candidate }) {
  if (!peer || id !== peerId) return;
  if (description) {
    // Start sharp instead of ramping up from WebRTC's 300 kbit/s default.
    const sdp = description.sdp.replace(/^a=fmtp:(\d+) (?!apt=)(.*level-asymmetry.*)$/gm, "$&;x-google-start-bitrate=6000");
    await peer.setRemoteDescription({ type: description.type, sdp });
    answer = { sdp };
  } else if (candidate) {
    await peer.addIceCandidate(candidate).catch(() => {});
  }
}

const handlers = {
  start,
  stop,
  signal: (command) => signal(command.peer, command.signal),
  audible: async () => send({ type: "audible", ...(await chrome.runtime.sendMessage({ audible: true })) }),
  activate: async ({ targetId }) => {
    const { error } = await chrome.runtime.sendMessage({ targetId, capture: false });
    if (!error) send({ type: "shown", targetId });
  },
};

function run(command) {
  // Counted on arrival, so that a start for a tab that has closed stops trying, and the next one gets its turn.
  const mine = command.type === "start" || command.type === "stop" ? ++generation : generation;
  queue = queue
    .then(() => handlers[command.type](command, mine))
    .catch((error) => mine === generation && send({ type: "error", message: String(error?.message ?? error), noVideo: command.type === "start" }));
}

function connect() {
  socket = new WebSocket(`ws://127.0.0.1:${params.get("port")}/capture?secret=${params.get("secret")}`);
  socket.onmessage = ({ data }) => run(JSON.parse(data));
  socket.onclose = () => {
    run({ type: "stop" });
    setTimeout(connect, 1_000);
  };
}
connect();
