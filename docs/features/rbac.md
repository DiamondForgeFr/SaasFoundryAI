# RBAC that understands your SaaS hierarchy

SaaSFoundryAI does not stop at “admin” and “user”. The generated application ships a complete authorization model for a platform, its customer accounts and the entities inside each account.

Authentication proves identity. RBAC answers the harder question: **what may this user see or change, here?**

## Three scopes, one permission model

| Scope      | Assignment target        | Typical role     | Reach                                                      |
| ---------- | ------------------------ | ---------------- | ---------------------------------------------------------- |
| `PLATFORM` | No account or entity     | `platform-admin` | Cross-account administration and platform operations       |
| `ACCOUNT`  | One customer account     | `account-admin`  | That account and, for administrative actions, its entities |
| `ENTITY`   | One entity in an account | `entity-admin`   | That entity and the descendant entities it governs         |

A role defines capabilities. A `UserRoleAssignment` binds that role to the correct target. Database constraints reject incoherent combinations: a platform assignment has no target, an account
assignment has an `accountId`, and an entity assignment has an `entityId`.

```text
User
 ├─ PLATFORM role ───────────────────────────► every account
 ├─ ACCOUNT role + accountId ────────────────► one account
 └─ ENTITY role + entityId ──────────────────► one entity subtree
```

Platform reach does not require fake membership in every account. Account and entity access remain explicit, which keeps tenant boundaries inspectable.

## Modules, sections and actions

Authorization has three layers instead of one flat list:

1. **Module** — can the user enter a product area such as `ACCOUNT_ADMINISTRATION`?
2. **Sub-module** — can the user read a section such as `USERS`, `ENTITIES`, `ROLES` or `SETTINGS`?
3. **Permission** — can the user perform an action such as `ACCOUNT_USER_MANAGEMENT` or `ROLE_CUSTOM_MANAGEMENT`?

This separation makes read-only roles natural. A role can see the `USERS` section without receiving a mutation permission. Selecting an action in the generated role editor automatically includes its
section; removing the section also removes the actions below it. PostgreSQL triggers enforce the same invariant behind the UI.

```ts
@RequireAccess({
  module: 'ACCOUNT_ADMINISTRATION',
  subModule: 'USERS'
})
findUsers() {
  // Read access: module + visible section
}

@RequirePermissions(
  ['ACCOUNT_USER_MANAGEMENT'],
  'ACCOUNT_ADMINISTRATION'
)
updateUser() {
  // Write access: module + required action
}
```

The NestJS guard returns `401` when no authenticated user exists and `403` when an authenticated user lacks the scoped capability.

## Scope follows the request

A user holds several role assignments (a platform role, an account role, one role per entity). The guard counts only the ones that apply to the account or entity the request acts on, so a role held in
one place never authorises an action somewhere else. A route declares its target with `@ScopeFrom`:

```ts
@Patch(':id/status')
@RequirePermissions(['ACCOUNT_UPDATE'], 'ACCOUNT_ADMINISTRATION')
@ScopeFrom('id', 'ACCOUNT') // `:id` is an account id
updateStatus() {}
```

| Target                  | Assignments that count                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account A (`'ACCOUNT'`) | Platform roles; account roles held on A. Entity roles of an entity of A count only on the routes that opt in with `includeEntityAssignments`.           |
| Entity E (`'ENTITY'`)   | Platform roles; account roles held on E's account; entity roles held on E or on one of its ancestors. Never a descendant, a sibling or another account. |

The backend resolves the target in this order: the route's `@ScopeFrom`, then a legacy `:accountId` or `:entityId` route parameter, then the `X-Scope-Account-Id` / `X-Scope-Entity-Id` headers. The
headers are the weakest hint: they are read only when the route declares no scope, so they cannot redirect a check away from the account or entity named in the URL. The React application does not send
them; it receives the elected scope from the session and filters routes, tabs and actions through the same module, sub-module and permission vocabulary. UI hiding improves clarity; the backend guard
remains the authority.

Routes of the `PLATFORM_ADMINISTRATION` module count platform roles only, whatever the target, so a custom account or entity role that carries a platform section never gives platform reach. A URL that
names an account or entity that does not exist answers `404`, and an account the user does not belong to answers `401`, as before; a target the user belongs to but holds no applicable role on answers
`403`.

The services check what the guard cannot see. `PATCH /accounts/:id/users/:userId` checks each change in the scope it acts on (`ACCOUNT_USER_MANAGEMENT` at account scope to change the active flag,
`USER_ROLE_ALLOCATION` at account scope for the account roles, `USER_ROLE_ALLOCATION` in that entity's scope for each entity slice), and `POST /invitations`, `POST /entities` and the role routes check
the permission in the scope of each target. An entity administrator therefore reads the users and roles of its account, invites users and allocates roles inside its own entity and that entity's
subtree, and manages the custom roles of `ENTITY` scope that are used only inside that subtree (see below). It changes nothing else at the account level: no account role, no user status, no account
setting.

### Members of another account

An account is a boundary. Two refusals keep an account or entity administrator inside theirs; a platform administrator (a platform role that opens the accounts section) passes both.

| Action                                                                                  | Account or entity administrator                                                                                                      | Platform administrator  |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| Add a user with `PATCH /accounts/:id/users` or `PATCH /entities/:id/users`              | Only a member of the account, linked to it or to one of its entities. Otherwise `400 USERS_NOT_IN_ACCOUNT`, and nothing is written.  | Any existing user       |
| Change `isActive` with `PATCH /accounts/:id/users/:userId` (account administrator only) | Only for a user who belongs to no other account, by a link or by a role. Otherwise `403 USER_IN_OTHER_ACCOUNTS`, nothing is written. | Any user of the account |

The whole request is refused when one added id is not a member, removals included, and the answer is the same for a user of another account and for an id that does not exist: it names nobody. A person
who has no active account yet joins through an invitation; one who is already active in another account is added by a platform administrator, since an invitation to an active address is refused (see
"Inviting an address that already has an active account" below). Removing members and adding existing ones is unchanged.

The active flag belongs to the user, not to the account: turning it off signs the person out of every account, which is why one account cannot decide it for another. Sending the current value back
changes nothing and is not refused. The web app shows the reason in the user list and in the user edit dialog.

### Who may change a role

The role routes (`POST /accounts/:id/roles`, `POST /accounts/platform/roles`, `PATCH` and `DELETE /accounts/roles/:roleId`, `PATCH /accounts/roles/:roleId/status`) carry a role id, so the service
decides, and answers `403`:

| Role                                    | Who may create, edit, toggle or delete it                                                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| System role or global template          | Only a holder of `ROLE_CUSTOM_MANAGEMENT` through a **platform** role. A platform role that merely reads the console does not count.      |
| Custom `ACCOUNT` role of account A      | `ROLE_CUSTOM_MANAGEMENT` on A (an account role on A, or a platform role). An entity role never counts.                                    |
| Custom `ENTITY` role of account A       | `ROLE_CUSTOM_MANAGEMENT` in **every entity the role is used in**: the account administrator, or an entity administrator of their subtree. |
| Custom `ENTITY` role of A, used nowhere | `ROLE_CUSTOM_MANAGEMENT` on A or on one of its entities.                                                                                  |

An `ENTITY` role is used in an entity when it is assigned there, or when a **pending invitation** that carries it targets that entity. Accepting an invitation assigns its `ENTITY` roles in each of its
entities, so a change made before then reaches the invitee as well: an entity administrator cannot edit a role that is so far only promised to people invited into a sibling entity. Only an invitation
that can still be accepted (`SENT`) counts; an expired or canceled one promises nothing, and an accepted one has become assignments.

Two more rules hold for everyone below the platform:

- **Nobody grants what they do not hold.** Each permission or section a request adds to a role must be held by the caller where the role applies; sending back what the role already has, or removing
  from it, needs nothing more. A user who holds a custom role cannot extend it to climb above its editor.
- **An `ENTITY` role is shaped for its entity type.** Sections that exist only on an entity (a project's vision, its tickets) are never held on the account, so the account administrator (holder of
  `ROLE_CUSTOM_MANAGEMENT` through an `ACCOUNT` role of the role's account) may also grant such a role what the entity type allows: what the active `ENTITY` system roles grant (`entity-admin`,
  `entity-user`, and the ones a project adds for its own types, such as a `project-owner`). This holds whether the role is assigned nowhere yet, assigned in entities of the account, or promised by a
  pending invitation. That administrator acts only within its account and may already allocate those system roles in any entity of it, so nobody climbs above their editor. Nothing beyond them is
  granted, and an entity administrator still grants only what it holds, in every entity the role is used in. The template's roles carry no entity type, so every `ENTITY` system role counts; a project
  that types its entity roles narrows `loadEntityTypeGrants` in `account.service.ts` to the system roles of the role's type.
- **No account or entity role carries a platform section.** A `PLATFORM_ADMINISTRATION` section is refused on an `ACCOUNT` or `ENTITY` role, whoever asks, the platform included.

System roles stay renamable by nobody and deletable by nobody; a platform administrator maintains their grants.

### Deleting a role still in use

A custom role is deleted only when nobody holds it. While the role is assigned to a user, or carried by a pending (`SENT`) invitation (accepting it would assign the role),
`DELETE /accounts/roles/:roleId` answers `409` and changes nothing: no assignment is removed, no invitation loses the role. The message starts with `ROLE_IN_USE:` and names the holders, each user by
email (with the entity, for an `ENTITY` assignment) and each invitation by its invitee (with the entities it invites into); a long list names the first five and counts the rest:

```text
ROLE_IN_USE: the role "support" is still assigned to alice@acme.test (Acme Lyon) and carried by the pending invitation to bob@acme.test (Acme Paris). To delete it, first unassign it and cancel the invitations.
```

Unassign the role (from the user edit dialog) and cancel those invitations, then delete it again. An expired, canceled or accepted invitation holds nothing, and the role's grants go with it. The
authority check comes first: a caller who may not manage the role gets the `403` above, never the list of holders. The role panel of the web app keeps the role sheet open and shows the refusal with
the holders the API names.

::: warning Scope-less endpoints

Endpoints without a scope use the union of the user's assignments, which is what lets a role held in one account act on another. Every route that takes an account or entity id must declare it with
`@ScopeFrom`; when the target is not in the URL (the body, or a role id), the service must check the permission in the scope of each target.

:::

::: tip Updating a project generated before 1.1.1

Versions before 1.1.1 checked an account or entity route against the union of every role the user holds: an entity role, or the admin role of another account the user is only a member of, could pass
account-admin checks (a seeded `entity-admin` could promote itself to account admin). The fix lives in blueprint files that no installer owns, so `sf update` applies it with the three-way merge: a
file you did not edit is updated in place, and a file you edited gets a `.saasfoundry.new` sidecar to merge by hand. The files involved are `permissions.guard.ts`, `require-permissions.decorator.ts`,
`authenticated-request.type.ts`, `jwt.strategy.ts`, `jwt-auth.guard.ts`, `account-access.service.ts`, `account.controller.ts`, `account.service.ts`, `entity.controller.ts`, `entity.service.ts`,
`invitation.service.ts` and `shared-validation/invitation.ts`, plus the new `scope-filter.ts`, `permission-checker.ts` and `authenticated-user.include.ts`.

If you edited `jwt.strategy.ts`, merge it first: it must load each assignment's `entity` (take `authenticatedUserInclude`). `AuthenticatedUser` now requires `entity`, so a stale strategy fails `tsc`
instead of quietly taking the account-route rights of every entity administrator away until the next token refresh.

Three things change for code you wrote:

- `PermissionsGuard` takes `AccountAccessService` as a constructor dependency. The module is global; add `AccountAccessModule` to the testing modules of your own e2e specs.
- A route that takes an account or entity id must declare it with `@ScopeFrom`, or it keeps the union of every role.
- The per-target checks answer `403`; the existing `401` checks keep their status.

An invitation to an address that already has a pending one now carries over its targets and roles only if you are allowed to grant them: the merged invitation is authorized as if you had submitted it.
The `accountIds`, `entityIds` and `roleIds` lists are deduplicated and capped (100, 100 and 20).

Before 1.1.1 the role routes also let any holder of `ROLE_CUSTOM_MANAGEMENT` (the seeded `entity-admin` among them) rewrite the grants of a system role for the whole platform, put a platform section
on an account or entity role, and edit the `ENTITY` roles of a sibling entity or extend a role it holds itself. 1.1.1 applies the rules of "Who may change a role" above. The fix lives in
`account.service.ts`, `account-access.service.ts`, `permission-checker.ts` and the web page `account-roles.tsx` (plus the test mock `service-mocks.ts`), merged by `sf update` in the same way; no
module migration is needed, because no file is renamed, split or added. If you call `getPermissionChecker` or `ScopedPermissionChecker` yourself, the new third argument is optional. A non-platform
caller that touches a system role, or an entity administrator that creates an `ACCOUNT` role, now gets `403` where it used to get `401`.

:::

::: tip Updating a project generated with 1.2.0

In 1.2.0 the rule "nobody grants what they do not hold" checked an `ENTITY` role assigned nowhere against the account. An account administrator could no longer create, or extend, an entity-type role
granting sections that exist only on the entity: `403 You cannot grant what you do not hold where this role applies`. An `ENTITY` role already assigned, or carried by a pending invitation, was checked
in each entity it is used in, with the same `403` for the account administrator. 1.3.0 lets the account administrator grant what the entity type allows on any `ENTITY` role of its account, used or not
(see "Who may change a role" above). The fix lives in `account.service.ts`, merged by `sf update` like the 1.1.1 fix; no module migration is needed.

Role-authoring flows that change behaviour:

- **Creating an `ENTITY` role** (`POST /accounts/:id/roles`) as the account administrator: the sections and permissions granted by the `ENTITY` system roles are accepted (`403` before).
- **Editing an `ENTITY` role** (`PATCH /accounts/roles/:roleId`) as the account administrator, whether it is assigned nowhere, **already assigned** in an entity of the account, or carried by a pending
  invitation: the same grants may be added (`403` before).

Unchanged: `ACCOUNT` roles, entity administrators, and the platform. A grant that no `ENTITY` system role carries, and that the author does not hold, is still refused. If your project types its entity
roles, narrow `loadEntityTypeGrants` to the system roles of the role's type when you merge.

In 1.2.0 a pending invitation carrying an `ENTITY` role did not count as a place where the role is used: an entity administrator could edit, toggle or delete a role so far only promised to people
invited into a sibling entity, and the change reached them on acceptance. 1.3.0 counts the entities of each pending (`SENT`) invitation like assignments (see "Who may change a role" above), in the
same `account.service.ts`; the test mock `service-mocks.ts` gains `invitationEntityLink.findMany`. Flows that change behaviour:

- **Editing, toggling or deleting an `ENTITY` role** (`PATCH /accounts/roles/:roleId`, `PATCH /accounts/roles/:roleId/status`, `DELETE /accounts/roles/:roleId`) as an entity administrator, when a
  pending invitation carrying it targets an entity outside your subtree: `403 This role is used in an entity you do not administer` (`200` before).
- **Adding grants to such a role** as the account administrator: it is used, so each grant is checked in the invited entities; the entity-type allowance above still applies to the account
  administrator.

In 1.2.0 deleting a custom role that was still assigned answered `400 Failed to delete custom role`: the assignment's foreign key refused the delete, and the confirmation of the web role panel wrongly
announced that the assignments would be removed. A role carried only by a pending invitation was deleted, and the invitation silently lost it. 1.3.0 refuses both with `409 ROLE_IN_USE` (see "Deleting
a role still in use" above). The fix lives in `account.service.ts`, the web page `account-roles.tsx`, the new `role-delete-refusal.ts` and `role-delete-refusal-notice.tsx` next to it, and the
`account` locales, merged by `sf update` like the fixes above; no module migration is needed. A client that read the `400` of a used role now gets `409`.

In 1.2.0 inviting an address that already belonged to an active user answered `201 Invitation sent successfully` and wrote nothing: no invitation, no link, no role, no email. 1.3.0 refuses it with
`409 USER_ALREADY_ACTIVE` (see "Inviting an address that already has an active account" below). The fix lives in `invitation.service.ts` and `invitation.controller.ts`, the two invite dialogs, the
`useInviteUserCreate` hook, the new `utils/invitation-refusal.ts` and the `account` locales, merged by `sf update` like the fixes above; no module migration is needed. A client that read the `201` of
an active address now gets `409`.

:::

::: tip Updating a project generated with 1.6.0 or earlier

Up to 1.6.0, an account or entity administrator who knew the id of a user of another account could add that user with the bulk routes, and an account administrator could then deactivate them
everywhere. The rules of "Members of another account" above close both. Flows that change behaviour:

- **Adding a user from outside the account** (`PATCH /accounts/:id/users`, `PATCH /entities/:id/users`): `400 USERS_NOT_IN_ACCOUNT` unless the caller is a platform administrator (`200` before). A
  script or a screen of yours that relied on it must call the route as a platform administrator, or send an invitation when the person has no active account yet.
- **Changing the status of a user who also belongs to another account** (`PATCH /accounts/:id/users/:userId` with `isActive`): `403 USER_IN_OTHER_ACCOUNTS` unless the caller is a platform
  administrator (`200` before).

The fix lives in `account-access.service.ts`, `account.service.ts` and `entity.service.ts`, their controllers' descriptions, the web page `account-users.tsx`, `edit-user-dialog.tsx`, the new
`utils/user-status-refusal.ts` and the `account` locales (plus the test mock `service-mocks.ts`), merged by `sf update` like the fixes above; no module migration is needed. If you edited one of the
three services, merge its `.saasfoundry.new` sidecar: until then, the route keeps the former behaviour. Users linked across accounts before the update stay linked.

:::

## Roles included in a generated project

| System role      | Scope    | Intended use                                                      |
| ---------------- | -------- | ----------------------------------------------------------------- |
| `guest`          | Platform | Technical anonymous baseline; it cannot be assigned to a user     |
| `platform-user`  | Platform | Authenticated profile and password operations without admin reach |
| `platform-admin` | Platform | Cross-account platform administration                             |
| `account-user`   | Account  | Account member with read access                                   |
| `account-admin`  | Account  | Account-wide user, entity, role and settings administration       |
| `entity-user`    | Entity   | Member restricted to an entity                                    |
| `entity-admin`   | Entity   | Administration of an entity and its governed subtree              |

These are protected system templates, not hard-coded conditionals. Platform administrators can maintain their grants through the supported role API, and database updates preserve those choices.
Account-owned custom roles can be created from the generated role editor; their permissions are filtered by `applicableScopes` so an entity role cannot receive a platform-only action, and their editor
can only grant what it holds itself.

## Invitations preserve the same boundary

Invitations carry their account, entity and role targets. Before issuing one, the API verifies that the inviter:

- may invite into every requested account or entity;
- may allocate roles;
- cannot assign a platform role unless they already have platform reach;
- cannot mix a platform role with account or entity targets;
- cannot assign the technical `guest` role.

Acceptance creates the user links and scoped role assignments together; until then, a pending invitation counts as a place where its `ENTITY` roles are used (see "Who may change a role"). Expired
invitations are handled by the generated scheduler, and the English/French email flow is already wired to the invitation module.

### Inviting an address that already has an active account

An invitation onboards a new user: accepting it sets the password and activates the account. An address that already belongs to an active user cannot accept one, so `POST /invitations` answers `409`
and changes nothing: no invitation, token, link or role assignment is written, and no email goes out. The message starts with `USER_ALREADY_ACTIVE:` and names the address:

```text
USER_ALREADY_ACTIVE: alice@acme.test already has an active account. An invitation only onboards a new user, so none was sent and nothing was changed.
```

The checks above come first: a caller who may not invite into the requested targets gets their `401` or `403`, never whether the address has an account. The invite dialogs of the web app keep the form
open and show the refusal on the email field. An address whose user is still inactive (invited, not yet accepted) is re-invited as before.

## Defense in depth

The generated contract is enforced at several levels:

| Layer      | What it protects                                                                  |
| ---------- | --------------------------------------------------------------------------------- |
| React      | Routes, tabs and actions follow the current scope                                 |
| NestJS     | Decorators and `PermissionsGuard` enforce module, section and action              |
| Services   | Account/entity authority and descendant visibility are checked against the data   |
| PostgreSQL | Role scope, module/section/permission consistency and unique bindings are guarded |
| Tests      | Live journeys exercise account, entity and role isolation through the real stack  |

The result is an extensible starting point, not a promise that every future business rule is automatic. When you add a domain capability, extend the permission catalog, protect the endpoint, expose it
through the current scope and add the corresponding isolation tests.

## Where to inspect it

- `apps/api/prisma/schema/users.prisma` — roles and scoped assignments
- `apps/api/prisma/schema/modules.prisma` — modules, sections and permissions
- `apps/api/src/modules/auth/guards/permissions.guard.ts` — request-time enforcement
- `apps/web/src/hooks/auth/useModuleAccess.ts` — frontend capability checks
- `apps/web/src/components/dialogs/create-role-dialog.tsx` — custom-role editor

Paths above describe a generated monorepo. In multirepo mode, the same API and web files live at the roots of their respective repositories.

## Continue

- [Project topology](/guide/monorepo-vs-multirepo)
- [Module system](/guide/module-system)
- [Ship your first ticket](/getting-started/shipping-first-ticket)
