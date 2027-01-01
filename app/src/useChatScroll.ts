import { useLayoutEffect, useRef } from "react";

type Message = { message_id: string };

function scrollToBottom(region: HTMLElement) {
  region.scrollTop = region.scrollHeight;
}

function followLoadingImage(region: HTMLElement, frame: HTMLElement, image: HTMLImageElement, done: () => void) {
  let height = frame.getBoundingClientRect().height;
  let animationFrame = 0;

  function adjust() {
    if (!region.isConnected || !region.contains(frame)) return;
    const measured = frame.getBoundingClientRect().height;
    if (measured !== height) scrollToBottom(region);
    height = measured;
  }

  const observer = new ResizeObserver(adjust);
  observer.observe(frame);

  function stop() {
    observer.disconnect();
    image.removeEventListener("load", settle);
    image.removeEventListener("error", settle);
    cancelAnimationFrame(animationFrame);
    done();
  }

  function settle() {
    // Include layout changes from the image or its error placeholder.
    animationFrame = requestAnimationFrame(() => {
      adjust();
      stop();
    });
  }

  image.addEventListener("load", settle);
  image.addEventListener("error", settle);
  return stop;
}

export function useChatScroll(
  session: object, chatId: string | undefined, messages: readonly Message[], viewerOpen: boolean, rollbackRevision?: symbol,
) {
  const region = useRef<HTMLElement>(null);
  const previous = useRef<readonly Message[] | undefined>(undefined);
  const pending = useRef(new Map<HTMLElement, () => void>());

  useLayoutEffect(() => {
    const images = pending.current;
    previous.current = undefined;
    return () => {
      for (const stop of images.values()) stop();
    };
  }, [session, chatId, rollbackRevision]);

  useLayoutEffect(() => {
    const element = region.current;
    const before = previous.current;
    previous.current = messages;
    if (!element) return;

    const images = pending.current;
    // The projected rows are recreated even when the story only edits existing messages.
    const appended = before && messages.length > before.length &&
      before.every((message, index) => message.message_id === messages[index].message_id);
    for (const [frame, stop] of images) {
      if (viewerOpen || !element.contains(frame)) stop();
    }
    if (!before || appended) scrollToBottom(element);
    if (!appended || viewerOpen) return;

    const rows = element.querySelectorAll<HTMLLIElement>("li[data-chat-message]");
    for (let index = before.length; index < rows.length; index++) {
      const image = rows[index].querySelector<HTMLImageElement>(".game-media-frame img");
      const frame = image?.parentElement;
      if (frame && !image.complete) {
        images.set(frame, followLoadingImage(element, frame, image, () => images.delete(frame)));
      }
    }
  });

  return region;
}
