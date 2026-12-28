import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const LinkTitleInput = Schema.Struct({
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
});
export type LinkTitleInput = typeof LinkTitleInput.Type;

export const LinkTitleResult = Schema.Struct({
  /** Null when nothing readable names the link. */
  title: Schema.NullOr(Schema.String),
});
export type LinkTitleResult = typeof LinkTitleResult.Type;
