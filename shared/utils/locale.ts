export type Locale = 'ru' | 'pt-BR'

export function isLocale(value: unknown): value is Locale {
  return value === 'ru' || value === 'pt-BR'
}

export function resolveLocale(saved?: unknown, telegram?: unknown, browser?: unknown,
  fallback: unknown = process.env.ARCANUM_FALLBACK_LOCALE): Locale {
  if (isLocale(saved)) return saved
  const language = typeof telegram === 'string' && telegram.trim() ? telegram : browser
  switch (typeof language === 'string' && language.trim().toLowerCase()) {
    case 'ru': case 'ru-ru': return 'ru'
    case 'pt': case 'pt-br': case 'pt-pt': return 'pt-BR'
    default: return isLocale(fallback) ? fallback : 'pt-BR'
  }
}
