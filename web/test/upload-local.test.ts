import { test } from 'node:test'
import assert from 'node:assert/strict'
import { uploadLocalTracks } from '../src/lib/upload-local.ts'

test('batch continues after a failed upload and retries only missing cloud copies', async () => {
  const tracks = ['one', 'two', 'three']
  const saved = new Set<string>()
  const sent: string[] = []
  let fail = true
  const upload = async (id: string): Promise<'uploaded' | 'skipped'> => {
    if (saved.has(id)) return 'skipped'
    sent.push(id)
    if (id === 'two' && fail) throw new Error('No network')
    saved.add(id)
    return 'uploaded'
  }
  const progress: number[] = []
  const options = { upload, stop: () => false, progress: (p: { done: number }) => { progress.push(p.done) } }
  const first = await uploadLocalTracks(tracks, options)
  assert.deepEqual(first, { total: 3, done: 3, uploaded: 2, skipped: 0, failed: 1, error: 'No network' })
  assert.deepEqual([...saved], ['one', 'three'])
  fail = false
  const retry = await uploadLocalTracks(tracks, options)
  assert.deepEqual(retry, { total: 3, done: 3, uploaded: 1, skipped: 2, failed: 0 })
  assert.deepEqual(sent, ['one', 'two', 'three', 'two'])
  assert.deepEqual(tracks, ['one', 'two', 'three'])
  assert.equal(progress.at(-1), 3)
})

test('cancellation waits for the current upload and skips the rest', async () => {
  let cancelled = false
  const sent: number[] = []
  const result = await uploadLocalTracks([1, 2, 3], {
    stop: () => cancelled,
    progress: () => {},
    upload: async id => { sent.push(id); cancelled = true; return 'uploaded' },
  })
  assert.deepEqual(sent, [1])
  assert.deepEqual(result, { total: 3, done: 1, uploaded: 1, skipped: 0, failed: 0 })
})
