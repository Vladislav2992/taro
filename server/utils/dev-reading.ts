export function isDevReadingEnabled(setting: unknown) {
  return import.meta.dev && (setting === true || setting === 'true')
}
