import { useEffect, useState, type MouseEvent } from 'react'
import { t } from '../i18n'
import { useStore } from '../store'
import { confirmDisk, directDiskSupported, disconnectDisk, diskStatus, refreshDiskStatus, startDisk, type DiskStatus } from '../lib/direct-disk'

export function DirectYandex() {
  const upload = useStore(state => state.diskUpload)
  const [status, setStatus] = useState<DiskStatus>(diskStatus)
  const [clientId, setClientId] = useState(status.clientId)
  const [code, setCode] = useState('')
  const [url, setUrl] = useState('')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (directDiskSupported) void refreshDiskStatus().then(value => {
      setStatus(value)
      setClientId(value.clientId)
    }, e => setError((e as Error).message))
  }, [])
  if (!directDiskSupported) return null

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  const input = 'mt-1 w-full rounded-xl bg-card-3 p-3 text-sm'
  function external(event: MouseEvent<HTMLAnchorElement>) {
    if (import.meta.env.VITE_PLATFORM !== 'desktop') return
    event.preventDefault()
    const url = event.currentTarget.href
    void import('@tauri-apps/api/core').then(({ invoke }) => invoke('open_cloud_login', { url })).catch(e => setError(String(e)))
  }
  return <section className="widget flex flex-col gap-3 p-5">
    <h2 className="font-medium">{t(import.meta.env.VITE_PLATFORM === 'desktop' ? 'disk.directDesktop' : 'disk.direct')}</h2>
    <p className="text-sm text-muted">{t('disk.directHint')}</p>
    {status.connected ? <>
      <p className="text-sm">{status.name}</p>
      <div className="flex flex-wrap gap-3">
        <button disabled={busy || upload?.running} className="rounded-full bg-sel px-4 py-2 text-sm text-on-sel" onClick={() => void perform(async () => {
          await useStore.getState().refreshDirectDisk()
        })}>{t('int.refresh')}</button>
        <button disabled={busy || upload?.running} className="rounded-full bg-card-3 px-4 py-2 text-sm" onClick={() => void perform(async () => {
          setStatus(await disconnectDisk())
          await useStore.getState().refreshDirectDisk()
          setUrl('')
        })}>{t('scr.disconnect')}</button>
      </div>
      <div className="flex flex-col items-start gap-2 border-t border-line pt-3">
        <button disabled={busy || upload?.running} className="rounded-2xl bg-sel px-4 py-3 text-start text-sm text-on-sel disabled:opacity-40" onClick={() => void useStore.getState().uploadDownloadedToDisk()}>
          {t('disk.uploadAll')}
        </button>
        <p className="text-xs text-muted">{t('disk.uploadHint')}</p>
        {upload && <div className="flex w-full flex-col gap-2" role="status" aria-live="polite">
          <p className="text-sm">{t('disk.uploadProgress', { done: upload.done, total: upload.total })}</p>
          {upload.running && <>
            <progress className="h-2 w-full accent-current" value={upload.done} max={upload.total || 1} aria-label={t('disk.uploadAll')} />
            {upload.current && <p className="truncate text-xs text-muted">{upload.current}</p>}
            <button disabled={upload.cancelRequested} className="self-start rounded-full bg-card-3 px-4 py-2 text-sm disabled:opacity-40" onClick={() => useStore.getState().stopDiskUpload()}>
              {t(upload.cancelRequested ? 'disk.uploadStopping' : 'disk.uploadStop')}
            </button>
          </>}
          {!upload.running && <p className="text-xs text-muted">{t('disk.uploadResult', { uploaded: upload.uploaded, skipped: upload.skipped, failed: upload.failed })}</p>}
          {upload.error && <p className="text-xs text-red">{upload.error}</p>}
        </div>}
      </div>
    </> : <>
      {!editing && !status.pending && <button className="self-start rounded-full bg-sel px-4 py-2 text-sm text-on-sel" onClick={() => setEditing(true)}>{t('scr.connect')}</button>}
      {(editing || status.pending) && <>
        <p className="text-xs text-muted">{t('disk.clientHint')} {' '}
          <a className="underline" href="https://oauth.yandex.ru/client/new" target="_self" onClick={external}>{t('cloud.console')}</a>
        </p>
        <label className="text-xs">Client ID<input className={input} value={clientId} onChange={e => setClientId(e.target.value)} autoComplete="off" /></label>
        <button disabled={busy || !clientId.trim()} className="self-start rounded-full bg-card-3 px-4 py-2 text-sm" onClick={() => void perform(async () => {
          const result = await startDisk(clientId.trim())
          setUrl(result.url)
          setStatus(await refreshDiskStatus())
        })}>{t('disk.begin')}</button>
        {url && <a className="self-start underline" href={url} target="_self" onClick={external}>{t('cloud.login')}</a>}
        {status.pending && <>
          <p className="text-xs text-muted">{t('cloud.codeHint')}</p>
          <label className="text-xs">{t('cloud.code')}<input className={input} autoComplete="one-time-code" inputMode="numeric" value={code} onChange={e => setCode(e.target.value)} /></label>
          <button disabled={busy || !code.trim()} className="self-start rounded-full bg-sel px-4 py-2 text-sm text-on-sel" onClick={() => void perform(async () => {
            setStatus(await confirmDisk(code.trim()))
            setCode('')
            setEditing(false)
            await useStore.getState().refreshDirectDisk()
          })}>{t('scr.connect')}</button>
        </>}
      </>}
    </>}
    {error && <p role="alert" className="text-sm text-red">{error}</p>}
  </section>
}
