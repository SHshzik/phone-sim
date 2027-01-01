import type { StoryCommandV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { isValidStoryState, type StoryStateV1 } from "./story-execution.ts";

export const ROLLBACK_STEP_LIMIT = 50;

export type RollbackCheckpoint = Readonly<{
  state: StoryStateV1;
  kind: "message" | "choice" | "poll" | "story-event" | "social-action";
  isChoice: boolean;
}>;

// A fresh token is issued even when restoring the exact same state reference.
// A callback from the previous timeline must never be able to commit again.
export type RollbackTicket = Readonly<{ state: StoryStateV1 }>;
type TransitionResult = Readonly<{ status: "applied" | "rejected" | "waiting"; state: StoryStateV1 }>;
type RecordedStep = Omit<RollbackCheckpoint, "state">;

function equalItems<T>(a: readonly T[], b: readonly T[], equal: (x: T, y: T) => boolean): boolean {
  return a === b || (a.length === b.length && a.every((value, index) => equal(value, b[index])));
}

function equalIds(a: readonly string[], b: readonly string[]): boolean {
  return equalItems(a, b, (x, y) => x === y);
}

function samePosition(a: StoryStateV1, b: StoryStateV1): boolean {
  return a.status === b.status && a.cursor.episodeId === b.cursor.episodeId && a.cursor.commandId === b.cursor.commandId;
}

/**
 * A session-local, headless history of successful transitions from the story engine.
 * Accepts only validated initial/reset states and results produced by the engine (not arbitrary save input).
 * It does not own timers, UI context, the profile, or any disk writes.
 */
export function createRollbackHistory(game: ValidatedGamePackageV1, initial: StoryStateV1, limit = ROLLBACK_STEP_LIMIT) {
  if (!Number.isInteger(limit) || limit < 1 || limit > ROLLBACK_STEP_LIMIT) {
    throw new RangeError(`Rollback history limit must be between 1 and ${ROLLBACK_STEP_LIMIT}.`);
  }
  if (!isValidStoryState(game, initial)) throw new Error("Некорректное состояние истории отката.");

  // Index once: classifying an accepted transition does not replay the whole story or scan its commands.
  const commands = new Map(game.chapters.flatMap(({ episodes }) => episodes.map((episode) =>
    [episode.id, new Map(episode.commands.map(command => [command.id, command]))] as const)));
  const posts = new Map(game.social?.posts.map(post => [post.id, post]));
  const steps: RollbackCheckpoint[] = [];
  let olderChoice: RollbackCheckpoint | undefined;
  let current: RollbackTicket = ticket(initial);

  function ticket(state: StoryStateV1): RollbackTicket {
    return Object.freeze({ state });
  }

  function localChoice(before: StoryStateV1, after: StoryStateV1): boolean {
    // The local comment actions keep the main cursor but can affect future main-story branches.
    const previous = before.social;
    const next = after.social;
    if ((next.pollVotes?.length ?? 0) > (previous.pollVotes?.length ?? 0)) return true;
    if (next.submittedComments.length > previous.submittedComments.length) {
      const post = posts.get(next.submittedComments[next.submittedComments.length - 1].postId);
      return (post?.comment_options?.length ?? 0) > 1;
    }
    for (const story of next.commentStories) {
      const former = previous.commentStories.find(({ postId }) => postId === story.postId);
      if (!former || story.choices.length <= former.choices.length) continue;
      const { nodeId } = story.choices[story.choices.length - 1];
      const node = posts.get(story.postId)?.comment_story?.nodes.find(({ id }) => id === nodeId);
      return (node?.options?.length ?? 0) > 1;
    }
    return false;
  }

  function classify(before: StoryStateV1, after: StoryStateV1): RecordedStep | undefined {
    const command: Readonly<StoryCommandV1> | undefined = before.status === "ready"
      ? commands.get(before.cursor.episodeId)?.get(before.cursor.commandId) : undefined;
    // A real reply, vote or message is always appended by the engine. A false condition is not.
    if (after.messages.length === before.messages.length + 1) {
      if (command?.type === "choice" || command?.type === "poll") {
        return { kind: command.type, isChoice: command.options.length > 1 };
      }
      return { kind: "message", isChoice: false };
    }

    if (samePosition(before, after)) {
      // All successful local social actions change social facts; already-acted refusals never reach here.
      if (before.social !== after.social) return { kind: "social-action", isChoice: localChoice(before, after) };
      return;
    }

    // An event may create a new draft with identical contents, e.g. a repeated reaction/unlock.
    // Compare the visible facts, not object identity alone or merely the command type.
    const a = before.messageEvents, b = after.messageEvents;
    const x = before.contacts, y = after.contacts;
    const p = before.social, q = after.social;
    if (!equalIds(before.availableChatIds, after.availableChatIds) ||
        !equalItems(a.deletions, b.deletions, (u, v) => u.messageId === v.messageId && u.revealToPlayer === v.revealToPlayer) ||
        !equalItems(a.reactions, b.reactions, (u, v) => u.messageId === v.messageId && u.actorId === v.actorId && u.emoji === v.emoji) ||
        !equalIds(x.availableContactIds, y.availableContactIds) ||
        !equalItems(x.revealedLinks, y.revealedLinks, (u, v) => u.contactId === v.contactId && u.linkId === v.linkId) ||
        !equalIds(p.availableProfileIds, q.availableProfileIds) ||
        !equalItems(p.publications, q.publications, (u, v) => u.postId === v.postId && u.publishedAtMinutes === v.publishedAtMinutes)) {
      return { kind: "story-event", isChoice: false };
    }
    // Time, variables, satisfied waits, conditional skips and episode/branch transfers are not separate steps.
  }

  function choiceIndex(): number {
    for (let i = steps.length - 1; i >= 0; i--) if (steps[i].isChoice) return i;
    return -1;
  }

  function restore(point: RollbackCheckpoint): RollbackCheckpoint {
    current = ticket(point.state);
    return point;
  }

  return {
    /** Capture before executing an engine operation; only the newest token is accepted. */
    capture(): RollbackTicket { return current; },
    record(before: RollbackTicket, result: TransitionResult): "recorded" | "advanced" | "ignored" {
      if (before !== current || result.status !== "applied" || result.state === before.state ||
          result.state.gameId !== game.manifest.id) return "ignored";
      const step = classify(before.state, result.state);
      if (step) {
        // Core updates are immutable: retain the exact before-state, sharing unchanged arrays/records.
        steps.push(Object.freeze({ state: before.state, ...step }));
        if (steps.length > limit) {
          const oldest = steps.shift()!;
          if (oldest.isChoice) olderChoice = oldest;
        }
      }
      current = ticket(result.state);
      return step ? "recorded" : "advanced";
    },
    get size(): number { return steps.length; },
    previousStep(): RollbackCheckpoint | undefined { return steps[steps.length - 1]; },
    previousChoice(): RollbackCheckpoint | undefined {
      const i = choiceIndex();
      return i < 0 ? olderChoice : steps[i];
    },
    rewindStep(): RollbackCheckpoint | undefined {
      const point = steps.pop();
      return point && restore(point);
    },
    rewindChoice(): RollbackCheckpoint | undefined {
      const i = choiceIndex();
      if (i >= 0) {
        const point = steps[i];
        steps.splice(i); // The chosen point and the abandoned future are no longer undoable.
        return restore(point);
      }
      if (!olderChoice) return;
      const point = olderChoice;
      steps.length = 0;
      olderChoice = undefined;
      return restore(point);
    },
    /** New game/load of a slot or another current state. Never preserve history across sessions. */
    reset(state: StoryStateV1): void {
      if (!isValidStoryState(game, state)) throw new Error("Некорректное состояние истории отката.");
      steps.length = 0;
      olderChoice = undefined;
      current = ticket(state);
    },
  };
}
