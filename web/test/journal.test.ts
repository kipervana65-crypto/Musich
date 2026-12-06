import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as journal from '../src/lib/node/journal.ts'

test('device-only edits stay local while other edits sync, then follow a promoted track', () => {
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  })
  journal.append('like.set', 'up:local-track', '', true, true)
  const remote = journal.append('like.set', 'server-track', '', true)
  assert.deepEqual(journal.sendable().map(e => e.key), ['server-track'])
  assert.equal(remote.n, 1)
  journal.dropUpTo(remote.n)
  const folded = journal.fold([{ id: 'up:local-track', liked: false }], [])
  assert.equal(folded.tracks[0].liked, true)
  journal.remap(new Map([['up:local-track', 'uploaded-track']]))
  assert.equal(journal.localPending().length, 0)
  assert.deepEqual(journal.sendable().map(e => e.key), ['uploaded-track'])
  journal.append('like.set', 'up:deleted-track', '', true, true)
  journal.prune(id => id === 'up:deleted-track')
  assert.equal(journal.localPending().length, 0)
})
