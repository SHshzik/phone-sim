import type { ValidateFunction } from "ajv";
import type { CharacterV1, ChatV1, ContactV1, EpisodeV1, GameManifestV1, MediaV1, SocialRegistryV1, VariableV1 } from "./game-package.ts";

export const validateManifest: ValidateFunction<GameManifestV1>;
export const validateCharacters: ValidateFunction<CharacterV1[]>;
export const validateChats: ValidateFunction<ChatV1[]>;
export const validateEpisode: ValidateFunction<EpisodeV1>;
export const validateMedia: ValidateFunction<MediaV1[]>;
export const validateVariables: ValidateFunction<VariableV1[]>;
export const validateContacts: ValidateFunction<ContactV1[]>;
export const validateSocial: ValidateFunction<SocialRegistryV1>;
