import type { GamePackageV1, Language, ForwardedBlockV1 } from "./game-package.ts";
import { translatedText } from "./author-locale.ts";
import type { getAccessibleSocialPost, getSocialFeed } from "./story-social.ts";

type FeedPost = ReturnType<typeof getSocialFeed>[number];
type DetailPost = NonNullable<ReturnType<typeof getAccessibleSocialPost>>;
export function localizeForwarded(game: GamePackageV1, language: Language, messageId: string, block: ForwardedBlockV1): ForwardedBlockV1 {
  const text = (value: string, ...key: string[]) => translatedText(game, language, value, "message", messageId, "forwarded", ...key);
  return { ...(block.source === undefined ? {} : { source: text(block.source, "source") }),
    messages: block.messages.map(row => ({ ...row, author: text(row.author, row.id, "author"), text: text(row.text, row.id, "text") })) };
}
export function localizeProfile<T extends { id: string; display_name: string; description?: string }>(game: GamePackageV1, language: Language, profile: T): T {
  return { ...profile, display_name: translatedText(game, language, profile.display_name, "profile", profile.id, "display_name"),
    ...(profile.description === undefined ? {} : { description: translatedText(game, language, profile.description,"profile",profile.id,"description") }) };
}
export function localizePost(game: GamePackageV1, language: Language, post: FeedPost): FeedPost {
  const text = (value: string, ...key: string[]) => translatedText(game, language, value, "post", post.postId, ...key);
  const poll = post.poll && { ...post.poll, question: text(post.poll.question, "poll", "question"),
    options: post.poll.options.map(option => ({ ...option, text: text(option.text,"poll",option.id,"text") })),
    ...(post.poll.result ? { result: { ...post.poll.result, options: post.poll.result.options.map(option => ({ ...option,text:text(option.text,"poll",option.id,"text") })) } } : {}) };
  return { ...post, ...(post.text === undefined ? {} : { text: text(post.text,"text") }), ...(poll ? { poll } : {}) };
}
export function localizePostDetail(game: GamePackageV1, language: Language, post: DetailPost): DetailPost {
  const text = (value: string, ...key: string[]) => translatedText(game, language, value, "post", post.postId, ...key);
  const comments = post.comments.map(comment => {
    const parts = comment.key.split("/").slice(1);
    const key = parts[0] === "static" ? ["comment",parts[1],"text"]
      : parts[0] === "initial" ? ["comment_option",parts[1],"text"]
      : ["node",parts[1],parts[2] === "choice" ? "option" : "reply",parts[3],"text"];
    return { ...comment, text: text(comment.text,...key),
      ...(comment.kind === "author" ? { author: localizeProfile(game,language,comment.author) } : {}) };
  });
  const pending = post.commentStory?.status === "waiting" ? post.commentStory.nodeId : undefined;
  return { ...post,...localizePost(game,language,post), comments, commentOptions: post.commentOptions.map(option =>
    ({ ...option,text:text(option.text,...(pending ? ["node",pending,"option",option.id,"text"] : ["comment_option",option.id,"text"])) })) };
}
export function localizePoll<T extends { message_id: string; question: string; options: readonly { id: string; text: string; consequence_hint?: string }[] }>(game: GamePackageV1, language: Language, poll: T): T {
  const text = (value: string, ...key: string[]) => translatedText(game, language, value, "poll", poll.message_id, ...key);
  return { ...poll, question: text(poll.question,"question"), options: poll.options.map(option=>({
    ...option,text:text(option.text,option.id,"text"),...(option.consequence_hint === undefined ? {} : { consequence_hint:text(option.consequence_hint,option.id,"consequence_hint") }),
  })) };
}
