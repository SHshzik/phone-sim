import type { SocialAppV1, SocialCommandV1, SocialProfileV1, SocialRegistryV1, WaitForActionCommandV1 } from "./game-package.ts";

export type SocialPublicationV1 = Readonly<{ postId: string; publishedAtMinutes: number }>;
type SocialFacts = Readonly<{ subscribedProfileIds: readonly string[]; viewedPostIds: readonly string[] }>;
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

const emptyFacts: SocialFacts = { subscribedProfileIds: [], viewedPostIds: [] };

export function readSocialFacts(actual: unknown, allowLegacy: boolean): SocialFacts | undefined {
  if (!isRecord(actual)) return undefined;
  const record = actual;
  const fields = ["availableProfileIds", "publications"];
  const subscriptions = readIds("subscribedProfileIds");
  const views = readIds("viewedPostIds");
  if (!subscriptions || !views || !hasFields(actual, ...fields)) return undefined;
  return { subscribedProfileIds: subscriptions, viewedPostIds: views };

  function readIds(field: keyof SocialFacts): readonly string[] | undefined {
    if (!Object.prototype.hasOwnProperty.call(record, field)) return allowLegacy ? [] : undefined;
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

// The executor and save verification use the same private draft. Only a snapshot leaves the draft.
export function createSocialDraft(registry: SocialRegistryV1 | undefined, startMinutes: number) {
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
      } else {
        const post = posts.get(command.post_id);
        if (!post || profiles.get(post.profile_id)?.app_id !== command.app_id) return "invalid";
        if (publications.has(post.id)) return "unchanged";
        publications.set(post.id, minutes);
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
      return facts.subscribedProfileIds.every((id) => availableProfileIds.has(id) && apps.has(profiles.get(id)?.app_id ?? "")) &&
        facts.viewedPostIds.every((id) => {
          const post = posts.get(id);
          return post !== undefined && publications.has(id) && subscriptions.has(post.profile_id);
        });
    },
    snapshot(facts: SocialFacts = emptyFacts): StorySocialStateV1 {
      return Object.freeze({
        subscribedProfileIds: Object.freeze([...facts.subscribedProfileIds]),
        viewedPostIds: Object.freeze([...facts.viewedPostIds]),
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

function projectPosts(entries: ReturnType<typeof publishedPosts>): readonly PublishedSocialPost[] {
  return entries
    // Stable sort preserves registry order for equal timestamps across all profiles.
    .sort((left, right) => right.publishedAtMinutes - left.publishedAtMinutes)
    .map(({ post, publishedAtMinutes }) => projectPost(post, publishedAtMinutes));
}

function projectPost(post: SocialRegistryV1["posts"][number], publishedAtMinutes: number): PublishedSocialPost {
  return {
    postId: post.id, profileId: post.profile_id, publishedAtMinutes, mediaIds: [...post.media_ids],
    ...(post.text === undefined ? {} : { text: post.text }),
  };
}

export function getPublishedSocialPosts(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, profileId: string,
): readonly PublishedSocialPost[] {
  return isAvailableSocialProfile(registry, state, appId, profileId)
    ? projectPosts(publishedPosts(registry, state, new Set([profileId])))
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
  return projectPosts(publishedPosts(registry, state, new Set(profiles.map(({ id }) => id))));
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
): PublishedSocialPost | undefined {
  const entry = findSubscribedPublication(registry, state, appId, postId);
  if (entry) return projectPost(entry.post, entry.publication.publishedAtMinutes);
}

function findSubscribedPublication(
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
