import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { createMessageScheduler } from "./message-scheduler.ts";
import { advanceEpisode, type StoryStateV1 } from "./story-execution.ts";

type PlaybackOptions = Parameters<typeof createMessageScheduler>[1];

export function createPhonePlayback(game: ValidatedGamePackageV1, options: PlaybackOptions) {
  let activeChatId: string | null = null;
  let speed = 1;
  let cancelTransition: (() => void) | undefined;

  const scheduler = createMessageScheduler(game, {
    ...options,
    commitStory: publish,
  });

  function publish(state: StoryStateV1) {
    options.commitStory(state);
    queueTransition();
  }

  function stopTransition() {
    const cancel = cancelTransition;
    cancelTransition = undefined;
    cancel?.();
  }

  function queueTransition() {
    const state = options.readStory();
    if (activeChatId === null || state.status !== "episode-completed" || cancelTransition) return;

    const episodeId = state.cursor.episodeId;
    // Give each completed episode, including an empty one, its own tick.
    const cancel = options.schedule(0, () => {
      if (cancelTransition !== cancel) return;
      cancelTransition = undefined;
      if (activeChatId === null) return;
      const result = advanceEpisode(game, options.readStory(), episodeId);
      if (result.status !== "applied") return;
      publish(result.state);
      scheduler.update(activeChatId, speed);
    });
    cancelTransition = cancel;
  }

  return {
    update(chatId: string | null, messageSpeed: number, autoReplies: boolean) {
      activeChatId = chatId;
      speed = messageSpeed;
      if (chatId === null) stopTransition();
      scheduler.update(chatId, messageSpeed, { autoReplies });
      queueTransition();
    },
    accelerate: scheduler.accelerate,
    send: scheduler.send,
    selectChoice: scheduler.selectChoice,
    reset() {
      activeChatId = null;
      stopTransition();
      scheduler.reset();
    },
  };
}
