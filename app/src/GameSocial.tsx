import { Fragment, useState, type ReactNode } from "react";
import { Avatar } from "./PhoneCards.tsx";
import type { GameMediaResolver, LocalImageResource } from "./game-media.ts";
import type { PersistentSession } from "./persistent-session.ts";
import { formatStoryMinutes } from "./story-execution.ts";

import type { SocialDestination } from "./social-navigation.ts";

type Post = NonNullable<ReturnType<PersistentSession["getSocialPost"]>>;
type Profile = ReturnType<PersistentSession["getSocialView"]>["catalog"][number];

type ResolveAvatar = GameMediaResolver["resolveSocialAvatar"];

function ProfileName({ profile, image }: { profile: Profile; image?: LocalImageResource }) {
  return (
    <span className="game-social-identity">
      <Avatar image={image} />
      <span><strong>{profile.display_name}</strong><small>@{profile.handle}</small></span>
    </span>
  );
}

function PostCard({ post, author, resolveAvatar, open, like, renderAttachment }: {
  post: ReturnType<PersistentSession["getSocialView"]>["feed"][number];
  author: Profile | undefined;
  resolveAvatar: ResolveAvatar;
  open?: () => void;
  like: () => void;
  renderAttachment: (postId: string, mediaId: string) => ReactNode;
}) {
  const time = formatStoryMinutes(post.publishedAtMinutes);
  return (
    <article className="game-social-card">
      {author && <ProfileName profile={author} image={resolveAvatar(author.id)} />}
      <time>День {time.day} · {time.hhmm}</time>
      {post.text !== undefined && <p>{post.text}</p>}
      {post.mediaIds.map((id) => <Fragment key={id}>{renderAttachment(post.postId, id)}</Fragment>)}
      <button className="game-social-like" aria-pressed={post.liked}
        onClick={(event) => { if (event.detail <= 1) like(); }}>
        {post.liked ? "♥" : "♡"} Нравится
      </button>
      {open && <button onClick={open} aria-label={post.text ? `Открыть публикацию: ${post.text}` : "Открыть публикацию"}>
        Открыть публикацию
      </button>}
    </article>
  );
}

function PostComments({ post, resolveAvatar, submit }: { post: Post; resolveAvatar: ResolveAvatar; submit: (optionId: string) => boolean }) {
  const [rejected, setRejected] = useState(false);
  if (!post.comments.length && !post.commentOptions.length) return null;

  return (
    <section className="game-social-comments" aria-label="Комментарии">
      <h2>Комментарии</h2>
      {post.comments.length > 0 && (
        <ol>
          {post.comments.map((comment) => (
            <li key={comment.key} className={comment.kind === "player" ? "game-social-comment-player" : undefined}>
              <span className="game-avatar-label">
                <Avatar image={comment.kind === "author" ? resolveAvatar(comment.author.id) : undefined} />
                <span>
                  <strong>{comment.kind === "player" ? "Вы" : comment.author.display_name}</strong>
                  {comment.kind === "author" && <small> @{comment.author.handle}</small>}
                </span>
              </span>
              <p>{comment.text}</p>
            </li>
          ))}
        </ol>
      )}
      {post.commentOptions.map(({ id, text }) => (
        <button key={id} onClick={(event) => {
          if (event.detail <= 1) setRejected(!submit(id));
        }}>{text}</button>
      ))}
      {rejected && <p role="status">Не удалось отправить комментарий. Попробуйте позже.</p>}
    </section>
  );
}

export function GameSocial({ appId, destination = { page: "feed" }, navigate, openedPost, contextToken, session, resolveAvatar, renderAttachment }: {
  appId: string;
  destination?: SocialDestination;
  navigate: (destination: SocialDestination) => void;
  openedPost?: Post;
  contextToken?: symbol;
  session: PersistentSession;
  resolveAvatar: ResolveAvatar;
  renderAttachment: (postId: string, mediaId: string) => ReactNode;
}) {
  const { catalog, feed } = session.getSocialView(appId);
  const profile = destination.page === "profile" ? catalog.find(({ id }) => id === destination.id) : undefined;
  const posts = destination.page === "feed" ? feed : profile ? feed.filter(({ profileId }) => profileId === profile.id) : [];

  function subscribe(profileId: string) {
    const { socialContextToken } = session.getView();
    if (socialContextToken) session.subscribeToSocialProfile({ appId, profileId, contextToken: socialContextToken });
  }

  function like(post: Pick<Post, "postId" | "liked">) {
    if (contextToken) session.setSocialPostLiked({ appId, postId: post.postId, liked: !post.liked, contextToken });
  }

  function submit(post: Post, optionId: string): boolean {
    if (!contextToken) return false;
    const action = { appId, postId: post.postId, optionId, contextToken };
    const result = post.commentStory?.status === "waiting"
      ? session.continueSocialCommentStory({ ...action, nodeId: post.commentStory.nodeId })
      : session.submitSocialComment(action);
    return result.status === "applied";
  }

  if (destination.page === "post") {
    return (
      <section key={destination.id} className="home game-social" aria-label="Публикация">
        <button onClick={() => navigate(destination.back)}>Назад</button>
        {openedPost ? (
          <>
            <PostCard resolveAvatar={resolveAvatar} post={openedPost} author={catalog.find(({ id }) => id === openedPost.profileId)}
              like={() => like(openedPost)} renderAttachment={renderAttachment} />
            <PostComments resolveAvatar={resolveAvatar} post={openedPost} submit={(optionId) => submit(openedPost, optionId)}
              key={openedPost.commentStory?.status === "waiting" ? openedPost.commentStory.nodeId : openedPost.comments.find(({ kind }) => kind === "player")?.key ?? ""} />
          </>
        ) : <p>Публикация пока недоступна.</p>}
      </section>
    );
  }

  return (
    <>
      <nav className="game-social-tabs" aria-label="Разделы соцсети">
        <button aria-pressed={destination.page === "feed"} onClick={() => navigate({ page: "feed" })}>Лента</button>
        <button aria-pressed={destination.page !== "feed"} onClick={() => navigate({ page: "catalog" })}>Профили</button>
      </nav>
      <section key={profile?.id ?? destination.page} className="home game-social"
        aria-label={destination.page === "feed" ? "Лента" : profile?.display_name ?? "Профили"}>
        {destination.page === "catalog" && (
          <>
            {catalog.length === 0 && <p>Пока нет доступных профилей.</p>}
            {catalog.map((entry) => (
              <button className="game-social-card" key={entry.id}
                onClick={() => navigate({ page: "profile", id: entry.id })}>
                <ProfileName profile={entry} image={resolveAvatar(entry.id)} />
                {entry.description && <span>{entry.description}</span>}
                <small>{entry.subscribed ? "Вы подписаны" : "Нет подписки"}</small>
              </button>
            ))}
          </>
        )}
        {destination.page === "profile" && (
          <>
            <button onClick={() => navigate({ page: "catalog" })}>Назад</button>
            {profile ? (
              <div className="game-social-card">
                <ProfileName profile={profile} image={resolveAvatar(profile.id)} />
                {profile.description && <p>{profile.description}</p>}
                <button disabled={profile.subscribed} onClick={() => subscribe(profile.id)}>
                  {profile.subscribed ? "Вы подписаны" : "Подписаться"}
                </button>
              </div>
            ) : <p>Профиль пока недоступен.</p>}
          </>
        )}
        {posts.length === 0 && destination.page === "feed" && <p>Здесь появятся посты профилей, на которые вы подпишетесь.</p>}
        {posts.length === 0 && profile?.subscribed && <p>Здесь пока нет публикаций.</p>}
        {posts.map((post) => (
          <PostCard resolveAvatar={resolveAvatar} key={post.postId} post={post} author={catalog.find(({ id }) => id === post.profileId)}
            like={() => like(post)} renderAttachment={renderAttachment}
            open={() => {
              if (session.getSocialPost(appId, post.postId)) navigate({ page: "post", id: post.postId, back: destination });
            }} />
        ))}
      </section>
    </>
  );
}
