// Новые версии MUSICH.
//
// Сервер сам раз в сутки смотрит последний релиз на GitHub (/api/server/update) — это про сервер.
// Приложение на телефоне и программа для ПК — отдельные сборки со своей версией: их сервер не знает (и сервера может
// не быть вовсе), поэтому они раз в сутки спрашивают GitHub сами. Только номер последней версии — о человеке ничего
// не уходит. Выключается в настройках («Проверять обновления приложения»).

import { isHost } from '../mode'

const REPO = 'rozev-and/Musich'
const CACHE_KEY = 'musich-upd-latest' // { at, v, url } — чтобы не спрашивать GitHub чаще раза в сутки
const OFF_KEY = 'musich-upd-app-off'
const DAY = 24 * 3600_000

export type AppKind = 'phone' | 'pc'
/** Своя сборка со своей версией: телефон или программа для ПК. Веб-морда сервера — это и есть сервер */
export const appKind: AppKind | null = isHost ? null : import.meta.env.VITE_PLATFORM === 'desktop' ? 'pc' : 'phone'

/** Прямая ссылка на файл последнего релиза — те же имена, что у кнопок «Скачать» в README */
export const downloadUrl = (k: AppKind) => `https://github.com/${REPO}/releases/latest/download/${k === 'pc' ? 'MUSICH-PC-Setup.exe' : 'MUSICH.apk'}`

/** a новее b? Версии вида 0.2.1 (буква v в начале не мешает) */
export function newer(a: string, b: string) {
  const pa = a.replace(/^v/, '').split('.').map(Number)
  const pb = b.replace(/^v/, '').split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0)
  return false
}

export const appCheckOn = () => localStorage.getItem(OFF_KEY) !== '1'
export const setAppCheck = (on: boolean) => (on ? localStorage.removeItem(OFF_KEY) : localStorage.setItem(OFF_KEY, '1'))

// Крестик на «Главной»: эту версию там больше не показываем (в «Настройках» плашка остаётся всегда).
// По записи на плашку — «app:0.2.3», «server:0.2.3»: закрыл одну — другая не возвращается
const SKIP_KEY = 'musich-upd-skip'
const skips = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(SKIP_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? (v as string[]) : []
  } catch {
    return []
  }
}
export const skipped = (v: string) => skips().includes(v)
export const skip = (v: string) => {
  const kind = v.split(':')[0]
  localStorage.setItem(SKIP_KEY, JSON.stringify([...skips().filter((x) => !x.startsWith(kind + ':')), v]))
}

/** Последний релиз на GitHub — из запомненного, если спрашивали меньше суток назад */
export async function latestRelease(): Promise<{ v: string; url: string } | null> {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null') as { at: number; v: string; url: string } | null
    if (c && Date.now() - c.at < DAY) return c.v ? c : null
  } catch {
    /* испорченная запись — спросим заново */
  }
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(8000) })
    if (!r.ok) throw new Error(String(r.status))
    const j = (await r.json()) as { tag_name?: string; html_url?: string }
    const v = (j.tag_name ?? '').replace(/^v/, '')
    const out = { at: Date.now(), v, url: j.html_url ?? `https://github.com/${REPO}/releases/latest` }
    localStorage.setItem(CACHE_KEY, JSON.stringify(out))
    return v ? out : null
  } catch {
    // нет сети или GitHub не ответил — попробуем через час, а не через сутки
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now() - DAY + 3600_000, v: '', url: '' }))
    return null
  }
}

/** Есть ли новая версия этого приложения (телефон / ПК) */
export async function appUpdate(): Promise<{ v: string; url: string; kind: AppKind } | null> {
  if (!appKind || !appCheckOn()) return null
  const r = await latestRelease()
  return r && newer(r.v, __APP_VERSION__) ? { ...r, kind: appKind } : null
}
