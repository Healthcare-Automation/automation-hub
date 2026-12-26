import assert from 'node:assert/strict'
import { test } from 'node:test'
import { processBatch } from '../lib/marketing/boundedBatch'

test('stops work at the shared deadline and leaves remainder for the next run', async () => {
  let now = 0
  const visited: number[] = []
  const done = await processBatch([1, 2, 3, 4], async (item) => { visited.push(item); now += 10 }, 20, () => now)
  assert.deepEqual(visited, [1, 2])
  assert.equal(done, 2)
})
test('expired budget starts no work', async () => {
  let calls = 0
  assert.equal(await processBatch([1], async () => { calls++ }, 0, () => 0), 0)
  assert.equal(calls, 0)
})
test('provider errors remain visible rather than becoming successful runs', async () => {
  await assert.rejects(processBatch([1], async () => { throw new Error('provider failed') }, Infinity), /provider failed/)
})
