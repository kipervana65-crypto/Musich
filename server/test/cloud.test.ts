import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { addUser, makeWav, multipart, startServer } from './helpers.ts'

test('two linked drives share the account library, stream ranges and serve offline downloads', async ctx => {
  const s = await startServer()
  ctx.after(() => s.close())
  const other = await addUser(s, 'other')
  const stored = new Map<string, Uint8Array>()
  const uploads: string[] = []
  let failGoogle = false
  let failUploads = false
  let googleId = 0
  let failDelete = true
  const deleted: string[] = []
  ctx.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    const p = url.hostname.includes('google') ? 'google' : 'yandex'
    if (init?.method === 'DELETE') {
      if (p === 'yandex' && failDelete) { failDelete = false; return new Response(null, { status: 503 }) }
      const key = p === 'google' ? url.pathname.split('/').pop()! : url.searchParams.get('path')!
      if (!stored.has(key)) return new Response(null, { status: 404 })
      stored.delete(key)
      deleted.push(p)
      if (p === 'yandex') return Response.json({ href: 'https://cloud-api.yandex.net/v1/disk/operations/delete1' }, { status: 202 })
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/v1/disk/operations/delete1') return Response.json({ status: 'success' })
    if (url.pathname === '/token') return Response.json({ access_token: p, refresh_token: p + '-refresh', expires_in: 3600 })
    if (url.pathname.endsWith('/about')) return Response.json({ user: { permissionId: 'gid' } })
    if (url.pathname === '/v1/disk') return Response.json({ user: { uid: 'uid' } })
    if (url.pathname.endsWith('/generateIds')) return Response.json({ ids: ['id' + ++googleId] })
    if (url.pathname.startsWith('/upload/drive/')) {
      if (failGoogle) return new Response(null, { status: 403 })
      const { id } = JSON.parse(String(init?.body))
      return new Response(null, { headers: { location: 'https://google.test/put/' + id } })
    }
    const remote = url.searchParams.get('path')
    if (url.pathname.endsWith('/resources/upload')) return Response.json({ href: 'https://yandex.test/put/' + encodeURIComponent(remote!) })
    if (url.pathname.endsWith('/resources/download')) return Response.json({ href: 'https://yandex.test/get/' + encodeURIComponent(remote!) })
    const key = decodeURIComponent(url.pathname.split('/').pop()!)
    if (url.pathname.startsWith('/put/')) {
      if (failUploads) return new Response(null, { status: 503 })
      uploads.push(p)
      stored.set(key, new Uint8Array(await (init?.body as Blob).arrayBuffer()))
      return new Response(null, { status: 201 })
    }
    if (url.pathname.startsWith('/drive/v3/files/') && url.searchParams.get('alt') !== 'media') return new Response(null, { status: 404 })
    if (url.pathname.startsWith('/get/') || url.searchParams.get('alt') === 'media') {
      if (p === 'yandex') assert.equal(new Headers(init?.headers).get('authorization'), null)
      const bytes = Buffer.from(stored.get(key)!)
      if (new Headers(init?.headers).has('range')) return new Response(bytes.subarray(8,16), {
        status: 206, headers: { 'content-range': `bytes 8-15/${bytes.length}`, 'content-length': '8' },
      })
      return new Response(bytes)
    }
    throw new Error('Unexpected request: ' + url.pathname)
  })
  for (const p of ['google','yandex']) {
    if (p === 'google') {
      const url = '/api/cloud/google/config'
      const payload = { clientId: 'private-google-client', clientSecret: 'private-google-secret', origin: 'http://localhost:2290' }
      assert.equal((await s.app.inject({ method: 'PUT', url, payload: { ...payload, origin: 'file:///tmp' } })).statusCode, 400)
      assert.equal((await s.app.inject({ method: 'PUT', url, payload })).statusCode, 204)
      const status = await s.app.inject('/api/cloud')
      assert.equal(status.body.includes(payload.clientSecret), false)
      assert.equal((await other.inject('/api/cloud')).json()[0].personal, false)
    } else {
      process.env.MUSICH_CLOUD_ORIGIN = 'https://musich.test'
      process.env.MUSICH_YANDEX_CLIENT_ID = 'client'
      process.env.MUSICH_YANDEX_CLIENT_SECRET = 'secret'
    }
    const start = await s.app.inject({ method: 'POST', url: '/api/cloud/' + p + '/start' })
    const url = new URL(start.json().url)
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    if (p === 'google') {
      assert.equal(url.searchParams.get('client_id'), 'private-google-client')
      assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:2290/api/cloud/google/callback')
    }
    const cb = '/api/cloud/' + p + '/callback?code=ok&state=' + url.searchParams.get('state')
    if (p === 'yandex') {
      assert.equal(url.searchParams.get('redirect_uri'), 'https://oauth.yandex.ru/verification_code')
      assert.equal(start.json().manual, true)
      const request = { method: 'POST' as const, url: '/api/cloud/yandex/confirm', payload: { state: start.json().state, code: '1234567' } }
      assert.equal((await other.inject(request)).statusCode, 400)
      assert.equal((await s.app.inject(request)).statusCode, 204)
      assert.equal((await s.app.inject(request)).statusCode, 400)
    } else {
      assert.equal((await s.rawInject(cb)).statusCode, 200)
      assert.equal((await s.rawInject(cb)).statusCode, 400)
    }
  }
  assert.equal((await other.inject('/api/cloud')).json().some((a: { connected: boolean }) => a.connected), false)
  assert.equal((await s.rawInject('/api/cloud')).statusCode, 401)

  for (const [seed,expected] of ['google','yandex','yandex'].entries()) {
    failGoogle = seed === 2
    const bytes = makeWav(seed)
    const fresh = await s.app.inject({ method: 'POST', url: '/api/tracks', ...multipart(seed + '.wav', bytes) })
    assert.equal(fresh.statusCode, 201)
    const id = fresh.json().id
    for (let i=0; i<100 && !s.lib.track(s.ownerId!,id)?.cloud; i++) await pause(10)
    const track = s.lib.track(s.ownerId!,id)!
    assert.equal(track.cloud, expected)
    const file = s.lib.trackFile(s.ownerId!,id)!
    await rm(file.path)
    s.lib.forgetMissing(file.path)
    const route = '/api/tracks/' + id + '/file'
    const ranged = await s.app.inject({ url: route, headers: { range: 'bytes=8-15' } })
    assert.equal(ranged.statusCode, 206)
    assert.equal(ranged.headers['cache-control'], 'private, no-store')
    assert.deepEqual(ranged.rawPayload, bytes.subarray(8,16))
    assert.deepEqual((await s.app.inject(route)).rawPayload, bytes)
    assert.deepEqual((await s.app.inject('/api/sync/file/' + track.hash)).rawPayload, bytes)
    assert.equal((await other.inject(route)).statusCode, 404)
  }
  assert.deepEqual(uploads, ['google','yandex','yandex'])
  failGoogle = false
  const cloudOnly = await s.app.inject({ method: 'POST', url: '/api/tracks?storage=cloud', ...multipart('cloud.wav', makeWav(3)) })
  assert.equal(cloudOnly.statusCode, 201)
  assert.ok(cloudOnly.json().cloud)
  assert.equal(s.lib.trackFile(s.ownerId!, cloudOnly.json().id), undefined)
  assert.equal((await s.app.inject('/api/tracks/' + cloudOnly.json().id + '/file')).statusCode, 200)

  const both = await s.app.inject({ method: 'POST', url: '/api/tracks?storage=both', ...multipart('both.wav', makeWav(4)) })
  assert.equal(both.statusCode, 201)
  assert.ok(both.json().cloud)
  assert.ok(s.lib.trackFile(s.ownerId!, both.json().id))

  failUploads = true
  const failed = await s.app.inject({ method: 'POST', url: '/api/tracks?storage=cloud', ...multipart('retry.wav', makeWav(5)) })
  assert.equal(failed.statusCode, 502)
  const pending = s.lib.listTracks(s.ownerId!).find(t => t.fileName === 'retry.wav')!
  assert.ok(s.lib.trackFile(s.ownerId!, pending.id))
  failUploads = false
  const retry = await s.app.inject({ method: 'POST', url: '/api/tracks?storage=cloud', ...multipart('retry.wav', makeWav(5)) })
  assert.equal(retry.statusCode, 200)
  assert.ok(retry.json().cloud)
  assert.equal(s.lib.trackFile(s.ownerId!, retry.json().id), undefined)
  assert.equal(s.lib.db.prepare('SELECT count(*) n FROM cloud_staging').get()!.n, 0)
  const uploaded = [...uploads]
  for (const track of s.lib.listTracks(s.ownerId!)) {
    const route = '/api/tracks/' + track.id + '/cloud'
    assert.equal((await other.inject({ method: 'DELETE', url: route })).statusCode, 404)
    let result = await s.app.inject({ method: 'DELETE', url: route })
    if (result.statusCode === 502) {
      assert.equal(s.lib.track(s.ownerId!, track.id)?.cloud, 'yandex')
      result = await s.app.inject({ method: 'DELETE', url: route })
    }
    assert.equal(result.statusCode, 200)
    assert.equal(result.json().cloud, undefined)
    assert.equal(s.lib.track(s.ownerId!, track.id)?.status, 'available')
    assert.equal((await s.app.inject({ method: 'DELETE', url: route })).statusCode, 200)
  }
  assert.equal(stored.size, 0)
  assert.equal(deleted.length, 6)
  // Устройство повторно прислало свой файл. Исключение переживает фоновую синхронизацию.
  const restored = await s.app.inject({ method: 'POST', url: '/api/tracks', ...multipart('0.wav', makeWav(0)) })
  assert.equal(restored.statusCode, 200)
  await pause(40)
  assert.equal(s.lib.track(s.ownerId!, restored.json().id)?.cloud, undefined)
  assert.ok(s.lib.trackFile(s.ownerId!, restored.json().id))
  assert.deepEqual(uploads, uploaded)
  await s.app.inject({ method: 'DELETE', url: '/api/cloud/google' })
  assert.equal(s.lib.listTracks(s.ownerId!).filter(t => t.cloud === 'google').length, 0)
  assert.equal(s.lib.listTracks(s.ownerId!).filter(t => t.cloud === 'yandex').length, 0)
})
