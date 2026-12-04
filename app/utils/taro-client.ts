interface TaroRequest {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: Record<string, unknown>
  signal?: AbortSignal
  timeout?: number
  retry?: number
}

type MockRequest = (path: string, options?: TaroRequest) => Promise<unknown>
let mock: MockRequest | undefined

export function installTaroMock(request: MockRequest) {
  if (import.meta.dev) mock = request
}

export async function taroFetch<T>(path: string, options?: TaroRequest, realPath = path): Promise<T> {
  if (import.meta.dev && mock) return await mock(path, options) as T
  return await $fetch<T>(realPath, options) as T
}

export function taroStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  if (import.meta.dev && mock) {
    return {
      getItem: (key) => localStorage.getItem(`taro:mock:draft:${key}`),
      setItem: (key, value) => localStorage.setItem(`taro:mock:draft:${key}`, value),
      removeItem: (key) => localStorage.removeItem(`taro:mock:draft:${key}`),
    }
  }
  return localStorage
}
