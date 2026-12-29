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

export function ContactsIcon({ configured, open }: { configured: boolean; open: () => void }) {
  return configured ? <button onClick={open}><span aria-hidden="true">☷</span> Контакты</button> : null;
}

export function ContactList({ contacts, open }: {
  contacts: Contacts["contacts"];
  open: (contactId: string, linkId: string) => void;
}) {
  return <section className="home game-contacts">
    {!contacts.length && <p>Пока нет доступных контактов</p>}
    {contacts.map(contact => (
      <article key={contact.id}>
        <strong>
          <Avatar image={contact.avatar} />
          {contact.displayName}
        </strong>
        <p>{contact.description}</p>
        {contact.links.map(link => (
          <button key={link.id} onClick={() => open(contact.id, link.id)}>
            {link.destination.type === "chat" ? "Чат" : "Профиль"} · {link.title}
          </button>
        ))}
      </article>
    ))}
  </section>;
}

export function PollPrompt({ poll, sender, avatar, hints, vote }: {
  poll: Poll; sender: string; avatar?: LocalImageResource; hints: boolean; vote: PersistentSession["selectPollOption"];
}) {
  return <footer className="game-replies game-poll" aria-label="Голосование">
    <small className="game-avatar-label"><Avatar image={avatar} />Голосование · {sender}</small>
    <strong>{poll.question}</strong>
    {poll.options.map(option => (
      <button key={option.id} onClick={() => vote({
        cursor: poll.cursor, contextToken: poll.contextToken, chatId: poll.chat_id,
        messageId: poll.message_id, optionId: option.id,
      })}>
        {option.text}
        {hints && option.consequence_hint && <small className="game-reply-hint">{option.consequence_hint}</small>}
      </button>
    ))}
  </footer>;
}

export function PollResult({ result }: { result: PollResultV1 }) {
  return <div className="game-poll">
    <strong>{result.question}</strong>
    {result.options.map(option => (
      <div key={option.id}>
        {option.text} — {result.counts[option.id]}
        {option.id === result.pollOptionId && <small>Ваш голос</small>}
        {option.id === result.winnerId && <b>Победитель</b>}
      </div>
    ))}
  </div>;
}

type ChatMessage = ReturnType<PersistentSession["getChatHistory"]>[number];

export function MessageBody({ message, reveal }: { message: ChatMessage; reveal: () => void }) {
  return <>
    {message.text !== undefined && <p>{message.text}</p>}
    {message.deleted && message.canReveal && (
      <button className="game-reveal" onClick={reveal}>Посмотреть удалённое сообщение</button>
    )}
    {message.reactions?.map(({ actorId, displayName, emoji }) =>
      <span className="game-reaction" key={actorId}>{emoji} {displayName}</span>
    )}
  </>;
}
