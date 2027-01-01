import { useUILocale } from "./ui-locale.tsx";
import type { ForwardedBlockV1 } from "./game-package.ts";
import { useState } from "react";
import type { LocalImageResource } from "./game-media.ts";
import type { PersistentSession } from "./persistent-session.ts";
import type { PollResultV1 } from "./story-polls.ts";

type Contacts = ReturnType<PersistentSession["getContactView"]>;
type Poll = NonNullable<ReturnType<PersistentSession["getView"]>["poll"]>;

function AvatarImage({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : <img src={url} alt="" draggable={false} onError={() => setFailed(true)} />;
}

export function Avatar({ image }: { image?: LocalImageResource }) {
  return <span className="game-avatar" aria-hidden="true">
    {image && <AvatarImage key={image.url} url={image.url} />}
  </span>;
}

const appIcons = {
  messenger: <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm2 5h10M7 13h6" />,
  gallery: <>
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <circle cx="8" cy="9" r="1.5" />
    <path d="m3.5 17 4-4 3 3 5-6 5 6" />
  </>,
  contacts: <>
    <rect x="5" y="3" width="15" height="18" rx="3" />
    <circle cx="12.5" cy="9" r="2" />
    <path d="M9 16c0-3.5 7-3.5 7 0M3 8h2M3 16h2" />
  </>,
  settings: <>
    <path d="M5 4v10m0 4v2M12 4v3m0 4v9M19 4v8m0 4v4" />
    <circle cx="5" cy="16" r="2" /><circle cx="12" cy="9" r="2" /><circle cx="19" cy="14" r="2" />
  </>,
  social: <>
    <rect x="3" y="5" width="18" height="14" rx="3" />
    <circle cx="12" cy="12" r="3" />
    <path d="M16.5 8.5h1" />
  </>,
  socialAlt: <>
    <rect x="3" y="4" width="13" height="13" rx="2" />
    <path d="M8 20h11a2 2 0 0 0 2-2V9m-15 4 2-2 2 2 3-4" />
  </>,
};

export function AppTile({ icon, label, open, unread = false }: { icon: keyof typeof appIcons; label: string; open: () => void; unread?: boolean }) {
  const { t } = useUILocale();
  return <button type="button" className="game-app-tile" onClick={open}
    aria-label={unread ? t("{0} · Новые публикации", label) : undefined}>
    <span className="game-app-icon" data-icon={icon} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" focusable="false">
        {appIcons[icon]}
      </svg>
      {unread && <span className="game-app-unread" />}
    </span>
    <span>{label}</span>
  </button>;
}

export function ContactsIcon({ configured, open }: { configured: boolean; open: () => void }) {
  const { t } = useUILocale();
  return configured ? <AppTile icon="contacts" label={t("Контакты")} open={open} /> : null;
}

export function ContactList({ contacts, open }: {
  contacts: Contacts["contacts"];
  open: (contactId: string, linkId: string) => void;
}) {
  const { t } = useUILocale();
  return <section className="home game-contacts" aria-label={t("Список контактов")}>
    {!contacts.length && <p className="game-contacts-empty">{"" + t("Пока нет доступных контактов") + ""}</p>}
    {contacts.map(contact => (
      <article key={contact.id}>
        <Avatar image={contact.avatar} />
        <div className="game-contact-details">
          <h2>{contact.displayName}</h2>
          {contact.description && <p>{contact.description}</p>}
          {contact.links.length > 0 && <div className="game-contact-actions">
            {contact.links.map(link => (
              <button type="button" key={link.id} onClick={() => open(contact.id, link.id)}>
                {link.destination.type === "chat" ? t("Чат") : t("Профиль")} · {link.title}
              </button>
            ))}
          </div>}
        </div>
      </article>
    ))}
  </section>;
}

export function PollPrompt({ poll, sender, avatar, hints, vote, formatText = (text) => text }: {
  formatText?: (text: string) => string;
  poll: Poll; sender: string; avatar?: LocalImageResource; hints: boolean; vote: PersistentSession["selectPollOption"];
}) {
  const { t } = useUILocale();
  return <footer className="game-replies game-poll" aria-label={t("Голосование")}>
    <small className="game-avatar-label game-poll-author"><Avatar image={avatar} />{"" + t("Голосование ·") + " "}{sender}</small>
    <strong>{formatText(poll.question)}</strong>
    {poll.options.map(option => (
      <button key={option.id} onClick={() => vote({
        cursor: poll.cursor, contextToken: poll.contextToken, chatId: poll.chat_id,
        messageId: poll.message_id, optionId: option.id,
      })}>
        {formatText(option.text)}
        {hints && option.consequence_hint && <small className="game-reply-hint">{formatText(option.consequence_hint)}</small>}
      </button>
    ))}
  </footer>;
}

export function PollResult({ result, formatText = (text) => text }: { result: PollResultV1; formatText?: (text: string) => string }) {
  const { t } = useUILocale();
  return <div className="game-poll">
    <strong>{formatText(result.question)}</strong>
    {result.options.map(option => (
      <div className="game-poll-result" key={option.id}>
        <div className="game-poll-tally">
          <span>{formatText(option.text)}</span>
          <strong>{result.counts[option.id]}</strong>
        </div>
        {option.id === result.pollOptionId && <small>{"" + t("Ваш голос") + ""}</small>}
        {option.id === result.winnerId && <b>{"" + t("Победитель") + ""}</b>}
      </div>
    ))}
  </div>;
}

type ChatMessage = ReturnType<PersistentSession["getChatHistory"]>[number];

export function ForwardedMessages({ block, formatText = text => text }: { block: ForwardedBlockV1; formatText?: (text: string) => string }) {
  const { t } = useUILocale();
  return <div className="game-forwarded">
    <strong>{"" + t("Пересланные сообщения") + ""}</strong>
    {block.source && <small>{formatText(block.source)}</small>}
    {block.messages.map(row => <div className="game-forwarded-row" key={row.id}>
      <strong>{formatText(row.author)}</strong>
      <p>{formatText(row.text)}</p>
    </div>)}
  </div>;
}

export function MessageBody({ message, reveal, formatText = text => text, characterName }: { message: ChatMessage; reveal: () => void; formatText?: (text: string) => string; characterName?: (id: string) => string | undefined }) {
  const { t } = useUILocale();
  return <>
    {message.text !== undefined && <p className={message.deleted ? "game-deleted-message" : undefined}>{message.deleted ? t("Сообщение удалено") : formatText(message.text)}</p>}
    {!message.deleted && message.forwarded && <ForwardedMessages block={message.forwarded} formatText={formatText} />}
    {message.deleted && message.canReveal && (
      <button className="game-reveal" onClick={reveal}>{"" + t("Посмотреть удалённое сообщение") + ""}</button>
    )}
    {!!message.reactions?.length && (
      <div className="game-reactions">
        {message.reactions.map(({ actorId, displayName, emoji }) =>
          <span className="game-reaction" key={actorId}>{emoji} {characterName?.(actorId) ?? formatText(displayName)}</span>
        )}
      </div>
    )}
  </>;
}
