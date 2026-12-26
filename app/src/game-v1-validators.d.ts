import type { ValidateFunction } from "ajv";
import type { CharacterV1, ChatV1, EpisodeV1, GameManifestV1 } from "./game-package.ts";

export const validateManifest: ValidateFunction<GameManifestV1>;
export const validateCharacters: ValidateFunction<CharacterV1[]>;
export const validateChats: ValidateFunction<ChatV1[]>;
export const validateEpisode: ValidateFunction<EpisodeV1>;
