import type { GamePackageV1, Language, ForwardedBlockV1 } from "./game-package.ts";

export function localeKey(...parts: string[]): string { return parts.join("/"); }
export const baseLanguage = (game: GamePackageV1): Language => game.manifest.base_language ?? "ru";
export const availableLanguages = (game: GamePackageV1): Language[] =>
  [baseLanguage(game), ...(game.manifest.translations ?? []).map(entry => entry.language)];

export function authorTextCatalog(game: GamePackageV1): Map<string, string> {
  const values = new Map<string, string>();
  const add = (value: string | undefined, ...key: string[]) => {
    if (value !== undefined) values.set(localeKey(...key), value);
  };
  const forwarded = (block: ForwardedBlockV1 | undefined, ...prefix: string[]) => {
    if (!block) return;
    add(block.source, ...prefix, "forwarded", "source");
    block.messages.forEach(line => {
      add(line.author, ...prefix, "forwarded", line.id, "author");
      add(line.text, ...prefix, "forwarded", line.id, "text");
    });
  };
  add(game.manifest.title, "game", "title");
  for (const item of game.manifest.start_points ?? []) add(item.title, "start", item.id, "title");
  for (const item of game.characters) add(item.display_name, "character", item.id, "display_name");
  for (const item of game.chats) add(item.title, "chat", item.id, "title");
  for (const item of game.contacts ?? []) add(item.description, "contact", item.id, "description");
  for (const item of game.media ?? []) add(item.gallery_group, "media", item.id, "gallery_group");
  for (const item of game.social?.apps ?? []) add(item.display_name, "app", item.id, "display_name");
  for (const item of game.social?.profiles ?? []) {
    add(item.display_name, "profile", item.id, "display_name");
    add(item.description, "profile", item.id, "description");
  }
  for (const post of game.social?.posts ?? []) {
    const key = ["post", post.id];
    add(post.text, ...key, "text");
    for (const item of post.comments ?? []) add(item.text, ...key, "comment", item.id, "text");
    for (const item of post.comment_options ?? []) add(item.text, ...key, "comment_option", item.id, "text");
    for (const node of post.comment_story?.nodes ?? []) {
      for (const item of node.replies) add(item.text, ...key, "node", node.id, "reply", item.id, "text");
      for (const item of node.options ?? []) add(item.text, ...key, "node", node.id, "option", item.id, "text");
    }
    if (post.poll) {
      add(post.poll.question, ...key, "poll", "question");
      for (const item of post.poll.options) add(item.text, ...key, "poll", item.id, "text");
    }
  }
  for (const chapter of game.chapters) for (const episode of chapter.episodes) for (const command of episode.commands) {
    if (command.type === "message") {
      const prefix = ["message", command.message_id];
      add(command.text, ...prefix, "text");
      forwarded(command.forwarded, ...prefix);
    } else if (command.type === "choice") {
      for (const item of command.options) {
        const prefix = ["message", item.message_id];
        add(item.text, ...prefix, "text");
        add(item.consequence_hint, ...prefix, "consequence_hint");
        forwarded(item.forwarded, ...prefix);
      }
    } else if (command.type === "poll") {
      const prefix = ["poll", command.message_id];
      add(command.question, ...prefix, "question");
      for (const item of command.options) {
        add(item.text, ...prefix, item.id, "text");
        add(item.consequence_hint, ...prefix, item.id, "consequence_hint");
      }
    }
  }
  return values;
}

export function translatedText(game: GamePackageV1, language: Language, original: string, ...key: string[]): string {
  const dictionary = game.translations?.[language];
  const id = localeKey(...key);
  const value = dictionary && Object.prototype.hasOwnProperty.call(dictionary, id) ? dictionary[id] : undefined;
  return value?.trim() ? value : original;
}

export function localeCoverage(game: GamePackageV1, language: Language) {
  const catalog = authorTextCatalog(game), dictionary = game.translations?.[language] ?? {};
  const missing = [...catalog.keys()].filter(key => language !== baseLanguage(game) &&
    (!Object.prototype.hasOwnProperty.call(dictionary, key) || !dictionary[key]?.trim()));
  return { total: catalog.size, translated: catalog.size - missing.length, missing };
}

export function playerPlaceholderCount(text: string): number {
  return [...text.matchAll(/\{player_name\}/g)].length;
}
