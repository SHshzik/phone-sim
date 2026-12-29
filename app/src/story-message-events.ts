import type { MessageEventCommandV1 } from "./game-package.ts";
import { isReaction, type ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { validateEpisode } from "./game-v1-validators.js";
import type { StoryMessageV1 } from "./story-execution.ts";

type Deletion = Readonly<{ messageId: string; revealToPlayer: boolean }>;
type Reaction = Readonly<{ messageId: string; actorId: string; emoji: string }>;
export type MessageEventsV1 = Readonly<{
  deletions: readonly Deletion[];
  reactions: readonly Reaction[];
}>;

export type EventRejection = "INVALID_MESSAGE_EVENT" | "MESSAGE_NOT_DELIVERED" | "MESSAGE_DELETED";

// Only verified messages and selected replies enter this index, never polls or future records.
export function createMessageEventDraft(game: ValidatedGamePackageV1) {
  const delivered = new Map<string, StoryMessageV1>();
  const deletions = new Map<string, Deletion>();
  const reactions = new Map<string, Reaction>();

  return {
    deliver(message: StoryMessageV1) {
      delivered.set(message.message_id, message);
    },
    apply(command: MessageEventCommandV1): EventRejection | undefined {
      if (!validateEpisode({ id: command.id, commands: [command] })) return "INVALID_MESSAGE_EVENT";
      const { chat_id, sender_id: actorId, target_message_id: messageId } = command;
      const player = game.manifest.player_character_id;
      const members = game.chats.find(chat => chat.id === chat_id)?.member_ids;
      if (actorId === player || !Array.isArray(members) || !members.includes(player) || !members.includes(actorId) ||
          !game.characters.some(character => character.id === actorId)) return "INVALID_MESSAGE_EVENT";
      const target = delivered.get(messageId);
      if (!target || target.chat_id !== chat_id) return "MESSAGE_NOT_DELIVERED";
      if (deletions.has(messageId)) return "MESSAGE_DELETED";
      if (command.type === "delete_message") {
        // Selected replies always belong to the player.
        if (target.sender_id !== actorId) return "INVALID_MESSAGE_EVENT";
        deletions.set(messageId, Object.freeze({ messageId, revealToPlayer: command.reveal_to_player ?? false }));
      } else {
        if (!isReaction(command.emoji)) return "INVALID_MESSAGE_EVENT";
        // IDs cannot contain '/', and replacing an entry preserves first-reaction order.
        reactions.set(`${messageId}/${actorId}`, Object.freeze({ messageId, actorId, emoji: command.emoji }));
      }
    },
    snapshot(): MessageEventsV1 {
      return Object.freeze({
        deletions: Object.freeze([...deletions.values()]),
        reactions: Object.freeze([...reactions.values()]),
      });
    },
    matches(value: MessageEventsV1): boolean {
      if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
      const { deletions: removed, reactions: current } = value;
      return Array.isArray(removed) && removed.length === deletions.size &&
        [...deletions.values()].every(({ messageId, revealToPlayer }, i) =>
          removed[i]?.messageId === messageId && removed[i].revealToPlayer === revealToPlayer &&
          Object.keys(removed[i]).length === 2) &&
        Array.isArray(current) && current.length === reactions.size &&
        [...reactions.values()].every(({ messageId, actorId, emoji }, i) =>
          current[i]?.messageId === messageId && current[i].actorId === actorId &&
          current[i].emoji === emoji && Object.keys(current[i]).length === 3);
    },
  };
}

export function deletedPlaceholder({ message_id, chat_id, sender_id, sentAtMinutes }: StoryMessageV1) {
  return Object.freeze({ message_id, chat_id, sender_id, sentAtMinutes, text: "Сообщение удалено" });
}
