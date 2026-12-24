import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { callEndpoint, getMeshSnapshot, MeshApiError, refreshMeshState } from '../../src/client/api.ts'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('api: transient local Host route 404', () => {
  it('retries a non-JSON 404 and returns the next JSON success', async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      if (calls === 1) {
        return new Response('<!doctype html><title>404</title>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        })
      }
      return Response.json({ ok: true, value: { ready: true } })
    }
    assert.deepEqual(await callEndpoint<{ ready: boolean }>('state'), { ready: true })
    assert.equal(calls, 2)
  })

  it('surfaces a persistent non-JSON 404 after bounded retries', async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      return new Response('Not Found', { status: 404 })
    }
    await assert.rejects(
      () => callEndpoint('state'),
      (error: unknown) => error instanceof MeshApiError
        && error.code === 'http/404'
        && error.message === 'Host API returned a non-JSON response (404)',
    )
    assert.equal(calls, 5, 'one initial request plus four bounded retries')
  })

  it('does not retry a live JSON error envelope', async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      return Response.json(
        { ok: false, error: { code: 'mesh/not-found', message: 'device is offline' } },
        { status: 404 },
      )
    }
    await assert.rejects(
      () => callEndpoint('connect'),
      (error: unknown) => error instanceof MeshApiError
        && error.code === 'mesh/not-found'
        && error.message === 'device is offline',
    )
    assert.equal(calls, 1)
  })

  it('measures localLatencyMs from the successful attempt, not retry backoff', async () => {
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      if (calls === 1) return new Response('Not Found', { status: 404 })
      return Response.json({ ok: true, value: {} })
    }
    await refreshMeshState(true)
    assert.equal(calls, 2)
    const latency = getMeshSnapshot().localLatencyMs
    assert.ok(latency !== null && latency < 80,
      `localLatencyMs should exclude the 100ms retry wait, got ${String(latency)}`)
  })
})
