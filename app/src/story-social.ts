import type { BoundaryIndex, CommentPositions, StoryBoundary } from "./local-impact.ts";
import type { SocialAppV1, SocialCommandV1, SocialCommentOptionV1, SocialProfileV1, SocialRegistryV1, SocialPollV1, WaitForActionCommandV1 } from "./game-package.ts";
import { resolveCommentStory, type CommentStoryChoice, type CommentStoryProgress } from "./social-comment-story.ts";

export type SocialPublicationV1 = Readonly<{ postId: string; publishedAtMinutes: number }>;
type SubmittedSocialComment = Readonly<{ postId: string; commentOptionId: string }>;
export type SocialPollVote = Readonly<{ postId: string; optionId: string; boundary: StoryBoundary }>;
type SocialFacts = Readonly<{
  pollVotes?: readonly SocialPollVote[];
  commentPositions?: CommentPositions;
  subscribedProfileIds: readonly string[];
  viewedPostIds: readonly string[];
  likedPostIds: readonly string[];
  submittedComments: readonly SubmittedSocialComment[];
  commentStories: readonly CommentStoryProgress[];
}>;
export type StorySocialStateV1 = Readonly<{
  availableProfileIds: readonly string[];
  publications: readonly SocialPublicationV1[];
}> & SocialFacts;

type SocialAction = WaitForActionCommandV1["action"];
export type SocialActionDestination = Readonly<{ appId: string } & (
  | { kind: "profile"; profileId: string }
  | { kind: "post"; postId: string }
)>;
type SocialActionStatus = Readonly<{
  status: "required" | "satisfied";
  destination: SocialActionDestination;
}>;

function resolveAction(
  registry: SocialRegistryV1 | undefined, action: Readonly<SocialAction>, facts: SocialFacts,
  hasProfile: (id: string) => boolean, hasPublication: (id: string) => boolean,
): SocialActionStatus | undefined {
  const appId = action.app_id;
  const profileId = action.type === "subscribe_social_profile" ? action.profile_id
    : registry?.posts.find(({ id }) => id === action.post_id)?.profile_id;
  if (profileId === undefined || !hasProfile(profileId) || !registry?.apps.some(({ id }) => id === appId) ||
      !registry.profiles.some(({ id, app_id }) => id === profileId && app_id === appId)) return undefined;
  const subscribed = facts.subscribedProfileIds.includes(profileId);
  const profile: SocialActionDestination = { kind: "profile", appId, profileId };
  if (action.type === "subscribe_social_profile") return { status: subscribed ? "satisfied" : "required", destination: profile };
  const postId = action.post_id;
  if (!hasPublication(postId)) return undefined;
  if (!subscribed) return { status: "required", destination: profile };
  return {
    status: facts.viewedPostIds.includes(postId) ? "satisfied" : "required",
    destination: { kind: "post", appId, postId },
  };
}

export function getSocialActionStatus(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, action: Readonly<SocialAction>,
): SocialActionStatus | undefined {
  return resolveAction(registry, action, state, (id) => state.availableProfileIds.includes(id),
    (id) => state.publications.some(({ postId }) => postId === id));
}

export const emptySocialFacts: SocialFacts = Object.freeze({
  subscribedProfileIds: Object.freeze([]),
  viewedPostIds: Object.freeze([]),
  likedPostIds: Object.freeze([]),
  submittedComments: Object.freeze([]),
  commentStories: Object.freeze([]),
});

function readPositions(value: unknown): CommentPositions | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = [];
  const seen = new Set<string>();
  for (const row of value as unknown[]) {
    if (!isRecord(row) || !hasFields(row, "postId", "positions") || typeof row.postId !== "string" ||
        seen.has(row.postId) || !Array.isArray(row.positions)) return undefined;
    seen.add(row.postId);
    const positions = [];
    let exact = false;
    for (const stamp of row.positions as unknown[]) {
      if (!isRecord(stamp)) return undefined;
      const { episodeId, commandId, status, upperBound } = stamp;
      if (!hasFields(stamp, "episodeId", "commandId", "status", ...(upperBound === true ? ["upperBound"] : [])) ||
          typeof episodeId !== "string" || (status !== "ready" && status !== "episode-completed" && status !== "story-completed") ||
          (typeof commandId !== "string" && commandId !== null) ||
          (status === "ready") !== (commandId !== null)) return undefined;
      if (exact && upperBound === true) return undefined;
      exact = upperBound !== true;
      positions.push(Object.freeze({ episodeId, commandId, status,
        ...(upperBound === true ? { upperBound: true as const } : {}) }));
    }
    rows.push(Object.freeze({ postId: row.postId, positions: Object.freeze(positions) }));
  }
  return Object.freeze(rows);
}

export function readSocialFacts(actual: unknown, allowLegacy: boolean, boundary?: StoryBoundary): SocialFacts | undefined {
  if (!isRecord(actual)) return undefined;
  const record = actual;
  const fields = ["availableProfileIds", "publications"];
  const subscriptions = readIds("subscribedProfileIds");
  const views = readIds("viewedPostIds");
  if (!subscriptions || !views) return undefined;
  const legacyInteractions = allowLegacy &&
    !Object.prototype.hasOwnProperty.call(record, "likedPostIds") &&
    !Object.prototype.hasOwnProperty.call(record, "submittedComments");
  if (legacyInteractions) {
    if (!hasFields(record, ...fields)) return undefined;
    return { ...emptySocialFacts, ...(boundary ? { commentPositions: Object.freeze([]) } : {}), subscribedProfileIds: subscriptions, viewedPostIds: views };
  }
  const stamped = Object.prototype.hasOwnProperty.call(record, "commentPositions");
  if (stamped && boundary) fields.push("commentPositions");
  const hasPollVotes = Object.prototype.hasOwnProperty.call(record, "pollVotes");
  if (hasPollVotes) fields.push("pollVotes");
  const pollVotes = hasPollVotes ? readPollVotes(record.pollVotes) : undefined;
  if (hasPollVotes && (!pollVotes || !boundary)) return undefined;
  const likes = readIds("likedPostIds");
  const commentStories = readCommentStories(record, allowLegacy);
  if (Object.prototype.hasOwnProperty.call(record, "commentStories")) fields.push("commentStories");
  if (!likes || !commentStories || !hasFields(record, ...fields, "submittedComments") ||
      !Array.isArray(record.submittedComments)) return undefined;
  const submittedComments: SubmittedSocialComment[] = [];
  const commentedPostIds = new Set<string>();
  for (const entry of record.submittedComments as readonly unknown[]) {
    if (!isRecord(entry) || !hasFields(entry, "postId", "commentOptionId") ||
        typeof entry.postId !== "string" || typeof entry.commentOptionId !== "string" ||
        commentedPostIds.has(entry.postId)) return undefined;
    commentedPostIds.add(entry.postId);
    submittedComments.push({ postId: entry.postId, commentOptionId: entry.commentOptionId });
  }
  const facts = { subscribedProfileIds: subscriptions, viewedPostIds: views, likedPostIds: likes, submittedComments, commentStories, ...(pollVotes === undefined ? {} : { pollVotes }) };
  if (!boundary) return facts;
  if (!stamped && !allowLegacy) return undefined;
  const commentPositions = stamped ? readPositions(record.commentPositions) : submittedComments.map(({ postId }) => {
    const choices = commentStories.find(story => story.postId === postId)?.choices ?? [];
    const limit = Object.freeze({ ...boundary, upperBound: true as const });
    return Object.freeze({ postId, positions: Object.freeze([limit, ...choices.map(() => limit)]) });
  });
  return commentPositions && { ...facts, commentPositions: Object.freeze(commentPositions) };

  function readIds(field: "subscribedProfileIds" | "viewedPostIds" | "likedPostIds"): readonly string[] | undefined {
    if (!Object.prototype.hasOwnProperty.call(record, field)) return allowLegacy && field !== "likedPostIds" ? [] : undefined;
    fields.push(field);
    const value = record[field];
    if (!Array.isArray(value)) return undefined;
    const ids = new Set<string>();
    for (const id of value) {
      if (typeof id !== "string" || ids.has(id)) return undefined;
      ids.add(id);
    }
    return [...ids];
  }
}

function readPollVotes(actual: unknown): readonly SocialPollVote[] | undefined {
  if (!Array.isArray(actual)) return undefined;
  const ids = new Set<string>(), votes: SocialPollVote[] = [];
  for (const vote of actual) {
    if (!isRecord(vote) || !hasFields(vote, "postId", "optionId", "boundary") ||
        typeof vote.postId !== "string" || typeof vote.optionId !== "string" || ids.has(vote.postId) ||
        !isRecord(vote.boundary) || !hasFields(vote.boundary, "episodeId", "commandId", "status")) return;
    const { episodeId, commandId, status } = vote.boundary;
    if (typeof episodeId !== "string" || (typeof commandId !== "string" && commandId !== null) ||
        (status !== "ready" && status !== "episode-completed" && status !== "story-completed") ||
        (status === "ready") !== (commandId !== null)) return;
    ids.add(vote.postId);
    votes.push(Object.freeze({ postId: vote.postId, optionId: vote.optionId, boundary: Object.freeze({ episodeId, commandId, status }) }));
  }
  return Object.freeze(votes);
}

export function socialPollResult(poll: SocialPollV1, optionId: string) {
  if (!poll.options.some(option => option.id === optionId)) return undefined;
  const options = poll.options.map(({ id, text, npc_votes }) => ({ id, text, votes: npc_votes + Number(id === optionId) }));
  const total = options.reduce((sum, option) => sum + option.votes, 0);
  const max = options.reduce((highest, option) => Math.max(highest, option.votes), 0);
  return { selectedOptionId: optionId, options, total, winnerIds: options.filter(option => option.votes === max).map(({ id }) => id) };
}

function readCommentStories(record: Record<string, unknown>, allowLegacy: boolean): readonly CommentStoryProgress[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(record, "commentStories")) return allowLegacy ? [] : undefined;
  if (!Array.isArray(record.commentStories)) return undefined;
  const stories: CommentStoryProgress[] = [];
  const postIds = new Set<string>();
  for (const story of record.commentStories as readonly unknown[]) {
    if (!isRecord(story) || !hasFields(story, "postId", "choices") || typeof story.postId !== "string" ||
        !Array.isArray(story.choices) || postIds.has(story.postId)) return undefined;
    const choices: CommentStoryChoice[] = [];
    for (const choice of story.choices as readonly unknown[]) {
      if (!isRecord(choice) || !hasFields(choice, "nodeId", "optionId") ||
          typeof choice.nodeId !== "string" || typeof choice.optionId !== "string") return undefined;
      choices.push({ nodeId: choice.nodeId, optionId: choice.optionId });
    }
    postIds.add(story.postId);
    stories.push({ postId: story.postId, choices });
  }
  return stories;
}

// The executor and save verification use the same private draft. Only a snapshot leaves the draft.
export function createSocialDraft(registry: SocialRegistryV1 | undefined, startMinutes: number, boundaries?: BoundaryIndex) {
  const availableProfileIds = new Set(registry?.profiles.filter(({ initially_available }) => initially_available)
    .map(({ id }) => id));
  const publications = new Map(registry?.posts.filter(({ initially_published }) => initially_published)
    .map(({ id }) => [id, startMinutes]));
  const apps = new Set(registry?.apps.map(({ id }) => id));
  const profiles = new Map(registry?.profiles.map((profile) => [profile.id, profile]));
  const posts = new Map(registry?.posts.map((post) => [post.id, post]));

  return {
    apply(command: Readonly<SocialCommandV1>, minutes: number): "applied" | "unchanged" | "invalid" {
      if (!apps.has(command.app_id)) return "invalid";
      if (command.type === "unlock_social_profile") {
        if (profiles.get(command.profile_id)?.app_id !== command.app_id) return "invalid";
        if (availableProfileIds.has(command.profile_id)) return "unchanged";
        availableProfileIds.add(command.profile_id);
        boundaries?.unlock(command.profile_id);
      } else {
        const post = posts.get(command.post_id);
        if (!post || profiles.get(post.profile_id)?.app_id !== command.app_id) return "invalid";
        if (publications.has(post.id)) return "unchanged";
        publications.set(post.id, minutes);
        boundaries?.publish(post.id);
      }
      return "applied";
    },
    actionSatisfied(action: Readonly<SocialAction>, facts: SocialFacts): boolean {
      return resolveAction(registry, action, facts, (id) => availableProfileIds.has(id),
        (id) => publications.has(id))?.status === "satisfied";
    },
    matches(actual: unknown, facts: SocialFacts): boolean {
      if (!isRecord(actual)) return false;
      const { availableProfileIds: savedProfiles, publications: savedPublications } = actual;
      if (!Array.isArray(savedProfiles) || savedProfiles.length !== availableProfileIds.size ||
          !Array.isArray(savedPublications) || savedPublications.length !== publications.size) return false;

      let index = 0;
      for (const id of availableProfileIds) {
        if (savedProfiles[index++] !== id) return false;
      }
      index = 0;
      for (const [postId, publishedAtMinutes] of publications) {
        const entry: unknown = savedPublications[index++];
        if (!isRecord(entry) || !hasFields(entry, "postId", "publishedAtMinutes") ||
            entry.postId !== postId || entry.publishedAtMinutes !== publishedAtMinutes) return false;
      }
      const subscriptions = new Set(facts.subscribedProfileIds);
      function isAccessible(postId: string): boolean {
        const post = posts.get(postId);
        return post !== undefined && publications.has(postId) && subscriptions.has(post.profile_id);
      }
      const routes = new Map(facts.commentStories.map(({ postId, choices }) => [postId, choices]));
      const marks = new Map(facts.commentPositions?.map(row => [row.postId, row.positions]));
      if (boundaries && marks.size !== facts.submittedComments.length) return false;
      let legacyLimit: number | undefined;
      const commentsMatch = facts.submittedComments.every(({ postId, commentOptionId }) => {
        const post = posts.get(postId);
        const entry = post?.comment_options?.find(({ id }) => id === commentOptionId);
        if (!post || !entry || !isAccessible(postId)) return false;
        const choices = routes.get(postId);
        const ranks: number[] = [];
        if (boundaries) {
          const positions = marks.get(postId);
          if (!positions || positions.length !== 1 + (choices?.length ?? 0)) return false;
          let earliest = Math.max(boundaries.postStart(postId), boundaries.profileStart(post.profile_id));
          for (const stamp of positions) {
            const rank = boundaries.rank(stamp);
            if (rank === undefined || rank < earliest) return false;
            if (stamp.upperBound) {
              legacyLimit ??= rank;
              if (rank !== legacyLimit) return false;
            }
            ranks.push(rank);
            earliest = rank;
          }
        }
        if (entry.next_node_id === undefined) return choices === undefined;
        if (!choices) return false;
        routes.delete(postId);
        const appId = profiles.get(post.profile_id)?.app_id;
        const route = resolveCommentStory(post, entry, choices,
          (profileId) => availableProfileIds.has(profileId) && profiles.get(profileId)?.app_id === appId);
        return !!route && (!boundaries || route.turns.every(({ node }, i) =>
          node.replies.every(reply => boundaries.profileStart(reply.profile_id) <= ranks[i])));
      });
      const votes = facts.pollVotes ?? [];
      if (votes.some(({ postId, optionId, boundary }) => {
        const post = posts.get(postId);
        const rank = boundaries?.rank(boundary);
        return !post?.poll || !post.poll.options.some(option => option.id === optionId) || !isAccessible(postId) ||
          rank === undefined || !boundaries || rank < Math.max(boundaries.postStart(postId), boundaries.profileStart(post.profile_id));
      })) return false;
      return facts.subscribedProfileIds.every((id) => availableProfileIds.has(id) && apps.has(profiles.get(id)?.app_id ?? "")) &&
        facts.viewedPostIds.every(isAccessible) && facts.likedPostIds.every(isAccessible) &&
        commentsMatch && routes.size === 0;
    },
    snapshot(facts: SocialFacts = emptySocialFacts): StorySocialStateV1 {
      return Object.freeze({
        ...(facts.pollVotes ? { pollVotes: facts.pollVotes } : {}),
        ...(boundaries ? { commentPositions: facts.commentPositions ?? Object.freeze([]) } : {}),
        subscribedProfileIds: Object.freeze([...facts.subscribedProfileIds]),
        viewedPostIds: Object.freeze([...facts.viewedPostIds]),
        likedPostIds: Object.freeze([...facts.likedPostIds]),
        submittedComments: Object.freeze(facts.submittedComments.map((entry) => Object.freeze({ ...entry }))),
        commentStories: Object.freeze(facts.commentStories.map(({ postId, choices }) => Object.freeze({
          postId, choices: Object.freeze(choices.map((choice) => Object.freeze({ ...choice }))),
        }))),
        availableProfileIds: Object.freeze([...availableProfileIds]),
        publications: Object.freeze(Array.from(publications, ([postId, publishedAtMinutes]) =>
          Object.freeze({ postId, publishedAtMinutes }))),
      });
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasFields(value: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(value).length === fields.length &&
    fields.every((field) => Object.prototype.hasOwnProperty.call(value, field));
}

type PublicSocialProfile = Pick<SocialProfileV1, "id" | "app_id" | "handle" | "display_name" | "description">;
type PublishedSocialPost = SocialPublicationV1 & Readonly<{
  profileId: string;
  text?: string;
  mediaIds: readonly string[];
  liked: boolean;
  poll?: Readonly<{ question: string; options: readonly Pick<SocialPollV1["options"][number], "id" | "text">[]; result?: NonNullable<ReturnType<typeof socialPollResult>> }>;
}>;
type SocialPostComment = Readonly<{ key: string } & (
  | { kind: "author"; id: string; text: string; author: Pick<PublicSocialProfile, "id" | "display_name" | "handle"> }
  | { kind: "player"; optionId: string; text: string }
)>;
type SocialPostDetail = PublishedSocialPost & Readonly<{
  comments: readonly SocialPostComment[];
  commentOptions: readonly Pick<SocialCommentOptionV1, "id" | "text">[];
  commentStory?: Readonly<{ status: "waiting"; nodeId: string } | { status: "completed" }>;
}>;

export function getSocialApps(registry: SocialRegistryV1 | undefined): readonly SocialAppV1[] {
  return registry?.apps.map(({ id, display_name }) => ({ id, display_name })) ?? [];
}

export function getAvailableSocialProfiles(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string,
): readonly PublicSocialProfile[] {
  const available = new Set(state.availableProfileIds);
  return registry?.profiles.filter(({ id, app_id }) => app_id === appId && available.has(id))
    .map(({ id, app_id, handle, display_name, description }) => ({
      id, app_id, handle, display_name, ...(description === undefined ? {} : { description }),
    })) ?? [];
}

export function isAvailableSocialProfile(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, profileId: string,
): boolean {
  return registry !== undefined && registry.apps.some(({ id }) => id === appId) &&
    state.availableProfileIds.includes(profileId) &&
    registry.profiles.some(({ id, app_id }) => id === profileId && app_id === appId);
}

function publishedPosts(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, profileIds: ReadonlySet<string>,
) {
  if (!registry || profileIds.size === 0) return [];
  const minutesByPost = new Map(state.publications.map(({ postId, publishedAtMinutes }) => [postId, publishedAtMinutes]));
  return registry.posts.flatMap((post) => {
    const publishedAtMinutes = minutesByPost.get(post.id);
    return profileIds.has(post.profile_id) && publishedAtMinutes !== undefined ? [{ post, publishedAtMinutes }] : [];
  });
}

function projectPosts(entries: ReturnType<typeof publishedPosts>, state: StorySocialStateV1): readonly PublishedSocialPost[] {
  const liked = new Set(state.likedPostIds);
  return entries
    // Stable sort preserves registry order for equal timestamps across all profiles.
    .sort((left, right) => right.publishedAtMinutes - left.publishedAtMinutes)
    .map(({ post, publishedAtMinutes }) => projectPost(post, publishedAtMinutes, liked.has(post.id), state));
}

function projectPost(post: SocialRegistryV1["posts"][number], publishedAtMinutes: number, liked: boolean, state: StorySocialStateV1): PublishedSocialPost {
  const vote = state.pollVotes?.find(vote => vote.postId === post.id);
  return {
    postId: post.id, profileId: post.profile_id, publishedAtMinutes, mediaIds: [...post.media_ids], liked,
    ...(post.text === undefined ? {} : { text: post.text }),
    ...(post.poll ? { poll: {
      question: post.poll.question, options: post.poll.options.map(({ id, text }) => ({ id, text })),
      ...(vote ? { result: socialPollResult(post.poll, vote.optionId) } : {}),
    } } : {}),
  };
}

export function getPublishedSocialPosts(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, profileId: string,
): readonly PublishedSocialPost[] {
  return isAvailableSocialProfile(registry, state, appId, profileId)
    ? projectPosts(publishedPosts(registry, state, new Set([profileId])), state)
    : [];
}

export function getSocialCatalog(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string,
): readonly (PublicSocialProfile & { readonly subscribed: boolean })[] {
  const subscribed = new Set(state.subscribedProfileIds);
  return getAvailableSocialProfiles(registry, state, appId).map((profile) => ({
    ...profile,
    subscribed: subscribed.has(profile.id),
  }));
}

export function getSocialSubscriptions(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string,
): readonly PublicSocialProfile[] {
  const subscribed = new Set(state.subscribedProfileIds);
  return getAvailableSocialProfiles(registry, state, appId).filter(({ id }) => subscribed.has(id));
}

export function getSocialFeed(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string,
): readonly PublishedSocialPost[] {
  const profiles = getSocialSubscriptions(registry, state, appId);
  return projectPosts(publishedPosts(registry, state, new Set(profiles.map(({ id }) => id))), state);
}

/** Derived only from the current run's genuinely accessible published feed. */
export function hasUnreadSocialPosts(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string,
): boolean {
  const viewed = new Set(state.viewedPostIds);
  const subscribed = new Set(getSocialSubscriptions(registry, state, appId).map(profile => profile.id));
  return publishedPosts(registry, state, subscribed).some(({ post }) => !viewed.has(post.id));
}

/** Returns candidate receipts; the global collection enforces collectibility and uniqueness. */
export function getSubscribedSocialMediaIds(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1,
): readonly string[] {
  const available = new Set(state.availableProfileIds);
  const subscribed = new Set(state.subscribedProfileIds.filter((id) => available.has(id)));
  return publishedPosts(registry, state, subscribed).flatMap(({ post }) => post.media_ids);
}

export function getSocialPublicationTime(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, postId: string,
): number | undefined {
  const post = registry?.posts.find(({ id }) => id === postId);
  if (!post || !isAvailableSocialProfile(registry, state, appId, post.profile_id)) return undefined;
  return state.publications.find((publication) => publication.postId === postId)?.publishedAtMinutes;
}

export function getAccessibleSocialPost(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, postId: string,
): SocialPostDetail | undefined {
  const entry = findSubscribedPublication(registry, state, appId, postId);
  if (!entry) return undefined;
  const { post, publication } = entry;
  const profiles = new Map(getAvailableSocialProfiles(registry, state, appId).map((profile) => [profile.id, profile]));
  const comments: SocialPostComment[] = [];
  appendReplies(post.comments ?? [], "static");
  const submitted = state.submittedComments.find((comment) => comment.postId === postId);
  const entryOption = post.comment_options?.find(({ id }) => id === submitted?.commentOptionId);
  const progress = state.commentStories.find((story) => story.postId === postId);
  const route = entryOption && progress && resolveCommentStory(post, entryOption, progress.choices, (id) => profiles.has(id));
  const selected = route || entryOption?.next_node_id === undefined ? entryOption : undefined;
  if (selected) {
    comments.push({ kind: "player", key: `${postId}/initial/${selected.id}`, optionId: selected.id, text: selected.text });
  }
  if (route) {
    for (const { node, selected: choice } of route.turns) {
      appendReplies(node.replies, `node/${node.id}/reply`);
      if (choice) comments.push({
        kind: "player", key: `${postId}/node/${node.id}/choice/${choice.id}`, optionId: choice.id, text: choice.text,
      });
    }
  }
  const options = route ? route.pendingNode?.options : selected ? [] : post.comment_options;
  return {
    ...projectPost(post, publication.publishedAtMinutes, state.likedPostIds.includes(postId), state),
    comments,
    commentOptions: (options ?? []).map(({ id, text }) => ({ id, text })),
    ...(route ? { commentStory: route.pendingNode
      ? { status: "waiting", nodeId: route.pendingNode.id }
      : { status: "completed" } } : {}),
  };

  function appendReplies(replies: NonNullable<typeof post.comments>, scope: string) {
    for (const { id, profile_id, text } of replies) {
      const author = profiles.get(profile_id);
      if (author) comments.push({
        kind: "author", key: `${postId}/${scope}/${id}`, id, text,
        author: { id: author.id, display_name: author.display_name, handle: author.handle },
      });
    }
  }
}

export function findSubscribedPublication(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, postId: string,
) {
  const app = registry?.apps.find(({ id }) => id === appId);
  const post = registry?.posts.find(({ id }) => id === postId);
  if (!app || !post || !state.subscribedProfileIds.includes(post.profile_id)) return undefined;
  const profile = registry?.profiles.find(({ id, app_id }) => id === post.profile_id && app_id === appId);
  if (!profile || !state.availableProfileIds.includes(profile.id)) return undefined;
  const publication = state.publications.find((entry) => entry.postId === postId);
  if (!publication) return undefined;
  return { app, post, profile, publication };
}

export function getSubscribedSocialPublication(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, postId: string,
) {
  const entry = findSubscribedPublication(registry, state, appId, postId);
  if (!entry) return undefined;
  const { app, profile, publication } = entry;
  return {
    appId, postId, profileId: profile.id, publishedAtMinutes: publication.publishedAtMinutes,
    title: `${app.display_name} · @${profile.handle}`,
  };
}
