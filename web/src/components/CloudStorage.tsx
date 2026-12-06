import { useEffect, useState, type MouseEvent } from 'react'
import { t, tn } from '../i18n'
import { api, getApiBase } from '../lib/api'
import { isHost } from '../mode'

interface StorageStatus {
  provider: 'google' | 'yandex'
  personal?: boolean
  configured: boolean
  tracks: number
  connected: boolean
  error?: string
}

export function CloudStorage() {
  const [accounts, setAccounts] = useState<StorageStatus[]>([])
  const [link, setLink] = useState<{ provider: string; url: string; state?: string; manual?: boolean }>()
  const [editing, setEditing] = useState<StorageStatus['provider']>()
  const [clientId, setClientId] = useState('')
  const [code, setCode] = useState('')
  const [secret, setSecret] = useState('')
  const [origin, setOrigin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    const refresh = async () => {
      try {
        const rows = await api<StorageStatus[]>('/cloud')
        if (active) {
          setAccounts(rows)
          setLink(prev => rows.some(r => r.connected && r.provider === prev?.provider) ? undefined : prev)
        }
      } catch (e) {
        if (active) setError((e as Error).message)
      }
    }
    void refresh()
    const timer = setInterval(refresh, 5000)
    return () => { active = false; clearInterval(timer) }
  }, [])

  function setup(p: StorageStatus['provider']) {
    setLink(undefined)
    setEditing(p)
    setClientId('')
    setSecret('')
    setOrigin(getApiBase() || location.origin)
    setError('')
  }

  function external(event: MouseEvent<HTMLAnchorElement>) {
    if (import.meta.env.VITE_PLATFORM !== 'desktop') return
    event.preventDefault()
    const url = event.currentTarget.href
    void import('@tauri-apps/api/core').then(({ invoke }) => invoke('open_cloud_login', { url })).catch(e => setError(String(e)))
  }

  async function start(p: StorageStatus['provider']) {
    const response = await api<{ url: string; state?: string; manual?: boolean }>(`/cloud/${p}/start`, { method: 'POST' })
    setCode('')
    setLink({ provider: p, ...response })
  }

  async function confirm() {
    if (!link?.state) return
    setBusy(true)
    setError('')
    try {
      await api('/cloud/yandex/confirm', { method: 'POST', body: { state: link.state, code: code.trim() } })
      setCode('')
      setLink(undefined)
      setAccounts(await api<StorageStatus[]>('/cloud'))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function save(p: StorageStatus['provider']) {
    setBusy(true)
    setError('')
    try {
      await api(`/cloud/${p}/config`, { method: 'PUT', body: { origin, clientId, clientSecret: secret } })
      setSecret('')
      setEditing(undefined)
      setAccounts(await api<StorageStatus[]>('/cloud'))
      await start(p)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function change(row: StorageStatus) {
    if (!row.configured && !row.connected) return setup(row.provider)
    setBusy(true)
    setError('')
    try {
      if (row.connected) {
        await api('/cloud/' + row.provider, { method: 'DELETE' })
        setAccounts(await api<StorageStatus[]>('/cloud'))
      } else {
        await start(row.provider)
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <>
    <p className="text-sm text-muted">{t('cloud.hint')}</p>
    {accounts.map(row => <div key={row.provider} className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-card-2 p-3">
      <div>
        <div>{row.provider === 'google' ? 'Google Drive' : t('cloud.yandex')}</div>
        {row.connected && <div className="text-xs text-muted">{tn('n.tracks', row.tracks)}</div>}
        {row.personal && !row.connected && <button className="text-xs underline" onClick={() => setup(row.provider)}>{t('cloud.edit')}</button>}
        {!row.configured && <div className="text-xs text-muted">{t('cloud.setup')}</div>}
        {row.error && <div className="text-xs text-red">{row.error}</div>}
      </div>
      {link?.provider === row.provider && !row.connected
        ? <a href={link.url} target={isHost ? '_blank' : '_self'} rel="noreferrer" className="underline" onClick={external}>{t('cloud.login')}</a>
        : <button className="rounded-full bg-card-3 px-4 py-2 text-sm disabled:opacity-50" disabled={busy} onClick={() => void change(row)}>
          {t(row.connected ? 'scr.disconnect' : 'scr.connect')}
        </button>}
      {link?.provider === row.provider && link.manual && <form className="flex w-full flex-col gap-3 border-t border-line pt-3" onSubmit={e => { e.preventDefault(); void confirm() }}>
        <p className="text-sm">{t('cloud.codeHint')}</p>
        <label className="text-xs">{t('cloud.code')}<input className="mt-1 w-full rounded-lg bg-card-3 p-2" required autoComplete="one-time-code" value={code} onChange={e => setCode(e.target.value)} /></label>
        <button type="submit" className="self-start rounded-full bg-sel px-4 py-2 text-sm text-on-sel" disabled={busy || !code.trim()}>{t('scr.connect')}</button>
      </form>}
      {editing === row.provider && <form className="flex w-full flex-col gap-3 border-t border-line pt-3" onSubmit={e => { e.preventDefault(); void save(row.provider) }}>
        <p className="text-sm">{t(row.provider === 'google' ? 'cloud.googleSetup' : 'cloud.yandexSetup')} {' '}
          <a className="underline" href={row.provider === 'google' ? 'https://console.cloud.google.com/apis/credentials' : 'https://oauth.yandex.ru/client/new'} onClick={external} target={isHost ? '_blank' : '_self'} rel="noreferrer">{t('cloud.console')}</a>
        </p>
        {row.provider === 'google' && <label className="text-xs">{t('cloud.origin')}<input className="mt-1 w-full rounded-lg bg-card-3 p-2" type="url" required value={origin} onChange={e => setOrigin(e.target.value)} /></label>}
        <label className="text-xs">Redirect URI<input readOnly className="mt-1 w-full rounded-lg bg-card-3 p-2" onFocus={e => e.target.select()} value={row.provider === 'yandex' ? 'https://oauth.yandex.ru/verification_code' : origin.trim().replace(/\/+$/, '') + '/api/cloud/' + row.provider + '/callback'} /></label>
        <label className="text-xs">Client ID<input className="mt-1 w-full rounded-lg bg-card-3 p-2" required value={clientId} onChange={e => setClientId(e.target.value)} /></label>
        <label className="text-xs">Client Secret<input className="mt-1 w-full rounded-lg bg-card-3 p-2" type="password" autoComplete="new-password" required value={secret} onChange={e => setSecret(e.target.value)} /></label>
        <div className="flex gap-3">
          <button type="submit" className="rounded-full bg-sel px-4 py-2 text-sm text-on-sel" disabled={busy}>{t('cloud.save')}</button>
          <button type="button" className="text-sm" onClick={() => { setEditing(undefined); setSecret('') }}>{t('common.cancel')}</button>
        </div>
      </form>}
    </div>)}
    {error && <p role="alert" className="text-sm text-red">{error}</p>}
  </>
}
