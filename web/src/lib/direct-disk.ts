import { Capacitor, registerPlugin } from '@capacitor/core'
import type { ServerTrack } from './api'
import type { Track } from '../types'

export const directDiskSupported = Capacitor.getPlatform() === 'android' || import.meta.env.VITE_PLATFORM === 'desktop'
export const isDiskTrack = (id: string) => id.startsWith('yd-')

export interface DiskStatus {
  connected: boolean
  account: string
  name: string
  clientId: string
  pending: boolean
}
export interface DiskRecord {
  id: string
  account: string
  path: string
  title: string
  artist: string
  album: string
  duration: number
  size: number
  format: string
  fileName: string
  hash: string
  addedAt: string
  catalogSource?: string
  removed?: boolean
}
interface NativeDisk {
  status(): Promise<DiskStatus>
  start(o: { clientId: string }): Promise<{ url: string }>
  confirm(o: { code: string }): Promise<DiskStatus>
  disconnect(): Promise<DiskStatus>
  list(): Promise<{ tracks: DiskRecord[] }>
  stream(o: { path: string; format: string }): Promise<{ url: string }>
  upload(o: { uri: string; metadata: Record<string, string | number> }): Promise<{ track: DiskRecord }>
  remove(o: { path: string }): Promise<void>
}
const plugin = directDiskSupported ? registerPlugin<NativeDisk>('DirectDisk') : undefined
const STATUS = 'musich-direct-disk'
const TRACKS = 'musich-direct-disk-tracks:'
const COPIES = 'musich-direct-disk-copies:'
interface DiskCopy { remoteId: string; localHash: string }
const urls = new Map<string, string>()

const read = <T>(key: string, fallback: T): T => {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback } catch { return fallback }
}
const write = (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value))
export const diskStatus = () => read<DiskStatus>(STATUS, { connected: false, account: '', name: '', clientId: '', pending: false })
export const diskConnected = () => directDiskSupported && diskStatus().connected

function native() {
  if (!plugin) throw new Error('Прямое подключение доступно в приложениях Android и ПК')
  return plugin
}
export async function refreshDiskStatus() {
  const status = await native().status()
  if (status.account !== diskStatus().account || !status.connected) urls.clear()
  write(STATUS, status)
  return status
}
export const startDisk = (clientId: string) => native().start({ clientId })
export async function confirmDisk(code: string) {
  await native().confirm({ code })
  return refreshDiskStatus()
}
export async function disconnectDisk() {
  await native().disconnect()
  return refreshDiskStatus()
}
export function diskRecords(): DiskRecord[] {
  if (!directDiskSupported) return []
  return Object.keys(localStorage).filter(key => key.startsWith(TRACKS))
    .flatMap(key => read<DiskRecord[]>(key, []))
}
export const diskRecord = (id: string) => diskRecords().find(record => record.id === id) ?? diskCopyForLocal(id)

export function diskCopyForLocal(id: string, localHash?: string) {
  const status = diskStatus()
  const copy = read<Record<string, DiskCopy>>(COPIES + status.account, {})[id]
  if (!copy || (localHash !== undefined && copy.localHash !== localHash)) return undefined
  return diskRecords().find(record => record.id === copy.remoteId && availableDiskRecord(record))
}

export function rememberDiskCopy(id: string, record: DiskRecord, localHash: string) {
  const key = COPIES + record.account
  write(key, { ...read<Record<string, DiskCopy>>(key, {}), [id]: { remoteId: record.id, localHash } })
}

export function availableDiskRecord(record: DiskRecord) {
  const status = diskStatus()
  return status.connected && record.account === status.account && !record.removed
}
export async function refreshDiskTracks() {
  const status = await refreshDiskStatus()
  if (!status.connected) return
  const { tracks } = await native().list()
  const byId = new Map(read<DiskRecord[]>(TRACKS + status.account, []).map(record => [record.id, { ...record, removed: true }]))
  for (const track of tracks) byId.set(track.id, {
    ...track, duration: track.duration || byId.get(track.id)?.duration || 0, removed: false,
  })
  write(TRACKS + status.account, [...byId.values()])
}
export function diskServerTrack(record: DiskRecord): ServerTrack {
  return {
    ...record, directDisk: { account: record.account, path: record.path }, cloud: 'yandex', status: 'available', seq: 0, hasCover: false,
    liked: false, source: 'Яндекс Диск',
  }
}
export async function diskStream(record: DiskRecord) {
  if (!availableDiskRecord(record)) throw new Error('Яндекс Диск отключён')
  let url = urls.get(record.id)
  if (!url) {
    url = (await native().stream({ path: record.path, format: record.format })).url
    urls.set(record.id, url)
  }
  return url
}
export function updateDiskDuration(id: string, duration: number) {
  const record = diskRecord(id)
  if (!record || !Number.isFinite(duration) || duration <= 0) return
  write(TRACKS + record.account, read<DiskRecord[]>(TRACKS + record.account, [])
    .map(item => item.id === record.id ? { ...item, duration } : item))
}

export async function uploadDisk(uri: string, track: Pick<Track, 'title' | 'artist' | 'album' | 'duration' | 'file' | 'catalogSource'>) {
  const format = track.file?.split('.').pop()?.toLowerCase() || 'mp3'
  const { track: saved } = await native().upload({ uri, metadata: {
    title: track.title, artist: track.artist, album: track.album, duration: track.duration,
    format, catalog: track.catalogSource ?? '',
  } })
  const records = read<DiskRecord[]>(TRACKS + saved.account, []).filter(record => record.id !== saved.id)
  write(TRACKS + saved.account, [...records, saved])
  return saved
}
export async function removeDisk(record: DiskRecord) {
  await native().remove({ path: record.path })
  write(TRACKS + record.account, read<DiskRecord[]>(TRACKS + record.account, [])
    .map(item => item.id === record.id ? { ...item, removed: true } : item))
  urls.delete(record.id)
}
