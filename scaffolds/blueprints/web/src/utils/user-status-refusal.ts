/**
 * Declaration
 */

/** Code prefix of each refusal of a status change, and the `account` translation that explains it. */
const REFUSALS = [
  { prefix: 'LAST_PLATFORM_ADMIN:', messageKey: 'users.tk_last-platform-admin_' },
  { prefix: 'LAST_ACCOUNT_ADMIN:', messageKey: 'users.tk_last-account-admin_' },
  { prefix: 'USER_IN_OTHER_ACCOUNTS:', messageKey: 'users.tk_user-in-other-accounts_' }
] as const

/**
 * Read a refused change of a user's status: the `account` translation key that explains it, or `null`
 * for any other failure. Both API clients throw an `Error` carrying the response `body`, whose message
 * starts with the code.
 */
export function userStatusRefusalKeyOf(error: unknown): (typeof REFUSALS)[number]['messageKey'] | null {
  const { body, message } = (error ?? {}) as { body?: { message?: unknown }; message?: unknown }
  const apiMessage = typeof body?.message === 'string' ? body.message : typeof message === 'string' ? message : ''
  return REFUSALS.find(({ prefix }) => apiMessage.startsWith(prefix))?.messageKey ?? null
}
