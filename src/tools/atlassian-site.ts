/**
 * The Jira Cloud host of an Atlassian entry (FR-BRD-002). Credentials are sent to the host this returns, so anything
 * that is not `<name>.atlassian.net` is refused: `tools/jira/lib/credentials.sh` applies the same rule.
 */
const JIRA_CLOUD_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.atlassian\.net$/
const CLOUD_ID = /^[A-Za-z0-9-]+$/
const TENANT_INFO_TIMEOUT_MS = 6000

/** `mycompany`, `mycompany.atlassian.net` or its `https://` URL, as the bare host. `undefined` for anything else. */
export function atlassianSiteHost(input: string): string | undefined {
  const bare = input
    .replace(/^https:\/\//i, '')
    .replace(/\/$/, '')
    .toLowerCase()
  const host = bare.includes('.') ? bare : `${bare}.atlassian.net`
  return JIRA_CLOUD_HOST.test(host) ? host : undefined
}

export function isAtlassianCloudId(value: unknown): value is string {
  return typeof value === 'string' && CLOUD_ID.test(value)
}

/** The cloud id the site publishes, read with no credentials. `undefined` when it cannot be read; the error names the host, so it is dropped. */
export async function fetchAtlassianCloudId(host: string): Promise<string | undefined> {
  try {
    const response = await fetch(`https://${host}/_edge/tenant_info`, { redirect: 'error', signal: AbortSignal.timeout(TENANT_INFO_TIMEOUT_MS) })
    if (!response.ok) return undefined
    const { cloudId } = (await response.json()) as { cloudId?: unknown }
    return isAtlassianCloudId(cloudId) ? cloudId : undefined
  } catch {
    return undefined
  }
}
