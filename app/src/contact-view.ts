import type { GameMediaResolver, LocalImageResource } from "./game-media.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import type { ContactLinkV1, ContactV1 } from "./game-package.ts";
import { isValidStoryState, type StoryStateV1 } from "./story-execution.ts";
import { isAvailableSocialProfile } from "./story-social.ts";
import { getCharacterDisplayName, renderPlayerText } from "./player-name.ts";

type Destination = Readonly<
  | { type: "chat"; chatId: string }
  | { type: "social_profile"; appId: string; profileId: string }
>;
type PublicLink = Readonly<{ id: string; title: string; destination: Destination }>;
type PublicContact = Readonly<{
  id: string;
  displayName: string;
  description: string;
  avatar?: LocalImageResource;
  links: readonly PublicLink[];
}>;

function visibleLink(game: ValidatedGamePackageV1, state: StoryStateV1, contact: ContactV1,
  link: ContactLinkV1): PublicLink | undefined {
  if (!state.contacts.revealedLinks.some(pair => pair.contactId === contact.id && pair.linkId === link.id)) return;
  const id = link.id;
  if (link.type === "chat") {
    const chat = game.chats.find(entry => entry.id === link.chat_id);
    if (!chat?.member_ids.includes(contact.character_id) || !state.availableChatIds.includes(chat.id)) return;
    return Object.freeze({ id, title: renderPlayerText(game, state, chat.title), destination: Object.freeze({ type: "chat", chatId: chat.id }) });
  }
  if (!isAvailableSocialProfile(game.social, state.social, link.app_id, link.profile_id)) return;
  const profile = game.social?.profiles.find(entry => entry.id === link.profile_id);
  if (!profile || (profile.character_id !== undefined && profile.character_id !== contact.character_id)) return;
  return Object.freeze({
    id, title: renderPlayerText(game, state, profile.display_name),
    destination: Object.freeze({ type: "social_profile", appId: link.app_id, profileId: profile.id }),
  });
}

export function getContactView(game: ValidatedGamePackageV1, state: StoryStateV1,
  media?: Pick<GameMediaResolver, "resolveContactAvatars">) {
  const contacts: PublicContact[] = [];
  if (game.contacts && isValidStoryState(game, state)) {
    const avatars = media?.resolveContactAvatars(state);
    for (const contact of game.contacts) {
      if (!state.contacts.availableContactIds.includes(contact.id)) continue;
      const links: PublicLink[] = [];
      for (const link of contact.links ?? []) {
        const entry = visibleLink(game, state, contact, link);
        if (entry) links.push(entry);
      }
      const avatar = avatars?.get(contact.id);
      contacts.push(Object.freeze({
        id: contact.id, displayName: getCharacterDisplayName(game, state, contact.character_id)!, description: renderPlayerText(game, state, contact.description),
        ...(avatar ? { avatar } : {}), links: Object.freeze(links),
      }));
    }
  }
  return Object.freeze({ configured: game.contacts !== undefined, contacts: Object.freeze(contacts) });
}

export function getContactDestination(game: ValidatedGamePackageV1, state: StoryStateV1,
  contactId: string, linkId: string): Destination | undefined {
  if (!isValidStoryState(game, state) || !state.contacts.availableContactIds.includes(contactId)) return;
  const contact = game.contacts?.find(entry => entry.id === contactId);
  const link = contact?.links?.find(entry => entry.id === linkId);
  if (contact && link) return visibleLink(game, state, contact, link)?.destination;
}
