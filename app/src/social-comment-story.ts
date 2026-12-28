import type { SocialCommentStoryNodeV1, SocialCommentOptionV1, SocialPostV1 } from "./game-package.ts";

export type CommentStoryChoice = Readonly<{ nodeId: string; optionId: string }>;
export type CommentStoryProgress = Readonly<{ postId: string; choices: readonly CommentStoryChoice[] }>;

/** Reconstructs a path against the authors available at the current main-story position. */
export function resolveCommentStory(
  post: SocialPostV1,
  entry: SocialCommentOptionV1,
  choices: readonly CommentStoryChoice[],
  isAuthorAvailable: (profileId: string) => boolean,
) {
  if (!post.comment_story || entry.next_node_id === undefined) return undefined;
  const nodes = new Map(post.comment_story.nodes.map((node, index) => [node.id, { node, index }]));
  const turns: { node: SocialCommentStoryNodeV1; selected?: SocialCommentOptionV1 }[] = [];
  let nextId: string | undefined = entry.next_node_id;
  let previousIndex = -1;

  for (const { nodeId, optionId } of choices) {
    if (nodeId !== nextId) return undefined;
    const target = enter(nodeId);
    const selected = target?.node.options?.find(({ id }) => id === optionId);
    if (!target || !selected) return undefined;
    turns.push({ node: target.node, selected });
    previousIndex = target.index;
    nextId = selected.next_node_id;
  }

  if (nextId === undefined) return { turns };
  const target = enter(nextId);
  if (!target) return undefined;
  turns.push({ node: target.node });
  return { turns, pendingNode: target.node.options?.length ? target.node : undefined };

  function enter(nodeId: string) {
    const target = nodes.get(nodeId);
    if (target && target.index > previousIndex && target.node.replies.every(({ profile_id }) => isAuthorAvailable(profile_id))) {
      return target;
    }
  }
}
