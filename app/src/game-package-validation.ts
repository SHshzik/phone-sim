import { authorTextCatalog, playerPlaceholderCount } from "./author-locale.ts";
import {
  GamePackageError,
  isMessageEvent,
  isSocialCommand,
  isStoryTransfer,
  loadGamePackage,
  MANIFEST_FILE,
  type GamePackageErrorCode,
  type GamePackageSource,
  type GamePackageV1,
  type MessageEventCommandV1,
  type StoryCommandV1,
  type PollCommandV1,
  type ForwardedBlockV1,
  type SocialCommentOptionV1,
  type SocialCommentV1,
  type SocialPostV1,
  type BranchCommandV1,
  type VariableConditionV1,
  type VariableEffectV1,
  type VariableV1,
} from "./game-package.ts";

import { manifestStartMinutes } from "./story-start.ts";

// Unicode's RGI set includes flags, keycaps, skin tones and joined sequences.
// Also accept a single emoji without its optional presentation selector.
export function isReaction(value: string): boolean {
  return new RegExp(String.raw`^(?:\p{RGI_Emoji}|[\p{Emoji}&&\p{Extended_Pictographic}])$`, "v").test(value);
}

declare const validatedPackage: unique symbol;

export type ValidatedGamePackageV1 = GamePackageV1 & { readonly [validatedPackage]: true };

export class GamePackageValidationError extends Error {
  readonly code = "INVALID_SEMANTICS";
  readonly errors: readonly GamePackageError[];

  constructor(errors: readonly GamePackageError[]) {
    super(`Ошибки семантической проверки пакета: ${errors.length}.`);
    this.name = "GamePackageValidationError";
    this.errors = errors;
  }
}

/** Checks a structurally loaded package. An empty array indicates success. */
export function validateGamePackage(game: GamePackageV1): GamePackageError[] {
  const errors: GamePackageError[] = [];
  const { manifest } = game;
  const charactersFile = manifest.files.characters;
  const chatsFile = manifest.files.chats;

  function recordId(
    ids: Map<string, string>,
    id: string,
    label: string,
    file: string,
    fieldPath: string,
    code: "DUPLICATE_ID" | "DUPLICATE_CHAT_MEMBER" = "DUPLICATE_ID",
  ): boolean {
    const first = ids.get(id);
    if (first !== undefined) {
      errors.push(new GamePackageError(code, file, `Повтор ${label} «${id}». Первое объявление: ${first}.`, fieldPath));
      return false;
    }
    ids.set(id, `${file}#${fieldPath}`);
    return true;
  }

  function checkForwarded(block: ForwardedBlockV1 | undefined, file: string, path: string) {
    const ids = new Map<string, string>();
    block?.messages.forEach(({ id }, index) =>
      recordId(ids, id, "ID пересланной реплики", file, `${path}/messages/${index}/id`));
  }

  const characterIds = new Map<string, string>();
  game.characters.forEach(({ id }, index) => {
    recordId(characterIds, id, "ID персонажа", charactersFile, `/${index}/id`);
  });
  const playerId = manifest.player_character_id;
  if (!characterIds.has(playerId)) {
    errors.push(new GamePackageError("UNKNOWN_CHARACTER", MANIFEST_FILE, `Персонаж игрока «${playerId}» не объявлен.`, "/player_character_id"));
  }

  const mediaIds = new Map<string, string>();
  const mediaFile = manifest.files.media;
  if (mediaFile !== undefined) {
    game.media?.forEach(({ id, kind, path }, index) => {
      recordId(mediaIds, id, "ID медиа", mediaFile, `/${index}/id`);
      const extension = kind === "gif" ? /\.gif$/i : /\.(png|jpe?g|webp)$/i;
      if (!extension.test(path)) {
        errors.push(new GamePackageError("INVALID_MEDIA_EXTENSION", mediaFile,
          `Расширение файла «${path}» не соответствует типу медиа «${kind}».`, `/${index}/path`));
      }
    });
  }

  const socialFile = manifest.files.social ?? MANIFEST_FILE;
  const socialAppIds = new Map<string, string>();
  const socialProfileIds = new Map<string, string>();
  const socialPostIds = new Map<string, string>();
  const appByProfile = new Map<string, string>();
  const appByPost = new Map<string, string>();

  function checkReference(
    ids: ReadonlyMap<string, string>, id: string, label: string,
    code: GamePackageErrorCode, file: string, path: string,
  ): boolean {
    if (ids.has(id)) return true;
    errors.push(new GamePackageError(code, file, `${label} «${id}» отсутствует в реестре.`, path));
    return false;
  }

  function checkSocialComments(comments: readonly SocialCommentV1[], path: string, postId: string, postApp: string | undefined) {
    const ids = new Map<string, string>();
    comments.forEach(({ id, profile_id: authorId }, index) => {
      const commentPath = `${path}/${index}`;
      recordId(ids, id, `ID комментария публикации «${postId}»`, socialFile, `${commentPath}/id`);
      const authorPath = `${commentPath}/profile_id`;
      checkReference(socialProfileIds, authorId, "Профиль", "UNKNOWN_SOCIAL_PROFILE", socialFile, authorPath);
      const authorApp = appByProfile.get(authorId);
      if (postApp !== undefined && authorApp !== undefined && authorApp !== postApp) {
        errors.push(new GamePackageError("SOCIAL_APP_MISMATCH", socialFile,
          `Профиль «${authorId}» относится к соцсети «${authorApp}», публикация «${postId}» — к «${postApp}».`, authorPath));
      }
    });
  }

  function checkCommentStory(post: SocialPostV1, path: string, postApp: string | undefined) {
    const { id: postId, comment_options: entries = [], comment_story: story } = post;
    const nodesPath = `${path}/comment_story/nodes`;
    const nodeIds = new Map<string, string>();
    const nodeIndexes = new Map<string, number>();
    story?.nodes.forEach(({ id }, index) => {
      if (recordId(nodeIds, id, `ID узла истории публикации «${postId}»`, socialFile, `${nodesPath}/${index}/id`)) {
        nodeIndexes.set(id, index);
      }
    });

    // A single forward pass propagates reachability from the initial options.
    const reachable = new Set<number>();
    checkOptions(entries, `${path}/comment_options`, -1);
    if (story && !entries.some(({ next_node_id }) => next_node_id !== undefined)) {
      errors.push(new GamePackageError("COMMENT_STORY_NO_ENTRY", socialFile,
        "Локальной истории нужен начальный вариант комментария с переходом.", `${path}/comment_options`));
    }
    const hasValidEntry = reachable.size > 0;
    story?.nodes.forEach(({ id, replies, options = [] }, index) => {
      const nodePath = `${nodesPath}/${index}`;
      if (hasValidEntry && !reachable.has(index) && nodeIndexes.get(id) === index) {
        errors.push(new GamePackageError("UNREACHABLE_COMMENT_STORY_NODE", socialFile,
          `Узел «${id}» недостижим из начальных вариантов комментария.`, `${nodePath}/id`));
      }
      checkSocialComments(replies, `${nodePath}/replies`, postId, postApp);
      checkOptions(options, `${nodePath}/options`, index);
    });

    function checkOptions(options: readonly SocialCommentOptionV1[], optionsPath: string, sourceIndex: number) {
      const ids = new Map<string, string>();
      options.forEach(({ id, next_node_id }, index) => {
        const optionPath = `${optionsPath}/${index}`;
        recordId(ids, id, `ID варианта комментария публикации «${postId}»`, socialFile, `${optionPath}/id`);
        if (next_node_id === undefined) return;
        const linkPath = `${optionPath}/next_node_id`;
        const target = nodeIndexes.get(next_node_id);
        if (!story) {
          errors.push(new GamePackageError("COMMENT_STORY_REQUIRED", socialFile,
            "Переход требует comment_story в этой публикации.", linkPath));
        } else if (target === undefined) {
          errors.push(new GamePackageError("UNKNOWN_COMMENT_STORY_NODE", socialFile,
            `Узел «${next_node_id}» отсутствует в локальной истории этой публикации.`, linkPath));
        } else if (target <= sourceIndex) {
          errors.push(new GamePackageError("INVALID_COMMENT_STORY_TARGET", socialFile,
            `Переход к узлу «${next_node_id}» должен вести вперёд по nodes.`, linkPath));
        } else if (sourceIndex === -1 || reachable.has(sourceIndex)) {
          reachable.add(target);
        }
      });
    }
  }

  const mediaPaths = new Set(game.media?.map(({ path }) => path));
  function checkAvatar(avatar: string | undefined, file: string, path: string, label: string,
    conflict: "CHARACTER_AVATAR_IS_STORY_MEDIA" | "SOCIAL_AVATAR_IS_STORY_MEDIA" | "CONTACT_AVATAR_IS_STORY_MEDIA") {
    if (avatar === undefined) return;
    if (!/\.(png|jpe?g|webp)$/i.test(avatar)) {
      errors.push(new GamePackageError("INVALID_MEDIA_EXTENSION", file,
        `Аватар ${label} (${avatar}) должен быть статическим изображением PNG, JPEG или WebP.`, `${path}/avatar_path`));
    } else if (mediaPaths.has(avatar)) {
      errors.push(new GamePackageError(conflict, file,
        `Аватар ${label} (${avatar}) уже объявлен как сюжетное медиа.`, `${path}/avatar_path`));
    }
  }

  game.characters.forEach(({ id, avatar_path }, index) => {
    checkAvatar(avatar_path, charactersFile, `/${index}`, `персонажа «${id}»`, "CHARACTER_AVATAR_IS_STORY_MEDIA");
  });

  const characterByProfile = new Map<string, string>();
  if (game.social) {
    game.social.apps.forEach(({ id }, index) => {
      recordId(socialAppIds, id, "ID соцсети", socialFile, `/apps/${index}/id`);
    });
    game.social.profiles.forEach(({ id, app_id, character_id, avatar_path }, index) => {
      const path = `/profiles/${index}`;
      if (recordId(socialProfileIds, id, "ID профиля", socialFile, `${path}/id`)) {
        appByProfile.set(id, app_id);
        if (character_id !== undefined) characterByProfile.set(id, character_id);
      }
      checkReference(socialAppIds, app_id, "Соцсеть", "UNKNOWN_SOCIAL_APP", socialFile, `${path}/app_id`);
      if (character_id !== undefined) {
        checkReference(characterIds, character_id, "Персонаж", "UNKNOWN_CHARACTER", socialFile, `${path}/character_id`);
      }
      checkAvatar(avatar_path, socialFile, path, `профиля «${id}»`, "SOCIAL_AVATAR_IS_STORY_MEDIA");
    });
    game.social.posts.forEach((post, index) => {
      const { id, profile_id, media_ids, comments } = post;
      const path = `/posts/${index}`;
      const first = recordId(socialPostIds, id, "ID публикации", socialFile, `${path}/id`);
      checkReference(socialProfileIds, profile_id, "Профиль", "UNKNOWN_SOCIAL_PROFILE", socialFile, `${path}/profile_id`);
      const postApp = appByProfile.get(profile_id);
      if (first && postApp !== undefined) {
        appByPost.set(id, postApp);
      }
      const attachments = new Map<string, string>();
      media_ids.forEach((mediaId, mediaIndex) => {
        const fieldPath = `${path}/media_ids/${mediaIndex}`;
        if (recordId(attachments, mediaId, `ID вложения публикации «${id}»`, socialFile, fieldPath)) {
          checkReference(mediaIds, mediaId, "Медиа", "UNKNOWN_MEDIA", socialFile, fieldPath);
        }
      });
      if (post.poll) {
        const ids = new Map<string, string>();
        let total = 1;
        post.poll.options.forEach((option, i) => {
          recordId(ids, option.id, "ID варианта опроса", socialFile, `${path}/poll/options/${i}/id`);
          total += option.npc_votes;
        });
        if (!Number.isSafeInteger(total)) errors.push(new GamePackageError("INVALID_POLL_VOTER", socialFile,
          "Сумма голосов опроса с голосом игрока должна быть безопасным целым числом.", `${path}/poll/options`));
      }
      if (comments) checkSocialComments(comments, `${path}/comments`, id, postApp);
      if (post.comment_options || post.comment_story) checkCommentStory(post, path, postApp);
    });
  }

  const chatIds = new Map<string, string>();
  const membersByChat = new Map<string, ReadonlyMap<string, string> | null>();
  game.chats.forEach((chat, chatIndex) => {
    const firstChat = recordId(chatIds, chat.id, "ID чата", chatsFile, `/${chatIndex}/id`);
    const memberIds = new Map<string, string>();
    chat.member_ids.forEach((id, memberIndex) => {
      const fieldPath = `/${chatIndex}/member_ids/${memberIndex}`;
      const firstMember = recordId(memberIds, id, "ID участника чата", chatsFile, fieldPath, "DUPLICATE_CHAT_MEMBER");
      if (firstMember && !characterIds.has(id)) {
        errors.push(new GamePackageError("UNKNOWN_CHARACTER", chatsFile, `Участник чата «${id}» не объявлен как персонаж.`, fieldPath));
      }
    });
    // Membership is ambiguous for duplicate chat declarations.
    membersByChat.set(chat.id, firstChat ? memberIds : null);
  });

  const initialChatIds = new Map<string, string>();
  manifest.initial_chat_ids?.forEach((id, index) => {
    const fieldPath = `/initial_chat_ids/${index}`;
    const first = recordId(initialChatIds, id, "ID начального чата", MANIFEST_FILE, fieldPath);
    if (first && !chatIds.has(id)) {
      errors.push(new GamePackageError("UNKNOWN_CHAT", MANIFEST_FILE, `Чат «${id}» не объявлен.`, fieldPath));
    }
  });

  const variableIds = new Map<string, string>();
  const variableTypes = new Map<string, VariableV1["type"]>();
  const variablesFile = manifest.files.variables;
  if (variablesFile !== undefined) {
    game.variables.forEach(({ id, type }, index) => {
      if (recordId(variableIds, id, "ID переменной", variablesFile, `/${index}/id`)) {
        variableTypes.set(id, type);
      }
    });
  }

  function checkEffects(effects: readonly VariableEffectV1[], file: string, path: string) {
    effects.forEach(({ op, variable_id, value }, index) => {
      const effectPath = `${path}/${index}`;
      const type = variableTypes.get(variable_id);
      if (type === undefined) {
        errors.push(new GamePackageError("UNKNOWN_VARIABLE", file,
          `Переменная «${variable_id}» не объявлена.`, `${effectPath}/variable_id`));
      } else if (op === "add" && type !== "number") {
        errors.push(new GamePackageError("INVALID_VARIABLE_EFFECT", file,
          `Операция add требует числовую переменную, «${variable_id}» имеет тип ${type}.`, `${effectPath}/op`));
      } else if (typeof value !== type) {
        errors.push(new GamePackageError("INVALID_VARIABLE_EFFECT", file,
          `Значение для переменной «${variable_id}» должно иметь тип ${type}.`, `${effectPath}/value`));
      }
    });
  }

  function checkPoll(command: PollCommandV1, file: string, path: string) {
    const members = membersByChat.get(command.chat_id);
    if (members && (members.size < 3 || !members.has(playerId))) {
      errors.push(new GamePackageError("INVALID_POLL_CHAT", file,
        "Для голосования нужна группа из трёх или более участников, включая игрока.", `${path}/chat_id`));
    }
    const optionIds = new Map<string, string>();
    command.options.forEach((option, index) => {
      const optionPath = `${path}/options/${index}`;
      recordId(optionIds, option.id, "ID варианта", file, `${optionPath}/id`);
      if (option.vote_effects) checkEffects(option.vote_effects, file, `${optionPath}/vote_effects`);
      if (option.winner_effects) checkEffects(option.winner_effects, file, `${optionPath}/winner_effects`);
    });
    const voters = new Map<string, string>();
    command.npc_votes.forEach(({ character_id, option_id }, index) => {
      const votePath = `${path}/npc_votes/${index}`;
      const voterPath = `${votePath}/character_id`;
      recordId(voters, character_id, "ID голосующего", file, voterPath);
      if (checkReference(characterIds, character_id, "Персонаж", "UNKNOWN_CHARACTER", file, voterPath) &&
          (character_id === playerId || members?.has(character_id) === false)) {
        errors.push(new GamePackageError("INVALID_POLL_VOTER", file,
          "Голосовать заранее может только участник чата, кроме игрока.", voterPath));
      }
      checkReference(optionIds, option_id, "Вариант", "UNKNOWN_POLL_OPTION", file, `${votePath}/option_id`);
    });
    const order = new Set(command.tie_break_order);
    if (order.size !== command.tie_break_order.length || order.size !== optionIds.size ||
        command.tie_break_order.some(id => !optionIds.has(id))) {
      errors.push(new GamePackageError("INVALID_TIE_BREAK_ORDER", file,
        "Укажите каждый ID варианта ровно один раз.", `${path}/tie_break_order`));
    }
  }

  function checkBranchCondition(condition: BranchCommandV1["condition"], file: string, path: string) {
    if ("type" in condition) {
      const { app_id, post_id } = condition;
      checkSocialTarget(app_id, "post_id", post_id, file, path);
      const post = game.social?.posts.find(({ id }) => id === post_id);
      if (!post || appByPost.get(post_id) !== app_id) return;
      if (condition.type === "local_story_completed") {
        if (!post.comment_story) errors.push(new GamePackageError("COMMENT_STORY_REQUIRED", file,
          `У публикации «${post_id}» нет локальной истории.`, `${path}/post_id`));
        return;
      }
      if (condition.type === "local_poll_selected" || condition.type === "local_poll_winner") {
        if (!post.poll?.options.some(({ id }) => id === condition.option_id)) {
          errors.push(new GamePackageError("UNKNOWN_POLL_OPTION", file,
            `У публикации «${post_id}» нет варианта опроса «${condition.option_id}».`, `${path}/option_id`));
        }
        return;
      }
      if (condition.type !== "local_comment_selected") return;
      const { node_id, option_id } = condition;
      let options = post.comment_options;
      if (node_id !== undefined) {
        const node = post.comment_story?.nodes.find(({ id }) => id === node_id);
        if (!node) {
          errors.push(new GamePackageError("UNKNOWN_COMMENT_STORY_NODE", file,
            `У публикации «${post_id}» нет узла «${node_id}».`, `${path}/node_id`));
          return;
        }
        options = node.options;
      }
      if (!options?.some(({ id }) => id === option_id)) {
        const scope = node_id === undefined ? "начальных комментариях" : `узле «${node_id}»`;
        errors.push(new GamePackageError("UNKNOWN_COMMENT_OPTION", file,
          `В ${scope} публикации «${post_id}» нет варианта «${option_id}».`, `${path}/option_id`));
      }
      return;
    }
    checkVariableCondition(condition, file, path);
  }

  function checkVariableCondition({ variable_id, op, value }: VariableConditionV1, file: string, path: string) {
    const type = variableTypes.get(variable_id);
    if (type === undefined) {
      errors.push(new GamePackageError("UNKNOWN_VARIABLE", file,
        `Переменная «${variable_id}» не объявлена.`, `${path}/variable_id`));
    } else if (op !== "eq" && op !== "ne" && type !== "number") {
      errors.push(new GamePackageError("INVALID_VARIABLE_CONDITION", file,
        `Оператор ${op} требует числовую переменную, «${variable_id}» имеет тип ${type}.`, `${path}/op`));
    } else if (typeof value !== type) {
      errors.push(new GamePackageError("INVALID_VARIABLE_CONDITION", file,
        `Значение для переменной «${variable_id}» должно иметь тип ${type}.`, `${path}/value`));
    }
  }

  const episodeOrder = new Map(manifest.chapters.flatMap(({ episodes }) => episodes)
    .map(({ id }, index) => [id, index]));

  function checkTarget(targetId: string, episodeId: string, file: string, path: string) {
    const targetIndex = episodeOrder.get(targetId);
    if (targetIndex === undefined) {
      errors.push(new GamePackageError("UNKNOWN_EPISODE", file, `Эпизод «${targetId}» не объявлен.`, path));
    } else if (targetIndex <= episodeOrder.get(episodeId)!) {
      errors.push(new GamePackageError("INVALID_EPISODE_TARGET", file,
        `Целевой эпизод «${targetId}» должен следовать после «${episodeId}» в манифесте.`, path));
    }
  }

  function checkSocialTarget(appId: string, field: "profile_id" | "post_id", targetId: string, file: string, path: string) {
    const appExists = checkReference(socialAppIds, appId, "Соцсеть", "UNKNOWN_SOCIAL_APP", file, `${path}/app_id`);
    const profile = field === "profile_id";
    const targetPath = `${path}/${field}`;
    const targetExists = checkReference(profile ? socialProfileIds : socialPostIds, targetId,
      profile ? "Профиль" : "Публикация", profile ? "UNKNOWN_SOCIAL_PROFILE" : "UNKNOWN_SOCIAL_POST", file, targetPath);
    const targetApp = (profile ? appByProfile : appByPost).get(targetId);
    if (appExists && targetExists && targetApp !== undefined && targetApp !== appId) {
      errors.push(new GamePackageError("SOCIAL_APP_MISMATCH", file,
        `Цель «${targetId}» относится к соцсети «${targetApp}», указана «${appId}».`, targetPath));
    }
  }

  const contactsFile = manifest.files.contacts ?? MANIFEST_FILE;
  const contactIds = new Map<string, string>();
  const contactCharacters = new Map<string, string>();
  const linksByContact = new Map<string, Map<string, string>>();
  game.contacts?.forEach(({ id, character_id, avatar_path, links }, index) => {
    const path = `/${index}`;
    const linkIds = new Map<string, string>();
    if (recordId(contactIds, id, "ID контакта", contactsFile, `${path}/id`)) {
      linksByContact.set(id, linkIds);
    }
    recordId(contactCharacters, character_id, "персонажа контакта", contactsFile, `${path}/character_id`);
    checkReference(characterIds, character_id, "Персонаж", "UNKNOWN_CHARACTER", contactsFile, `${path}/character_id`);
    checkAvatar(avatar_path, contactsFile, path, `контакта «${id}»`, "CONTACT_AVATAR_IS_STORY_MEDIA");

    const chatTargets = new Map<string, string>();
    const profileTargets = new Map<string, string>();
    links?.forEach((link, i) => {
      const field = `${path}/links/${i}`;
      recordId(linkIds, link.id, "ID связи", contactsFile, `${field}/id`);
      if (link.type === "chat") {
        const target = `${field}/chat_id`;
        recordId(chatTargets, link.chat_id, "чата контакта", contactsFile, target);
        checkReference(chatIds, link.chat_id, "Чат", "UNKNOWN_CHAT", contactsFile, target);
        if (membersByChat.get(link.chat_id)?.has(character_id) === false) {
          errors.push(new GamePackageError("CONTACT_CHARACTER_MISMATCH", contactsFile,
            `Персонаж «${character_id}» не входит в чат «${link.chat_id}».`, target));
        }
      } else {
        const target = `${field}/profile_id`;
        recordId(profileTargets, link.profile_id, "профиля контакта", contactsFile, target);
        checkSocialTarget(link.app_id, "profile_id", link.profile_id, contactsFile, field);
        const owner = characterByProfile.get(link.profile_id);
        if (owner !== undefined && owner !== character_id) {
          errors.push(new GamePackageError("CONTACT_CHARACTER_MISMATCH", contactsFile,
            `Профиль «${link.profile_id}» принадлежит другому персонажу «${owner}».`, target));
        }
      }
    });
  });

  const chapterIds = new Map<string, string>();
  const episodeIds = new Map<string, string>();
  type MessageSource = Extract<StoryCommandV1, { type: "message" | "choice" | "poll" }>;
  const messageIds = new Map<string, {
    command: MessageSource; file: string; field: string; index: number;
  }>();
  const events: { command: MessageEventCommandV1; file: string; index: number }[] = [];

  manifest.chapters.forEach((chapter, chapterIndex) => {
    const chapterPath = `/chapters/${chapterIndex}`;
    recordId(chapterIds, chapter.id, "ID главы", MANIFEST_FILE, `${chapterPath}/id`);
    chapter.episodes.forEach(({ id, file }, episodeIndex) => {
      const episodePath = `${chapterPath}/episodes/${episodeIndex}/id`;
      recordId(episodeIds, id, "ID эпизода", MANIFEST_FILE, episodePath);
      const episode = game.chapters[chapterIndex].episodes[episodeIndex];
      if (episode.id !== id) {
        errors.push(new GamePackageError("EPISODE_ID_MISMATCH", file, `ID эпизода «${episode.id}» не совпадает с «${id}» в ${MANIFEST_FILE}#${episodePath}.`, "/id"));
      }

      const commandIds = new Map<string, string>();
      episode.commands.forEach((command, commandIndex) => {
        const path = `/commands/${commandIndex}`;
        function recordMessage(source: MessageSource, messageId: string, field: string) {
          const first = messageIds.get(messageId);
          if (first) {
            errors.push(new GamePackageError("DUPLICATE_ID", file,
              `Повтор ID сообщения «${messageId}». Первое объявление: ${first.file}#${first.field}.`, field));
          } else {
            messageIds.set(messageId, { command: source, file, field, index: commandIndex });
          }
        }

        recordId(commandIds, command.id, "ID команды", file, `${path}/id`);
        if (isStoryTransfer(command)) {
          if (commandIndex !== episode.commands.length - 1) {
            errors.push(new GamePackageError("MISPLACED_STORY_TRANSFER", file,
              `Команда «${command.id}» должна завершать эпизод.`, `${path}/type`));
          }
          if (command.type === "branch") {
            checkBranchCondition(command.condition, file, `${path}/condition`);
            checkTarget(command.then_episode_id, id, file, `${path}/then_episode_id`);
            checkTarget(command.else_episode_id, id, file, `${path}/else_episode_id`);
          } else if (command.type === "goto_episode") {
            checkTarget(command.target_episode_id, id, file, `${path}/target_episode_id`);
          }
          return;
        }
        if (command.type === "advance_time") return;
        if (command.type === "update_variables") {
          checkEffects(command.effects, file, `${path}/effects`);
          return;
        }
        if (command.type === "unlock_contact" || command.type === "reveal_contact_link") {
          checkReference(contactIds, command.contact_id, "Контакт", "UNKNOWN_CONTACT", file, `${path}/contact_id`);
          const links = linksByContact.get(command.contact_id);
          if (links && command.type === "reveal_contact_link") {
            checkReference(links, command.link_id, "Связь контакта", "UNKNOWN_CONTACT_LINK", file, `${path}/link_id`);
          }
          return;
        }
        if (isSocialCommand(command)) {
          if (command.type === "unlock_social_profile") {
            checkSocialTarget(command.app_id, "profile_id", command.profile_id, file, path);
          } else {
            checkSocialTarget(command.app_id, "post_id", command.post_id, file, path);
          }
          return;
        }
        const { chat_id: chatId } = command;
        switch (command.type) {
          case "wait_for_action": {
            const { action } = command;
            if (action.type === "subscribe_social_profile") {
              checkSocialTarget(action.app_id, "profile_id", action.profile_id, file, `${path}/action`);
            } else {
              checkSocialTarget(action.app_id, "post_id", action.post_id, file, `${path}/action`);
            }
            break;
          }
          case "delete_message":
          case "set_message_reaction":
            events.push({ command, file, index: commandIndex });
            if (command.sender_id === playerId) {
              errors.push(new GamePackageError("INVALID_MESSAGE_SENDER", file,
                "Удалять сообщения и ставить реакции могут только NPC.", `${path}/sender_id`));
            }
            if (command.type === "set_message_reaction" && !isReaction(command.emoji)) {
              errors.push(new GamePackageError("INVALID_REACTION", file,
                "Ожидается один эмодзи реакции.", `${path}/emoji`));
            }
            break;
          case "poll":
            checkPoll(command, file, path);
            recordMessage(command, command.message_id, `${path}/message_id`);
            break;
          case "message":
            recordMessage(command, command.message_id, `${path}/message_id`);
            checkForwarded(command.forwarded, file, `${path}/forwarded`);
            if (command.condition !== undefined) checkVariableCondition(command.condition, file, `${path}/condition`);
            if (command.media_id !== undefined && !mediaIds.has(command.media_id)) {
              errors.push(new GamePackageError("UNKNOWN_MEDIA", file,
                `Медиа «${command.media_id}» не объявлено.`, `${path}/media_id`));
            }
            break;
          case "choice": {
            const optionIds = new Map<string, string>();
            command.options.forEach((option, index) => {
              const optionPath = `${path}/options/${index}`;
              recordId(optionIds, option.id, "ID варианта", file, `${optionPath}/id`);
              recordMessage(command, option.message_id, `${optionPath}/message_id`);
              checkForwarded(option.forwarded, file, `${optionPath}/forwarded`);
              if (option.effects) checkEffects(option.effects, file, `${optionPath}/effects`);
            });
            break;
          }
        }

        const members = membersByChat.get(chatId);
        if (members === undefined) {
          errors.push(new GamePackageError("UNKNOWN_CHAT", file, `Чат «${chatId}» не объявлен.`, `${path}/chat_id`));
        }
        if ("sender_id" in command) {
          const senderId = command.sender_id;
          if (!characterIds.has(senderId)) {
            errors.push(new GamePackageError("UNKNOWN_CHARACTER", file, `Отправитель «${senderId}» не объявлен как персонаж.`, `${path}/sender_id`));
          } else if (members && !members.has(senderId)) {
            errors.push(new GamePackageError("SENDER_NOT_CHAT_MEMBER", file, `Отправитель «${senderId}» не входит в чат «${chatId}».`, `${path}/sender_id`));
          }
        } else if (command.type === "choice" && characterIds.has(playerId) && members && !members.has(playerId)) {
          errors.push(new GamePackageError("SENDER_NOT_CHAT_MEMBER", file, `Игрок «${playerId}» не входит в чат «${chatId}».`, `${path}/chat_id`));
        }
      });
    });
  });
  // Check references after indexing all episodes, independently of the played route.
  for (const { command, file, index } of events) {
    const id = command.target_message_id;
    const target = messageIds.get(id);
    const field = `/commands/${index}/target_message_id`;
    if (!target) {
      errors.push(new GamePackageError("UNKNOWN_MESSAGE", file, `Сообщение «${id}» не объявлено.`, field));
    } else if (target.command.chat_id !== command.chat_id) {
      errors.push(new GamePackageError("INVALID_MESSAGE_TARGET", file, `Сообщение «${id}» из другого чата.`, field));
    } else if (target.command.type === "poll" ||
        (command.type === "delete_message" && target.command.type === "choice")) {
      errors.push(new GamePackageError("INVALID_MESSAGE_TARGET", file, `Недопустимый тип цели «${id}».`, field));
    } else if (file === target.file && target.index >= index) {
      errors.push(new GamePackageError("INVALID_MESSAGE_TARGET", file, `Сообщение «${id}» идёт позже команды.`, field));
    } else if (command.type === "delete_message" && target.command.type === "message" &&
        command.sender_id !== target.command.sender_id) {
      errors.push(new GamePackageError("INVALID_MESSAGE_SENDER", file,
        `Удалить сообщение «${id}» может только автор.`, `/commands/${index}/sender_id`));
    }
  }

  const startId = manifest.start_episode_id;
  if (!episodeIds.has(startId)) {
    errors.push(new GamePackageError("UNKNOWN_EPISODE", MANIFEST_FILE, `Стартовый эпизод «${startId}» не объявлен.`, "/start_episode_id"));
  }

  const startPointIds = new Map<string, string>();
  manifest.start_points?.forEach((point, index) => {
    const path = `/start_points/${index}`;
    recordId(startPointIds, point.id, "ID точки старта", MANIFEST_FILE, `${path}/id`);
    const chapterKnown = checkReference(chapterIds, point.chapter_id, "Глава", "UNKNOWN_CHAPTER", MANIFEST_FILE, `${path}/chapter_id`);
    const episodeKnown = checkReference(episodeIds, point.episode_id, "Эпизод", "UNKNOWN_EPISODE", MANIFEST_FILE, `${path}/episode_id`);
    const chapter = game.chapters.find(({ id }) => id === point.chapter_id);
    const episode = chapter?.episodes.find(({ id }) => id === point.episode_id);
    function invalid(message: string, field: string) {
      errors.push(new GamePackageError("INVALID_START_POINT", MANIFEST_FILE, message, `${path}/${field}`));
    }
    if (chapterKnown && episodeKnown && !episode) invalid("Эпизод не входит в объявленную главу.", "episode_id");
    else if (episode && episode.commands.length === 0) invalid("Точка старта не может вести в пустой эпизод.", "episode_id");
    if (!Number.isSafeInteger(manifestStartMinutes(game) + (point.advance_minutes ?? 0))) {
      invalid("Начальное сюжетное время выходит за допустимый диапазон.", "advance_minutes");
    }
    function checkIds(ids: readonly string[] | undefined, field: string, registry: Map<string, string>, code: GamePackageErrorCode, label: string) {
      const seen = new Map<string, string>();
      ids?.forEach((id, i) => {
        const fieldPath = `${path}/${field}/${i}`;
        if (recordId(seen, id, label, MANIFEST_FILE, fieldPath)) {
          checkReference(registry, id, label, code, MANIFEST_FILE, fieldPath);
        }
      });
    }
    checkIds(point.initial_chat_ids, "initial_chat_ids", chatIds, "UNKNOWN_CHAT", "Чат");
    checkIds(point.unlock_contact_ids, "unlock_contact_ids", contactIds, "UNKNOWN_CONTACT", "Контакт");
    const overrides = new Map<string, string>();
    point.variable_overrides?.forEach(({ variable_id, value }, i) => {
      const field = `variable_overrides/${i}`;
      if (!recordId(overrides, variable_id, "ID переменной", MANIFEST_FILE, `${path}/${field}/variable_id`)) return;
      if (checkReference(variableIds, variable_id, "Переменная", "UNKNOWN_VARIABLE", MANIFEST_FILE, `${path}/${field}/variable_id`) &&
          variableTypes.get(variable_id) !== typeof value) {
        invalid(`Значение переменной «${variable_id}» должно иметь тип ${variableTypes.get(variable_id)}.`, `${field}/value`);
      }
    });

    // Only check definite dependencies in the entry episode. No fictitious history or
    // assumption about which future branch/conditional message will actually execute.
    if (episode) {
      const availableChats = new Set(point.initial_chat_ids ?? manifest.initial_chat_ids ?? game.chats.map(({ id }) => id));
      const priorMessages = new Set<string>();
      for (const command of episode.commands) {
        if (command.type === "unlock_chat") availableChats.add(command.chat_id);
        else if ("chat_id" in command && !availableChats.has(command.chat_id) &&
            (command.type !== "message" || !command.condition)) {
          invalid(`В эпизоде «${episode.id}» команда «${command.id}» требует закрытый чат «${command.chat_id}».`, "episode_id");
        }
        if (isMessageEvent(command) && !priorMessages.has(command.target_message_id)) {
          invalid(`Команда «${command.id}» требует сообщение «${command.target_message_id}», ещё не доставленное в точке старта.`, "episode_id");
        }
        if (command.type === "message") priorMessages.add(command.message_id);
        if (command.type === "choice") command.options.forEach(({ message_id }) => priorMessages.add(message_id));
      }
    }
  });

  const catalog = authorTextCatalog(game);
  for (const entry of manifest.translations ?? []) {
    for (const [key, value] of Object.entries(game.translations?.[entry.language] ?? {})) {
      const original = catalog.get(key);
      const pointer = "/" + key.replace(/~/g, "~0").replace(/\//g, "~1");
      if (original === undefined) {
        errors.push(new GamePackageError("UNKNOWN_TRANSLATION_KEY", entry.file, `Неизвестный ключ «${key}».`, pointer));
      } else if (value.trim() && playerPlaceholderCount(value) !== playerPlaceholderCount(original)) {
        errors.push(new GamePackageError("TRANSLATION_PLACEHOLDER_MISMATCH", entry.file, `Несовпадение {player_name} в «${key}».`, pointer));
      }
    }
  }
  return errors;
}

export async function loadValidatedGamePackage(source: GamePackageSource): Promise<ValidatedGamePackageV1> {
  const game = await loadGamePackage(source);
  const errors = validateGamePackage(game);
  if (errors.length > 0) throw new GamePackageValidationError(errors);
  return game as ValidatedGamePackageV1;
}
