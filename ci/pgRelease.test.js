import { expect, test } from 'bun:test'
import { pgRelease, releaseNeeded, tagDigest } from './pgRelease.js'

test('selects compatible stable releases and warns about unsupported majors', () => {
  const warning_li = [],
    row = (major, latestMinor, supported = true) => ({ major, latestMinor, supported }),
    release_li = [row('21', 'beta1'), row('20', '0'), row('19', '10'), row('19', '9'),
      row('22', '0', false), row('19', '11rc1')]
  expect(pgRelease(release_li, ['pg19'], (msg) => warning_li.push(msg))).toBe('19.10')
  expect(warning_li[0]).toContain('20')
  expect(() => pgRelease(release_li, ['pg18'])).toThrow()
})

test('only matching multi-platform tags suppress a retry', () => {
  const digest = 'sha256:' + 'a'.repeat(64),
    inspect = (...arch_li) => tagDigest(0, JSON.stringify({
      digest,
      manifests: arch_li.map((architecture) => ({ platform: { os: 'linux', architecture } }))
    }), '')
  expect(releaseNeeded(inspect('amd64'), inspect('arm64'))).toBe(true)
  expect(releaseNeeded(inspect('amd64', 'arm64'), digest)).toBe(false)
  expect(releaseNeeded(digest, null)).toBe(true)
  expect(releaseNeeded(digest, 'other')).toBe(true)
  expect(tagDigest(1, '', 'repo: not found')).toBeNull()
  expect(() => tagDigest(1, '', 'Unauthorized')).toThrow()
})
