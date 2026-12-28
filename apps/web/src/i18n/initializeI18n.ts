import { initializeGT } from "gt-react";
import contextBrandEnOverrides from "virtual:context-brand-en-overrides";

import { IS_CONTEXT_BRAND } from "../branding";
import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// Distinct GT source ("en-GB") vs active English ("en-US") makes GT consult the ~199-key
// Context override map while falling back to inline English source; both use ISO-3166 regions.
const GT_SOURCE_LOCALE = IS_CONTEXT_BRAND ? "en-GB" : DEFAULT_LOCALE;
export const BRANDED_ENGLISH_LOCALE = "en-US";

export function toGtLocale(catalogLocale: string): string {
  return IS_CONTEXT_BRAND && catalogLocale === DEFAULT_LOCALE
    ? BRANDED_ENGLISH_LOCALE
    : catalogLocale;
}

export function isEnglishGtLocale(locale: string): boolean {
  return (
    locale === DEFAULT_LOCALE ||
    (IS_CONTEXT_BRAND && (locale === BRANDED_ENGLISH_LOCALE || locale === GT_SOURCE_LOCALE))
  );
}

async function loadTranslations(locale: string): Promise<unknown> {
  if (IS_CONTEXT_BRAND && locale === BRANDED_ENGLISH_LOCALE) {
    return contextBrandEnOverrides;
  }
  if (locale === DEFAULT_LOCALE || locale === GT_SOURCE_LOCALE) return {};
  const module: { default: unknown } = await loadOptionalChunk(
    () => import(`./translations/${locale}.json`),
  );
  return module.default;
}

initializeGT({
  defaultLocale: GT_SOURCE_LOCALE,
  locales: SUPPORTED_LOCALES.map(toGtLocale),
  loadTranslations,
});
