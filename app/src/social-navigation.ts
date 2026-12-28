import type { SocialActionDestination } from "./story-social.ts";

type SocialPage = { page: "feed" } | { page: "catalog" } | { page: "profile"; id: string };
export type SocialDestination = SocialPage | { page: "post"; id: string; back: SocialPage };
export type SocialScreen = { screen: "social"; appId: string; destination?: SocialDestination };

export function openSocialTarget(target: SocialActionDestination, current?: SocialScreen): SocialScreen {
  const page = current?.appId === target.appId ? current.destination : undefined;
  const destination: SocialDestination = target.kind === "profile"
    ? { page: "profile", id: target.profileId }
    : { page: "post", id: target.postId, back: (page?.page === "post" ? page.back : page) ?? { page: "feed" } };
  return { screen: "social", appId: target.appId, destination };
}
