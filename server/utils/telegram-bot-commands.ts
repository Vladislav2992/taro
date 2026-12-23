import { resolveLocale } from '../../shared/utils/locale'
import type { Sql } from 'postgres'
import { acknowledgeBotCallback, sendBotMessage } from './telegram-bot-retention-api'
import { channelLink, miniAppLink } from './telegram-bot-links'

const welcomePt = `✨ Olá! Boas-vindas ao Arcanum.

Ninguém conhece você melhor do que você. Talvez as respostas que você procura já estejam dentro de você.

🃏 O Arcanum é um aplicativo de tarô que ajuda você a olhar para seus sentimentos, relacionamentos e situações da vida por uma nova perspectiva.

As cartas não decidem por você. Elas ajudam a perceber o que talvez tenha passado despercebido.

Escolha uma tiragem, tire suas cartas e receba uma interpretação personalizada.

Talvez hoje você descubra algo novo sobre si. 🤍`

const welcome = `✨ Привет! Рады тебя видеть в Arcanum.

🃏 Arcanum — приложение с картами Таро, которое поможет разобраться в чувствах, отношениях и жизненных ситуациях, взглянуть на привычные вещи с новой стороны.

Никто не знает тебя лучше, чем ты сама. И ответы, которые ты ищешь, возможно, уже внутри тебя.

Карты не решают за тебя, а помогают заметить то, что раньше оставалось незамеченным.

Выбери интересующую тему, вытяни карты и получи персональную интерпретацию.

Возможно, именно сегодня ты откроешь для себя что-то новое. 🤍`

const settings = '✨ Иногда Arcanum может присылать небольшие послания, знакомить с картами и напоминать о времени для себя. Обычно не чаще одного раза в несколько дней.'
const enabled = '✨ Напоминания включены. Иногда будем делиться с тобой чем-нибудь интересным.'
const disabled = 'Напоминания отключены. Arcanum всегда рядом, когда захочешь вернуться. 🤍'

function record(value: unknown) {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function privateChat(value: unknown) {
  const chat = record(value)
  if (chat?.type === 'private' && typeof chat.id === 'number' && Number.isSafeInteger(chat.id) && chat.id > 0) {
    return chat.id
  }
}

export function parseBotCommand(update: Record<string, unknown>, username: string) {
  const updateId = update.update_id as number
  if (!Number.isSafeInteger(updateId) || updateId <= 0) return
  const membership = record(update.my_chat_member)
  const membershipId = privateChat(membership?.chat)
  const status = record(membership?.new_chat_member)?.status
  if (membershipId && (status === 'member' || status === 'kicked' || status === 'left')) {
    return { updateId, chatId: String(membershipId), kind: 'membership' as const, reachable: status === 'member', date: membership?.date }
  }
  const callback = record(update.callback_query)
  const message = record(callback ? callback.message : update.message)
  const chatId = privateChat(message?.chat)
  if (!chatId || record((callback ?? message)?.from)?.id !== chatId) return
  if (callback) {
    const data = callback.data
    if (typeof callback.id !== 'string' || (data !== 'arcanum:settings' && data !== 'arcanum:on' && data !== 'arcanum:off')) return
    return {
      updateId, chatId: String(chatId), language: record((callback ?? message)?.from)?.language_code, kind: data === 'arcanum:settings' ? 'settings' as const : 'consent' as const,
      callbackId: callback.id, consent: data === 'arcanum:on', reachable: true,
    }
  }
  const command = typeof message?.text === 'string'
    && message.text.match(/^\/(start|settings|stop)(?:@([a-z0-9_]+))?(?:\s|$)/i)
  if (!command || (command[2] && command[2].toLowerCase() !== username.toLowerCase())) return
  const name = command[1]?.toLowerCase()
  return {
    updateId, chatId: String(chatId), language: record((callback ?? message)?.from)?.language_code, kind: name === 'start' ? 'start' as const : name === 'stop' ? 'consent' as const : 'settings' as const,
    consent: false, reachable: true, date: message?.date,
  }
}

export async function handleBotCommand(sql: Sql, command: NonNullable<ReturnType<typeof parseBotCommand>>, options: {
  token: string
  appUrl: string
  channelUrl: string
  request?: typeof fetch
}) {
  const { chatId, updateId, kind } = command
  const started = kind === 'start'
  const consent = kind === 'consent' ? command.consent : null
  const timestamp = 'date' in command && typeof command.date === 'number'
    && Number.isSafeInteger(command.date) && command.date > 0 && command.date <= Date.now() / 1000
    ? new Date(command.date * 1000) : new Date(Math.floor(Date.now() / 1000) * 1000)
  const state = await sql.begin(async (tx) => {
    const [profile] = await tx`SELECT u.locale, c.locale AS contact_locale
      FROM (SELECT ${chatId}::text AS telegram_id) AS sender
      LEFT JOIN telegram_users u USING (telegram_id) LEFT JOIN telegram_bot_contacts c USING (telegram_id)`
    const locale = resolveLocale(profile?.locale, 'language' in command ? command.language : null, profile?.contact_locale)
    const [reserved] = await tx`
      INSERT INTO telegram_bot_updates (update_id, telegram_id, started, locale)
      VALUES (${updateId}, ${chatId}, ${started}, ${locale})
      ON CONFLICT DO NOTHING RETURNING update_id
    `
    if (!reserved) return
    const [contact] = await tx<{ consent: boolean; consent_update_id: string | null; reachable: boolean; reachability_version: string }[]>`
      INSERT INTO telegram_bot_contacts
        (telegram_id, chat_id, locale, first_started_at, last_started_at, consent, consent_changed_at, consent_update_id, reachable, reachability_changed_at)
      VALUES (${chatId}, ${chatId}, ${locale}, ${started ? timestamp : null}, ${started ? timestamp : null},
        COALESCE(${consent}::boolean, false), CASE WHEN ${consent}::boolean IS NOT NULL THEN ${timestamp}::timestamptz END,
        ${consent === null ? null : updateId}, ${command.reachable}, ${timestamp})
      ON CONFLICT (telegram_id) DO UPDATE SET
        locale = EXCLUDED.locale,
        first_started_at = LEAST(telegram_bot_contacts.first_started_at, EXCLUDED.first_started_at),
        last_started_at = GREATEST(telegram_bot_contacts.last_started_at, EXCLUDED.last_started_at),
        consent = CASE WHEN (EXCLUDED.consent_changed_at, EXCLUDED.consent_update_id) >
          (COALESCE(telegram_bot_contacts.consent_changed_at, '-infinity'), telegram_bot_contacts.consent_update_id)
          THEN EXCLUDED.consent ELSE telegram_bot_contacts.consent END,
        consent_update_id = CASE WHEN (EXCLUDED.consent_changed_at, EXCLUDED.consent_update_id) >
          (COALESCE(telegram_bot_contacts.consent_changed_at, '-infinity'), telegram_bot_contacts.consent_update_id)
          THEN EXCLUDED.consent_update_id ELSE telegram_bot_contacts.consent_update_id END,
        consent_changed_at = GREATEST(telegram_bot_contacts.consent_changed_at, EXCLUDED.consent_changed_at),
        reachable = CASE WHEN EXCLUDED.reachability_changed_at >= telegram_bot_contacts.reachability_changed_at
          THEN EXCLUDED.reachable ELSE telegram_bot_contacts.reachable END,
        reachability_version = CASE WHEN EXCLUDED.reachability_changed_at >= telegram_bot_contacts.reachability_changed_at
          THEN telegram_bot_contacts.reachability_version + 1 ELSE telegram_bot_contacts.reachability_version END,
        reachability_changed_at = GREATEST(telegram_bot_contacts.reachability_changed_at, EXCLUDED.reachability_changed_at)
      RETURNING consent, consent_update_id, reachable, reachability_version
    `
    if (!contact) return
    if (consent !== null && contact.consent_update_id === String(updateId)) {
      await tx`UPDATE telegram_bot_updates SET consent_event = ${consent} WHERE update_id = ${updateId}`
    }
    if (!contact.reachable && kind === 'membership' && !command.reachable) {
      await tx`UPDATE telegram_bot_updates SET blocked = true WHERE update_id = ${updateId}`
    }
    return { ...contact, pt: locale === 'pt-BR' }
  })
  if (!state || kind === 'membership') return
  if ('callbackId' in command && command.callbackId) {
    await acknowledgeBotCallback(options.token, command.callbackId, options.request)
  }
  if (!state.reachable) return
  const appUrl = miniAppLink(options.appUrl)
  const { pt } = state
  const channel = channelLink(pt ? process.env.ARCANUM_CHANNEL_PT_BR || '' : options.channelUrl)
  const buttons = started
    ? [
        ...(appUrl ? [[{ text: pt ? '✨ Fazer uma tiragem' : '✨ Сделать расклад', url: appUrl }]] : []),
        ...(channel ? [[{ text: pt ? 'Nosso canal' : 'Наш канал', url: channel }]] : []),
        [{ text: pt ? '🔔 Configurar lembretes' : '🔔 Настроить напоминания', callback_data: 'arcanum:settings' }],
      ]
    : [[state.consent
        ? { text: pt ? '🔕 Desativar lembretes' : '🔕 Отключить напоминания', callback_data: 'arcanum:off' }
        : { text: pt ? '🔔 Ativar lembretes' : '🔔 Включить напоминания', callback_data: 'arcanum:on' }]]
  const result = await sendBotMessage(options.token, chatId,
    pt ? (started ? welcomePt : kind === 'settings'
      ? '✨ De vez em quando, o Arcanum envia mensagens sobre as cartas e lembra você de reservar um tempo para si. Em geral, no máximo uma vez a cada poucos dias.'
      : state.consent ? '✨ Lembretes ativados. De vez em quando, vamos compartilhar algo interessante com você.'
        : 'Lembretes desativados. O Arcanum estará aqui quando você quiser voltar. 🤍')
      : started ? welcome : kind === 'settings' ? settings : state.consent ? enabled : disabled,
    buttons, false, options.request)
  if (started && result.status === 'sent') {
    await sql`UPDATE telegram_bot_updates SET welcome_sent_at = now() WHERE update_id = ${updateId}`
  }
  if (result.status === 'failed' && result.blocked) {
    await sql.begin(async (tx) => {
      const [blocked] = await tx`
        UPDATE telegram_bot_contacts SET reachable = false, reachability_changed_at = date_trunc('second', now()),
          reachability_version = reachability_version + 1
        WHERE telegram_id = ${chatId} AND reachability_version = ${state.reachability_version}
        RETURNING telegram_id
      `
      if (blocked) await tx`UPDATE telegram_bot_updates SET blocked = true WHERE update_id = ${updateId}`
    })
  }
}
