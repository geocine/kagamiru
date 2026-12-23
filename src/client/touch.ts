import type { ClientMessage, TouchPoint } from "../shared/protocol.ts";

/** Sends raw fingers to the page. Chrome on the PC turns them into taps, scrolls, flings and pinches. */
export function forwardTouches(stage: HTMLElement, send: (message: ClientMessage) => void, offsetY: () => number): void {
  const ids = new Map<number, number>();
  let moving: TouchPoint[] | null = null;

  const points = (event: TouchEvent): TouchPoint[] => {
    const box = stage.getBoundingClientRect();
    return [...event.touches].map((touch) => {
      if (!ids.has(touch.identifier)) {
        let id = 0;
        while ([...ids.values()].includes(id)) id++;
        ids.set(touch.identifier, id);
      }
      return { id: ids.get(touch.identifier)!, x: touch.clientX - box.left, y: touch.clientY - box.top + offsetY() };
    });
  };
  const flush = () => {
    if (moving) send({ type: "touch", phase: "touchMove", points: moving });
    moving = null;
  };

  const start = (event: TouchEvent) => {
    if (event.target instanceof HTMLButtonElement) return;
    // Keeps the hidden text input focused, and stops the phone's own long-press menu.
    event.preventDefault();
    flush();
    send({ type: "touch", phase: "touchStart", points: points(event) });
  };
  const move = (event: TouchEvent) => {
    event.preventDefault();
    if (!moving) requestAnimationFrame(flush);
    moving = points(event);
  };
  const end = (phase: "touchEnd" | "touchCancel") => (event: TouchEvent) => {
    if (event.target instanceof HTMLButtonElement) return;
    event.preventDefault();
    flush();
    for (const touch of event.changedTouches) ids.delete(touch.identifier);
    send({ type: "touch", phase, points: points(event) });
  };
  stage.addEventListener("touchstart", start, { passive: false });
  stage.addEventListener("touchmove", move, { passive: false });
  stage.addEventListener("touchend", end("touchEnd"), { passive: false });
  stage.addEventListener("touchcancel", end("touchCancel"), { passive: false });
  stage.addEventListener("contextmenu", (event) => event.preventDefault());
}
