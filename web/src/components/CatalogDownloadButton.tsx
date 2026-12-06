import { CircleCheck, CloudDownload } from 'lucide-react'
import { useEffect, useState } from 'react'
import { diskConnected, directDiskSupported, refreshDiskStatus } from '../lib/direct-disk'
import { api } from '../lib/api'
import type { StorageTarget } from '../types'
import { Modal } from './Dialogs'
import { t } from '../i18n'
import { catalogTrackOnDevice, type CatalogEntry } from '../lib/audset'
import { useProgress } from '../lib/pos'
import { useStore } from '../store'

export function DownloadProgress({ value, label }: { value: number; label: string }) {
  const percent = Math.round(Math.max(0, Math.min(100, value)))
  return (
    <span role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="relative grid h-10 w-10 shrink-0 place-items-center">
      <span
        aria-hidden
        className="absolute inset-0 rounded-full"
        style={{
          background: `conic-gradient(var(--fg) ${percent * 3.6}deg, var(--dot-off) 0deg)`,
          maskImage: 'radial-gradient(farthest-side, transparent calc(100% - 3px), black calc(100% - 2px))',
        }}
      />
      <span aria-hidden className="font-mono text-[10px]">{percent}%</span>
    </span>
  )
}

export function StorageChoice({ title, downloaded = false, onSelect, onClose }: {
  title: string
  downloaded?: boolean
  onSelect: (target: StorageTarget) => void
  onClose: () => void
}) {
  const online = useStore(state => state.conn === 'online')
  const [cloud, setCloud] = useState(diskConnected)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    if (directDiskSupported) void refreshDiskStatus().then(status => {
      if (active && status.connected) setCloud(true)
    }, e => { if (active && !online) setError((e as Error).message) })
    if (online) void api<{ connected: boolean }[]>('/cloud').then(
      accounts => { if (active) setCloud(diskConnected() || accounts.some(account => account.connected)) },
      e => { if (active) setError((e as Error).message) },
    )
    return () => { active = false }
  }, [online])
  return <Modal onClose={onClose}>
    <h2 className="mb-1 text-lg font-medium">{t('catalog.saveWhere')}</h2>
    <p className="mb-4 truncate text-sm text-muted">{title}</p>
    <div className="flex flex-col gap-2">
      {(['local', 'cloud', 'both'] as const).map(target => <button
        key={target}
        type="button"
        disabled={target === 'local' ? downloaded : !cloud || (!online && !diskConnected())}
        className="rounded-2xl bg-card-3 px-4 py-3 text-start disabled:opacity-40"
        onClick={() => { onClose(); onSelect(target) }}
      >{t(target === 'local' ? 'catalog.saveLocal' : target === 'cloud' ? 'catalog.saveCloud' : 'catalog.saveBoth')}</button>)}
    </div>
    {(!cloud || (!online && !diskConnected())) && <p className="mt-3 text-xs text-muted">{error || t('catalog.connectCloud')}</p>}
    <button className="mt-4 text-sm text-muted" onClick={onClose}>{t('common.cancel')}</button>
  </Modal>
}

export function CatalogDownloadButton({ entry, album }: { entry: CatalogEntry; album?: string }) {
  const [choosing, setChoosing] = useState(false)
  const downloaded = useStore(state => catalogTrackOnDevice(entry, state.tracks))
  const albumBusy = useStore(state => !!state.catalogAlbumDownload)
  const progress = useProgress(state => state['catalog:' + entry.id])
  const label = t(downloaded ? 'catalog.downloaded' : 'row.download') + ' · ' + entry.title
  if (progress !== undefined) return <DownloadProgress value={progress} label={label} />
  return (
    <>
    <button
      title={label}
      aria-label={label}
      disabled={albumBusy}
      onClick={() => setChoosing(true)}
      className="grid h-11 w-11 shrink-0 place-items-center rounded-full"
    >
      {downloaded ? <CircleCheck size={22} className="text-green" /> : <CloudDownload size={20} />}
    </button>
    {choosing && <StorageChoice title={entry.title} downloaded={downloaded} onClose={() => setChoosing(false)}
      onSelect={target => void useStore.getState().importCatalogTrack(entry, album, target)} />}
    </>
  )
}
