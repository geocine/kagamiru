const params = new URLSearchParams(location.hash.slice(1));
const socket = new WebSocket(`ws://127.0.0.1:${params.get("port")}/capture?secret=${params.get("secret")}`);
const send = (message) => socket.send(JSON.stringify(message));

const MAX_BITRATE = 20_000_000;
const CAPTURE_ATTEMPTS = 8;
let peer = null;
let stream = null;
let generation = 0;
let queue = Promise.resolve();

const stopStream = () => {
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
};

function stop() {
  generation++;
  stopStream();
  peer?.close();
  peer = null;
}

async function capture({ targetId, width, height }) {
  const { streamId, error } = await chrome.runtime.sendMessage({ targetId, capture: true });
  if (error) throw new Error(error);
  const source = { chromeMediaSource: "tab", chromeMediaSourceId: streamId };
  return navigator.mediaDevices.getUserMedia({
    audio: { mandatory: source },
    video: { mandatory: { ...source, maxWidth: width, maxHeight: height, maxFrameRate: 60 } },
  });
}

async function start(command) {
  const mine = ++generation;
  // A tab can be captured only once, so the old capture ends before the new one starts.
  stopStream();
  let next;
  // Chrome refuses a tab that is still being created, as a popup is when it first appears.
  for (let attempt = 1; !next; attempt++) {
    try {
      next = await capture(command);
    } catch (error) {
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

  if (peer && !command.restart) {
    for (const transceiver of peer.getTransceivers())
      await transceiver.sender.replaceTrack(transceiver.receiver.track.kind === "video" ? video : audio);
    return;
  }

  peer?.close();
  const current = (peer = new RTCPeerConnection());
  current.onicecandidate = ({ candidate }) =>
    candidate && send({ type: "signal", signal: { candidate: candidate.toJSON() } });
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
  await current.setLocalDescription();
  send({ type: "signal", signal: { description: current.localDescription.toJSON() } });
}

async function signal({ description, candidate }) {
  if (!peer) return;
  if (description) {
    // Start sharp instead of ramping up from WebRTC's 300 kbit/s default.
    const sdp = description.sdp.replace(/^a=fmtp:(\d+) (?!apt=)(.*level-asymmetry.*)$/gm, "$&;x-google-start-bitrate=6000");
    await peer.setRemoteDescription({ type: description.type, sdp });
  } else if (candidate) {
    // A candidate from an older connection is no longer usable, and harmless.
    await peer.addIceCandidate(candidate).catch(() => {});
  }
}

const handlers = {
  start,
  stop,
  signal: (command) => signal(command.signal),
  audible: async () => send({ type: "audible", ...(await chrome.runtime.sendMessage({ audible: true })) }),
  activate: ({ targetId }) => chrome.runtime.sendMessage({ targetId, capture: false }),
};

socket.onmessage = ({ data }) => {
  const command = JSON.parse(data);
  queue = queue
    .then(() => handlers[command.type](command))
    .catch((error) => send({ type: "error", message: String(error?.message ?? error) }));
};
socket.onclose = stop;
