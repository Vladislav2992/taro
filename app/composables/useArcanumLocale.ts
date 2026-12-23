import ru from '~~/shared/data/ui.ru.json'
import pt from '~~/shared/data/ui.pt-BR.json'
import type { Locale } from '~~/shared/utils/locale'
import { localCard, localLayout } from '~~/shared/utils/localized-catalog'
import type { ICard, ICardLayout } from '~~/shared/types'

const dictionaries = { ru, 'pt-BR': pt }

export function useArcanumLocale() {
  const locale = useState<Locale>('locale', () => 'ru')
  const revision = useState('locale-revision', () => 0)
  function t(key: keyof typeof ru, params: Record<string, string | number> = {}) {
    return dictionaries[locale.value][key].replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
  }
  return {
    locale, revision, t,
    cardText: (card: ICard) => localCard(card, locale.value),
    layoutText: (layout: ICardLayout) => localLayout(layout, locale.value),
  }
}
