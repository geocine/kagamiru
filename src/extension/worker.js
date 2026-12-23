// The server calls this over the debugging pipe once Chrome is up.
globalThis.connect = async (port, secret) => {
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
  await chrome.offscreen.createDocument({
    url: `offscreen.html#${new URLSearchParams({ port, secret })}`,
    reasons: ["USER_MEDIA", "WEB_RTC"],
    justification: "Streams the active tab to your paired phone.",
  });
  // The tab that was in front when Chrome last closed.
  const [tab] = [
    ...(await chrome.tabs.query({ active: true, lastFocusedWindow: true })),
    ...(await chrome.tabs.query({ active: true })),
  ];
  return (await chrome.debugger.getTargets()).find((target) => target.tabId === tab?.id)?.id ?? "";
};

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  (async () => {
    if (message.audible) return { audible: (await chrome.tabs.query({ audible: true })).length > 0 };
    const target = (await chrome.debugger.getTargets()).find((candidate) => candidate.id === message.targetId);
    if (!target?.tabId) throw new Error("That tab is gone");
    // Switches tab inside its window without pulling the window over what the PC user is doing.
    await chrome.tabs.update(target.tabId, { active: true });
    if (!message.capture) return {};
    return { streamId: await chrome.tabCapture.getMediaStreamId({ targetTabId: target.tabId }) };
  })().then(reply, (error) => reply({ error: String(error?.message ?? error) }));
  return true;
});
