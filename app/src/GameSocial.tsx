import { Fragment, useState, type ReactNode } from "react";
import type { PersistentSession } from "./persistent-session.ts";
import { formatStoryMinutes } from "./story-execution.ts";

type Destination = { page: "feed" | "catalog" } | { page: "profile"; id: string };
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

export function GameSocial({ appId, session, renderAttachment }: {
  appId: string;
  session: PersistentSession;
  renderAttachment: (postId: string, mediaId: string) => ReactNode;
}) {
  const [destination, setDestination] = useState<Destination>({ page: "feed" });
  const { catalog, feed } = session.getSocialView(appId);
  const profile = destination.page === "profile" ? catalog.find(({ id }) => id === destination.id) : undefined;
  const posts = destination.page === "feed" ? feed : feed.filter(({ profileId }) => profileId === profile?.id);

  function subscribe(profileId: string) {
    const { socialContextToken } = session.getView();
    if (socialContextToken) session.subscribeToSocialProfile({ appId, profileId, contextToken: socialContextToken });
  }

  return (
    <>
      <nav className="game-social-tabs" aria-label="Разделы соцсети">
        <button aria-pressed={destination.page === "feed"} onClick={() => setDestination({ page: "feed" })}>Лента</button>
        <button aria-pressed={destination.page !== "feed"} onClick={() => setDestination({ page: "catalog" })}>Профили</button>
      </nav>
      <section key={profile?.id ?? destination.page} className="home game-social"
        aria-label={destination.page === "feed" ? "Лента" : profile?.display_name ?? "Профили"}>
        {destination.page === "catalog" && (
          <>
            {catalog.length === 0 && <p>Пока нет доступных профилей.</p>}
            {catalog.map((entry) => (
              <button className="game-social-card" key={entry.id}
                onClick={() => setDestination({ page: "profile", id: entry.id })}>
                <ProfileName profile={entry} />
                {entry.description && <span>{entry.description}</span>}
                <small>{entry.subscribed ? "Вы подписаны" : "Нет подписки"}</small>
              </button>
            ))}
          </>
        )}
        {destination.page === "profile" && (
          <>
            <button onClick={() => setDestination({ page: "catalog" })}>Назад</button>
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
        {posts.map((post) => {
          const author = catalog.find(({ id }) => id === post.profileId);
          const time = formatStoryMinutes(post.publishedAtMinutes);
          return (
            <article key={post.postId} className="game-social-card">
              {author && <ProfileName profile={author} />}
              <time>День {time.day} · {time.hhmm}</time>
              {post.text !== undefined && <p>{post.text}</p>}
              {post.mediaIds.map((id) => <Fragment key={id}>{renderAttachment(post.postId, id)}</Fragment>)}
            </article>
          );
        })}
      </section>
    </>
  );
}
