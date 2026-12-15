import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';

/**
 * UI language for the SmiRing Connect screens an external invite-link guest sees.
 *
 * Deliberately tiny: no library, no persisted choice. The language comes from the invite
 * URL (`/j/:token?lang=en`) and nothing else, so the same room can be shared with some
 * guests in English and others in Japanese just by sending a different link. Anything
 * rendered outside a <LocaleProvider> (every logged-in page) stays Japanese.
 *
 * Usage: `const t = useT(); t('参加する', 'Join')` — Japanese first because that is what
 * the source already contains, so wrapping an existing string is a minimal diff.
 */
export type Locale = 'ja' | 'en';

export const DEFAULT_LOCALE: Locale = 'ja';

/** Query parameter that carries the language on an invite URL. */
export const LOCALE_QUERY_PARAM = 'lang';

/** Anything that is not a supported language falls back to Japanese. */
export function parseLocale(value: string | null | undefined): Locale {
  return value?.toLowerCase() === 'en' ? 'en' : DEFAULT_LOCALE;
}

/** The invite URL with `lang` set (English), or with it removed (Japanese). */
export function withLocale(inviteUrl: string, locale: Locale): string {
  try {
    const url = new URL(inviteUrl);
    if (locale === DEFAULT_LOCALE) url.searchParams.delete(LOCALE_QUERY_PARAM);
    else url.searchParams.set(LOCALE_QUERY_PARAM, locale);
    return url.toString();
  } catch {
    return inviteUrl;
  }
}

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext);
}

/** Returns a picker: `t(japanese, english)` gives the string for the current language. */
export function useT(): (ja: string, en: string) => string {
  const locale = useLocale();
  return useCallback((ja: string, en: string) => (locale === 'en' ? en : ja), [locale]);
}

/** For code that needs both the picker and the language (date formatting, plurals). */
export function useTWithLocale() {
  const locale = useLocale();
  const t = useT();
  return useMemo(() => ({ t, locale }), [t, locale]);
}
