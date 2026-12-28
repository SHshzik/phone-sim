import type { SocialAppV1, SocialCommandV1, SocialProfileV1, SocialRegistryV1 } from "./game-package.ts";

export type SocialPublicationV1 = Readonly<{ postId: string; publishedAtMinutes: number }>;
export type StorySocialStateV1 = Readonly<{
  availableProfileIds: readonly string[];
  publications: readonly SocialPublicationV1[];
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
    matches(actual: unknown): boolean {
      if (!isRecord(actual) || !hasFields(actual, "availableProfileIds", "publications")) return false;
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
      return true;
    },
    snapshot(): StorySocialStateV1 {
      return Object.freeze({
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

function hasFields(value: Record<string, unknown>, first: string, second: string): boolean {
  return Object.keys(value).length === 2 && Object.prototype.hasOwnProperty.call(value, first) &&
    Object.prototype.hasOwnProperty.call(value, second);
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

export function getPublishedSocialPosts(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, profileId: string,
): readonly PublishedSocialPost[] {
  if (!registry || !state.availableProfileIds.includes(profileId) ||
      !registry.profiles.some(({ id, app_id }) => id === profileId && app_id === appId)) return [];

  const minutesByPost = new Map(state.publications.map(({ postId, publishedAtMinutes }) => [postId, publishedAtMinutes]));
  const posts: PublishedSocialPost[] = [];
  for (const { id, profile_id, text, media_ids } of registry.posts) {
    if (profile_id !== profileId) continue;
    const publishedAtMinutes = minutesByPost.get(id);
    if (publishedAtMinutes === undefined) continue;
    posts.push({ postId: id, profileId, publishedAtMinutes, mediaIds: [...media_ids], ...(text === undefined ? {} : { text }) });
  }
  // Stable sort preserves registry order for equal timestamps.
  return posts.sort((left, right) => right.publishedAtMinutes - left.publishedAtMinutes);
}

export function getSocialPublicationTime(
  registry: SocialRegistryV1 | undefined, state: StorySocialStateV1, appId: string, postId: string,
): number | undefined {
  const post = registry?.posts.find(({ id }) => id === postId);
  if (!post || !state.availableProfileIds.includes(post.profile_id) ||
      !registry?.profiles.some(({ id, app_id }) => id === post.profile_id && app_id === appId)) return undefined;
  return state.publications.find((publication) => publication.postId === postId)?.publishedAtMinutes;
}
