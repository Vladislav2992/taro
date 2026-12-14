function telegramLink(value: string) {
  if (!URL.canParse(value)) return null
  const url = new URL(value)
  if (url.origin !== 'https://t.me' || url.username || url.password || url.hash) return null
  return url
}

export function miniAppLink(value: string, notificationId?: string) {
  const url = telegramLink(value)
  if (!url || !/^\/[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)?\/?$/.test(url.pathname)) return null
  url.searchParams.set('startapp', notificationId ? `ntf_${notificationId}` : '')
  return url.href
}

export function channelLink(value: string) {
  const url = telegramLink(value)
  return url && url.pathname !== '/' ? url.href : null
}
