import { createError } from 'h3'

const packages = [
  { packageId: 'single', title: '1 кредит Taro', description: 'Один подробный расклад Таро.', credits: 1, priceKey: 'starsPriceSingle' },
  { packageId: 'medium', title: '3 кредита Taro', description: 'Три подробных расклада Таро.', credits: 3, priceKey: 'starsPriceMedium' },
  { packageId: 'large', title: '10 кредитов Taro', description: 'Десять подробных раскладов Таро.', credits: 10, priceKey: 'starsPriceLarge' },
] as const

export type StarsPackageId = typeof packages[number]['packageId']

export interface StarsCatalogConfig {
  starsPriceSingle: unknown
  starsPriceMedium: unknown
  starsPriceLarge: unknown
  starsOrderTtlMinutes: unknown
}

function positiveInteger(value: unknown) {
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) value = Number(value)
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2_147_483_647
    ? value
    : null
}

export function getStarsPackageDetails(packageId: unknown) {
  return packages.find((entry) => entry.packageId === packageId)
}

export function getStarsPackages(config: StarsCatalogConfig) {
  return packages.map(({ packageId, title, description, credits, priceKey }) => {
    const amountXtr = positiveInteger(config[priceKey])
    if (amountXtr === null) {
      throw createError({ statusCode: 503, statusMessage: 'Telegram Stars package prices are not configured correctly' })
    }
    return { packageId, title, description, credits, amountXtr, currency: 'XTR' as const }
  })
}

export function getStarsOrderTtlMinutes(config: StarsCatalogConfig) {
  const ttl = positiveInteger(config.starsOrderTtlMinutes)
  if (ttl === null) {
    throw createError({ statusCode: 503, statusMessage: 'Telegram Stars order TTL is not configured correctly' })
  }
  return ttl
}
