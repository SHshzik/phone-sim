import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";

export const MAX_PLAYER_NAME_LENGTH = 60;
type NameState = { readonly playerName?: string };

export function defaultPlayerName(game: ValidatedGamePackageV1): string {
  return game.characters.find(({ id }) => id === game.manifest.player_character_id)!.display_name;
}

export function canChoosePlayerName(game: ValidatedGamePackageV1): boolean {
  return game.manifest.allow_player_name === true;
}

export function isValidPlayerName(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && value.length > 0 &&
    [...value].length <= MAX_PLAYER_NAME_LENGTH && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

/** Only an author-enabled, deliberate new-game name can create an override. */
export function resolvePlayerNameOverride(game: ValidatedGamePackageV1, proposed?: string): string | undefined {
  if (proposed === undefined) return undefined;
  if (!canChoosePlayerName(game)) throw new Error("Автор не разрешил менять имя главного героя.");
  if (proposed === defaultPlayerName(game)) return undefined;
  const name = proposed.trim();
  if (!isValidPlayerName(name)) throw new Error("Введите имя от 1 до 60 символов без управляющих символов.");
  return name === defaultPlayerName(game) ? undefined : name;
}

export function validPlayerNameState(game: ValidatedGamePackageV1, state: NameState): boolean {
  return !Object.prototype.hasOwnProperty.call(state, "playerName") ||
    (canChoosePlayerName(game) && isValidPlayerName(state.playerName));
}

export function getPlayerName(game: ValidatedGamePackageV1, state: NameState): string {
  return state.playerName ?? defaultPlayerName(game);
}

export function renderPlayerText(game: ValidatedGamePackageV1, state: NameState, text: string): string {
  // Substitution at presentation only. Capture neither regex replacement syntax nor other words.
  return text.replace(/\{player_name\}/g, () => getPlayerName(game, state));
}

export function getCharacterDisplayName(game: ValidatedGamePackageV1, state: NameState, characterId: string): string | undefined {
  if (characterId === game.manifest.player_character_id) return getPlayerName(game, state);
  const name = game.characters.find(({ id }) => id === characterId)?.display_name;
  return name === undefined ? undefined : renderPlayerText(game, state, name);
}
