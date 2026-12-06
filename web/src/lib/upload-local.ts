export interface LocalUploadProgress {
  total: number
  done: number
  uploaded: number
  skipped: number
  failed: number
  error?: string
}

/** Failures leave the local file available and do not block the rest of the batch. */
export async function uploadLocalTracks<T>(tracks: readonly T[], options: {
  upload: (track: T) => Promise<'uploaded' | 'skipped'>
  stop: () => boolean
  progress: (value: LocalUploadProgress, current?: T) => void
}) {
  const result: LocalUploadProgress = { total: tracks.length, done: 0, uploaded: 0, skipped: 0, failed: 0 }
  options.progress({ ...result })
  for (const track of tracks) {
    if (options.stop()) break
    options.progress({ ...result }, track)
    try { result[await options.upload(track)]++ }
    catch (error) {
      result.failed++
      result.error = error instanceof Error ? error.message : String(error)
    }
    result.done++
    options.progress({ ...result })
  }
  return result
}
