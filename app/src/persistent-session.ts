import { baseLanguage, translatedText } from "./author-locale.ts";
import { localizeForwarded, localizePoll, localizeProfile, localizePost, localizePostDetail } from "./localized-view.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import type { SaveRepository } from "./platform/save-repository.ts";
import { createPhonePlayback, type PhoneContext } from "./phone-playback.ts";
import {
  createCurrentSave, createProfileSave, createSlotSave, getReadableMessageIds, restoreSavedSession,
  type ProfileSave, type ReadingSettings, type SlotSave,
} from "./save-data.ts";
import { createInitialStoryState, type StoryStateV1 } from "./story-execution.ts";
import { canChoosePlayerName, getPlayerName, renderPlayerText, defaultPlayerName } from "./player-name.ts";

type Options = Omit<Parameters<typeof createPhonePlayback>[1], "readStory" | "commitStory" | "initialCollection" | "readBlur"> & {
  readonly repository: SaveRepository;
  readonly savedAt: () => string;
};

type WriteStatus =
  | { readonly status: "saved" | "pending" }
  | { readonly status: "error"; readonly error: unknown };

type OpenResult =
  | { readonly status: "ready"; readonly session: ReturnType<typeof createSession> }
  | { readonly status: "error"; readonly error: unknown; readonly retry: () => Promise<OpenResult> };

export type SlotEntry = { readonly slotId: string } & (
  | { readonly status: "empty" }
  | { readonly status: "error"; readonly error: unknown }
  | {
    readonly status: "saved";
    readonly savedAt: string;
    readonly chapterId: string;
    readonly episodeId: string;
    readonly storyMinutes: number;
  }
);

export async function openPersistentSession(game: ValidatedGamePackageV1, options: Options): Promise<OpenResult> {
  const { repository } = options;
  const gameId = game.manifest.id;
  try {
    const storedProfile = await repository.read(game, { gameId, kind: "profile" });
    const current = await repository.read(game, { gameId, kind: "current" });
    const profile = storedProfile ?? createProfileSave(game);
    const restored = restoreSavedSession(game, profile, current ?? undefined);
    return {
      status: "ready",
      session: createSession(game, options, restored, hasNewReceipts(profile, restored.profile), current === null && canChoosePlayerName(game)),
    };
  } catch (error) {
    let attempt: Promise<OpenResult> | undefined;
    return { status: "error", error, retry: () => attempt ??= openPersistentSession(game, options) };
  }
}

// Both profiles are validated and the latter is the result of a monotonic merge.
function hasNewReceipts(before: ProfileSave, after: ProfileSave): boolean {
  return after.collection.openedMediaIds.length > before.collection.openedMediaIds.length;
}

function createSession(
  game: ValidatedGamePackageV1,
  options: Options,
  restored: ReturnType<typeof restoreSavedSession>,
  profileNeedsWrite: boolean,
  initiallyNeedsName: boolean,
) {
  const { repository, savedAt, now, schedule, media, reportRejection, defaultDelayMs } = options;
  const gameId = game.manifest.id;
  const currentAddress = { gameId, kind: "current" } as const;
  const profileAddress = { gameId, kind: "profile" } as const;
  const slotAddress = (slotId: string) => ({ gameId, kind: "slot", slotId }) as const;
  const chapterByEpisode = new Map(game.chapters.flatMap(({ id, episodes }) => episodes.map((episode) => [episode.id, id])));

  const listeners = new Set<() => void>();
  let revision = 0;
  let rejection: string | undefined;
  let story = restored.story;
  let settings = restored.profile.settings;
  const language = () => settings.language ?? baseLanguage(game);
  const localized = (text: string, ...key: string[]) => translatedText(game, language(), text, ...key);
  const playerDefault = () => localized(defaultPlayerName(game),"character",game.manifest.player_character_id,"display_name");
  const renderLocalized = (text: string) => renderPlayerText(game, story.playerName === undefined ? { playerName:playerDefault() } : story, text);
  const displayName = (id: string) => {
    const character = game.characters.find(entry => entry.id === id);
    if (!character) return;
    if (id === game.manifest.player_character_id && story.playerName !== undefined) return story.playerName;
    return renderLocalized(localized(character.display_name,"character",id,"display_name"));
  };
  const knownMessageIds = getReadableMessageIds(game);
  const readMessageIds = new Set(restored.profile.readMessageIds);
  const isMessageRead = (messageId: string): boolean => readMessageIds.has(messageId);
  let playback = makePlayback(restored.profile);
  let transitioning = false;
  let needsName = initiallyNeedsName;
  let tail = Promise.resolve();
  let draining = false;
  let dirtyCurrent: StoryStateV1 | undefined;
  let dirtyProfile = profileNeedsWrite ? restored.profile : undefined;
  let failure: Extract<WriteStatus, { status: "error" }> | undefined;

  function publish() {
    revision += 1;
    for (const listener of listeners) listener();
  }

  function makePlayback(profile: ProfileSave) {
    return createPhonePlayback(game, {
      now, schedule, media, defaultDelayMs, isMessageRead,
      reportRejection(reason) {
        rejection = reason;
        publish();
        reportRejection?.(reason);
      },
      readBlur: () => settings.blur,
      initialCollection: profile.collection,
      readStory: () => story,
      commitStory(next, collectionChanged, kind) {
        if (kind === "rollback" || kind === "replace" || next.cursor.episodeId !== story.cursor.episodeId || next.cursor.commandId !== story.cursor.commandId) {
          rejection = undefined;
        }
        // A successful delivery appends one history entry. Poll results are outside the readable ID index.
        const deliveredId = kind === undefined ? next.messages[story.messages.length]?.message_id : undefined;
        const newlyRead = deliveredId !== undefined && knownMessageIds.has(deliveredId) && !readMessageIds.has(deliveredId);
        if (newlyRead) readMessageIds.add(deliveredId);
        story = next;
        dirtyCurrent = next;
        if (collectionChanged || newlyRead) dirtyProfile = snapshotProfile(settings);
        startAutosave();
        publish();
      },
    });
  }

  function setSettings(next: ReadingSettings) {
    assertIdle();
    const profile = snapshotProfile(next);
    const updated = profile.settings;
    const readingChanged = settings.speed !== updated.speed || settings.autoReplies !== updated.autoReplies;
    if (!readingChanged && settings.blur === updated.blur &&
        settings.showChoiceConsequences === updated.showChoiceConsequences && settings.language === updated.language &&
        settings.theme === updated.theme && settings.fontSize === updated.fontSize && settings.homeWallpaperId === updated.homeWallpaperId &&
        JSON.stringify(settings.chatWallpaperIds) === JSON.stringify(updated.chatWallpaperIds)) return;
    settings = updated;
    dirtyProfile = profile;
    startAutosave();
    if (readingChanged) playback.updateReading(settings.speed, settings.autoReplies);
    publish();
  }

  function snapshotProfile(nextSettings: ReadingSettings) {
    return createProfileSave(game, playback.getCollection(), nextSettings, [...readMessageIds]);
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    // Each caller receives its own rejection. Later operations still get their turn.
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  function startAutosave() {
    if (draining || failure || (!dirtyProfile && !dirtyCurrent)) return;
    draining = true;
    void enqueue(async () => {
      try {
        while (dirtyProfile || dirtyCurrent) {
          const profile = dirtyProfile;
          if (profile) {
            await repository.write(game, profileAddress, profile);
            if (dirtyProfile === profile) dirtyProfile = undefined;
            continue;
          }
          const snapshot = dirtyCurrent;
          if (snapshot) {
            await repository.write(game, currentAddress, createCurrentSave(game, snapshot, savedAt()));
            if (dirtyCurrent === snapshot) dirtyCurrent = undefined;
          }
        }
      } catch (error) {
        failure = { status: "error", error };
      } finally {
        draining = false;
        publish();
      }
    });
  }

  async function flush(): Promise<void> {
    let barrier: Promise<void>;
    do {
      barrier = tail;
      await barrier;
    } while (barrier !== tail);
    if (failure) throw failure.error;
  }

  function activate(context: PhoneContext) {
    return playback.update(context, settings.speed, settings.autoReplies);
  }

  function assertIdle() {
    if (transitioning) throw new Error("Идёт переключение прохождения.");
  }

  async function inspectSlot(slotId: string): Promise<SlotEntry> {
    try {
      const slot = await repository.read(game, slotAddress(slotId));
      if (!slot) return { slotId, status: "empty" };
      const { episodeId } = slot.story.cursor;
      return {
        slotId, status: "saved", savedAt: slot.saved_at, episodeId,
        chapterId: chapterByEpisode.get(episodeId)!,
        storyMinutes: slot.story.storyMinutes,
      };
    } catch (error) {
      return { slotId, status: "error", error };
    }
  }

  async function switchStory(target: { kind: "new"; startPointId?: string; playerName?: string } | { kind: "slot"; slotId: string }): Promise<void> {
    assertIdle();
    const previousContext = playback.getView().context;
    transitioning = true;
    activate({ screen: "blocked" });
    return enqueue(async () => {
      let committedProfile: ProfileSave | undefined;
      try {
        if (failure) throw failure.error;
        let slot: SlotSave | undefined;
        if (target.kind === "slot") {
          const record = await repository.read(game, slotAddress(target.slotId));
          if (record === null) throw new Error(`Слот «${target.slotId}» пуст.`);
          slot = record;
        }
        const profile = snapshotProfile(settings);
        const next = restoreSavedSession(game, profile, slot, target.kind === "new" ? target.startPointId : undefined, target.kind === "new" ? target.playerName : undefined);
        const current = createCurrentSave(game, next.story, savedAt());
        if (hasNewReceipts(profile, next.profile)) {
          await repository.write(game, profileAddress, next.profile);
          committedProfile = next.profile;
        }
        await repository.write(game, currentAddress, current);
        playback.reset();
        story = next.story;
        needsName = false;
        rejection = undefined;
        playback = makePlayback(next.profile);
      } catch (error) {
        // Profile may already have reached disk even though switching current failed.
        if (committedProfile) playback.mergeCollectionSnapshot(committedProfile.collection);
        activate(previousContext);
        throw error;
      } finally {
        transitioning = false;
        publish();
      }
    });
  }

  async function resetProgress(playerName?: string): Promise<void> {
    assertIdle();
    const previousContext = playback.getView().context;
    transitioning = true;
    activate({ screen: "blocked" });
    return enqueue(async () => {
      try {
        if (failure) throw failure.error;
        const nextStory = createInitialStoryState(game, undefined, playerName);
        // A full reset clears all receipts; no previously received wallpaper is available.
        const { homeWallpaperId: _wallpaper, chatWallpaperIds: _chatWallpapers, ...retainedSettings } = settings;
        const nextProfile = createProfileSave(game, undefined, retainedSettings, []);
        const current = createCurrentSave(game, nextStory, savedAt());
        // The repository replaces current, profile, and every slot in one transaction.
        // On failure retain the previous live state.
        await repository.resetProgress(game, nextProfile, current);
        playback.reset();
        story = nextStory;
        needsName = false;
        settings = nextProfile.settings;
        readMessageIds.clear();
        dirtyProfile = undefined;
        dirtyCurrent = undefined;
        rejection = undefined;
        playback = makePlayback(nextProfile);
      } catch (error) {
        activate(previousContext);
        throw error;
      } finally {
        transitioning = false;
        publish();
      }
    });
  }

  startAutosave();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getRevision: () => revision,
    getRejection: () => rejection,
    getStory: () => story,
    canChoosePlayerName: () => canChoosePlayerName(game),
    needsPlayerName: () => needsName,
    defaultPlayerName: () => defaultPlayerName(game),
    getPlayerName: () => getPlayerName(game, story),
    renderText: (text: string, ...key: string[]) => renderLocalized(key.length ? localized(text,...key) : text),
    getCharacterDisplayName: displayName,
    getSettings: () => settings,
    isMessageRead,
    getView: () => {
      const view = playback.getView();
      return { ...view, ...(view.poll ? { poll: localizePoll(game,language(),view.poll) } : {}) };
    },
    dismissSocialNotification(key: symbol): boolean {
      if (transitioning || !playback.dismissSocialNotification(key)) return false;
      publish();
      return true;
    },
    activateSocialNotification(key: symbol) {
      if (transitioning) return undefined;
      const target = playback.activateSocialNotification(key);
      if (target) publish();
      return target;
    },
    getContactView: () => {
      const view = playback.getContactView();
      const contacts = view.contacts.map(contact => {
        const source = game.contacts?.find(entry => entry.id === contact.id);
        return source ? { ...contact, displayName: displayName(source.character_id)!, description: renderLocalized(localized(source.description,"contact",source.id,"description")),
          links: contact.links.map(link => {
            const dest = link.destination;
            const source = dest.type === "chat" ? game.chats.find(entry=>entry.id===dest.chatId)?.title : game.social?.profiles.find(entry=>entry.id===dest.profileId)?.display_name;
            return source === undefined ? link : { ...link, title:renderLocalized(localized(source,...(dest.type==="chat"?["chat",dest.chatId,"title"]:["profile",dest.profileId,"display_name"]))) };
          }) } : contact;
      });
      return { ...view, contacts };
    },
    getContactDestination: (...args: Parameters<typeof playback.getContactDestination>) =>
      transitioning ? undefined : playback.getContactDestination(...args),
    getSocialView: (appId: string) => {
      const view = playback.getSocialView(appId);
      return { ...view, catalog: view.catalog.map(profile=>localizeProfile(game,language(),profile)),
        subscriptions: view.subscriptions.map(profile=>localizeProfile(game,language(),profile)),
        feed:view.feed.map(post=>localizePost(game,language(),post)) };
    },
    getSocialPost: (...args: Parameters<typeof playback.getSocialPost>) => {
      const post=playback.getSocialPost(...args);
      return post && localizePostDetail(game,language(),post);
    },
    getActionWaitDestination: (...args: Parameters<typeof playback.getActionWaitDestination>) =>
      transitioning ? undefined : playback.getActionWaitDestination(...args),
    confirmSocialPostView: (...args: Parameters<typeof playback.confirmSocialPostView>) =>
      !transitioning && playback.confirmSocialPostView(...args),
    setSocialPostLiked: (...args: Parameters<typeof playback.setSocialPostLiked>) =>
      !transitioning && playback.setSocialPostLiked(...args),
    voteSocialPoll: (...args: Parameters<typeof playback.voteSocialPoll>) => !transitioning && playback.voteSocialPoll(...args),
    submitSocialComment: (...args: Parameters<typeof playback.submitSocialComment>): ReturnType<typeof playback.submitSocialComment> =>
      transitioning ? { status: "rejected", reason: "INVALID_SOCIAL_CONTEXT" } : playback.submitSocialComment(...args),
    continueSocialCommentStory: (...args: Parameters<typeof playback.continueSocialCommentStory>): ReturnType<typeof playback.continueSocialCommentStory> =>
      transitioning ? { status: "rejected", reason: "INVALID_SOCIAL_CONTEXT" } : playback.continueSocialCommentStory(...args),
    getSocialAttachment: (...args: Parameters<typeof playback.getSocialAttachment>) =>
      playback.getSocialAttachment(...args),
    subscribeToSocialProfile: (...args: Parameters<typeof playback.subscribeToSocialProfile>) =>
      !transitioning && playback.subscribeToSocialProfile(...args),
    getCollection: () => playback.getCollection(),
    openMetaViewer(...args: Parameters<typeof playback.openMetaViewer>) {
      if (transitioning) return;
      const token = playback.openMetaViewer(...args);
      if (token) publish();
      return token;
    },
    readMetaViewer: (token: symbol) => {
      const meta=transitioning ? undefined : playback.readMetaViewer(token);
      return meta && { ...meta, text:meta.text===undefined?undefined:localized(meta.text,"message",meta.messageId,"text"),
        ...(meta.forwarded ? {forwarded:localizeForwarded(game,language(),meta.messageId,meta.forwarded)} : {}) };
    },
    closeMetaViewer(token: symbol) {
      if (transitioning || !playback.closeMetaViewer(token)) return false;
      publish();
      return true;
    },
    getChatHistory: (chatId: string) => playback.getChatHistory(chatId).map(message=>({ ...message,
      ...(message.text===undefined || message.deleted ? {} : {text:localized(message.text,"message",message.message_id,"text")}),
      ...(message.forwarded ? {forwarded:localizeForwarded(game,language(),message.message_id,message.forwarded)} : {}) })),
    getPollResults: (chatId: string) => playback.getPollResults(chatId).map(poll=>localizePoll(game,language(),poll)),
    getMessageAttachment: (chatId: string, messageId: string) => playback.getMessageAttachment(chatId, messageId),
    getGallery: () => playback.getGallery().map(slot=>slot.group===undefined?slot:{...slot,group:localized(slot.group,"media",slot.key,"gallery_group")}),
    getGalleryResource: (id: string) => playback.getGalleryResource(id),
    getWallpaperResource: (id: string) => playback.getWallpaperResource(id),
    getHomeWallpaper: () => settings.homeWallpaperId === undefined ? undefined : playback.getWallpaperResource(settings.homeWallpaperId),
    getChatWallpaper(chatId: string) {
      if (!playback.getView().availableChats.some(chat => chat.id === chatId)) return;
      const id = Object.prototype.hasOwnProperty.call(settings.chatWallpaperIds ?? {}, chatId) ? settings.chatWallpaperIds?.[chatId] : undefined;
      return id === undefined ? undefined : playback.getWallpaperResource(id);
    },
    setChatWallpaper(chatId: string, id?: string): boolean {
      if (transitioning || !playback.getView().availableChats.some(chat => chat.id === chatId) ||
          (id !== undefined && !playback.getWallpaperResource(id))) return false;
      const { chatWallpaperIds: previous, ...rest } = settings;
      const entries = Object.entries(previous ?? {}).filter(([key]) => key !== chatId);
      if (id !== undefined) entries.push([chatId, id]);
      setSettings(entries.length ? { ...rest, chatWallpaperIds: Object.fromEntries(entries) } : rest);
      return true;
    },
    setHomeWallpaper(id?: string): boolean {
      if (transitioning || (id !== undefined && !playback.getWallpaperResource(id))) return false;
      const { homeWallpaperId: _previous, ...rest } = settings;
      setSettings(id === undefined ? rest : { ...rest, homeWallpaperId: id });
      return true;
    },
    getAutosaveStatus(): WriteStatus {
      return failure ?? { status: draining || dirtyProfile || dirtyCurrent ? "pending" : "saved" };
    },
    isSwitchingStory: () => transitioning,
    activate: (context: PhoneContext) => !transitioning && activate(needsName ? { screen: "blocked" } : context),
    rewindStep: (token: symbol) => transitioning ? undefined : playback.rewindStep(token),
    rewindChoice: (token: symbol) => transitioning ? undefined : playback.rewindChoice(token),
    resumeRollback(token: symbol): boolean {
      if (transitioning || !playback.resumeRollback(token)) return false;
      publish();
      return true;
    },
    toggleReadAcceleration(chatId: string): boolean {
      if (transitioning || rejection || !playback.toggleReadAcceleration(chatId)) return false;
      publish();
      return true;
    },
    accelerate: (...args: Parameters<typeof playback.accelerate>) => !transitioning && playback.accelerate(...args),
    send: (...args: Parameters<typeof playback.send>) => !transitioning && playback.send(...args),
    selectChoice: (...args: Parameters<typeof playback.selectChoice>) => !transitioning && playback.selectChoice(...args),
    selectPollOption: (...args: Parameters<typeof playback.selectPollOption>) => !transitioning && playback.selectPollOption(...args),
    setSettings,
    flush,
    async retryAutosave() {
      assertIdle();
      failure = undefined;
      startAutosave();
      publish();
      await flush();
    },
    inspectSlot: (slotId: string) => enqueue(() => inspectSlot(slotId)),
    listSlots: () => enqueue(async () => {
      const ids = await repository.listSlots(gameId);
      return Promise.all(ids.map(inspectSlot));
    }),
    async saveSlot(slotId: string, { overwrite = false } = {}) {
      assertIdle();
      const snapshot = createSlotSave(game, slotId, story, savedAt());
      const address = slotAddress(slotId);
      await enqueue(async () => {
        if (await repository.read(game, address) !== null && overwrite !== true) {
          throw new Error(`Слот «${slotId}» занят. Для замены требуется подтверждение.`);
        }
        await repository.write(game, address, snapshot);
      });
    },
    loadSlot: (slotId: string) => switchStory({ kind: "slot", slotId }),
    startNewStory: (startPointId?: string, playerName?: string) => switchStory({ kind: "new", startPointId, playerName }),
    resetProgress,
  };
}

export type PersistentSession = ReturnType<typeof createSession>;
