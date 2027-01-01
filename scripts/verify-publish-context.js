const { version } = require('../package.json')

// The version carries its channel (#1401): a public X.Y.Z publishes under `latest`, a release candidate X.Y.Z-N under `next`.
// The workflow derives the dist-tag from the tag; this guard repeats the rule at the last moment, so an edited publish line
// cannot move `latest` onto a candidate, nor publish a public version under `next`.
const channels = [
  { distTag: 'latest', kind: 'public release', shape: /^\d+\.\d+\.\d+$/ },
  { distTag: 'next', kind: 'release candidate', shape: /^\d+\.\d+\.\d+-[1-9]\d*$/ }
]
const channel = channels.find(({ shape }) => shape.test(version))

const expectedRef = `refs/tags/v${version}`
const distTag = process.env.npm_config_tag || 'latest'
const failures = []

if (process.env.GITHUB_ACTIONS !== 'true') failures.push('publication must run in GitHub Actions')
if (process.env.GITHUB_REF !== expectedRef) failures.push(`GITHUB_REF must be ${expectedRef}`)
if (!(process.env.GITHUB_WORKFLOW_REF ?? '').includes('/.github/workflows/publish-stable.yml@')) {
  failures.push('GITHUB_WORKFLOW_REF must name .github/workflows/publish-stable.yml')
}
if (!channel) {
  failures.push(`version ${version} is neither a public X.Y.Z nor a release candidate X.Y.Z-N`)
} else if (distTag !== channel.distTag) {
  failures.push(`version ${version} is a ${channel.kind}: it publishes under the "${channel.distTag}" dist-tag, not "${distTag}"`)
}

if (failures.length > 0) {
  console.error('Package publication is restricted to .github/workflows/publish-stable.yml:')
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}

console.log(`Verified protected publish context for v${version} (dist-tag ${distTag}).`)
