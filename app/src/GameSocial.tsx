import { Fragment, type ReactNode } from "react";
import type { PersistentSession } from "./persistent-session.ts";
import { formatStoryMinutes } from "./story-execution.ts";

import type { SocialDestination } from "./social-navigation.ts";

type Post = NonNullable<ReturnType<PersistentSession["getSocialPost"]>>;
type Profile = ReturnType<PersistentSession["getSocialView"]>["catalog"][number];

function ProfileName({ profile }: { profile: Profile }) {
  const initials = profile.display_name.trim().split(/\s+/u).slice(0, 2)
    .map((word) => [...word][0]?.toLocaleUpperCase()).join("");

  return (
    <span className="game-social-identity">
      <span className="game-social-avatar" aria-hidden="true">{initials}</span>
      <span><strong>{profile.display_name}</strong><small>@{profile.handle}</small></span>
    </span>
  );
}

function PostCard({ post, author, open, renderAttachment }: {
  post: ReturnType<PersistentSession["getSocialView"]>["feed"][number];
  author: Profile | undefined;
  open?: () => void;
  renderAttachment: (postId: string, mediaId: string) => ReactNode;
}) {
  const time = formatStoryMinutes(post.publishedAtMinutes);
  return (
    <article className="game-social-card">
      {author && <ProfileName profile={author} />}
      <time>День {time.day} · {time.hhmm}</time>
      {post.text !== undefined && <p>{post.text}</p>}
      {post.mediaIds.map((id) => <Fragment key={id}>{renderAttachment(post.postId, id)}</Fragment>)}
      {open && <button onClick={open} aria-label={post.text ? `Открыть публикацию: ${post.text}` : "Открыть публикацию"}>
        Открыть публикацию
      </button>}
    </article>
  );
}

export function GameSocial({ appId, destination = { page: "feed" }, navigate, openedPost, session, renderAttachment }: {
  appId: string;
  destination?: SocialDestination;
  navigate: (destination: SocialDestination) => void;
  openedPost?: Post;
  session: PersistentSession;
  renderAttachment: (postId: string, mediaId: string) => ReactNode;
}) {
  const { catalog, feed } = session.getSocialView(appId);
  const profile = destination.page === "profile" ? catalog.find(({ id }) => id === destination.id) : undefined;
  const posts = destination.page === "feed" ? feed : profile ? feed.filter(({ profileId }) => profileId === profile.id) : [];

  function subscribe(profileId: string) {
    const { socialContextToken } = session.getView();
    if (socialContextToken) session.subscribeToSocialProfile({ appId, profileId, contextToken: socialContextToken });
  }

  if (destination.page === "post") {
    return (
      <section key={destination.id} className="home game-social" aria-label="Публикация">
        <button onClick={() => navigate(destination.back)}>Назад</button>
        {openedPost ? <PostCard post={openedPost} author={catalog.find(({ id }) => id === openedPost.profileId)}
          renderAttachment={renderAttachment} /> : <p>Публикация пока недоступна.</p>}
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
                <ProfileName profile={entry} />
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
                <ProfileName profile={profile} />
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
          <PostCard key={post.postId} post={post} author={catalog.find(({ id }) => id === post.profileId)}
            renderAttachment={renderAttachment}
            open={() => {
              if (session.getSocialPost(appId, post.postId)) navigate({ page: "post", id: post.postId, back: destination });
            }} />
        ))}
      </section>
    </>
  );
}
