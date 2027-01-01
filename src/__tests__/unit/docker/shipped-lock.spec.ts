import { resolve } from 'node:path'

import { readShippedMonorepoLock, releasesOutsideShippedLock } from '../../../../tests/docker/lifecycle/shipped-lock'

const CLI_ROOT = resolve(__dirname, '../../../..')

describe('monorepo installed from its shipped lock (#1405)', () => {
  const shipped = {
    packages: {
      '': { version: '1.0.0' },
      'node_modules/@acme/api-client': { link: true },
      'node_modules/vite': { version: '8.3.6' },
      'node_modules/orval/node_modules/js-yaml': { version: '4.3.2' },
      'node_modules/@aws-sdk/client-s3': { version: '3.1164.0' }
    }
  }

  it('accepts an install that kept every locked version and pruned what the project does not use', () => {
    const generated = { packages: { '': { version: '1.0.0' }, 'node_modules/@acme/api-client': { link: true }, 'node_modules/vite': { version: '8.3.6' } } }
    expect(releasesOutsideShippedLock(shipped, generated)).toEqual([])
  })

  it('accepts a locked version the install hoisted to another place in the tree', () => {
    const generated = { packages: { 'node_modules/js-yaml': { version: '4.3.2' } } }
    expect(releasesOutsideShippedLock(shipped, generated)).toEqual([])
  })

  it('names every release the install resolved against the registry instead', () => {
    const generated = {
      packages: {
        'node_modules/vite': { version: '8.3.7' },
        'node_modules/minimizer-webpack-plugin': { version: '5.16.0' }
      }
    }
    expect(releasesOutsideShippedLock(shipped, generated)).toEqual(['minimizer-webpack-plugin@5.16.0', 'vite@8.3.7'])
  })

  it('reads the shipped lock with the project name substituted, as sf new writes it', () => {
    const lock = readShippedMonorepoLock(CLI_ROOT, 'acme') as { packages: Record<string, { name?: string; resolved?: string }> }
    expect(lock.packages[''].name).toBe('acme')
    expect(lock.packages['node_modules/@acme/api-client'].resolved).toBe('packages/api-client')
  })
})
