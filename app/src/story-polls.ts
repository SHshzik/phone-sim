import type { PollCommandV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { validateEpisode } from "./game-v1-validators.js";

export function pollView(poll: PollCommandV1) {
  const { id, message_id, chat_id, sender_id, question } = poll;
  const options = poll.options.map(({ id, text, consequence_hint }) =>
    Object.freeze({ id, text, ...(consequence_hint === undefined ? {} : { consequence_hint }) }));
  return Object.freeze({ type: "poll" as const, id, message_id, chat_id, sender_id, question, options: Object.freeze(options) });
}

// Recheck the current command at the execution boundary, including after package edits.
export function isValidPoll(game: ValidatedGamePackageV1, poll: PollCommandV1): boolean {
  if (!validateEpisode({ id: poll.id, commands: [poll] })) return false;
  const player = game.manifest.player_character_id;
  const chat = game.chats.find(chat => chat.id === poll.chat_id);
  if (!chat || !Array.isArray(chat.member_ids)) return false;
  const members = new Set(chat.member_ids);
  if (members.size < 3 || members.size !== chat.member_ids.length ||
      !members.has(player) || !members.has(poll.sender_id) ||
      chat.member_ids.some(id => !game.characters.some(character => character.id === id))) return false;

  const ids = new Set(poll.options.map(option => option.id));
  const order = new Set(poll.tie_break_order);
  if (ids.size !== poll.options.length || order.size !== ids.size || order.size !== poll.tie_break_order.length ||
      poll.options.some(option => !order.has(option.id))) return false;
  const voters = new Set<string>();
  for (const { character_id, option_id } of poll.npc_votes) {
    if (character_id === player || !members.has(character_id) || voters.has(character_id) || !ids.has(option_id)) return false;
    voters.add(character_id);
  }
  return true;
}

// The caller has verified voter eligibility and the priority permutation.
function tally(poll: Pick<PollCommandV1, "options" | "npc_votes" | "tie_break_order">, playerOptionId: string) {
  const counts = new Map(poll.options.map(({ id }) => [id, 0]));
  counts.set(playerOptionId, 1);
  for (const { option_id } of poll.npc_votes) counts.set(option_id, counts.get(option_id)! + 1);
  let winnerId = poll.tie_break_order[0];
  for (const id of poll.tie_break_order) {
    if (counts.get(id)! > counts.get(winnerId)!) winnerId = id;
  }
  return { winnerId, counts: Object.freeze(Object.fromEntries(counts)) };
}

export function resolvePoll(game: ValidatedGamePackageV1, poll: PollCommandV1, optionId: string) {
  if (!isValidPoll(game, poll)) return "INVALID_POLL";
  const selected = poll.options.find(option => option.id === optionId);
  if (!selected) return "UNKNOWN_OPTION";
  const result = tally(poll, optionId);
  const winner = poll.options.find(option => option.id === result.winnerId)!;
  return { result, effects: [...(selected.vote_effects ?? []), ...(winner.winner_effects ?? [])] };
}

export type PollResultV1 = ReturnType<typeof pollView> & Readonly<ReturnType<typeof tally>> & {
  readonly pollOptionId: string;
  readonly sentAtMinutes: number;
  readonly messageIndex: number;
};
