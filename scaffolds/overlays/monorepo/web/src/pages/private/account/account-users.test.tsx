/**
 * Resources
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Dependencies
 */
import { EditUserDialog } from '@/components/dialogs/edit-user-dialog'
import { AccountUsers } from '@/pages/private/account/account-users'

const { updateUser, member } = vi.hoisted(() => ({
  updateUser: vi.fn(),
  member: {
    id: 'user-1',
    email: 'alice@acme.test',
    isActive: true,
    isDirectlyLinked: true,
    createdAt: '2027-01-01T00:00:00.000Z',
    people: { id: 'people-1', firstname: 'Alice', lastname: 'Martin' },
    roles: [],
    entities: []
  }
}))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@/hooks/auth/useModuleAccess', () => ({ useModuleAccess: () => ({ hasPermission: () => true }) }))
vi.mock('@/hooks/auth/useAdminScope', () => ({
  useAdminScope: () => ({ currentScope: { kind: 'ACCOUNT', id: 'account-a' }, isPlatformAdmin: false, isAccountAdmin: true, isEntityAdmin: false, managedEntities: [], activeEntity: null })
}))
vi.mock('@/hooks/api/accounts', () => ({ useAccount: () => ({ data: { users: { count: 1, values: [member] } } }) }))
vi.mock('@/hooks/api/accounts/queries/useAccountUsers', () => ({
  UserOrderBy: { CREATED_AT: 'createdAt' },
  useAccountUsers: () => ({ data: { items: [member], meta: { pagination: { total: 1 } } }, isLoading: false })
}))
vi.mock('@/hooks/api/accounts/queries/useAccountEntities', () => ({ useAccountEntities: () => ({ data: { items: [] }, isLoading: false }) }))
vi.mock('@/hooks/api/accounts/queries/useAccountRoles', () => ({ useAccountRoles: () => ({ data: undefined, isLoading: false }) }))
vi.mock('@/hooks/api/accounts/mutations/useInviteUserCreate', () => ({ useInviteUser: () => ({ submitAsync: vi.fn() }) }))
vi.mock('@/hooks/api/invitations/mutations/useCancelInvitation', () => ({ useCancelInvitation: () => ({ mutateAsync: vi.fn(), isLoading: false }) }))
vi.mock('@/hooks/api/invitations/queries/useInvitedUsers', () => ({ useInvitedUsers: () => ({ data: { invitations: [] } }) }))
vi.mock('@/hooks/api/accounts/mutations/useUpdateAccountUser', () => ({ useUpdateAccountUser: () => ({ mutateAsync: updateUser, isLoading: false }) }))
vi.mock('@/components/dialogs/invite-user-dialog', () => ({ InviteUserDialog: () => null }))

/** The error both API clients throw on a non-2xx answer: the message, the HTTP status and the response body. */
const apiError = (status: number, message: string) => Object.assign(new Error(message), { status, body: { statusCode: status, message } })

const IN_OTHER_ACCOUNTS = 'USER_IN_OTHER_ACCOUNTS: this user also belongs to another account, only a platform administrator can change their status'

/**
 * Declaration
 */
describe('refused change of a user status (#1657)', () => {
  const alert = vi.fn()
  const consoleError = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('alert', alert)
    vi.spyOn(console, 'error').mockImplementation(consoleError)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    alert.mockReset()
    consoleError.mockReset()
    updateUser.mockReset()
  })

  const toggleStatus = () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AccountUsers />
      </QueryClientProvider>
    )
    fireEvent.click(screen.getByRole('switch'))
  }

  it.each([
    ['a user of another account', apiError(403, IN_OTHER_ACCOUNTS), 'users.tk_user-in-other-accounts_'],
    ['the last account admin', apiError(400, 'LAST_ACCOUNT_ADMIN:account-a'), 'users.tk_last-account-admin_'],
    ['the last platform admin', apiError(400, 'LAST_PLATFORM_ADMIN: cannot deactivate the last active platform administrator'), 'users.tk_last-platform-admin_']
  ])('the list explains the refusal for %s', async (_case, error, messageKey) => {
    updateUser.mockRejectedValue(error)

    toggleStatus()

    await waitFor(() => expect(alert).toHaveBeenCalledWith(messageKey))
    expect(updateUser).toHaveBeenCalledWith({ accountId: 'account-a', targetUserId: 'user-1', isActive: false })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('the list shows no message for a failure the API does not explain with a code', async () => {
    updateUser.mockRejectedValue(apiError(500, 'Internal server error'))

    toggleStatus()

    await waitFor(() => expect(consoleError).toHaveBeenCalled())
    expect(alert).not.toHaveBeenCalled()
  })

  it('the edit dialog explains the refusal too, and stays open', async () => {
    updateUser.mockRejectedValue(apiError(403, IN_OTHER_ACCOUNTS))
    const onOpenChange = vi.fn()
    render(
      <EditUserDialog
        isOpen
        onOpenChange={onOpenChange}
        target={{
          userId: 'user-1',
          email: 'alice@acme.test',
          fullName: 'Alice Martin',
          isActive: true,
          isDirectlyLinked: true,
          accountId: 'account-a',
          currentAccountRoleNames: [],
          currentEntityRoleNamesByEntityId: {},
          linkedEntities: []
        }}
      />
    )

    fireEvent.click(screen.getByText('users.edit.tk_toggle-on_'))
    fireEvent.click(screen.getByText('users.edit.tk_submit_'))

    await waitFor(() => expect(alert).toHaveBeenCalledWith('users.tk_user-in-other-accounts_'))
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})
