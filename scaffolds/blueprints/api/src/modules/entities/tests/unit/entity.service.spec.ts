/**
 * Resources
 */
import { BadRequestException, ForbiddenException, NotFoundException, Provider, UnauthorizedException } from '@nestjs/common'

/**
 * Dependencies
 */
import { AccountAccessService } from '@common/services/account-access/account-access.service'
import { Logger } from '@common/services/logger/logger.service'
import { PrismaService } from '@configs/prisma/services/prisma.service'
import { EntityService } from '@modules/entities/services/entity.service'

/**
 * Test infrastructure
 */
import { ServiceTestBase } from '@common/tests/unit/base/service-test-base'
import { mockAccountAccessService, mockLogger, mockPrismaService } from '@common/tests/unit/mocks/service-mocks'
import { mockAccount, mockEntity, mockOrganization, mockUser, mockUserAccountLink } from '@common/tests/unit/mocks/test-data'
import { MockManager, TestAssertions, TestScenario } from '@common/tests/unit/utils/advanced-test-utils'

/**
 * Test implementation using the new infrastructure
 */
class EntityServiceTest extends ServiceTestBase<EntityService> {
  private mockManager = new MockManager()
  private logger: jest.Mocked<Logger>
  private prismaService: jest.Mocked<PrismaService>
  private accountAccessService: jest.Mocked<AccountAccessService>

  protected getServiceClass() {
    return EntityService
  }

  protected getProviders(): Provider[] {
    return [
      { provide: PrismaService, useValue: mockPrismaService },
      { provide: Logger, useValue: mockLogger },
      { provide: AccountAccessService, useValue: mockAccountAccessService }
    ]
  }

  protected async customSetup(): Promise<void> {
    // Configure additional Prisma mocks with proper typing
    const prismaServiceAny = mockPrismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
    prismaServiceAny.organization = {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn()
    }
    prismaServiceAny.organizationAccountLink = {
      create: jest.fn()
    }
    prismaServiceAny.entity = {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      delete: jest.fn()
    }
    prismaServiceAny.userEntityLink = {
      createMany: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn()
    }
    prismaServiceAny.userAccountLink = {
      findMany: jest.fn()
    }
    prismaServiceAny.$transaction = jest.fn().mockImplementation(async (callback) => {
      if (typeof callback === 'function') {
        return await callback(prismaServiceAny)
      }
      return Promise.resolve(callback)
    })

    // Get service references
    this.logger = this.getService(Logger)
    this.prismaService = this.getService(PrismaService)
    this.accountAccessService = this.getService(AccountAccessService)
  }

  /**
   * Test createEntity functionality
   */
  testCreateEntity(): void {
    describe('createEntity', () => {
      const createEntityDto = {
        accountId: mockAccount.id,
        organizationId: mockOrganization.id
      }

      describe('when successful', () => {
        const successScenario = TestScenario.create('successful creation', async () => {
          this.accountAccessService.validateUserAccountAccess.mockResolvedValue(mockUserAccountLink)
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.organization.findUnique.mockResolvedValue(mockOrganization)
          prismaServiceAny.organization.update.mockResolvedValue(mockOrganization)
          prismaServiceAny.entity.create.mockResolvedValue(mockEntity)
        })

        it('should create an entity successfully', async () => {
          await successScenario.execute(async () => {
            // Act
            const result = await this.service.createEntity(mockUser.id, createEntityDto)

            // Assert — the entity's human identity is now resolved from its profile (D-ENT-6),
            // so name/description come from the attached organization, not the entity row.
            expect(result).toEqual(
              expect.objectContaining({
                id: mockEntity.id,
                name: mockOrganization.name,
                isActive: mockEntity.isActive,
                description: mockOrganization.description,
                organization: expect.objectContaining({
                  id: mockOrganization.id,
                  name: mockOrganization.name
                })
              })
            )

            // Verify
            expect(this.accountAccessService.validateUserAccountAccess).toHaveBeenCalledWith(mockUser.id, mockAccount.id, expect.any(String))
            const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
            expect(prismaServiceAny.organization.findUnique).toHaveBeenCalledWith({
              where: { id: mockOrganization.id }
            })
            // The entity row no longer carries name/description (D-ENT-6) — only functional keys.
            expect(prismaServiceAny.entity.create).toHaveBeenCalledWith({
              data: expect.objectContaining({
                accountId: createEntityDto.accountId
              })
            })
            // With the inverted 1:1, the existing organization is attached to the entity via its entityId FK.
            expect(prismaServiceAny.organization.update).toHaveBeenCalledWith({
              where: { id: mockOrganization.id },
              data: { entityId: mockEntity.id }
            })
          })
        })
      })

      describe('scoped authority (ENTITY_CREATION in the scope it acts on)', () => {
        it('checks a root entity in the scope of the target account', async () => {
          this.accountAccessService.validateUserAccountAccess.mockResolvedValue(mockUserAccountLink)
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.organization.findUnique.mockResolvedValue(mockOrganization)
          prismaServiceAny.organization.update.mockResolvedValue(mockOrganization)
          prismaServiceAny.entity.create.mockResolvedValue(mockEntity)

          await this.service.createEntity(mockUser.id, createEntityDto)

          expect(this.accountAccessService.assertPermissionInScope).toHaveBeenCalledWith(mockUser.id, 'ENTITY_CREATION', { kind: 'ACCOUNT', accountId: mockAccount.id }, expect.any(String))
        })

        it('answers 403 and writes nothing when ENTITY_CREATION is missing on the account', async () => {
          this.accountAccessService.validateUserAccountAccess.mockResolvedValue(mockUserAccountLink)
          this.accountAccessService.assertPermissionInScope.mockRejectedValueOnce(new ForbiddenException('denied'))
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any

          await TestAssertions.assertThrows(() => this.service.createEntity(mockUser.id, createEntityDto), ForbiddenException)

          expect(prismaServiceAny.entity.create).not.toHaveBeenCalled()
        })

        it('checks a nested entity in the scope of its parent entity', async () => {
          this.accountAccessService.validateUserEntityAccess.mockResolvedValue({ entity: { ...mockEntity, accountId: mockAccount.id }, userId: mockUser.id, via: 'entity-admin' } as never)
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.organization.findUnique.mockResolvedValue(mockOrganization)
          prismaServiceAny.organization.update.mockResolvedValue(mockOrganization)
          prismaServiceAny.entity.create.mockResolvedValue(mockEntity)

          await this.service.createEntity(mockUser.id, { ...createEntityDto, parentEntityId: 'parent-entity' })

          expect(this.accountAccessService.assertPermissionInScope).toHaveBeenCalledWith(mockUser.id, 'ENTITY_CREATION', { kind: 'ENTITY', entityId: 'parent-entity' }, expect.any(String))
        })

        it('answers 403 for a nested entity when ENTITY_CREATION is missing in the parent scope', async () => {
          this.accountAccessService.validateUserEntityAccess.mockResolvedValue({ entity: { ...mockEntity, accountId: mockAccount.id }, userId: mockUser.id, via: 'entity-admin' } as never)
          this.accountAccessService.assertPermissionInScope.mockRejectedValueOnce(new ForbiddenException('denied'))
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.organization.findUnique.mockResolvedValue(mockOrganization)

          await TestAssertions.assertThrows(() => this.service.createEntity(mockUser.id, { ...createEntityDto, parentEntityId: 'parent-entity' }), ForbiddenException)

          expect(prismaServiceAny.entity.create).not.toHaveBeenCalled()
        })
      })

      describe('when errors occur', () => {
        it('should throw NotFoundException if organization does not exist', async () => {
          // Arrange
          this.accountAccessService.validateUserAccountAccess.mockResolvedValue(mockUserAccountLink)
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.organization.findUnique.mockResolvedValue(null)

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.createEntity(mockUser.id, createEntityDto), NotFoundException)
        })

        it('should throw UnauthorizedException if user does not have access to account', async () => {
          // Arrange
          this.accountAccessService.validateUserAccountAccess.mockRejectedValue(new UnauthorizedException())
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.organization.findUnique.mockResolvedValue(mockOrganization)

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.createEntity(mockUser.id, createEntityDto), UnauthorizedException)
        })

        it('should handle database error gracefully', async () => {
          // Arrange
          this.accountAccessService.validateUserAccountAccess.mockResolvedValue(mockUserAccountLink)
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.organization.findUnique.mockResolvedValue(mockOrganization)
          prismaServiceAny.entity.create.mockRejectedValue(new Error('Database error'))

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.createEntity(mockUser.id, createEntityDto), BadRequestException)

          // Verify
          expect(this.logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to create entity'), 'createEntity')
        })
      })
    })
  }

  /**
   * Test createOwnEntity scoped authority (ENTITY_OWN_CREATE in the scope it acts on)
   */
  testCreateOwnEntity(): void {
    describe('createOwnEntity (scoped authority)', () => {
      const dto = { accountId: mockAccount.id, organizationId: mockOrganization.id }

      /* eslint-disable @typescript-eslint/no-explicit-any */
      const given = (options: { link?: boolean } = {}) => {
        const prisma = this.prismaService as any
        prisma.userEntityLink.findFirst = jest.fn().mockResolvedValue(options.link === false ? null : { userId: mockUser.id, entityId: 'linked-entity' })
        prisma.userEntityLink.create = jest.fn()
        prisma.role.findFirst.mockResolvedValue({ id: 3, name: 'entity-admin' })
        prisma.organization.findUnique.mockResolvedValue(mockOrganization)
        prisma.organization.update.mockResolvedValue(mockOrganization)
        prisma.entity.create.mockResolvedValue(mockEntity)
        this.accountAccessService.assertPermissionInScope.mockReset()
        this.accountAccessService.assertPermissionInScope.mockResolvedValue(undefined)
        this.accountAccessService.validateUserEntityAccess.mockResolvedValue({ entity: { ...mockEntity, accountId: mockAccount.id }, userId: mockUser.id, via: 'entity-admin' } as never)
        return prisma
      }
      /* eslint-enable @typescript-eslint/no-explicit-any */

      it('checks a root own entity with ENTITY_OWN_CREATE on the target account, entity assignments of the account included', async () => {
        given()

        await this.service.createOwnEntity(mockUser.id, dto)

        expect(this.accountAccessService.assertPermissionInScope).toHaveBeenCalledWith(
          mockUser.id,
          'ENTITY_OWN_CREATE',
          { kind: 'ACCOUNT', accountId: mockAccount.id, includeEntityAssignments: true },
          expect.any(String)
        )
      })

      it('answers 403 and creates nothing when the right is held elsewhere (a link only proves membership)', async () => {
        const prisma = given()
        this.accountAccessService.assertPermissionInScope.mockRejectedValueOnce(new ForbiddenException('denied'))

        await TestAssertions.assertThrows(() => this.service.createOwnEntity(mockUser.id, dto), ForbiddenException)

        expect(prisma.entity.create).not.toHaveBeenCalled()
      })

      it('keeps the 401 for a user with no entity link on the account, before any scoped check', async () => {
        given({ link: false })

        await TestAssertions.assertThrows(() => this.service.createOwnEntity(mockUser.id, dto), UnauthorizedException)

        expect(this.accountAccessService.assertPermissionInScope).not.toHaveBeenCalled()
      })

      it('checks a nested own entity with ENTITY_OWN_CREATE in the scope of its parent entity', async () => {
        given()

        await this.service.createOwnEntity(mockUser.id, { ...dto, parentEntityId: 'parent-entity' })

        expect(this.accountAccessService.assertPermissionInScope).toHaveBeenCalledWith(mockUser.id, 'ENTITY_OWN_CREATE', { kind: 'ENTITY', entityId: 'parent-entity' }, expect.any(String))
      })

      it('answers 403 and creates nothing for a nested own entity when the right is missing in the parent scope', async () => {
        const prisma = given()
        this.accountAccessService.assertPermissionInScope.mockRejectedValueOnce(new ForbiddenException('denied'))

        await TestAssertions.assertThrows(() => this.service.createOwnEntity(mockUser.id, { ...dto, parentEntityId: 'parent-entity' }), ForbiddenException)

        expect(prisma.entity.create).not.toHaveBeenCalled()
      })
    })
  }

  /**
   * Test updateEntityUsers functionality
   */
  testUpdateEntityUsers(): void {
    describe('updateEntityUsers', () => {
      const mockEntityWithUsers = {
        ...mockEntity,
        account: mockAccount,
        // The entity's name is resolved from its profile (D-ENT-6), so attach the organization.
        organization: mockOrganization,
        users: [
          {
            userId: '1',
            user: {
              id: '1',
              email: 'user1@test.com',
              isActive: true,
              people: {
                id: '1',
                firstname: 'John',
                lastname: 'Doe'
              }
            }
          }
        ]
      }

      describe('when successful', () => {
        const successScenario = TestScenario.create('successful update', async () => {
          // B3b — updateEntityUsers now authorizes via the entity-level helper (subtree authority).
          this.accountAccessService.validateUserEntityAccess.mockResolvedValue({
            entity: { id: mockEntity.id, accountId: mockAccount.id, parentEntityId: null, isActive: true },
            userId: mockUser.id,
            via: 'account-admin'
          })
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.entity.findUnique.mockResolvedValue(mockEntityWithUsers)
          prismaServiceAny.userEntityLink.deleteMany.mockResolvedValue({ count: 1 })
          prismaServiceAny.userEntityLink.createMany.mockResolvedValue({ count: 1 })
          prismaServiceAny.userEntityLink.findMany.mockResolvedValue([
            {
              user: {
                id: '2',
                email: 'user2@test.com',
                isActive: true,
                people: {
                  id: '2',
                  firstname: 'Jane',
                  lastname: 'Smith'
                }
              }
            }
          ])
          prismaServiceAny.userAccountLink.findMany.mockResolvedValue([
            {
              userId: '2',
              accountId: mockAccount.id
            }
          ])
        })

        it('should update entity users successfully', async () => {
          await successScenario.execute(async () => {
            // Act
            const result = await this.service.updateEntityUsers(mockUser.id, mockEntity.id, ['2'])

            // Assert
            expect(result).toEqual({
              id: mockEntity.id,
              name: mockOrganization.name,
              users: [
                expect.objectContaining({
                  id: '2',
                  email: 'user2@test.com',
                  firstname: 'Jane',
                  lastname: 'Smith',
                  isActive: true
                })
              ]
            })

            // Verify
            expect(this.accountAccessService.validateUserEntityAccess).toHaveBeenCalledWith(mockUser.id, mockEntity.id, expect.any(String))
            const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
            expect(prismaServiceAny.userEntityLink.deleteMany).toHaveBeenCalled()
            expect(prismaServiceAny.userEntityLink.createMany).toHaveBeenCalled()
          })
        })
      })

      describe('when errors occur', () => {
        it('should throw NotFoundException if entity does not exist', async () => {
          // Arrange
          this.accountAccessService.validateUserAccountAccess.mockResolvedValue(mockUserAccountLink)
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.entity.findUnique.mockResolvedValue(null)

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.updateEntityUsers(mockUser.id, 'non-existent-id', ['2']), NotFoundException)
        })

        it('should throw when the user has no authority over the entity (B3b)', async () => {
          // Arrange — the entity-level authority helper rejects (e.g. entity outside the caller's subtree).
          this.accountAccessService.validateUserEntityAccess.mockRejectedValue(new ForbiddenException())
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.entity.findUnique.mockResolvedValue(mockEntityWithUsers)

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.updateEntityUsers(mockUser.id, mockEntity.id, ['2']), ForbiddenException)
        })

        it('checks the added users against the account of the entity, and writes nothing when one is from outside it (#1657)', async () => {
          // Arrange
          this.accountAccessService.validateUserEntityAccess.mockResolvedValue({
            entity: { id: mockEntity.id, accountId: mockAccount.id, parentEntityId: null, isActive: true },
            userId: mockUser.id,
            via: 'entity-admin'
          })
          this.accountAccessService.assertCanLinkUsers.mockRejectedValueOnce(new BadRequestException('USERS_NOT_IN_ACCOUNT: refused'))
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.entity.findUnique.mockResolvedValue(mockEntityWithUsers)
          prismaServiceAny.$transaction.mockClear()

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.updateEntityUsers(mockUser.id, mockEntity.id, ['1', 'outsider']), BadRequestException, 'USERS_NOT_IN_ACCOUNT: refused')
          expect(this.accountAccessService.assertCanLinkUsers).toHaveBeenLastCalledWith(mockUser.id, mockEntityWithUsers.accountId, ['outsider'])
          expect(prismaServiceAny.$transaction).not.toHaveBeenCalled()
        })

        it('should throw BadRequestException if removing all users would leave account without active users', async () => {
          // Arrange
          this.accountAccessService.validateUserEntityAccess.mockResolvedValue({
            entity: { id: mockEntity.id, accountId: mockAccount.id, parentEntityId: null, isActive: true },
            userId: mockUser.id,
            via: 'account-admin'
          })
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.entity.findUnique.mockResolvedValue(mockEntityWithUsers)
          prismaServiceAny.userAccountLink.findMany.mockResolvedValue([])
          prismaServiceAny.userEntityLink.findMany.mockResolvedValue([])

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.updateEntityUsers(mockUser.id, mockEntity.id, []), BadRequestException)
        })

        it('should handle database error gracefully', async () => {
          // Arrange
          this.accountAccessService.validateUserEntityAccess.mockResolvedValue({
            entity: { id: mockEntity.id, accountId: mockAccount.id, parentEntityId: null, isActive: true },
            userId: mockUser.id,
            via: 'account-admin'
          })
          const prismaServiceAny = this.prismaService as any // eslint-disable-line @typescript-eslint/no-explicit-any
          prismaServiceAny.entity.findUnique.mockResolvedValue(mockEntityWithUsers)
          prismaServiceAny.userAccountLink.findMany.mockResolvedValue([{ userId: '3', accountId: mockAccount.id }])
          prismaServiceAny.userEntityLink.findMany.mockResolvedValue([{ userId: '3', entityId: 'other-entity' }])

          // Reset les mocks
          this.logger.error.mockClear()

          // Mock transaction to throw error
          prismaServiceAny.$transaction.mockImplementationOnce(() => {
            throw new Error('Database error')
          })

          // Act & Assert
          await TestAssertions.assertThrows(() => this.service.updateEntityUsers(mockUser.id, mockEntity.id, []), BadRequestException)

          // Verify
          expect(this.logger.error).toHaveBeenCalledWith(expect.stringContaining(`Failed to manage users for entity ${mockEntity.id}`), 'updateEntityUsers')
        })
      })
    })
  }
}

// Execute the tests
describe('EntityService (Refactored)', () => {
  const entityServiceTest = new EntityServiceTest()

  beforeEach(async () => {
    await entityServiceTest.setupTest()
  })

  afterEach(async () => {
    await entityServiceTest.cleanupTest()
  })

  // Run all test suites
  entityServiceTest.testCreateEntity()
  entityServiceTest.testCreateOwnEntity()
  entityServiceTest.testUpdateEntityUsers()
})
