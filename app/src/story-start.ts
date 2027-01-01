import type { StartPointV1, VariableV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";

export type StoryStartBaseline = Readonly<{
  startPointId?: string;
  episodeId: string;
  storyMinutes: number;
  availableChatIds: readonly string[];
  unlockContactIds: readonly string[];
  variables: Readonly<Record<string, VariableV1["initial_value"]>>;
}>;

export function manifestStartMinutes(game: Pick<ValidatedGamePackageV1, "manifest">): number {
  const [hours, minutes] = (game.manifest.start_time ?? "09:00").split(":").map(Number);
  return hours * 60 + minutes;
}

export function listStoryStartPoints(game: ValidatedGamePackageV1): readonly Readonly<Pick<StartPointV1, "id" | "title" | "chapter_id" | "episode_id">>[] {
  return Object.freeze((game.manifest.start_points ?? []).map(({ id, title, chapter_id, episode_id }) =>
    Object.freeze({ id, title, chapter_id, episode_id })));
}

/** The omitted ID is the normal start; unknown IDs never fall back silently. */
export function resolveStoryStart(game: ValidatedGamePackageV1, startPointId?: string): StoryStartBaseline | undefined {
  const point = game.manifest.start_points?.find(({ id }) => id === startPointId);
  if (startPointId !== undefined && point === undefined) return undefined;
  const variables = Object.fromEntries(game.variables.map(({ id, initial_value }) => [id, initial_value]));
  for (const { variable_id, value } of point?.variable_overrides ?? []) variables[variable_id] = value;
  return Object.freeze({
    ...(point ? { startPointId: point.id } : {}),
    episodeId: point?.episode_id ?? game.manifest.start_episode_id,
    storyMinutes: manifestStartMinutes(game) + (point?.advance_minutes ?? 0),
    availableChatIds: Object.freeze([...(point?.initial_chat_ids ?? game.manifest.initial_chat_ids ?? game.chats.map(({ id }) => id))]),
    unlockContactIds: Object.freeze([...(point?.unlock_contact_ids ?? [])]),
    variables: Object.freeze(variables),
  });
}
