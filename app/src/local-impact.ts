import type { LocalStoryConditionV1, SocialRegistryV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { socialPollResult, type StorySocialStateV1 } from "./story-social.ts";
import type { StoryStateV1 } from "./story-execution.ts";
import { resolveCommentStory } from "./social-comment-story.ts";

export type StoryBoundary = Readonly<{
  episodeId: string;
  commandId: string | null;
  status: StoryStateV1["status"];
}>;
type Stamp = StoryBoundary & { readonly upperBound?: true };
export type CommentPositions = readonly Readonly<{ postId: string; positions: readonly Stamp[] }>[];

export function tracksLocalChoices(game: ValidatedGamePackageV1) {
  // A validated transfer can only be the last command of its episode.
  return !!game.social?.posts.some(post => post.poll) || game.chapters.some(chapter => chapter.episodes.some(({ commands }) => {
    const last = commands[commands.length - 1];
    return last?.type === "branch" && !!last.condition && typeof last.condition === "object" && "type" in last.condition;
  }));
}

export function storyBoundary({ cursor, status }: StoryStateV1): StoryBoundary {
  return Object.freeze({ episodeId: cursor.episodeId, commandId: cursor.commandId, status });
}

export function appendCommentPosition(state: StoryStateV1, postId: string) {
  const rows = state.social.commentPositions;
  if (!rows) return {};
  const previous = rows.find(row => row.postId === postId);
  const positions = Object.freeze([...(previous?.positions ?? []), storyBoundary(state)]);
  const next = Object.freeze({ postId, positions });
  return { commentPositions: Object.freeze(previous
    ? rows.map(row => row === previous ? next : row)
    : [...rows, next]) };
}

// Only executed commands and genuine pauses are registered by the main route verifier.
export function createBoundaryIndex() {
  const order = new Map<string, number>();
  const profiles = new Map<string, number>();
  const publications = new Map<string, number>();
  const key = ({ episodeId, commandId, status }: StoryBoundary) => JSON.stringify([episodeId, commandId, status]);
  return {
    visit(boundary: StoryBoundary) { order.set(key(boundary), order.size); },
    unlock(id: string) { profiles.set(id, order.size); },
    publish(id: string) { publications.set(id, order.size); },
    profileStart(id: string) { return profiles.get(id) ?? 0; },
    postStart(id: string) { return publications.get(id) ?? 0; },
    rank(boundary: StoryBoundary) { return order.get(key(boundary)); },
  };
}

export type BoundaryIndex = ReturnType<typeof createBoundaryIndex>;

// Shared by the public selector, live transfers and prefix replay. An unknown
// rank during replay belongs to a later action or an invalid save (checked at the end).
export function selectedBy(
  registry: SocialRegistryV1 | undefined,
  facts: Pick<StorySocialStateV1, "commentPositions" | "submittedComments" | "commentStories" | "pollVotes">,
  index: BoundaryIndex,
  condition: LocalStoryConditionV1, boundary: StoryBoundary,
): boolean | undefined {
  const limit = index.rank(boundary);
  const { post_id, app_id } = condition;
  const post = registry?.posts.find(p => p.id === post_id);
  if (limit === undefined || !post ||
      !registry?.profiles.some(p => p.id === post.profile_id && p.app_id === app_id)) return undefined;
  if (condition.type === "local_poll_selected" || condition.type === "local_poll_winner") {
    if (!post.poll?.options.some(option => option.id === condition.option_id)) return undefined;
    const vote = facts.pollVotes?.find(row => row.postId === post_id);
    const rank = vote && index.rank(vote.boundary);
    if (!vote || rank === undefined || rank > limit) return false;
    return condition.type === "local_poll_selected" ? vote.optionId === condition.option_id :
      socialPollResult(post.poll, vote.optionId)?.winnerIds.includes(condition.option_id);
  }
  if (condition.type === "local_comment_selected") {
    const options = condition.node_id === undefined ? post.comment_options
      : post.comment_story?.nodes.find(node => node.id === condition.node_id)?.options;
    if (!options?.some(option => option.id === condition.option_id)) return undefined;
  } else if (condition.type !== "local_story_completed" || !post.comment_story) return undefined;

  const positions = facts.commentPositions?.find(row => row.postId === post_id)?.positions;
  if (!positions) return false;
  let count = 0;
  for (const position of positions) {
    const rank = index.rank(position);
    if (rank === undefined || rank > limit) break;
    count++;
  }
  if (!count) return false;
  const submitted = facts.submittedComments.find(c => c.postId === post_id);
  const choices = facts.commentStories.find(c => c.postId === post_id)?.choices.slice(0, count - 1);
  if (condition.type === "local_comment_selected") {
    return condition.node_id === undefined ? submitted?.commentOptionId === condition.option_id
      : !!choices?.some(c => c.nodeId === condition.node_id && c.optionId === condition.option_id);
  }
  const entry = post.comment_options?.find(o => o.id === submitted?.commentOptionId);
  // The route verifier checks authors separately at each transition.
  const path = entry && choices && resolveCommentStory(post, entry, choices, () => true);
  return !!path && !path.pendingNode;
}
