import { useUILocale } from "./ui-locale.tsx";
import { Fragment, useState, type ReactNode } from "react";
import { Avatar } from "./PhoneCards.tsx";
import type { GameMediaResolver, LocalImageResource } from "./game-media.ts";
import type { PersistentSession } from "./persistent-session.ts";
import { formatStoryMinutes } from "./story-execution.ts";

import type { SocialDestination } from "./social-navigation.ts";

type Post = NonNullable<ReturnType<PersistentSession["getSocialPost"]>>;
type Profile = ReturnType<PersistentSession["getSocialView"]>["catalog"][number];

type ResolveAvatar = GameMediaResolver["resolveSocialAvatar"];
type PublicIdentity = Pick<Profile, "display_name" | "handle">;

function ProfileName({ profile, image, formatText }: { profile?: PublicIdentity; image?: LocalImageResource; formatText: (text: string) => string }) {
  const { t } = useUILocale();
  return (
    <span className="game-social-identity">
      <Avatar image={image} />
      <span className="game-social-name">
        <strong>{profile ? formatText(profile.display_name) : t("Вы")}</strong>
        {profile && <small>@{profile.handle}</small>}
      </span>
    </span>
  );
}

export function SocialPollCard({ poll, vote, formatText }: {
  poll: NonNullable<Post["poll"]>; vote?: (optionId: string) => boolean; formatText: (text: string) => string;
}) {
  const { t } = useUILocale();
  const [rejected, setRejected] = useState(false);
  return <section className="game-social-poll" aria-label={t("Опрос")}>
    <strong>{formatText(poll.question)}</strong>
    {poll.result ? <>
      <ul className="game-social-poll-results">
        {poll.result.options.map(option => <li key={option.id} data-selected={option.id === poll.result!.selectedOptionId}>
          <div><span>{formatText(option.text)}{option.id === poll.result!.selectedOptionId && <small>{" " + t("· Ваш голос") + ""}</small>}</span>
            <strong>{option.votes}</strong></div>
          <progress value={option.votes} max={poll.result!.total} aria-label={formatText(option.text)} />
        </li>)}
      </ul>
      <small role="status">{"" + t("Всего голосов:") + " "}{poll.result.total}</small>
    </> : vote ? <div className="game-social-poll-options">
      {poll.options.map(({ id, text }) => <button key={id} type="button" onClick={event => {
        if (event.detail <= 1) setRejected(!vote(id));
      }}>{formatText(text)}</button>)}
      {rejected && <small role="status">{"" + t("Не удалось проголосовать.") + ""}</small>}
    </div> : <ul className="game-social-poll-preview">{poll.options.map(({ id, text }) => <li key={id}>{formatText(text)}</li>)}</ul>}
  </section>;
}

function PostCard({ post, author, resolveAvatar, open, like, renderAttachment, formatText, vote }: {
  formatText: (text: string) => string;
  post: ReturnType<PersistentSession["getSocialView"]>["feed"][number];
  author: Profile | undefined;
  resolveAvatar: ResolveAvatar;
  open?: () => void;
  vote?: (optionId: string) => boolean;
  like: () => void;
  renderAttachment: (postId: string, mediaId: string) => ReactNode;
}) {
  const { t } = useUILocale();
  const { day, hhmm } = formatStoryMinutes(post.publishedAtMinutes);
  const attachments = post.mediaIds.flatMap(id => {
    const node = renderAttachment(post.postId, id);
    return node ? [<Fragment key={id}>{node}</Fragment>] : [];
  });
  return (
    <article className="game-social-card game-social-post">
      <header className="game-social-post-heading">
        {author && <ProfileName profile={author} image={resolveAvatar(author.id)} formatText={formatText} />}
        <time dateTime={hhmm}>{"" + t("День") + " "}{day} · {hhmm}</time>
      </header>
      {attachments.length > 0 && <div className="game-social-media">{attachments}</div>}
      {post.text !== undefined && <p>{formatText(post.text)}</p>}
      {post.poll && <SocialPollCard poll={post.poll} vote={vote} formatText={formatText} />}
      <div className="game-social-actions">
        <button type="button" className="game-social-like" aria-pressed={post.liked}
          onClick={(event) => { if (event.detail <= 1) like(); }}>
          <span aria-hidden="true">{post.liked ? "♥" : "♡"}</span>{"" + t("Нравится") + ""}</button>
        {open && (
          <button type="button" onClick={open} aria-label={post.text || post.poll ? t("Открыть публикацию: {0}", formatText(post.text ?? post.poll!.question)) : t("Открыть публикацию")}>
            <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm2 5h10M7 13h6" />
            </svg>{"" + t("Публикация") + ""}</button>
        )}
      </div>
    </article>
  );
}

function SocialBack({ back }: { back: () => void }) {
  const { t } = useUILocale();
  return <button type="button" className="game-social-back" aria-label={t("Назад")} onClick={back}>
    <span aria-hidden="true">‹</span>{"" + t("Назад") + ""}</button>;
}

function PostComments({ post, resolveAvatar, submit, formatText }: { post: Post; resolveAvatar: ResolveAvatar; submit: (optionId: string) => boolean; formatText: (text: string) => string }) {
  const { t } = useUILocale();
  const [rejected, setRejected] = useState(false);
  if (!post.comments.length && !post.commentOptions.length) return null;

  return (
    <section className="game-social-comments" aria-label={t("Комментарии")}>
      <h2>{"" + t("Комментарии") + ""}</h2>
      {post.comments.length > 0 && (
        <ol>
          {post.comments.map((comment) => (
            <li key={comment.key} className={comment.kind === "player" ? "game-social-comment-player" : undefined}>
              <ProfileName formatText={formatText} profile={comment.kind === "author" ? comment.author : undefined}
                image={comment.kind === "author" ? resolveAvatar(comment.author.id) : undefined} />
              <p>{formatText(comment.text)}</p>
            </li>
          ))}
        </ol>
      )}
      {post.commentOptions.length > 0 && (
        <div className="game-social-comment-options">
          {post.commentOptions.map(({ id, text }) => (
            <button type="button" key={id} onClick={(event) => {
              if (event.detail <= 1) setRejected(!submit(id));
            }}>{formatText(text)}</button>
          ))}
        </div>
      )}
      {rejected && <p role="status">{"" + t("Не удалось отправить комментарий. Попробуйте позже.") + ""}</p>}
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
  const { t } = useUILocale();
  const { catalog, feed } = session.getSocialView(appId);
  const formatText = session.renderText;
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
      <>
        <nav className="game-social-tabs" aria-label={t("Навигация по публикации")}>
          <SocialBack back={() => navigate(destination.back)} />
        </nav>
        <section key={destination.id} className="home game-social" aria-label={t("Публикация")}>
          {openedPost ? (
            <>
              <PostCard formatText={formatText} resolveAvatar={resolveAvatar} post={openedPost} author={catalog.find(({ id }) => id === openedPost.profileId)}
                like={() => like(openedPost)} renderAttachment={renderAttachment} vote={optionId => !!contextToken && session.voteSocialPoll({ appId, postId: openedPost.postId, optionId, contextToken })} />
              <PostComments formatText={formatText} resolveAvatar={resolveAvatar} post={openedPost} submit={(optionId) => submit(openedPost, optionId)}
                key={openedPost.commentStory?.status === "waiting" ? openedPost.commentStory.nodeId : openedPost.comments.find(({ kind }) => kind === "player")?.key ?? ""} />
            </>
          ) : <p>{"" + t("Публикация пока недоступна.") + ""}</p>}
        </section>
      </>
    );
  }

  return (
    <>
      <nav className="game-social-tabs" aria-label={t("Разделы соцсети")}>
        {destination.page === "profile" && <SocialBack back={() => navigate({ page: "catalog" })} />}
        <button type="button" aria-pressed={destination.page === "feed"} onClick={() => navigate({ page: "feed" })}>{"" + t("Лента") + ""}</button>
        <button type="button" aria-pressed={destination.page !== "feed"} onClick={() => navigate({ page: "catalog" })}>{"" + t("Профили") + ""}</button>
      </nav>
      <section key={profile?.id ?? destination.page} className="home game-social"
        aria-label={destination.page === "feed" ? t("Лента") : (profile ? formatText(profile.display_name) : t("Профили"))}>
        {destination.page === "catalog" && (
          <>
            {catalog.length === 0 && <p>{"" + t("Пока нет доступных профилей.") + ""}</p>}
            {catalog.map((entry) => (
              <button type="button" className="game-social-card game-social-profile-row" key={entry.id}
                onClick={() => navigate({ page: "profile", id: entry.id })}>
                <ProfileName formatText={formatText} profile={entry} image={resolveAvatar(entry.id)} />
                {entry.description && <span className="game-social-profile-description">{formatText(entry.description)}</span>}
                <small className="game-social-subscription" data-subscribed={entry.subscribed}>
                  {entry.subscribed ? t("Вы подписаны") : t("Нет подписки")}
                </small>
              </button>
            ))}
          </>
        )}
        {destination.page === "profile" && (
          <>
            {profile ? (
              <div className="game-social-card game-social-profile">
                <ProfileName formatText={formatText} profile={profile} image={resolveAvatar(profile.id)} />
                {profile.description && <p>{formatText(profile.description)}</p>}
                {profile.subscribed
                  ? <small className="game-social-subscription" data-subscribed="true" role="status">{"" + t("Вы подписаны") + ""}</small>
                  : <button type="button" onClick={() => subscribe(profile.id)}>{"" + t("Подписаться") + ""}</button>}
              </div>
            ) : <p>{"" + t("Профиль пока недоступен.") + ""}</p>}
          </>
        )}
        {posts.length === 0 && destination.page === "feed" && <p>{"" + t("В ленте пока нет публикаций.") + ""}</p>}
        {posts.length === 0 && profile?.subscribed && <p>{"" + t("Пока нет публикаций.") + ""}</p>}
        {posts.map((post) => (
          <PostCard formatText={formatText} resolveAvatar={resolveAvatar} key={post.postId} post={post} author={catalog.find(({ id }) => id === post.profileId)}
            like={() => like(post)} renderAttachment={renderAttachment}
            open={() => {
              if (session.getSocialPost(appId, post.postId)) navigate({ page: "post", id: post.postId, back: destination });
            }} />
        ))}
      </section>
    </>
  );
}
