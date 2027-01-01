import type { ContactCommandV1, ContactV1 } from "./game-package.ts";

type RevealedLink = Readonly<{ contactId: string; linkId: string }>;
export type StoryContactsV1 = Readonly<{
  availableContactIds: readonly string[];
  revealedLinks: readonly RevealedLink[];
}>;

// Keep first-discovery order for snapshots, independently of display order.
export function createContactDraft(contacts: readonly ContactV1[] = [], unlockContactIds: readonly string[] = []) {
  const available = new Set<string>();
  const revealed = new Map<string, RevealedLink>();
  const byId = new Map(contacts.map(contact => [contact.id, contact]));

  function reveal(contactId: string, linkId: string) {
    // The v1 ID alphabet excludes "/".
    const key = `${contactId}/${linkId}`;
    if (!revealed.has(key)) revealed.set(key, Object.freeze({ contactId, linkId }));
  }

  for (const contact of contacts) {
    if (contact.initially_available) available.add(contact.id);
    for (const link of contact.links ?? []) {
      if (link.initially_revealed) reveal(contact.id, link.id);
    }
  }

  for (const id of unlockContactIds) if (byId.has(id)) available.add(id);

  return {
    apply(command: ContactCommandV1): boolean {
      const contact = byId.get(command.contact_id);
      if (!contact) return false;
      if (command.type === "unlock_contact") available.add(contact.id);
      else {
        if (!contact.links?.some(link => link.id === command.link_id)) return false;
        reveal(contact.id, command.link_id);
      }
      return true;
    },
    snapshot(): StoryContactsV1 {
      return Object.freeze({
        availableContactIds: Object.freeze([...available]),
        revealedLinks: Object.freeze([...revealed.values()]),
      });
    },
    matches(value: StoryContactsV1): boolean {
      if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
      const { availableContactIds: ids, revealedLinks: links } = value;
      return Array.isArray(ids) && ids.length === available.size &&
        [...available].every((id, i) => ids[i] === id) &&
        Array.isArray(links) && links.length === revealed.size &&
        [...revealed.values()].every(({ contactId, linkId }, i) => {
          const pair = links[i];
          return pair?.contactId === contactId && pair.linkId === linkId && Object.keys(pair).length === 2;
        });
    },
  };
}
