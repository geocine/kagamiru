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
let peer = null;
let peerId = 0;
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
  let quick = false;
  let movedAt = 0;
  const timer = setInterval(async () => {
    if (current !== peer) return clearInterval(timer);
    let slow = false;
    for (const report of (await sender.getStats()).values()) {
      if (report.type === "media-source") {
        if (report.frames - frames >= 3) movedAt = Date.now();
        frames = report.frames;
      } else if (report.type === "outbound-rtp") slow = report.targetBitrate < SLOW_LINK;
    }
    // Once quick it stays so until the page stops, even if the link seems to have room.
    const moving = Date.now() - movedAt < SETTLE_MS;
    if (quick === (moving && (slow || quick)) || !sender.track) return;
    quick = !quick;
    sender.track.contentHint = quick ? "motion" : "detail";
    const parameters = sender.getParameters();
    parameters.degradationPreference = quick ? "balanced" : "maintain-resolution";
    await sender.setParameters(parameters).catch(() => {});
  }, PACE_MS);
}

async function signal(id, { description, candidate }) {
  if (!peer || id !== peerId) return;
  if (description) {
    // Start sharp instead of ramping up from WebRTC's 300 kbit/s default.
    const sdp = description.sdp.replace(/^a=fmtp:(\d+) (?!apt=)(.*level-asymmetry.*)$/gm, "$&;x-google-start-bitrate=6000");
    await peer.setRemoteDescription({ type: description.type, sdp });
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
