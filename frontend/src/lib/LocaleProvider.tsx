import { useEffect, type ReactNode } from 'react';
import { LocaleContext, type Locale } from './locale';

/** Gives the screens below it a UI language. See locale.ts for the picker (`useT`). */
export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  // Tell the browser what language the page is actually in (index.html says "ja"), so Chrome's
  // translate offer matches the UI the guest sees instead of treating English as Japanese.
  useEffect(() => {
    const root = document.documentElement;
    const previous = root.lang;
    root.lang = locale;
    return () => {
      root.lang = previous;
    };
  }, [locale]);
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}
