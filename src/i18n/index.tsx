import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { en } from './en';
import { es } from './es';
import type {
  Dictionaries,
  Dictionary,
  Locale,
  MessageKey,
  TranslationParams,
} from './types';

export type { Dictionary, Locale, MessageKey, TranslationParams } from './types';
export { en, es };

/** Clave de `localStorage` donde se persiste el locale elegido. */
export const LOCALE_STORAGE_KEY = 'archview.locale';

/** Locale de referencia para fallback cuando falta una clave. */
export const DEFAULT_LOCALE: Locale = 'en';

export const dictionaries: Dictionaries = { en, es };

export function isLocale(value: unknown): value is Locale {
  return value === 'en' || value === 'es';
}

/**
 * Locale inicial: el guardado en `localStorage` (`archview.locale`) si es
 * válido; si no, `navigator.language` cuando empieza por `es`; si no, `en`.
 * Tolera entornos sin `localStorage`/`navigator` (tests, SSR).
 */
export function detectInitialLocale(): Locale {
  try {
    const stored =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(LOCALE_STORAGE_KEY)
        : null;
    if (isLocale(stored)) return stored;
  } catch {
    // localStorage puede lanzar (modo privado, permisos): se ignora.
  }
  try {
    const language =
      typeof navigator !== 'undefined' ? navigator.language : undefined;
    if (language && language.toLowerCase().startsWith('es')) return 'es';
  } catch {
    // navigator no disponible: se usa el locale por defecto.
  }
  return 'en';
}

/** Interpolación simple `{param}`; los parámetros ausentes quedan intactos. */
export function interpolate(
  template: string,
  params?: TranslationParams
): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match
  );
}

export type Translator = (key: string, params?: TranslationParams) => string;

/**
 * Crea un traductor con fallback: diccionario del locale → `en` → la propia
 * clave. Acepta diccionarios parciales para tests y claves futuras.
 */
export function createTranslator(
  locale: Locale,
  dicts: Partial<Record<Locale, Partial<Dictionary>>> = dictionaries
): Translator {
  return (key, params) => {
    const template =
      (dicts[locale] as Partial<Record<string, string>> | undefined)?.[key] ??
      (dicts[DEFAULT_LOCALE] as Partial<Record<string, string>> | undefined)?.[key];
    if (template === undefined) return key;
    return interpolate(template, params);
  };
}

/** Traduce con los diccionarios reales y fallback a `en`, luego a la clave. */
export function translate(
  locale: Locale,
  key: string,
  params?: TranslationParams
): string {
  return createTranslator(locale)(key, params);
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: MessageKey, params?: TranslationParams) => string;
}

export const I18nContext = createContext<I18nContextValue | null>(null);

export interface I18nProviderProps {
  children: ReactNode;
  /** Locale inicial explícito; si falta, se detecta con `detectInitialLocale()`. */
  initialLocale?: Locale;
  /** Alias de `initialLocale`. */
  defaultLocale?: Locale;
}

export function I18nProvider({
  children,
  initialLocale,
  defaultLocale,
}: I18nProviderProps) {
  const [locale, setLocaleState] = useState<Locale>(
    () =>
      initialLocale ??
      (isLocale(defaultLocale) ? defaultLocale : detectInitialLocale())
  );

  const setLocale = useCallback((next: Locale) => {
    if (!isLocale(next)) return;
    setLocaleState(next);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // Persistir es best-effort: el locale en memoria ya cambió.
    }
  }, []);

  const value = useMemo<I18nContextValue>(() => {
    const translateForLocale = createTranslator(locale);
    return {
      locale,
      setLocale,
      t: (key, params) => translateForLocale(key, params),
    };
  }, [locale, setLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** Hook de i18n. Lanza si se usa fuera de `<I18nProvider>`. */
export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within an <I18nProvider>.');
  }
  return context;
}

/**
 * Locale del contexto si hay provider, `undefined` si no. Lo usan los hooks
 * de datos, que también aceptan un `locale` explícito y no deben romper
 * fuera del provider (p. ej. en tests existentes).
 */
export function useContextLocale(): Locale | undefined {
  return useContext(I18nContext)?.locale;
}
