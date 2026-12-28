import type { SocialAppV1, SocialCommandV1, SocialProfileV1, SocialRegistryV1 } from "./game-package.ts";

export type SocialPublicationV1 = Readonly<{ postId: string; publishedAtMinutes: number }>;
export type StorySocialStateV1 = Readonly<{
  availableProfileIds: readonly string[];
  publications: readonly SocialPublicationV1[];
  subscribedProfileIds: readonly string[];
}>;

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
    readSubscriptions(actual: unknown, allowLegacy: boolean): readonly string[] | undefined {
      if (!isRecord(actual)) return undefined;
      const fields = ["availableProfileIds", "publications"];
      const hasSubscriptions = Object.prototype.hasOwnProperty.call(actual, "subscribedProfileIds");
      if (hasSubscriptions) fields.push("subscribedProfileIds");
      if ((!hasSubscriptions && !allowLegacy) || !hasFields(actual, ...fields)) return undefined;
      const { availableProfileIds: savedProfiles, publications: savedPublications } = actual;
      if (!Array.isArray(savedProfiles) || savedProfiles.length !== availableProfileIds.size ||
          !Array.isArray(savedPublications) || savedPublications.length !== publications.size) return undefined;

      let index = 0;
      for (const id of availableProfileIds) {
        if (savedProfiles[index++] !== id) return undefined;
      }
      index = 0;
      for (const [postId, publishedAtMinutes] of publications) {
        const entry: unknown = savedPublications[index++];
        if (!isRecord(entry) || !hasFields(entry, "postId", "publishedAtMinutes") ||
            entry.postId !== postId || entry.publishedAtMinutes !== publishedAtMinutes) return undefined;
      }
      if (!hasSubscriptions) return [];
      if (!Array.isArray(actual.subscribedProfileIds)) return undefined;
      const subscriptions = new Set<string>();
      for (const id of actual.subscribedProfileIds) {
        if (typeof id !== "string" || !availableProfileIds.has(id) || subscriptions.has(id) ||
            !apps.has(profiles.get(id)?.app_id ?? "")) return undefined;
        subscriptions.add(id);
      }
      return [...subscriptions];
    },
    snapshot(subscribedProfileIds: readonly string[] = []): StorySocialStateV1 {
      return Object.freeze({
        subscribedProfileIds: Object.freeze([...subscribedProfileIds]),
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
    .map(({ post, publishedAtMinutes }) => ({
      postId: post.id, profileId: post.profile_id, publishedAtMinutes, mediaIds: [...post.media_ids],
      ...(post.text === undefined ? {} : { text: post.text }),
    }));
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

export function getSubscribedSocialPublication(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, postId: string,
) {
  const app = registry?.apps.find(({ id }) => id === appId);
  const post = registry?.posts.find(({ id }) => id === postId);
  if (!app || !post || !state.subscribedProfileIds.includes(post.profile_id)) return undefined;
  const profile = registry?.profiles.find(({ id, app_id }) => id === post.profile_id && app_id === appId);
  if (!profile || !state.availableProfileIds.includes(profile.id)) return undefined;
  const publication = state.publications.find((entry) => entry.postId === postId);
  if (!publication) return undefined;
  return {
    appId, postId, profileId: profile.id, publishedAtMinutes: publication.publishedAtMinutes,
    title: `${app.display_name} · @${profile.handle}`,
  };
}
