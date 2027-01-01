import {
  appendCommentPosition, createBoundaryIndex, selectedBy, storyBoundary, tracksLocalChoices,
  type BoundaryIndex, type StoryBoundary,
} from "./local-impact.ts";
import { createMessageEventDraft, deletedPlaceholder, type EventRejection, type MessageEventsV1 } from "./story-message-events.ts";
import { isValidPoll, pollView, resolvePoll, type PollResultV1 } from "./story-polls.ts";
import { createContactDraft, type StoryContactsV1 } from "./story-contacts.ts";
import {
  isMessageEvent, isSocialCommand, isStoryTransfer,
  type AdvanceTimeCommandV1, type ChatV1, type ChoiceCommandV1, type ChoiceOptionV1,
  type EpisodeV1, type ForwardedBlockV1, type LocalStoryConditionV1, type MessageCommandV1, type PollCommandV1, type StoryCommandV1, type StoryTransferCommandV1,
  type VariableConditionV1, type VariableEffectV1, type VariableV1, type WaitForActionCommandV1,
} from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import {
  createSocialDraft, emptySocialFacts, findSubscribedPublication, getSocialActionStatus, isAvailableSocialProfile, readSocialFacts,
  type StorySocialStateV1,
} from "./story-social.ts";
import { resolveCommentStory } from "./social-comment-story.ts";
import { resolveStoryStart } from "./story-start.ts";
import { resolvePlayerNameOverride, validPlayerNameState } from "./player-name.ts";

export type StoryCursorV1 = { readonly episodeId: string; readonly commandId: string };

type MessageContent = Pick<MessageCommandV1, "message_id" | "chat_id" | "sender_id"> &
  (
    | { text: string; media_id?: never; pollOptionId?: never; forwarded?: ForwardedBlockV1 }
    | { text?: string; media_id: string; pollOptionId?: never; forwarded?: ForwardedBlockV1 }
    | { text?: string; media_id?: never; pollOptionId?: never; forwarded: ForwardedBlockV1 }
    | { pollOptionId: string; text?: never; media_id?: never; forwarded?: never }
  );
function matchesForwarded(expected: ForwardedBlockV1 | undefined, actual: unknown): boolean {
  if (!expected) return actual === undefined;
  if (!actual || typeof actual !== "object") return false;
  const block = actual as ForwardedBlockV1;
  return Object.keys(block).length === Object.keys(expected).length &&
    block.source === expected.source && Array.isArray(block.messages) &&
    block.messages.length === expected.messages.length &&
    expected.messages.every((entry, i) => {
      const row = block.messages[i];
      return !!row && typeof row === "object" && Object.keys(row).length === 3 &&
        row.id === entry.id && row.author === entry.author && row.text === entry.text;
    });
}
export type StoryMessageV1 = Readonly<MessageContent & { sentAtMinutes: number }>;
type AvailableChatV1 = Readonly<Omit<ChatV1, "member_ids"> & { member_ids: readonly string[] }>;

export type PendingChoiceV1 = {
  readonly cursor: StoryCursorV1;
  readonly chat_id: string;
  readonly options: readonly Readonly<ChoiceOptionV1>[];
};

type StoryPositionV1 =
  | { readonly status: "ready"; readonly cursor: StoryCursorV1 }
  | {
    readonly status: "episode-completed" | "story-completed";
    readonly cursor: { readonly episodeId: string; readonly commandId: null };
  };

export type VariableValueV1 = VariableV1["initial_value"];
type VariableValues = Record<string, VariableValueV1>;

export type StoryStateV1 = StoryPositionV1 & {
  readonly gameId: string;
  readonly startPointId?: string;
  readonly playerName?: string;
  readonly storyMinutes: number;
  readonly availableChatIds: readonly string[];
  readonly messageEvents: MessageEventsV1;
  readonly messages: readonly StoryMessageV1[];
  readonly variables: Readonly<VariableValues>;
  readonly visitedEpisodeIds: readonly string[];
  readonly contacts: StoryContactsV1;
  readonly social: StorySocialStateV1;
};

type PositionRejection = "INVALID_CONTACT_STATE" | "WRONG_GAME" | "INVALID_CURSOR" | "INVALID_SOCIAL_STATE";
type ReadyRejection = PositionRejection | "EPISODE_COMPLETED" | "STORY_COMPLETED" | "STALE_CURSOR";
type EffectRejection = "INVALID_VARIABLE_EFFECT" | "VARIABLE_OVERFLOW";
type CommandRejection = ReadyRejection | "TIME_OVERFLOW" | "CHAT_LOCKED" | EffectRejection;
type TransferRejection = "INVALID_LOCAL_STORY_CONDITION" | "INVALID_VARIABLE_CONDITION" | "INVALID_STORY_TRANSFER";
type StepRejection = EventRejection | CommandRejection | "POLL_REQUIRED" | "INVALID_CONTACT_COMMAND" | "CHOICE_REQUIRED" |
  "INVALID_SOCIAL_COMMAND" | "ACTION_WAIT_TARGET_UNAVAILABLE" | TransferRejection;
type PollRejection = CommandRejection | "NO_PENDING_POLL" | "INVALID_POLL" | "UNKNOWN_OPTION";
type ChoiceRejection = CommandRejection | "NO_PENDING_CHOICE" | "UNKNOWN_OPTION";
type AdvanceRejection = PositionRejection | "EPISODE_NOT_COMPLETED" | "STORY_COMPLETED" | "STALE_EPISODE";

type EpisodeEntry = { episode: EpisodeV1; index: number };
type StoryLocation = EpisodeEntry & {
  commandIndex: number;
  nextEpisode: EpisodeV1 | undefined;
  episodesById: ReadonlyMap<string, EpisodeEntry>;
};
type VerifiedPosition = StoryLocation & {
  variables: VariableValues;
  visitedEpisodeIds: readonly string[];
  endingCommandId?: string;
  messageEvents: ReturnType<typeof createMessageEventDraft>;
  contacts: ReturnType<typeof createContactDraft>;
  boundaries?: BoundaryIndex;
  social: ReturnType<typeof createSocialDraft>;
  socialFacts: NonNullable<ReturnType<typeof readSocialFacts>>;
  controlChatId?: string;
};

type StoryResultV1<Reason> =
  | { readonly status: "applied"; readonly state: StoryStateV1 }
  | { readonly status: "rejected"; readonly reason: Reason; readonly state: StoryStateV1 };

export type StoryStepResultV1 = StoryResultV1<StepRejection> | { readonly status: "waiting"; readonly state: StoryStateV1 };
export type StoryChoiceResultV1 = StoryResultV1<ChoiceRejection>;
export type EpisodeAdvanceResultV1 = StoryResultV1<AdvanceRejection>;

const MINUTES_PER_DAY = 24 * 60;

export function getStoryTime(state: StoryStateV1): { day: number; hhmm: string } {
  return formatStoryMinutes(state.storyMinutes);
}

export function formatStoryMinutes(storyMinutes: number): { day: number; hhmm: string } {
  const minuteOfDay = storyMinutes % MINUTES_PER_DAY;
  const hours = String(Math.floor(minuteOfDay / 60)).padStart(2, "0");
  const minutes = String(minuteOfDay % 60).padStart(2, "0");
  return { day: Math.floor(storyMinutes / MINUTES_PER_DAY) + 1, hhmm: `${hours}:${minutes}` };
}

function getAdvanceMinutes(command: AdvanceTimeCommandV1 | ChoiceCommandV1 | PollCommandV1 | MessageCommandV1): number {
  return command.type === "advance_time" ? command.minutes : command.advance_minutes ?? 0;
}

export function getStoryVariable(state: Pick<StoryStateV1, "variables">, id: string): VariableValueV1 | undefined {
  return Object.prototype.hasOwnProperty.call(state.variables, id) ? state.variables[id] : undefined;
}

function evaluateCondition(
  state: Pick<StoryStateV1, "variables">, condition: VariableConditionV1,
): boolean | undefined {
  if (!condition) return undefined;
  const { variable_id, op, value } = condition;
  const current = getStoryVariable(state, variable_id);
  if (current === undefined || typeof current !== typeof value ||
      (typeof value === "number" && (!Number.isSafeInteger(value) || !Number.isSafeInteger(current)))) {
    return undefined;
  }
  if (op === "eq") return current === value;
  if (op === "ne") return current !== value;
  if (typeof current !== "number" || typeof value !== "number") return undefined;
  switch (op) {
    case "lt": return current < value;
    case "lte": return current <= value;
    case "gt": return current > value;
    case "gte": return current >= value;
  }
}

export function getMessageConditionResult(
  command: Readonly<MessageCommandV1>, state: Pick<StoryStateV1, "variables">,
): boolean | undefined {
  return command.condition === undefined ? true : evaluateCondition(state, command.condition);
}

function resolveTransfer(
  game: ValidatedGamePackageV1,
  position: Pick<VerifiedPosition, "episode" | "index" | "commandIndex" | "episodesById" | "variables" | "boundaries" | "socialFacts">,
  command: Readonly<StoryTransferCommandV1>,
): EpisodeEntry | "end" | TransferRejection {
  if (position.commandIndex !== position.episode.commands.length - 1) return "INVALID_STORY_TRANSFER";
  if (command.type === "end_story") return "end";

  let targetId: string;
  if (command.type === "branch") {
    const { condition } = command;
    if (!condition || typeof condition !== "object") return "INVALID_VARIABLE_CONDITION";
    let matches: boolean | undefined;
    if ("type" in condition) {
      const { boundaries, socialFacts } = position;
      // A legacy bound must be reached by the first executed local branch.
      // During replay the index only contains the prefix through this command.
      if (!boundaries || socialFacts.commentPositions?.some(row =>
        row.positions.some(stamp => stamp.upperBound && boundaries.rank(stamp) === undefined))) {
        return "INVALID_LOCAL_STORY_CONDITION";
      }
      matches = selectedBy(game.social, socialFacts, boundaries, condition,
        { episodeId: position.episode.id, commandId: command.id, status: "ready" });
      if (matches === undefined) return "INVALID_LOCAL_STORY_CONDITION";
    } else {
      matches = evaluateCondition(position, condition);
      if (matches === undefined) return "INVALID_VARIABLE_CONDITION";
    }
    targetId = matches ? command.then_episode_id : command.else_episode_id;
  } else {
    targetId = command.target_episode_id;
  }
  const target = position.episodesById.get(targetId);
  return target && target.index > position.index ? target : "INVALID_STORY_TRANSFER";
}

// Only mutates a private draft. Callers discard it on any rejection.
function applyEffects(draft: VariableValues, effects: readonly Readonly<VariableEffectV1>[]): EffectRejection | undefined {
  if (!Array.isArray(effects)) return "INVALID_VARIABLE_EFFECT";
  for (const effect of effects as readonly Readonly<VariableEffectV1>[]) {
    if (!effect || !Object.prototype.hasOwnProperty.call(draft, effect.variable_id)) return "INVALID_VARIABLE_EFFECT";
    const previous = draft[effect.variable_id];
    const { op, value, variable_id } = effect;
    if (op === "set" && typeof value === typeof previous &&
        (typeof value !== "number" || Number.isSafeInteger(value))) {
      draft[variable_id] = value;
    } else if (op === "add" && typeof previous === "number" && Number.isSafeInteger(value)) {
      const sum = previous + value;
      if (!Number.isSafeInteger(sum)) return "VARIABLE_OVERFLOW";
      draft[variable_id] = sum;
    } else {
      return "INVALID_VARIABLE_EFFECT";
    }
  }
}

function matchesVariables(actual: unknown, expected: VariableValues): boolean {
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return false;
  const values = actual as Readonly<VariableValues>;
  const entries = Object.entries(expected);
  return Object.keys(values).length === entries.length &&
    entries.every(([id, value]) => Object.prototype.hasOwnProperty.call(values, id) && values[id] === value);
}

export function getStartEpisode(game: ValidatedGamePackageV1, startPointId?: string): EpisodeV1 {
  const baseline = resolveStoryStart(game, startPointId);
  if (!baseline) throw new Error(`Неизвестная точка старта «${startPointId}».`);
  const startId = baseline.episodeId;
  for (const chapter of game.chapters) {
    const episode = chapter.episodes.find(({ id }) => id === startId);
    if (episode) return episode;
  }
  throw new Error(`В проверенном пакете отсутствует стартовый эпизод «${startId}».`);
}

function positionAt(episode: EpisodeV1, index: number): StoryPositionV1 {
  const command = episode.commands[index];
  if (command) return { status: "ready", cursor: { episodeId: episode.id, commandId: command.id } };
  return { status: "episode-completed", cursor: { episodeId: episode.id, commandId: null } };
}

function locatePosition(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  allowLegacy = false,
  pollResults?: PollResultV1[],
): VerifiedPosition | PositionRejection {
  if (state.gameId !== game.manifest.id) return "WRONG_GAME";
  if (!validPlayerNameState(game, state)) return "INVALID_CURSOR";
  if (Object.prototype.hasOwnProperty.call(state, "startPointId") && typeof state.startPointId !== "string") return "INVALID_CURSOR";
  const baseline = resolveStoryStart(game, state.startPointId);
  if (!baseline) return "INVALID_CURSOR";
  // Named starts are new snapshots, never legacy partial snapshots.
  if (baseline.startPointId !== undefined) allowLegacy = false;

  const episodes = game.chapters.flatMap(({ episodes }) => episodes);
  const episodesById = new Map(episodes.map((episode, index) => [episode.id, { episode, index }]));
  const start = episodesById.get(baseline.episodeId);
  const current = episodesById.get(state.cursor?.episodeId);
  if (!start || !current || current.index < start.index) return "INVALID_CURSOR";

  const { episode, index: currentIndex } = current;
  const nextEpisode = episodes[currentIndex + 1];
  const commandIndex = state.status === "ready"
    ? episode.commands.findIndex(({ id }) => id === state.cursor.commandId)
    : episode.commands.length;
  if (commandIndex < 0 || state.cursor.commandId !== (episode.commands[commandIndex]?.id ?? null)) {
    return "INVALID_CURSOR";
  }

  const legacyRoute = allowLegacy && !Object.prototype.hasOwnProperty.call(state, "visitedEpisodeIds");
  const visitedEpisodeIds = legacyRoute
    ? episodes.slice(start.index, currentIndex + 1).map(({ id }) => id)
    : state.visitedEpisodeIds;
  if (!Array.isArray(visitedEpisodeIds) || visitedEpisodeIds.length === 0 ||
      visitedEpisodeIds.length > currentIndex - start.index + 1 || visitedEpisodeIds[visitedEpisodeIds.length - 1] !== episode.id) {
    return "INVALID_CURSOR";
  }

  if (!Array.isArray(state.messages) || !Array.isArray(state.availableChatIds)) return "INVALID_CURSOR";
  const availableChatIds = new Set(baseline.availableChatIds);
  const variables = { ...baseline.variables };
  const legacy = allowLegacy && !Object.prototype.hasOwnProperty.call(state, "variables");
  let storyMinutes = baseline.storyMinutes;
  const messageEvents = createMessageEventDraft(game);
  const legacyEvents = allowLegacy && !Object.prototype.hasOwnProperty.call(state, "messageEvents");
  const contacts = createContactDraft(game.contacts, baseline.unlockContactIds);
  const legacyContacts = allowLegacy && !Object.prototype.hasOwnProperty.call(state, "contacts");
  const boundaries = tracksLocalChoices(game) ? createBoundaryIndex() : undefined;
  const social = createSocialDraft(game.social, storyMinutes, boundaries);
  const hasSocial = Object.prototype.hasOwnProperty.call(state, "social");
  const legacySocial = allowLegacy && !hasSocial;
  const socialFacts = legacySocial ? emptySocialFacts
    : hasSocial ? readSocialFacts(state.social, allowLegacy, boundaries && storyBoundary(state)) : undefined;
  if (!socialFacts) return "INVALID_SOCIAL_STATE";
  let messageOffset = 0;
  let controlChatId: string | undefined;
  let expectedIndex: number | undefined = start.index;
  let endingCommandId: string | undefined;
  for (let visit = 0; visit < visitedEpisodeIds.length; visit++) {
    if (expectedIndex === undefined) return "INVALID_CURSOR";
    const index: number = expectedIndex;
    const visited = episodes[index];
    if (!visited || visited.id !== visitedEpisodeIds[visit]) return "INVALID_CURSOR";
    const { commands } = visited;
    const lastVisit = visit === visitedEpisodeIds.length - 1;
    const executedCount = lastVisit ? commandIndex : commands.length;
    expectedIndex = index + 1;

    for (let offset = 0; offset < executedCount; offset++) {
      const command = commands[offset];
      boundaries?.visit({ episodeId: visited.id, commandId: command.id, status: "ready" });
      if (isMessageEvent(command)) {
        if (legacyEvents || !availableChatIds.has(command.chat_id) || messageEvents.apply(command)) return "INVALID_CURSOR";
        storyMinutes += command.advance_minutes ?? 0;
        if (!Number.isSafeInteger(storyMinutes)) return "INVALID_CURSOR";
        controlChatId = command.chat_id;
        continue;
      }
      if (command.type === "wait_for_action") {
        if (!availableChatIds.has(command.chat_id) || !social.actionSatisfied(command.action, socialFacts)) {
          return "INVALID_CURSOR";
        }
        controlChatId = command.chat_id;
        continue;
      }
      if (isStoryTransfer(command)) {
        if (legacyRoute) return "INVALID_CURSOR";
        const transfer = resolveTransfer(game, {
          episode: visited, index, commandIndex: offset, episodesById, variables, boundaries, socialFacts,
        }, command);
        if (transfer === "end") {
          endingCommandId = command.id;
          expectedIndex = undefined;
        } else if (typeof transfer === "string" || lastVisit) {
          return "INVALID_CURSOR";
        } else {
          expectedIndex = transfer.index;
        }
        continue;
      }
      if (command.type === "update_variables") {
        if (legacy || applyEffects(variables, command.effects)) return "INVALID_CURSOR";
        continue;
      }
      if (command.type === "unlock_chat") {
        availableChatIds.add(command.chat_id);
        continue;
      }

      if (command.type === "unlock_contact" || command.type === "reveal_contact_link") {
        if (legacyContacts || !contacts.apply(command)) return "INVALID_CONTACT_STATE";
        continue;
      }
      if (isSocialCommand(command)) {
        if (legacySocial || social.apply(command, storyMinutes) === "invalid") return "INVALID_SOCIAL_STATE";
        continue;
      }

      if (command.type === "message") {
        const matches = getMessageConditionResult(command, { variables });
        if (matches === false) continue;
        if (matches === undefined) return "INVALID_CURSOR";
      }
      storyMinutes += getAdvanceMinutes(command);
      if (!Number.isSafeInteger(storyMinutes)) return "INVALID_CURSOR";
      if (command.type === "advance_time") continue;
      if (!availableChatIds.has(command.chat_id)) return "INVALID_CURSOR";
      controlChatId = command.chat_id;

      const message = state.messages[messageOffset++];
      const senderId = command.type === "choice" ? game.manifest.player_character_id : command.sender_id;
      if (!message || message.sentAtMinutes !== storyMinutes ||
          message.chat_id !== command.chat_id || message.sender_id !== senderId) return "INVALID_CURSOR";
      if (command.type === "poll") {
        if (message.message_id !== command.message_id || typeof message.pollOptionId !== "string" ||
            Object.keys(message).length !== 5) return "INVALID_CURSOR";
        const vote = resolvePoll(game, command, message.pollOptionId);
        if (typeof vote === "string" || (legacy && vote.effects.length > 0) ||
            applyEffects(variables, vote.effects)) return "INVALID_CURSOR";
        pollResults?.push(Object.freeze({
          ...pollView(command), ...vote.result, pollOptionId: message.pollOptionId,
          sentAtMinutes: storyMinutes, messageIndex: messageOffset - 1,
        }));
        continue;
      }
      const mediaId = command.type === "message" ? command.media_id : undefined;
      if (message.media_id !== mediaId) return "INVALID_CURSOR";
      const source = command.type === "message" ? command
        : command.options.find(({ message_id }) => message_id === message.message_id);
      if (!source || source.message_id !== message.message_id || source.text !== message.text || !matchesForwarded(source.forwarded, message.forwarded)) return "INVALID_CURSOR";
      if ("effects" in source && source.effects !== undefined &&
          ((legacy && source.effects.length > 0) || applyEffects(variables, source.effects))) {
        return "INVALID_CURSOR";
      }
      // The four fixed fields are the message ID, chat, sender and timestamp.
      const expectedFields = 4 + Number(message.text !== undefined) + Number(mediaId !== undefined) + Number(message.forwarded !== undefined);
      if (Object.keys(message).length !== expectedFields) return "INVALID_CURSOR";
      messageEvents.deliver(message);
    }
    // A transfer skips the ordinary end-of-episode pause, including for end_story.
    if (executedCount === commands.length && !isStoryTransfer(commands[commands.length - 1])) {
      boundaries?.visit({ episodeId: visited.id, commandId: null, status: "episode-completed" });
    }
  }
  if (state.status !== "episode-completed") boundaries?.visit(storyBoundary(state));
  const positionStatus = positionAt(episode, commandIndex).status;
  const completedLinearly = positionStatus === "episode-completed" && !nextEpisode && state.status === "story-completed";
  const expectedStatus = endingCommandId !== undefined || completedLinearly ? "story-completed" : positionStatus;
  if (state.status !== expectedStatus) return "INVALID_CURSOR";

  if (state.messages.length !== messageOffset || state.storyMinutes !== storyMinutes) return "INVALID_CURSOR";

  if (state.availableChatIds.length !== availableChatIds.size ||
      [...availableChatIds].some((id, index) => state.availableChatIds[index] !== id)) return "INVALID_CURSOR";

  if (!legacy && (!Object.prototype.hasOwnProperty.call(state, "variables") || !matchesVariables(state.variables, variables))) {
    return "INVALID_CURSOR";
  }
  if (!legacyEvents && !messageEvents.matches(state.messageEvents)) return "INVALID_CURSOR";
  if (!legacyContacts && !contacts.matches(state.contacts)) return "INVALID_CONTACT_STATE";
  if (!legacySocial && !social.matches(state.social, socialFacts)) return "INVALID_SOCIAL_STATE";
  return {
    ...current, commandIndex, nextEpisode, episodesById, variables, visitedEpisodeIds, endingCommandId,
    messageEvents, contacts, social, socialFacts, controlChatId, boundaries,
  };
}

/** Inclusive on the actual route. No branch execution or mutation. */
export function hasLocalFactAt(
  game: ValidatedGamePackageV1, state: StoryStateV1, condition: LocalStoryConditionV1, boundary: StoryBoundary,
): boolean {
  const position = locatePosition(game, state);
  return typeof position !== "string" && !!position.boundaries &&
    selectedBy(game.social, position.socialFacts, position.boundaries, condition, boundary) === true;
}

export function isValidStoryState(game: ValidatedGamePackageV1, state: unknown): state is StoryStateV1 {
  return typeof state === "object" && state !== null &&
    typeof locatePosition(game, state as StoryStateV1) !== "string";
}

/** Validates a save and fills in fields missing from compatible older snapshots. */
export function restoreStoryState(game: ValidatedGamePackageV1, snapshot: unknown): StoryStateV1 | undefined {
  if (typeof snapshot !== "object" || snapshot === null) return undefined;
  const state = snapshot as StoryStateV1;
  const position = locatePosition(game, state, true);
  if (typeof position !== "string") {
    return {
      ...state,
      variables: Object.freeze(position.variables),
      visitedEpisodeIds: Object.freeze([...position.visitedEpisodeIds]),
      messageEvents: position.messageEvents.snapshot(),
      contacts: position.contacts.snapshot(),
      social: position.social.snapshot(position.socialFacts),
    };
  }
}

function locateReadyPosition(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
): VerifiedPosition | ReadyRejection {
  const position = locatePosition(game, state);
  if (typeof position === "string") return position;
  if (state.status === "story-completed") return "STORY_COMPLETED";
  if (state.status === "episode-completed") return "EPISODE_COMPLETED";
  if (expectedCursor?.episodeId !== state.cursor.episodeId || expectedCursor.commandId !== state.cursor.commandId) {
    return "STALE_CURSOR";
  }
  return position;
}

function applyCommand(
  state: StoryStateV1,
  position: StoryLocation,
  advanceMinutes: number,
  message?: MessageContent,
  effects: readonly Readonly<VariableEffectV1>[] = [],
): StoryResultV1<"TIME_OVERFLOW" | EffectRejection> {
  const storyMinutes = state.storyMinutes + advanceMinutes;
  if (!Number.isSafeInteger(storyMinutes)) return { status: "rejected", reason: "TIME_OVERFLOW", state };

  let variables = state.variables;
  if (!Array.isArray(effects) || effects.length > 0) {
    const draft = { ...variables };
    const reason = applyEffects(draft, effects);
    if (reason) return { status: "rejected", reason, state };
    variables = Object.freeze(draft);
  }

  return {
    status: "applied",
    state: {
      ...state,
      storyMinutes,
      variables,
      messages: message ? [...state.messages, { ...message, sentAtMinutes: storyMinutes }] : state.messages,
      ...positionAt(position.episode, position.commandIndex + 1),
    },
  };
}

function enterEpisode(state: StoryStateV1, episode: EpisodeV1): StoryStateV1 {
  return {
    ...state,
    ...positionAt(episode, 0),
    visitedEpisodeIds: Object.freeze([...state.visitedEpisodeIds, episode.id]),
  };
}

export function createInitialStoryState(game: ValidatedGamePackageV1, startPointId?: string, playerName?: string): StoryStateV1 {
  const baseline = resolveStoryStart(game, startPointId);
  if (!baseline) throw new Error(`Неизвестная точка старта «${startPointId}».`);
  const episode = getStartEpisode(game, startPointId);
  const playerNameOverride = resolvePlayerNameOverride(game, playerName);
  const storyMinutes = baseline.storyMinutes;
  return {
    gameId: game.manifest.id,
    ...(baseline.startPointId !== undefined ? { startPointId: baseline.startPointId } : {}),
    ...(playerNameOverride !== undefined ? { playerName: playerNameOverride } : {}),
    storyMinutes,
    contacts: createContactDraft(game.contacts, baseline.unlockContactIds).snapshot(),
    social: createSocialDraft(game.social, storyMinutes, tracksLocalChoices(game) ? createBoundaryIndex() : undefined).snapshot(),
    availableChatIds: [...baseline.availableChatIds],
    messages: [],
    messageEvents: createMessageEventDraft(game).snapshot(),
    variables: baseline.variables,
    visitedEpisodeIds: Object.freeze([episode.id]),
    ...positionAt(episode, 0),
  };
}

export function getStoryEnding(
  game: ValidatedGamePackageV1, state: StoryStateV1,
): StoryCursorV1 | undefined {
  if (state.status !== "story-completed") return undefined;
  const position = locatePosition(game, state);
  if (typeof position !== "string" && position.endingCommandId !== undefined) {
    return { episodeId: position.episode.id, commandId: position.endingCommandId };
  }
}

export function getAvailableChats(game: ValidatedGamePackageV1, state: StoryStateV1): readonly AvailableChatV1[] {
  if (typeof locatePosition(game, state) === "string") return [];

  const chatsById = new Map(game.chats.map((chat) => [chat.id, chat]));
  return state.availableChatIds.map((id) => chatsById.get(id)!);
}

export function getNextStoryCommand(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
): Readonly<Exclude<StoryCommandV1, PollCommandV1>> | ReturnType<typeof pollView> | undefined {
  if (state.status !== "ready") return undefined;
  const position = locatePosition(game, state);
  if (typeof position === "string") return undefined;
  const command = position.episode.commands[position.commandIndex];
  if (command.type !== "poll") return command;
  return isValidPoll(game, command) ? pollView(command) : undefined;
}

export function getPendingPoll(game: ValidatedGamePackageV1, state: StoryStateV1) {
  const command = getNextStoryCommand(game, state);
  if (command?.type === "poll" && state.availableChatIds.includes(command.chat_id)) {
    return Object.freeze({ ...command, cursor: Object.freeze({ ...state.cursor }) });
  }
}

export function getMessageView(game: ValidatedGamePackageV1, state: StoryStateV1, messageId: string) {
  if (!isValidStoryState(game, state)) return;
  const message = state.messages.find(item => item.message_id === messageId);
  if (!message) return;
  return projectMessage(game, state, message);
}

type ChatMessageView = StoryMessageV1 & Readonly<{
  deleted?: boolean;
  canReveal?: boolean;
  reactions?: readonly Readonly<{ actorId: string; displayName: string; emoji: string }>[];
}>;

// Share the single-message projection, but verify the route only once for a whole chat.
export function getChatMessageViews(game: ValidatedGamePackageV1, state: StoryStateV1, chatId: string): readonly ChatMessageView[] {
  if (!isValidStoryState(game, state) || !state.availableChatIds.includes(chatId)) return [];
  return Object.freeze(state.messages.filter(message => message.chat_id === chatId).map(message => {
    const view = projectMessage(game, state, message);
    return view.deleted || view.reactions.length ? view : Object.freeze({ ...message });
  }));
}

function projectMessage(game: ValidatedGamePackageV1, state: StoryStateV1, message: StoryMessageV1) {
  const messageId = message.message_id;
  const deletion = state.messageEvents.deletions.find(item => item.messageId === messageId);
  if (deletion) {
    return Object.freeze({ ...deletedPlaceholder(message), deleted: true, canReveal: deletion.revealToPlayer });
  }
  const reactions = state.messageEvents.reactions.filter(item => item.messageId === messageId)
    .map(({ actorId, emoji }) => Object.freeze({
      actorId, displayName: game.characters.find(character => character.id === actorId)!.display_name, emoji,
    }));
  return Object.freeze({ ...message, deleted: false, canReveal: false, reactions: Object.freeze(reactions) });
}

export function getDeletedMessageOriginal(
  game: ValidatedGamePackageV1, state: StoryStateV1, messageId: string,
): StoryMessageV1 | undefined {
  if (!isValidStoryState(game, state) ||
      !state.messageEvents.deletions.some(item => item.messageId === messageId && item.revealToPlayer)) return;
  const original = state.messages.find(item => item.message_id === messageId);
  if (original) return Object.freeze({ ...original });
}

export function getPollResults(game: ValidatedGamePackageV1, state: StoryStateV1): readonly PollResultV1[] {
  const results: PollResultV1[] = [];
  const position = locatePosition(game, state, false, results);
  return typeof position === "string" ? [] : Object.freeze(results);
}

export function getStoryControlChatId(game: ValidatedGamePackageV1, state: StoryStateV1): string | undefined {
  const position = locatePosition(game, state);
  if (typeof position !== "string") return position.controlChatId;
}

export function inspectActionWait(
  game: ValidatedGamePackageV1, state: StoryStateV1, command: Readonly<WaitForActionCommandV1>,
) {
  if (!state.availableChatIds.includes(command.chat_id)) return { status: "blocked", reason: "CHAT_LOCKED" } as const;
  return getSocialActionStatus(game.social, state.social, command.action) ??
    { status: "blocked", reason: "ACTION_WAIT_TARGET_UNAVAILABLE" } as const;
}

export function getPendingChoice(game: ValidatedGamePackageV1, state: StoryStateV1): PendingChoiceV1 | undefined {
  if (state.status !== "ready") return undefined;
  const command = getNextStoryCommand(game, state);
  if (command?.type === "choice" && state.availableChatIds.includes(command.chat_id)) {
    return { cursor: state.cursor, chat_id: command.chat_id, options: command.options };
  }
}

export function subscribeToSocialProfile(
  game: ValidatedGamePackageV1, state: StoryStateV1, appId: string, profileId: string,
): StoryResultV1<PositionRejection | "SOCIAL_PROFILE_UNAVAILABLE" | "ALREADY_SUBSCRIBED"> {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  if (!isAvailableSocialProfile(game.social, state.social, appId, profileId)) {
    return { status: "rejected", reason: "SOCIAL_PROFILE_UNAVAILABLE", state };
  }
  if (state.social.subscribedProfileIds.includes(profileId)) {
    return { status: "rejected", reason: "ALREADY_SUBSCRIBED", state };
  }

  return {
    status: "applied",
    state: {
      ...state,
      social: Object.freeze({
        ...state.social,
        subscribedProfileIds: Object.freeze([...state.social.subscribedProfileIds, profileId]),
      }),
    },
  };
}

export function confirmSocialPostView(
  game: ValidatedGamePackageV1, state: StoryStateV1, appId: string, postId: string,
): StoryResultV1<PositionRejection | "SOCIAL_POST_UNAVAILABLE" | "ALREADY_VIEWED"> {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  if (!findSubscribedPublication(game.social, state.social, appId, postId)) {
    return { status: "rejected", reason: "SOCIAL_POST_UNAVAILABLE", state };
  }
  if (state.social.viewedPostIds.includes(postId)) return { status: "rejected", reason: "ALREADY_VIEWED", state };
  return {
    status: "applied",
    state: {
      ...state,
      social: Object.freeze({ ...state.social, viewedPostIds: Object.freeze([...state.social.viewedPostIds, postId]) }),
    },
  };
}

export function setSocialPostLiked(
  game: ValidatedGamePackageV1, state: StoryStateV1, appId: string, postId: string, liked: boolean,
): StoryResultV1<PositionRejection | "SOCIAL_POST_UNAVAILABLE" | "INVALID_LIKE" | "LIKE_UNCHANGED"> {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  if (typeof liked !== "boolean") return { status: "rejected", reason: "INVALID_LIKE", state };
  if (!findSubscribedPublication(game.social, state.social, appId, postId)) {
    return { status: "rejected", reason: "SOCIAL_POST_UNAVAILABLE", state };
  }
  const ids = state.social.likedPostIds;
  if (ids.includes(postId) === liked) return { status: "rejected", reason: "LIKE_UNCHANGED", state };
  const likedPostIds = Object.freeze(liked ? [...ids, postId] : ids.filter((id) => id !== postId));
  return { status: "applied", state: { ...state, social: Object.freeze({ ...state.social, likedPostIds }) } };
}

export function voteSocialPoll(
  game: ValidatedGamePackageV1, state: StoryStateV1, appId: string, postId: string, optionId: string,
): StoryResultV1<PositionRejection | "SOCIAL_POST_UNAVAILABLE" | "UNKNOWN_POLL_OPTION" | "ALREADY_VOTED"> {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  const entry = findSubscribedPublication(game.social, state.social, appId, postId);
  if (!entry) return { status: "rejected", reason: "SOCIAL_POST_UNAVAILABLE", state };
  if (!entry.post.poll?.options.some(option => option.id === optionId)) {
    return { status: "rejected", reason: "UNKNOWN_POLL_OPTION", state };
  }
  const votes = state.social.pollVotes ?? [];
  if (votes.some(vote => vote.postId === postId)) return { status: "rejected", reason: "ALREADY_VOTED", state };
  return { status: "applied", state: { ...state, social: Object.freeze({
    ...state.social, pollVotes: Object.freeze([...votes, Object.freeze({ postId, optionId, boundary: storyBoundary(state) })]),
  }) } };
}

export type SocialCommentRejection = PositionRejection | "SOCIAL_POST_UNAVAILABLE" | "UNKNOWN_COMMENT_OPTION" |
  "ALREADY_COMMENTED" | "COMMENT_STORY_TARGET_UNAVAILABLE" | "COMMENT_STORY_NOT_STARTED" |
  "COMMENT_STORY_COMPLETED" | "STALE_COMMENT_STORY_NODE";

export function submitSocialComment(
  game: ValidatedGamePackageV1, state: StoryStateV1, appId: string, postId: string, optionId: string,
): StoryResultV1<SocialCommentRejection> {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  const entry = findSubscribedPublication(game.social, state.social, appId, postId);
  if (!entry) return { status: "rejected", reason: "SOCIAL_POST_UNAVAILABLE", state };
  const option = entry.post.comment_options?.find(({ id }) => id === optionId);
  if (!option) {
    return { status: "rejected", reason: "UNKNOWN_COMMENT_OPTION", state };
  }
  const comments = state.social.submittedComments;
  if (comments.some((comment) => comment.postId === postId)) {
    return { status: "rejected", reason: "ALREADY_COMMENTED", state };
  }
  let commentStories = state.social.commentStories;
  if (option.next_node_id !== undefined) {
    if (!resolveCommentStory(entry.post, option, [],
      (id) => isAvailableSocialProfile(game.social, state.social, appId, id))) {
      return { status: "rejected", reason: "COMMENT_STORY_TARGET_UNAVAILABLE", state };
    }
    commentStories = Object.freeze([...commentStories, Object.freeze({ postId, choices: Object.freeze([]) })]);
  }
  const submittedComments = Object.freeze([...comments, Object.freeze({ postId, commentOptionId: optionId })]);
  const social = Object.freeze({ ...state.social, ...appendCommentPosition(state, postId), submittedComments, commentStories });
  return { status: "applied", state: { ...state, social } };
}

export function continueSocialCommentStory(
  game: ValidatedGamePackageV1, state: StoryStateV1, appId: string, postId: string, nodeId: string, optionId: string,
): StoryResultV1<SocialCommentRejection> {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  const entry = findSubscribedPublication(game.social, state.social, appId, postId);
  if (!entry) return { status: "rejected", reason: "SOCIAL_POST_UNAVAILABLE", state };
  const progress = state.social.commentStories.find((story) => story.postId === postId);
  const submitted = state.social.submittedComments.find((comment) => comment.postId === postId);
  const initial = entry.post.comment_options?.find(({ id }) => id === submitted?.commentOptionId);
  if (!progress || !initial) return { status: "rejected", reason: "COMMENT_STORY_NOT_STARTED", state };

  const isAuthorAvailable = (id: string) => isAvailableSocialProfile(game.social, state.social, appId, id);
  const route = resolveCommentStory(entry.post, initial, progress.choices, isAuthorAvailable);
  if (!route) return { status: "rejected", reason: "INVALID_SOCIAL_STATE", state };
  if (!route.pendingNode) return { status: "rejected", reason: "COMMENT_STORY_COMPLETED", state };
  if (route.pendingNode.id !== nodeId) return { status: "rejected", reason: "STALE_COMMENT_STORY_NODE", state };
  if (!route.pendingNode.options?.some(({ id }) => id === optionId)) {
    return { status: "rejected", reason: "UNKNOWN_COMMENT_OPTION", state };
  }
  const choices = Object.freeze([...progress.choices, Object.freeze({ nodeId, optionId })]);
  if (!resolveCommentStory(entry.post, initial, choices, isAuthorAvailable)) {
    return { status: "rejected", reason: "COMMENT_STORY_TARGET_UNAVAILABLE", state };
  }
  const commentStories = Object.freeze(state.social.commentStories.map((story) =>
    story === progress ? Object.freeze({ postId, choices }) : story));
  const social = Object.freeze({ ...state.social, ...appendCommentPosition(state, postId), commentStories });
  return { status: "applied", state: { ...state, social } };
}

export function stepStory(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
): StoryStepResultV1 {
  const position = locateReadyPosition(game, state, expectedCursor);
  if (typeof position === "string") return { status: "rejected", reason: position, state };

  const { episode, commandIndex } = position;
  const command = episode.commands[commandIndex];
  switch (command.type) {
    case "delete_message":
    case "set_message_reaction": {
      if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
      const reason = position.messageEvents.apply(command);
      if (reason) return { status: "rejected", reason, state };
      const result = applyCommand(state, position, command.advance_minutes ?? 0);
      if (result.status === "rejected") return result;
      return { status: "applied", state: { ...result.state, messageEvents: position.messageEvents.snapshot() } };
    }
    case "poll":
      if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
      return { status: "rejected", reason: "POLL_REQUIRED", state };
    case "unlock_contact":
    case "reveal_contact_link":
      if (!position.contacts.apply(command)) return { status: "rejected", reason: "INVALID_CONTACT_COMMAND", state };
      return {
        status: "applied",
        state: { ...state, contacts: position.contacts.snapshot(), ...positionAt(episode, commandIndex + 1) },
      };
    case "wait_for_action": {
      const wait = inspectActionWait(game, state, command);
      if (wait.status === "blocked") return { status: "rejected", reason: wait.reason, state };
      if (wait.status === "required") return { status: "waiting", state };
      return applyCommand(state, position, 0);
    }
    case "unlock_social_profile":
    case "publish_social_post": {
      const result = position.social.apply(command, state.storyMinutes);
      if (result === "invalid") return { status: "rejected", reason: "INVALID_SOCIAL_COMMAND", state };
      return {
        status: "applied",
        state: {
          ...state,
          social: result === "unchanged" ? state.social : position.social.snapshot(position.socialFacts),
          ...positionAt(episode, commandIndex + 1),
        },
      };
    }
    case "branch":
    case "goto_episode":
    case "end_story": {
      const transfer = resolveTransfer(game, position, command);
      if (transfer === "end") {
        return { status: "applied", state: { ...state, status: "story-completed", cursor: { episodeId: episode.id, commandId: null } } };
      }
      if (typeof transfer === "string") return { status: "rejected", reason: transfer, state };
      return { status: "applied", state: enterEpisode(state, transfer.episode) };
    }
    case "update_variables":
      return applyCommand(state, position, 0, undefined, command.effects);
    case "advance_time":
      return applyCommand(state, position, getAdvanceMinutes(command));
    case "unlock_chat": {
      const availableChatIds = state.availableChatIds.includes(command.chat_id)
        ? state.availableChatIds
        : [...state.availableChatIds, command.chat_id];
      return {
        status: "applied",
        state: { ...state, availableChatIds, ...positionAt(episode, commandIndex + 1) },
      };
    }
    case "choice":
      if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
      return { status: "rejected", reason: "CHOICE_REQUIRED", state };
    case "message": {
      const matches = getMessageConditionResult(command, position);
      if (matches === false) return applyCommand(state, position, 0);
      if (matches === undefined) return { status: "rejected", reason: "INVALID_VARIABLE_CONDITION", state };
      if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
      const { message_id, chat_id, sender_id, text, media_id, forwarded } = command;
      const origin = { message_id, chat_id, sender_id };
      const fields = { ...origin, ...(text === undefined ? {} : { text }), ...(forwarded === undefined ? {} : { forwarded }) };
      const content = media_id !== undefined ? { ...fields, media_id } :
        forwarded !== undefined ? { ...fields, forwarded } : { ...origin, text: text! };
      return applyCommand(state, position, getAdvanceMinutes(command), content);
    }
  }
}

export function selectPollOption(
  game: ValidatedGamePackageV1, state: StoryStateV1, expectedCursor: StoryCursorV1,
  chatId: string, messageId: string, optionId: string,
): StoryResultV1<PollRejection> {
  const position = locateReadyPosition(game, state, expectedCursor);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  const command = position.episode.commands[position.commandIndex];
  if (command.type !== "poll" || command.chat_id !== chatId || command.message_id !== messageId) {
    return { status: "rejected", reason: "NO_PENDING_POLL", state };
  }
  if (!state.availableChatIds.includes(chatId)) return { status: "rejected", reason: "CHAT_LOCKED", state };
  const vote = resolvePoll(game, command, optionId);
  if (typeof vote === "string") return { status: "rejected", reason: vote, state };
  return applyCommand(state, position, getAdvanceMinutes(command), {
    message_id: messageId, chat_id: chatId, sender_id: command.sender_id, pollOptionId: optionId,
  }, vote.effects);
}

export function selectChoice(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
  optionId: string,
): StoryChoiceResultV1 {
  const position = locateReadyPosition(game, state, expectedCursor);
  if (typeof position === "string") return { status: "rejected", reason: position, state };

  const command = position.episode.commands[position.commandIndex];
  if (command.type !== "choice") return { status: "rejected", reason: "NO_PENDING_CHOICE", state };
  if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
  const option = command.options.find(({ id }) => id === optionId);
  if (!option) return { status: "rejected", reason: "UNKNOWN_OPTION", state };

  return applyCommand(state, position, getAdvanceMinutes(command), {
    message_id: option.message_id,
    chat_id: command.chat_id,
    sender_id: game.manifest.player_character_id,
    text: option.text,
    ...(option.forwarded === undefined ? {} : { forwarded: option.forwarded }),
  }, option.effects);
}

export function advanceEpisode(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedEpisodeId: string,
): EpisodeAdvanceResultV1 {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  if (state.status === "story-completed") return { status: "rejected", reason: "STORY_COMPLETED", state };
  if (expectedEpisodeId !== state.cursor.episodeId) return { status: "rejected", reason: "STALE_EPISODE", state };
  if (state.status !== "episode-completed") return { status: "rejected", reason: "EPISODE_NOT_COMPLETED", state };

  const { nextEpisode } = position;
  return {
    status: "applied",
    state: nextEpisode ? enterEpisode(state, nextEpisode) : { ...state, status: "story-completed" },
  };
}
