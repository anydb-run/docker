const NUMBER = /^(0|[1-9][0-9]*)$/

export const pgRelease = (release_li, feature_li, warn = console.warn) => {
  let newest = 0, major = 0, minor = -1
  for (const { major: series, latestMinor, supported } of release_li) {
    if (supported !== true || !NUMBER.test(series) || !NUMBER.test(latestMinor)) continue
    const current = Number(series), patch = Number(latestMinor)
    newest = Math.max(newest, current)
    if (!feature_li.includes('pg' + series)) continue
    if (current > major || (current === major && patch > minor)) {
      major = current
      minor = patch
    }
  }
  if (!major) throw new Error('No supported stable PostgreSQL release matches anydb_pgext')
  if (newest > major)
    warn('::warning::PostgreSQL ' + newest + ' is incompatible with anydb_pgext. Keeping series ' + major)
  return major + '.' + minor
}

export const tagDigest = (code, stdout, stderr) => {
  if (code !== 0) {
    if (stderr.endsWith(': not found') || stderr.includes('manifest unknown')) return null
    throw new Error(stderr || 'Cannot inspect image')
  }
  const { digest, manifests } = JSON.parse(stdout)
  if (!Array.isArray(manifests) || !['amd64', 'arm64'].every((arch) =>
    manifests.some(({ platform }) => platform?.os === 'linux' && platform.architecture === arch)
  )) return null
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('Missing registry digest')
  return digest
}

export const releaseNeeded = (version, latest) => !version || version !== latest
