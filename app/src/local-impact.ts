import type { LocalStoryConditionV1, SocialRegistryV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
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
  return game.chapters.some(chapter => chapter.episodes.some(({ commands }) => {
    const last = commands[commands.length - 1];
    return last?.type === "branch" && "type" in last.condition;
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

export function selectedBy(
  registry: SocialRegistryV1 | undefined, state: StoryStateV1, index: BoundaryIndex,
  condition: LocalStoryConditionV1, boundary: StoryBoundary,
): boolean {
  const limit = index.rank(boundary);
  const { post_id, app_id } = condition;
  const post = registry?.posts.find(p => p.id === post_id);
  const positions = state.social.commentPositions?.find(row => row.postId === post_id)?.positions;
  if (limit === undefined || !positions || !post ||
      !registry?.profiles.some(p => p.id === post.profile_id && p.app_id === app_id)) return false;
  let count = 0;
  for (const position of positions) {
    const rank = index.rank(position);
    if (rank === undefined || rank > limit) break;
    count++;
  }
  if (!count) return false;
  const submitted = state.social.submittedComments.find(c => c.postId === post_id);
  const choices = state.social.commentStories.find(c => c.postId === post_id)?.choices.slice(0, count - 1);
  if (condition.type === "local_comment_selected") {
    return condition.node_id === undefined ? submitted?.commentOptionId === condition.option_id
      : !!choices?.some(c => c.nodeId === condition.node_id && c.optionId === condition.option_id);
  }
  const entry = post.comment_options?.find(o => o.id === submitted?.commentOptionId);
  // The verifier already checked reply authors at the boundary of each transition.
  const path = entry && choices && resolveCommentStory(post, entry, choices, () => true);
  return !!path && !path.pendingNode;
}
