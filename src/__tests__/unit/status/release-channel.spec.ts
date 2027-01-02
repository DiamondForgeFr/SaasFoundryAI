import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { baseVersionOf, DIST_TAGS_TIMEOUT_MS, fetchDistTags, releaseAdvice, releaseChannelOf } from '../../../status/release-channel'
import { delaysOf } from '../../helpers/machine-time'

// #1401 — a release candidate X.Y.Z-N is published under `next`; `sf status` tells which channel a CLI follows, and what the registry says about it
describe('the release channel of a CLI version', () => {
  it.each([
    ['1.6.0-1', 'next'],
    ['1.6.0-12', 'next'],
    ['1.0.0-beta', 'next'],
    ['1.1.0-rc.1', 'next'],
    ['1.6.0', 'latest'],
    ['1.5.0+build.7', 'latest'],
    ['next', undefined],
    ['1.6', undefined],
    ['v1.6.0', undefined],
    ['', undefined]
  ])('reads %s as %s', (version, channel) => {
    expect(releaseChannelOf(version)).toBe(channel)
  })

  it('leads a candidate to the public version it prepares', () => {
    expect(baseVersionOf('1.6.0-1')).toBe('1.6.0')
    expect(baseVersionOf('1.6.0')).toBe('1.6.0')
    expect(baseVersionOf('1.6.0-1+build.2')).toBe('1.6.0')
  })
})

describe('what the dist-tags say to a CLI', () => {
  describe('on the next channel', () => {
    it('says the public release is out once latest reaches the version the candidate leads to', () => {
      expect(releaseAdvice('1.6.0-1', 'next', { latest: '1.6.0', next: '1.6.0-1' })).toEqual({ kind: 'public-release', latest: '1.6.0' })
      expect(releaseAdvice('1.6.0-2', 'next', { latest: '1.7.0', next: '1.7.0-1' })).toEqual({ kind: 'public-release', latest: '1.7.0' })
    })

    it('prefers leaving the channel to following a newer candidate', () => {
      expect(releaseAdvice('1.6.0-1', 'next', { latest: '1.6.0', next: '1.6.0-3' })).toEqual({ kind: 'public-release', latest: '1.6.0' })
    })

    it('says a newer candidate is out while latest is still before the version', () => {
      expect(releaseAdvice('1.6.0-1', 'next', { latest: '1.5.0', next: '1.6.0-2' })).toEqual({ kind: 'newer-candidate', next: '1.6.0-2' })
      expect(releaseAdvice('1.6.0-9', 'next', { latest: '1.5.0', next: '1.6.0-10' })).toEqual({ kind: 'newer-candidate', next: '1.6.0-10' })
    })

    it('has nothing to say when the running candidate is the newest, or the registry holds no next', () => {
      expect(releaseAdvice('1.6.0-2', 'next', { latest: '1.5.0', next: '1.6.0-2' })).toEqual({ kind: 'current' })
      expect(releaseAdvice('1.6.0-2', 'next', { latest: '1.5.0' })).toEqual({ kind: 'current' })
      expect(releaseAdvice('1.6.0-2', 'next', {})).toEqual({ kind: 'current' })
    })

    it('does not offer an older candidate', () => {
      expect(releaseAdvice('1.6.0-2', 'next', { latest: '1.5.0', next: '1.6.0-1' })).toEqual({ kind: 'current' })
    })
  })

  describe('on the latest channel', () => {
    it('names a newer public release, and never a candidate', () => {
      expect(releaseAdvice('1.5.0', 'latest', { latest: '1.6.0', next: '1.7.0-1' })).toEqual({ kind: 'newer-public', latest: '1.6.0' })
      expect(releaseAdvice('1.6.0', 'latest', { latest: '1.6.0', next: '1.7.0-1' })).toEqual({ kind: 'current' })
      expect(releaseAdvice('1.6.0', 'latest', { next: '1.7.0-1' })).toEqual({ kind: 'current' })
    })

    it('does not name an older public release', () => {
      expect(releaseAdvice('1.6.0', 'latest', { latest: '1.5.0' })).toEqual({ kind: 'current' })
    })
  })
})

describe('fetchDistTags', () => {
  let server: Server
  let registry: string
  let requests: string[]
  let handler: (request: IncomingMessage, response: ServerResponse) => void

  beforeEach(async () => {
    requests = []
    handler = (_request, response) => response.writeHead(404).end()
    server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`)
      handler(request, response)
    })
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise<void>((closed) => server.close(() => closed()))
  })

  const answer =
    (status: number, body: string) =>
    (_request: IncomingMessage, response: ServerResponse): void => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(body)
    }

  it('reads the latest and next dist-tags of the package', async () => {
    handler = answer(200, JSON.stringify({ latest: '1.5.0', next: '1.6.0-1' }))

    await expect(fetchDistTags(registry)).resolves.toEqual({ latest: '1.5.0', next: '1.6.0-1' })
    expect(requests).toEqual(['GET /-/package/saasfoundryai-cli/dist-tags'])
  })

  it('keeps only the two tags it follows, and only when they are versions', async () => {
    handler = answer(200, JSON.stringify({ latest: '1.5.0', next: 'not-a-version', beta: '1.0.0-beta', canary: '2.0.0-1' }))
    await expect(fetchDistTags(registry)).resolves.toEqual({ latest: '1.5.0' })

    handler = answer(200, JSON.stringify({ latest: 150, next: null }))
    await expect(fetchDistTags(registry)).resolves.toEqual({})
  })

  it('tolerates a trailing slash on the registry address', async () => {
    handler = answer(200, JSON.stringify({ latest: '1.5.0' }))
    await expect(fetchDistTags(`${registry}/`)).resolves.toEqual({ latest: '1.5.0' })
    expect(requests).toEqual(['GET /-/package/saasfoundryai-cli/dist-tags'])
  })

  it.each([
    ['a missing package', answer(404, '{"error":"not found"}')],
    ['a server error', answer(503, '')],
    ['a body that is no JSON', answer(200, '<html>maintenance</html>')],
    ['a body that is no object', answer(200, '["1.5.0"]')]
  ])('answers undefined for %s', async (_name, response) => {
    handler = response
    await expect(fetchDistTags(registry)).resolves.toBeUndefined()
  })

  it('answers undefined, in the time it was given, when the registry does not answer', async () => {
    handler = () => undefined

    // The registry never answers: what ends the call is the limit it was given, and no other one
    const { result, delays } = await delaysOf(() => fetchDistTags(registry, 100))
    expect(result).toBeUndefined()
    expect(delays).toContain(100)
    expect(delays).not.toContain(DIST_TAGS_TIMEOUT_MS)
  })

  it('answers undefined when nothing listens at the address', async () => {
    const closed = registry
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))

    await expect(fetchDistTags(closed, 1000)).resolves.toBeUndefined()
    // afterEach closes a server that is already closed: give it one to close
    server = createServer()
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
  })
})
