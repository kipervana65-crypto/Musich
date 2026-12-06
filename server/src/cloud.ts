import { randomBytes, createHash } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { Readable } from 'node:stream'
import type { FastifyRequest, FastifyReply } from 'fastify'
import { tx, nextSeq, getUserSetting, setUserSetting, type Db } from './db.ts'
import { badRequest, HttpError } from './errors.ts'
import type { Library, Track } from './library.ts'
import { AUDIO_MIME } from './media.ts'

export const providers = ['google', 'yandex'] as const
export type Provider = typeof providers[number]
export function provider(name: string): Provider {
  if (name === 'google' || name === 'yandex') return name
  throw badRequest('Неизвестное хранилище')
}

interface Account {
  user_id: string
  provider: Provider
  account: string
  access: string
  refresh: string
  expires: number
  error: string | null
}

const yandexRedirect = 'https://oauth.yandex.ru/verification_code'
const drive = 'https://www.googleapis.com/drive/v3'
const disk = 'https://cloud-api.yandex.net/v1/disk'
const oauth = {
  google: ['https://accounts.google.com/o/oauth2/v2/auth', 'https://oauth2.googleapis.com/token', 'https://www.googleapis.com/auth/drive.file'],
  yandex: ['https://oauth.yandex.ru/authorize', 'https://oauth.yandex.ru/token', 'cloud_api:disk.app_folder cloud_api:disk.info'],
}
interface OAuthConfig {
  client_id: string
  client_secret: string
  redirect_uri: string
}

function config(db: Db, user: string, p: Provider): OAuthConfig | undefined {
  const personal = getUserSetting(db, user, 'cloudOAuth:' + p)
  if (personal) {
    const cfg = JSON.parse(personal) as OAuthConfig
    return p === 'yandex' ? { ...cfg, redirect_uri: yandexRedirect } : cfg
  }
  const prefix = 'MUSICH_' + p.toUpperCase()
  const origin = process.env.MUSICH_CLOUD_ORIGIN?.replace(/\/$/, '')
  const client_id = process.env[prefix + '_CLIENT_ID']
  const client_secret = process.env[prefix + '_CLIENT_SECRET']
  if (origin && client_id && client_secret) return { client_id, client_secret, redirect_uri: p === 'yandex' ? yandexRedirect : origin + '/api/cloud/' + p + '/callback' }
}

async function checked(url: string, init?: RequestInit) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000), ...init })
  if (!res.ok) {
    await res.body?.cancel()
    throw new HttpError(502, 'integration', `Облачное хранилище вернуло HTTP ${res.status}`)
  }
  return res
}

function headers(p: Provider, access: string) {
  return { Authorization: (p === 'google' ? 'Bearer ' : 'OAuth ') + access }
}

async function tokens(db: Db, user: string, p: Provider, grant: Record<string, string>) {
  const cfg = config(db, user, p)
  if (!cfg) throw badRequest('Владелец сервера должен настроить OAuth')
  const res = await checked(oauth[p][1], { method: 'POST', body: new URLSearchParams({ ...cfg, ...grant }) })
  const data = await res.json() as { access_token: string; refresh_token?: string; expires_in: number }
  if (!data.access_token || !(data.expires_in > 0)) throw badRequest('Облако не выдало ключ доступа')
  return data
}

// Only the completed copy for this version and currently linked external account can serve audio.
export const activeCopies = `SELECT c.* FROM cloud_files c JOIN cloud_accounts a
  USING (user_id, provider, account) WHERE c.ready = 1`

export class Clouds {
  private db: Db
  private lib: Library
  private pending = new Map<string, { user: string; p: Provider; until: number; verifier: string; exchanging?: boolean }>()
  private actions = new Map<string, Promise<unknown>>()
  private uploads = new Map<string, Promise<void>>()
  private removals = new Map<string, Promise<Track>>()
  private refreshing = new Map<string, Promise<string>>()
  private timer: NodeJS.Timeout
  private running?: Promise<void>
  private shutdown = new AbortController()
  private retryAfter = new Map<string, number>()

  constructor(lib: Library) {
    this.lib = lib
    this.db = lib.db
    this.timer = setInterval(() => this.wake(), 30_000)
    this.timer.unref()
  }

  private accounts(user: string) {
    return this.db.prepare(`SELECT a.* FROM cloud_accounts a WHERE user_id = ? ORDER BY
      (SELECT count(*) FROM cloud_files c WHERE c.user_id=a.user_id AND c.provider=a.provider AND c.account=a.account AND ready=1), a.provider`).all(user) as unknown as Account[]
  }

  status(user: string) {
    const accounts = this.accounts(user)
    return providers.map(p => {
      const account = accounts.find(a => a.provider === p)
      const copies = account && this.db.prepare(`SELECT count(*) AS n FROM cloud_files c JOIN tracks t ON c.track_id=t.id AND c.hash=t.hash
        WHERE c.user_id=? AND c.provider=? AND c.account=? AND c.ready=1 AND t.status='available'`).get(user, p, account.account)
      return { provider: p, tracks: Number(copies?.n ?? 0), personal: !!getUserSetting(this.db, user, 'cloudOAuth:' + p), configured: !!config(this.db, user, p), connected: !!account, error: account?.error }
    })
  }

  configure(user: string, p: Provider, clientId: string, clientSecret: string, origin: string) {
    if (this.accounts(user).some(a => a.provider === p)) throw badRequest('Сначала отключите диск')
    const url = URL.parse(origin)
    const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (!url || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
        url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw badRequest('Укажите HTTPS-адрес сервера MUSICH или http://localhost с портом')
    }
    if (!clientId.trim() || !clientSecret.trim()) throw badRequest('Заполните Client ID и Client Secret')
    const settings: OAuthConfig = { client_id: clientId.trim(), client_secret: clientSecret.trim(), redirect_uri: p === 'yandex' ? yandexRedirect : url.origin + '/api/cloud/' + p + '/callback' }
    setUserSetting(this.db, user, 'cloudOAuth:' + p, JSON.stringify(settings))
    for (const [key, state] of this.pending) if (state.user === user && state.p === p) this.pending.delete(key)
  }

  start(user: string, p: Provider) {
    const cfg = config(this.db, user, p)
    if (!cfg) throw badRequest('OAuth для хранилища не настроен')
    for (const [k, v] of this.pending) if (v.until < Date.now() || (v.user === user && v.p === p)) this.pending.delete(k)
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(48).toString('base64url')
    this.pending.set(state, { user, p, verifier, until: Date.now() + 600_000 })
    const params = new URLSearchParams({ client_id: cfg.client_id, redirect_uri: cfg.redirect_uri, response_type: 'code', scope: oauth[p][2], state,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') })
    if (p === 'google') {
      params.set('access_type', 'offline')
      params.set('prompt', 'consent')
    }
    return { url: oauth[p][0] + '?' + params, ...(p === 'yandex' ? { state, manual: true } : {}) }
  }

  async confirm(user: string, state: string, code: string) {
    const attempt = this.pending.get(state)
    if (!attempt || attempt.user !== user || attempt.p !== 'yandex') throw badRequest('Начните подключение заново')
    await this.connect('yandex', state, code.trim())
  }

  async connect(p: Provider, state?: string, code?: string) {
    const attempt = this.pending.get(state ?? '')
    if (!attempt || attempt.exchanging || attempt.until < Date.now() || attempt.p !== p || !code) throw badRequest('Начните подключение заново')
    attempt.exchanging = true
    let data: Awaited<ReturnType<typeof tokens>>
    try {
      data = await tokens(this.db, attempt.user, p, { grant_type: 'authorization_code', code, code_verifier: attempt.verifier })
    } catch (e) {
      attempt.exchanging = false
      throw e
    }
    if (!data.refresh_token) throw badRequest('Облако не разрешило фоновый доступ')
    const info = await (await checked(p === 'google' ? drive + '/about?fields=user(permissionId)' : disk + '?fields=user.uid', { headers: headers(p, data.access_token) })).json() as { user?: { uid?: string; permissionId?: string } }
    const account = String(info.user?.uid ?? info.user?.permissionId ?? '')
    if (this.pending.get(state!) !== attempt) throw badRequest('Подключение отменено')
    this.pending.delete(state!)
    if (!account) throw badRequest('Не удалось определить аккаунт хранилища')
    tx(this.db, () => {
      this.db.prepare('INSERT OR REPLACE INTO cloud_accounts VALUES (?,?,?,?,?,?,NULL)').run(attempt.user, p, account, data.access_token, data.refresh_token!, Date.now() + data.expires_in * 1000)
      this.touchCopies(attempt.user, p)
    })
    this.wake()
  }

  private touchCopies(user: string, p: Provider) {
    this.db.prepare('UPDATE tracks SET seq=? WHERE user_id=? AND id IN (SELECT track_id FROM cloud_files WHERE user_id=? AND provider=?)')
      .run(nextSeq(this.db), user, user, p)
  }

  disconnect(user: string, p: Provider) {
    for (const [k, v] of this.pending) if (v.user === user && v.p === p) this.pending.delete(k)
    tx(this.db, () => {
      this.db.prepare('DELETE FROM cloud_accounts WHERE user_id=? AND provider=?').run(user, p)
      this.touchCopies(user, p)
    })
  }

  private action<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.actions.get(id) ?? Promise.resolve()
    const result = previous.then(fn, fn)
    this.actions.set(id, result)
    void result.finally(() => {
      if (this.actions.get(id) === result) this.actions.delete(id)
    }).catch(() => {})
    return result
  }

  requireConnected(user: string) {
    if (!this.accounts(user).length) throw badRequest('Сначала подключите облачное хранилище в разделе «Интеграции»')
  }

  save(user: string, id: string, cloudOnly = false): Promise<Track> {
    return this.action(id, async () => {
      this.lib.availableTrack(user, id)
      this.requireConnected(user)
      this.db.prepare('DELETE FROM cloud_exclusions WHERE user_id=? AND track_id=?').run(user, id)
      await this.store(user, id)
      const track = this.lib.availableTrack(user, id)
      if (!track.cloud) throw new HttpError(502, 'integration', 'Не удалось сохранить трек в облаке')
      if (cloudOnly) await this.lib.evictCloudCopy(user, id)
      return this.lib.availableTrack(user, id)
    })
  }

  remove(user: string, id: string): Promise<Track> {
    this.lib.availableTrack(user, id)
    const existing = this.removals.get(id)
    if (existing) return existing
    // Сохраняем намерение до сетевых запросов, чтобы фоновые загрузки и перезапуск его учитывали.
    const removal = this.action(id, async () => {
      this.db.prepare('INSERT OR IGNORE INTO cloud_exclusions(user_id,track_id) VALUES (?,?)').run(user, id)
      return this.removeCopies(user, id)
    }).finally(() => this.removals.delete(id))
    this.removals.set(id, removal)
    return removal
  }

  private async removeCopies(user: string, id: string): Promise<Track> {
    await this.uploads.get(id)?.catch(() => {})
    const copies = this.db.prepare(`SELECT c.*, a.access, a.refresh, a.expires FROM cloud_files c
      JOIN cloud_accounts a USING(user_id,provider,account) WHERE c.user_id=? AND c.track_id=?`).all(user, id) as unknown as (Account & { track_id: string; hash: string; remote: string })[]
    for (const copy of copies) {
      const auth = headers(copy.provider, await this.access(copy))
      const url = copy.provider === 'google' ? drive + '/files/' + encodeURIComponent(copy.remote)
        : disk + '/resources?' + new URLSearchParams({ path: copy.remote, permanently: 'true' })
      const res = await fetch(url, { method: 'DELETE', headers: auth, signal: AbortSignal.timeout(30_000) })
      if (copy.provider === 'yandex' && res.status === 202) {
        const { href } = await res.json() as { href: string }
        const operation = new URL(href)
        if (operation.origin !== new URL(disk).origin || !operation.pathname.startsWith('/v1/disk/operations/')) {
          throw new HttpError(502, 'integration', 'Облако вернуло неизвестный адрес операции')
        }
        let completed = false
        for (let attempt = 0; attempt < 30; attempt++) {
          const status = await (await checked(href, { headers: auth })).json() as { status: string }
          if (status.status === 'success') { completed = true; break }
          if (status.status !== 'in-progress') throw new HttpError(502, 'integration', 'Облако не смогло удалить файл')
          await delay(500, undefined, { signal: this.shutdown.signal })
        }
        if (!completed) throw new HttpError(502, 'integration', 'Облако ещё удаляет файл. Повторите удаление позже.')
      } else {
        await res.body?.cancel()
        if (!res.ok && res.status !== 404) throw new HttpError(502, 'integration', `Облачное хранилище вернуло HTTP ${res.status}`)
      }
      tx(this.db, () => {
        this.db.prepare('DELETE FROM cloud_files WHERE user_id=? AND track_id=? AND hash=? AND provider=? AND account=? AND remote=?')
          .run(user, id, copy.hash, copy.provider, copy.account, copy.remote)
        this.db.prepare('UPDATE tracks SET seq=? WHERE user_id=? AND id=?').run(nextSeq(this.db), user, id)
      })
    }
    return this.lib.availableTrack(user, id)
  }

  private excluded(user: string, id: string) {
    return !!this.db.prepare('SELECT 1 FROM cloud_exclusions WHERE user_id=? AND track_id=?').get(user, id)
  }

  private async access(a: Account) {
    if (a.expires > Date.now() + 60_000) return a.access
    const key = JSON.stringify([a.user_id, a.provider, a.refresh])
    let promise = this.refreshing.get(key)
    if (!promise) {
      promise = tokens(this.db, a.user_id, a.provider, { grant_type: 'refresh_token', refresh_token: a.refresh }).then(data => {
        this.db.prepare('UPDATE cloud_accounts SET access=?, refresh=?, expires=? WHERE user_id=? AND provider=? AND refresh=?')
          .run(data.access_token, data.refresh_token ?? a.refresh, Date.now() + data.expires_in * 1000, a.user_id, a.provider, a.refresh)
        return data.access_token
      }).finally(() => this.refreshing.delete(key))
      this.refreshing.set(key, promise)
    }
    return promise
  }

  private async upload(a: Account, t: Track, blob: Blob) {
    const auth = headers(a.provider, await this.access(a))
    const key = [a.user_id, t.id, t.hash, a.provider, a.account]
    const existing = this.db.prepare('SELECT remote FROM cloud_files WHERE user_id=? AND track_id=? AND hash=? AND provider=? AND account=?').get(...key)
    let remote = existing?.remote as string | undefined
    if (!remote) {
      if (a.provider === 'google') {
        const ids = await (await checked(drive + '/files/generateIds?count=1', { headers: auth })).json() as { ids: string[] }
        remote = ids.ids[0]
      } else remote = `app:/musich-${a.user_id}-${t.id}-${t.hash}.${t.format}`
      this.db.prepare('INSERT INTO cloud_files(user_id,track_id,hash,provider,account,remote) VALUES (?,?,?,?,?,?)').run(...key, remote)
    }

    let putUrl: string
    if (a.provider === 'google') {
      // A retry after the provider committed but before SQLite committed reuses the allocated file ID.
      if (existing) {
        const probe = await fetch(drive + '/files/' + encodeURIComponent(remote) + '?fields=sha256Checksum,trashed', { headers: auth, signal: AbortSignal.timeout(15_000) })
        if (probe.ok) {
          const meta = await probe.json() as { sha256Checksum?: string; trashed?: boolean }
          if (!meta.trashed && meta.sha256Checksum?.startsWith(t.hash)) return this.complete(key)
        } else await probe.body?.cancel()
      }
      const session = await checked('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'X-Upload-Content-Length': String(blob.size), 'X-Upload-Content-Type': blob.type },
        body: JSON.stringify({ id: remote, name: t.fileName }),
      })
      putUrl = session.headers.get('location') ?? ''
    } else {
      const link = await checked(disk + '/resources/upload?' + new URLSearchParams({ path: remote, overwrite: 'true' }), { headers: auth })
      putUrl = ((await link.json()) as { href: string }).href
    }
    await (await checked(putUrl, { method: 'PUT', body: blob, signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(900_000)]) })).body?.cancel()
    this.complete(key)
  }

  private complete(key: string[]) {
    tx(this.db, () => {
      this.db.prepare('UPDATE cloud_files SET ready=1 WHERE user_id=? AND track_id=? AND hash=? AND provider=? AND account=?').run(...key)
      this.db.prepare('UPDATE tracks SET seq=? WHERE user_id=? AND id=? AND hash=?').run(nextSeq(this.db), ...key.slice(0, 3))
    })
  }

  wake() {
    if (this.running || this.shutdown.signal.aborted) return
    this.running = this.sync().catch(() => this.lib.log.warn('Не удалось синхронизировать облачные хранилища')).finally(() => { this.running = undefined })
  }

  private store(user: string, id: string, failed = new Set<Provider>()): Promise<void> {
    const existing = this.uploads.get(id)
    if (existing) return existing
    const upload = (async () => {
      const t = this.lib.availableTrack(user, id)
      if (t.cloud || this.excluded(user, id)) return
      const f = this.lib.trackFile(user, id)
      if (!f) throw badRequest('Исходного файла нет на сервере')
      const blob = await openAsBlob(f.path, { type: AUDIO_MIME[t.format] })
      const hash = createHash('sha256')
      for await (const chunk of blob.stream()) hash.update(chunk)
      if (!hash.digest('hex').startsWith(t.hash)) throw badRequest('Файл изменился во время передачи. Повторите сохранение.')
      for (const a of this.accounts(user).filter(a => !failed.has(a.provider))) {
        if (this.excluded(user, id) || this.shutdown.signal.aborted) return
        try {
          await this.upload(a, t, blob)
          this.db.prepare('UPDATE cloud_accounts SET error=NULL WHERE user_id=? AND provider=? AND account=?').run(user, a.provider, a.account)
          this.retryAfter.delete(id)
          return
        } catch (e) {
          failed.add(a.provider)
          this.db.prepare('UPDATE cloud_accounts SET error=? WHERE user_id=? AND provider=? AND account=?').run(
            e instanceof HttpError ? e.message : 'Передача прервана. MUSICH повторит попытку.', user, a.provider, a.account)
        }
      }
      this.retryAfter.set(id, Date.now() + 120_000)
      throw new HttpError(502, 'integration', 'Не удалось сохранить трек в подключённые облака')
    })().finally(() => this.uploads.delete(id))
    this.uploads.set(id, upload)
    return upload
  }

  private async sync() {
    for (const [id, until] of this.retryAfter) if (until <= Date.now()) this.retryAfter.delete(id)
    const users = this.db.prepare('SELECT DISTINCT user_id FROM cloud_accounts').all()
    for (const user of users) {
      const uid = String(user.user_id)
      const rows = this.db.prepare(`SELECT id FROM tracks t WHERE user_id=? AND status='available' AND path IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM cloud_exclusions e WHERE e.user_id=t.user_id AND e.track_id=t.id)
        AND NOT EXISTS (${activeCopies} AND c.track_id=t.id AND c.hash=t.hash) ORDER BY added_at DESC`).all(uid)
      const failed = new Set<Provider>()
      for (const row of rows) {
        if (this.shutdown.signal.aborted) return
        const id = String(row.id)
        if ((this.retryAfter.get(id) ?? 0) > Date.now()) continue
        await this.store(uid, id, failed).catch(() => {})
      }
    }
  }

  async stop() {
    this.shutdown.abort()
    clearInterval(this.timer)
    await this.running
    await Promise.allSettled(this.actions.values())
    await Promise.allSettled(this.uploads.values())
  }

  async stream(user: string, t: Track, req: FastifyRequest, reply: FastifyReply) {
    const a = this.accounts(user).find(a => a.provider === t.cloud)
    const copy = a && this.db.prepare(`SELECT remote FROM cloud_files WHERE user_id=? AND track_id=? AND hash=? AND provider=? AND account=? AND ready=1`).get(user, t.id, t.hash, a.provider, a.account)
    if (!a || !copy) throw badRequest('Облачная копия недоступна')
    const auth = headers(a.provider, await this.access(a))
    const remote = String(copy.remote)
    let url = drive + '/files/' + encodeURIComponent(remote) + '?alt=media'
    if (a.provider === 'yandex') {
      const link = await checked(disk + '/resources/download?' + new URLSearchParams({ path: remote }), { headers: auth })
      url = ((await link.json()) as { href: string }).href
    }
    const abort = new AbortController()
    const close = () => abort.abort()
    reply.raw.once('close', close)
    try {
      const etag = `"${t.hash}"`
      const range = !req.headers['if-range'] || req.headers['if-range'] === etag ? req.headers.range : undefined
      const res = await fetch(url, { headers: { ...(a.provider === 'google' ? auth : {}), ...(range ? { Range: range } : {}) },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(1800_000)]) })
      if (![200, 206, 416].includes(res.status)) {
        await res.body?.cancel()
        throw new HttpError(502, 'integration', 'Не удалось прочитать трек из облака')
      }
      for (const h of ['content-length', 'content-range', 'accept-ranges']) {
        const value = res.headers.get(h)
        if (value) reply.header(h, value)
      }
      reply.code(res.status).header('ETag', etag).header('Content-Type', AUDIO_MIME[t.format]).header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(t.fileName)}`)
      if (req.method === 'HEAD' || !res.body) {
        await res.body?.cancel()
        return reply.send()
      }
      return reply.send(Readable.fromWeb(res.body))
    } catch (e) {
      reply.raw.off('close', close)
      throw e
    }
  }
}
