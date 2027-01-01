/**
 * Resources
 */
import { BadRequestException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { Locale, TokenType } from '@/generated/prisma/client'
import * as bcrypt from 'bcrypt'
import { Response } from 'express'
import ms from 'ms'

/**
 * Dependencies
 */
import { Logger } from '@common/services/logger/logger.service'
import { UserDefaults } from '@configs/db/user.config'
import { EnvConfig } from '@configs/env/services/env.service'
import { PrismaService } from '@configs/prisma/services/prisma.service'
import { EmailService } from '@modules/email/services/email.service'

/**
 * Type
 */
import type { User, UserToken } from '@/generated/prisma/client'

import type { RequestPasswordResetDto } from '@modules/auth/dto/requests/request-password-reset.dto'
import type { ResetPasswordDto } from '@modules/auth/dto/requests/reset-password.dto'
import type { SignInDto } from '@modules/auth/dto/requests/signin.dto'

import type { SignUpDto } from '@modules/auth/dto/requests/signup.dto'

import type { GuestResponseDto } from '@modules/auth/dto/responses/guest.response.dto'
import type { AccountDto, EntityDto, MeResponseDto } from '@modules/auth/dto/responses/me.response.dto'
import type { RequestPasswordResetResponseDto } from '@modules/auth/dto/responses/request-password-reset.response.dto'
import type { ResetPasswordResponseDto } from '@modules/auth/dto/responses/reset-password.response.dto'
import type { SignInResponseDto } from '@modules/auth/dto/responses/signin.response.dto'
import type { SignOutResponseDto } from '@modules/auth/dto/responses/signout.response.dto'
import type { SignUpResponseDto } from '@modules/auth/dto/responses/signup.response.dto'

export interface TokenPayload {
  email: string
  sub: string
}

export interface AuthTokens {
  accessToken: string
  refreshToken: string
}

/**
 * Declaration
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly logger: Logger,
    private readonly env: EnvConfig,
    private readonly emailService: EmailService
  ) {}

  /**
   * End points methods
   */
  public async signUp(signUpDto: SignUpDto): Promise<SignUpResponseDto> {
    const response: SignUpResponseDto = {
      message: 'If the email address is valid, you will receive a confirmation email shortly.'
    }
    const { email, password } = signUpDto
    // TODO mailer-service-active: const { locale } = signUpDto

    this.logger.debug(`Sign-up attempt for ${email}`, 'signUp')

    // Check if the user already exists
    const existingUser = await this.prisma.user.findUnique({ where: { email } })
    if (existingUser) {
      this.logger.warn(`Sign-up attempt with existing email: ${email}`, 'signUp')
      return response
    }

    // Hash the password
    const hashedPassword = await bcrypt.hash(password, 10)

    // Create the user (inactive by default)
    // Person will be created at first login when the account is activated
    const user = await this.prisma.user.create({
      data: {
        email,
        password: hashedPassword,
        isActive: false
      }
    })

    // Generate the confirmation token
    const confirmationToken = this.jwtService.sign(
      { email: user.email, sub: user.id },
      {
        secret: this.env.get('JWT_SECRET_CONFIRM_ACCOUNT'),
        expiresIn: this.env.get('JWT_CREATE_ACCOUNT_EXPIRES_IN')
      }
    )

    // Save the token in the database (will delete any existing token of same type)
    await this.createUniqueToken(user.id, confirmationToken, 'ACCOUNT_VALIDATION', this.env.get('JWT_CREATE_ACCOUNT_EXPIRES_IN'))

    // Log the token in development and test
    if (['development', 'test'].includes(this.env.get('NODE_ENV'))) {
      this.logger.debug(`User created successfully. \n\n------ Confirmation token for ${email} ------ \n${confirmationToken}\n`, 'signUp')
      response.confirmationToken = confirmationToken // Only displayed in development and test
    }

    // Send confirmation email
    if (this.env.get('NODE_ENV') !== 'test') {
      // TODO mailer-service-active: await this.emailService.sendAccountConfirmationEmail(email, confirmationToken, 'User', locale)
    }

    this.logger.debug(`Sign-up successful for ${email}`, 'signUp')
    return response
  }

  public async signIn(signInDto: SignInDto): Promise<SignInResponseDto & AuthTokens> {
    const { email, password, confirmAccountToken, firstname, lastname, locale, accountName } = signInDto

    this.logger.debug(`Sign-in attempt for ${email}`, 'signIn')

    // Validate user
    const user = await this.validateUser(email, password)

    // Check if account is active or if confirmation token is provided
    if (!user.isActive && !confirmAccountToken) {
      this.logger.warn(`Login attempt for inactive account: ${email}`, 'signIn')
      throw new UnauthorizedException('Invalid email or password')
    }

    // Activate user account if a token is provided
    if (confirmAccountToken) {
      // Check if firstname and lastname are provided - they are required for first login
      if (!firstname || !lastname) {
        this.logger.warn(`Missing required firstname or lastname for first login: ${email}`, 'signIn')
        throw new BadRequestException('First name and last name are required for account activation')
      }

      await this.validateTokenAndActivateUser(user.id, email, confirmAccountToken, firstname, lastname, locale || UserDefaults.preferences.locale, accountName)
    }

    // Generate tokens
    const { accessToken, refreshToken } = await this.generateTokens(user)

    // Update last login date
    await this.prisma.user.update({
      where: { email },
      data: { lastLoginAt: new Date() }
    })

    this.logger.debug(`Sign-in attempt successfully for ${email}`, 'signIn')
    return { accessToken, refreshToken, userId: user.id }
  }

  public async signOut(userId: string): Promise<SignOutResponseDto> {
    this.logger.debug(`Logging out user with ID: ${userId}`, 'signout')

    // Delete refresh tokens from the database
    await this.prisma.userToken.deleteMany({
      where: {
        userId,
        type: 'SESSION_REFRESH'
      }
    })

    this.logger.debug(`User ${userId} logged out successfully`, 'signOut')
    return { message: 'Logged out successfully' }
  }

  public async requestPasswordReset(requestPasswordResetDto: RequestPasswordResetDto): Promise<RequestPasswordResetResponseDto> {
    const response: RequestPasswordResetResponseDto = {
      message: 'If the email address is valid and has permission to reset password, you will receive reset instructions shortly.'
    }
    const { email } = requestPasswordResetDto

    this.logger.debug(`Password reset requested for ${email}`, 'requestPasswordReset')

    // Get user with roles and check access in one query
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: {
        people: true,
        roleAssignments: {
          include: {
            role: {
              include: {
                modulesLinked: {
                  where: {
                    module: {
                      name: 'USER_ACCOUNT_PASSWORD_RECOVERY'
                    }
                  }
                },
                permissionsLinked: {
                  where: {
                    permission: {
                      name: 'PASSWORD_RECOVERY_LINK_REQUEST_OWN'
                    }
                  }
                }
              }
            }
          }
        },
        preference: true
      }
    })

    // If the user does not exist or does not have the permissions, still return a success message
    if (!user || !user.roleAssignments.some((assignment) => assignment.role.modulesLinked.length > 0) || !user.roleAssignments.some((assignment) => assignment.role.permissionsLinked.length > 0)) {
      this.logger.warn(`Password reset requested for non-existent user or without permissions: ${email}`, 'requestPasswordReset')
      return response
    }

    // Generate reset token
    const resetToken = this.jwtService.sign(
      { email: user.email, sub: user.id },
      {
        secret: this.env.get('JWT_SECRET_RESET_PASSWORD'),
        expiresIn: this.env.get('JWT_RESET_PASSWORD_EXPIRES_IN')
      }
    )

    // Save token in database (will delete any existing token of same type)
    await this.createUniqueToken(user.id, resetToken, 'PASSWORD_RESET', this.env.get('JWT_RESET_PASSWORD_EXPIRES_IN'))

    // Return token in development and test
    if (['development', 'test'].includes(this.env.get('NODE_ENV'))) {
      response.resetToken = resetToken // Only in development and test
    }

    // Send reset password email
    if (this.env.get('NODE_ENV') !== 'test') {
      // TODO mailer-service-active: const firstName = user.people?.firstname || 'User'
      // TODO mailer-service-active: await this.emailService.sendPasswordResetEmail(email, resetToken, firstName, user.preference?.locale || UserDefaults.preferences.locale)
    }

    this.logger.debug(`Password reset link sent to ${email}`, 'requestPasswordReset')
    return response
  }

  public async resetPassword(resetPasswordDto: ResetPasswordDto): Promise<ResetPasswordResponseDto> {
    const { resetPasswordToken, password, confirmPassword } = resetPasswordDto

    this.logger.debug('Password reset attempt', 'resetPassword')

    if (password !== confirmPassword) {
      this.logger.warn('Passwords do not match', 'resetPassword')
      throw new BadRequestException('Passwords do not match')
    }

    const payload = await this.verifyToken(resetPasswordToken, this.env.get('JWT_SECRET_RESET_PASSWORD'))

    // Get token record and check access in one query
    const tokenRecord = await this.prisma.userToken.findFirst({
      where: {
        userId: payload.sub,
        token: resetPasswordToken,
        type: 'PASSWORD_RESET'
      },
      include: {
        user: {
          include: {
            roleAssignments: {
              include: {
                role: {
                  include: {
                    modulesLinked: {
                      where: {
                        module: {
                          name: 'USER_ACCOUNT_PASSWORD_RECOVERY'
                        }
                      }
                    },
                    permissionsLinked: {
                      where: {
                        permission: {
                          name: 'PASSWORD_RECOVERY_RESET_OWN'
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    })

    if (!tokenRecord) {
      this.logger.warn(`Invalid or expired reset password token for ${payload.email}`, 'resetPassword')
      throw new NotFoundException('Invalid or expired reset password token')
    }

    // Check if user has access to password reset
    const hasModuleAccess = tokenRecord.user.roleAssignments.some((assignment) => assignment.role.modulesLinked.length > 0)
    const hasPermission = tokenRecord.user.roleAssignments.some((assignment) => assignment.role.permissionsLinked.length > 0)

    if (!hasModuleAccess || !hasPermission) {
      this.logger.warn(`User ${payload.email} does not have access to password reset`, 'resetPassword')
      throw new UnauthorizedException('You do not have permission to reset passwords')
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(password, 10)

    // Update password
    await this.prisma.user.update({
      where: { id: payload.sub },
      data: { password: hashedPassword }
    })

    // Delete used token
    await this.prisma.userToken.delete({
      where: { id: tokenRecord.id }
    })

    this.logger.debug(`Password reset successfully for ${payload.email}`, 'resetPassword')
    return { message: 'Password has been reset successfully' }
  }

  public async getMe(userId: string): Promise<MeResponseDto> {
    this.logger.debug(`Getting user information for ${userId}`, 'getMe')

    try {
      // Get user with roles and modules
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        include: {
          people: true,
          preference: true,
          roleAssignments: {
            include: {
              role: {
                include: {
                  modulesLinked: {
                    include: {
                      module: true
                    }
                  },
                  subModulesLinked: {
                    include: {
                      subModule: true
                    }
                  },
                  permissionsLinked: {
                    include: {
                      permission: {
                        include: {
                          module: true,
                          subModule: true
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          accountsLinked: {
            include: {
              account: true
            }
          },
          entitiesLinked: {
            include: {
              entity: {
                include: {
                  organization: true,
                  account: true
                }
              }
            }
          }
        }
      })

      if (!user) {
        this.logger.warn(`User not found: ${userId}`, 'getMe')
        throw new NotFoundException('User not found')
      }

      // Per-assignment view (each assignment carries its scope target + the modules/permissions it grants).
      // Effective-set gating: a module/sub-module must be active; a permission is effective only if its
      // module is active AND (it carries no sub-module OR that sub-module is active). Deactivating a
      // sub-module thus hides the sub-module name and all its permissions, mirroring module deactivation.
      const roleAssignments = user.roleAssignments.map((assignment) => {
        const moduleNames = assignment.role.modulesLinked.filter((moduleLink) => moduleLink.module.isActive).map((moduleLink) => moduleLink.module.name)
        const subModuleNames = assignment.role.subModulesLinked.filter((subModuleLink) => subModuleLink.subModule.isActive).map((subModuleLink) => subModuleLink.subModule.name)
        const permissionNames = assignment.role.permissionsLinked
          .filter((permissionLink) => permissionLink.permission.module?.isActive && (!permissionLink.permission.subModuleId || permissionLink.permission.subModule?.isActive))
          .map((permissionLink) => permissionLink.permission.name)
        return {
          id: assignment.id,
          roleId: assignment.role.id,
          roleName: assignment.role.name,
          scope: assignment.role.scope as 'PLATFORM' | 'ACCOUNT' | 'ENTITY',
          accountId: assignment.accountId,
          entityId: assignment.entityId,
          modules: [...new Set(moduleNames)],
          subModules: [...new Set(subModuleNames)],
          permissions: [...new Set(permissionNames)]
        }
      })

      // Server-elected default scope: prefer PLATFORM > ACCOUNT > ENTITY > (fallback) PLATFORM with null id.
      // The frontend can switch locally via the scope selector.
      const platformAssignment = roleAssignments.find((a) => a.scope === 'PLATFORM')
      const accountAssignment = roleAssignments.find((a) => a.scope === 'ACCOUNT')
      const entityAssignment = roleAssignments.find((a) => a.scope === 'ENTITY')
      const currentScope = platformAssignment
        ? { kind: 'PLATFORM' as const, id: null }
        : accountAssignment
          ? { kind: 'ACCOUNT' as const, id: accountAssignment.accountId }
          : entityAssignment
            ? { kind: 'ENTITY' as const, id: entityAssignment.entityId }
            : { kind: 'PLATFORM' as const, id: null }

      // Legacy flat unions (kept while UI transitions; deprecated path).
      const roles = [...new Set(roleAssignments.map((a) => a.roleName))]
      const modules = [...new Set(roleAssignments.flatMap((a) => a.modules))]
      const subModules = [...new Set(roleAssignments.flatMap((a) => a.subModules))]
      const permissions = [...new Set(roleAssignments.flatMap((a) => a.permissions))]

      // Transform user.accountsLinked into AccountDto objects
      const accounts: AccountDto[] = user.accountsLinked.map((link) => ({
        id: link.account.id,
        name: link.account.name,
        description: link.account.description,
        isActive: link.account.isActive,
        deactivatedByScope: link.account.deactivatedByScope as 'PLATFORM' | 'ACCOUNT_OWNER' | null
      }))

      // Extract user.entitiesLinked into EntityDto objects
      const entities = user.entitiesLinked.map((link) => {
        const entityData: EntityDto = {
          id: link.entity.id,
          name: link.entity.organization?.name ?? '',
          isActive: link.entity.isActive,
          accountId: link.entity.accountId,
          organization: null,
          account: {
            id: link.entity.account.id,
            name: link.entity.account.name,
            isActive: link.entity.account.isActive
          }
        }

        // Only set organization if it exists
        if (link.entity.organization) {
          entityData.organization = {
            id: link.entity.organization.id,
            name: link.entity.organization.name
          }
        }

        return entityData
      })

      return {
        userId: user.id,
        email: user.email,
        people: {
          firstname: user.people?.firstname || null,
          lastname: user.people?.lastname || null
        },
        roleAssignments,
        currentScope,
        roles,
        modules,
        subModules,
        permissions,
        accounts,
        entities,
        preferences: {
          locale: user.preference?.locale ?? UserDefaults.preferences.locale,
          avatarUrl: user.preference?.avatarUrl ?? null
        },
        createdAt: user.createdAt
      }
    } catch (error) {
      this.logger.error(`Failed to get user information for ${userId}: ${error.message}`, 'getMe')
      if (error instanceof NotFoundException) {
        throw error
      }
      if (error instanceof BadRequestException) {
        throw error
      }
      throw new BadRequestException('Failed to get user information')
    }
  }

  public async getGuest(): Promise<GuestResponseDto> {
    this.logger.debug('Getting guest user information', 'getGuest')

    // Bootstrap signal for the front: true while no platform-admin exists, so the
    // first-login UI can adapt (skip the account-name field, label the flow as setup).
    // The actual role promotion stays server-side (see createAndActivateUserProfile).
    const existingPlatformAdmins = await this.prisma.userRoleAssignment.count({
      where: { role: { name: UserDefaults.roles.platformAdmin } }
    })
    const awaitsPlatformAdmin = existingPlatformAdmins === 0

    // Get guest role with modules and permissions
    const guestRole = await this.prisma.role.findFirst({
      where: { name: 'guest', isActive: true },
      include: {
        modulesLinked: {
          where: {
            module: {
              isActive: true
            }
          },
          include: {
            module: true
          }
        },
        permissionsLinked: {
          include: {
            permission: {
              include: {
                module: true,
                subModule: true
              }
            }
          }
        }
      }
    })

    // If no guest role found, return empty arrays
    if (!guestRole) {
      this.logger.warn('Guest role not found, returning empty arrays', 'getGuest')
      return {
        roles: ['guest'],
        modules: [],
        permissions: [],
        awaitsPlatformAdmin
      }
    }

    // Extract modules from active roles (modules attached and active)
    const modules = guestRole.modulesLinked.filter((moduleLink) => moduleLink.module.isActive).map((moduleLink) => moduleLink.module.name)

    // Extract permissions from active roles (permission's module active AND its sub-module — if any — active)
    const permissions = guestRole.permissionsLinked
      .filter((permissionLink) => permissionLink.permission.module?.isActive && (!permissionLink.permission.subModuleId || permissionLink.permission.subModule?.isActive))
      .map((permissionLink) => permissionLink.permission.name)

    return {
      roles: ['guest'],
      modules,
      permissions,
      awaitsPlatformAdmin
    }
  }

  /**
   * Privates methods
   */
  private async validateUser(email: string, password: string): Promise<User> {
    const user = await this.prisma.user.findUnique({ where: { email } })
    if (!user) {
      this.logger.warn(`User not found: ${email}`, 'validateUser')
      throw new UnauthorizedException('Invalid email or password')
    }

    const isPasswordValid = await bcrypt.compare(password, user.password)
    if (!isPasswordValid) {
      this.logger.warn(`Invalid password for user: ${email}`, 'validateUser')
      throw new UnauthorizedException('Invalid email or password')
    }

    this.logger.debug(`User ${email} validated successfully`, 'validateUser')
    return user
  }

  private async validateTokenAndActivateUser(userId: string, email: string, confirmAccountToken: string, firstname: string, lastname: string, locale?: Locale, accountName?: string): Promise<User> {
    await this.verifyToken(confirmAccountToken, this.env.get('JWT_SECRET_CONFIRM_ACCOUNT'))

    // Find the token record
    const tokenRecord = await this.prisma.userToken.findFirst({
      where: {
        userId,
        token: confirmAccountToken,
        type: 'ACCOUNT_VALIDATION'
      }
    })

    if (!tokenRecord) {
      this.logger.warn(`Invalid confirmation token for ${email}`, 'validateTokenAndActivateUser')
      throw new NotFoundException('Invalid confirmation token')
    }

    // Activate the user profile (carries the user-supplied accountName through to the
    // default-account creation, so the new account gets a meaningful searchable name).
    const updatedUser = await this.createAndActivateUserProfile(userId, email, firstname, lastname, {
      locale,
      createDefaultAccount: true,
      accountName
    })

    // Delete the token after activation
    await this.prisma.userToken.delete({
      where: { id: tokenRecord.id }
    })

    this.logger.debug(`Sign-up process completed for ${email}`, 'validateTokenAndActivateUser')
    return updatedUser
  }

  /**
   * Shared methods
   */
  public async createUniqueToken(userId: string, token: string, type: TokenType, expiresIn: ms.StringValue): Promise<UserToken> {
    // Delete any existing token of the same type for this user
    await this.prisma.userToken.deleteMany({
      where: {
        userId,
        type
      }
    })

    // Create new token
    return this.prisma.userToken.create({
      data: {
        userId,
        token,
        type,
        expiresAt: new Date(Date.now() + ms(expiresIn))
      }
    })
  }

  public async verifyToken(token: string, secret: string): Promise<TokenPayload> {
    try {
      const decoded = this.jwtService.verify(token, { secret }) as TokenPayload
      return decoded
    } catch (error) {
      // Only the error name: the token is a credential, and a parsing error quotes part of it in its message
      this.logger.warn(`Invalid token: ${error instanceof Error ? error.name : 'Unknown error'}`, 'verifyToken')
      throw new UnauthorizedException('Invalid token')
    }
  }

  public async generateTokens(user: { email: string; id: string }, existingTokenRecord?: UserToken): Promise<AuthTokens> {
    const payload: TokenPayload = { email: user.email, sub: user.id }

    // Default secret and expiresIn for access token (from auth.module.ts)
    const accessToken = this.jwtService.sign(payload)

    // Check if the refresh token exists and is still valid
    if (existingTokenRecord?.expiresAt) {
      const remainingTime = existingTokenRecord.expiresAt.getTime() - Date.now()
      const oneDay = 24 * 60 * 60 * 1000 // 24 hours in milliseconds

      if (remainingTime > oneDay) {
        return { accessToken, refreshToken: existingTokenRecord.token }
      }
    }

    // Generate new refresh token if needed
    const refreshToken = this.jwtService.sign(payload, {
      secret: this.env.get('JWT_SECRET_REFRESH'),
      expiresIn: this.env.get('JWT_REFRESH_EXPIRES_IN')
    })

    // Store the new refresh token in the UserTokens table (will delete any existing token of same type)
    await this.createUniqueToken(user.id, refreshToken, 'SESSION_REFRESH', this.env.get('JWT_REFRESH_EXPIRES_IN'))

    this.logger.debug(`Tokens generated successfully for ${user.email}`, 'generateTokens')
    return { accessToken, refreshToken }
  }

  public async refreshTokens(refreshToken: string): Promise<AuthTokens> {
    try {
      const payload = await this.verifyToken(refreshToken, this.env.get('JWT_SECRET_REFRESH'))

      const tokenRecord = await this.prisma.userToken.findFirst({
        where: {
          userId: payload.sub,
          token: refreshToken,
          type: 'SESSION_REFRESH'
        },
        include: { user: { select: { isActive: true } } }
      })

      if (!tokenRecord) {
        // Never the token: it passed the signature check, so it is a credential
        this.logger.warn(`Refresh refused for user ${payload.sub}: no matching session`, 'refreshTokens')
        throw new UnauthorizedException('Invalid refresh token')
      }

      // A deactivated user's session must not rotate: deactivation deletes its refresh tokens, and this
      // check refuses any that would still exist (a token issued in a race, or a flag set by hand).
      if (!tokenRecord.user.isActive) {
        this.logger.warn(`Refresh refused for inactive user: ${payload.sub}`, 'refreshTokens')
        throw new UnauthorizedException('User is inactive')
      }

      return this.generateTokens({ id: payload.sub, email: payload.email }, tokenRecord)
    } catch (error) {
      this.logger.error(`Error refreshing token: ${error instanceof Error ? error.message : 'Unknown error'}`, 'refreshTokens')
      throw error
    }
  }

  public setAuthCookies(response: Response, accessToken: string, refreshToken: string): void {
    this.logger.debug('Setting auth cookies for user', 'setAuthCookies')
    const secure = this.useSecureCookies()
    response.cookie('access_token', accessToken, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/'
    })
    response.cookie('refresh_token', refreshToken, {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/'
    })
  }

  public clearAuthCookies(response: Response): void {
    this.logger.debug('Clearing auth cookies for user', 'clearAuthCookies')
    const secure = this.useSecureCookies()
    response.clearCookie('access_token', {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/'
    })
    response.clearCookie('refresh_token', {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/'
    })
  }

  private useSecureCookies(): boolean {
    const lifecycleHttp =
      this.env.get('SF_LIFECYCLE_ALLOW_INSECURE_HTTP') === 'true' && this.env.get('SF_LIFECYCLE_MAILBOX_URL') !== undefined && this.env.get('SF_LIFECYCLE_MAILBOX_CAPABILITY') !== undefined
    return !['development', 'test'].includes(this.env.get('NODE_ENV')) && !lifecycleHttp
  }

  public decodeToken(token: string): TokenPayload | null {
    try {
      return this.jwtService.decode(token) as TokenPayload
    } catch {
      this.logger.warn('Failed to decode token', 'decodeToken')
      return null
    }
  }

  public async createAndActivateUserProfile(
    userId: string,
    email: string,
    firstname: string,
    lastname: string,
    options: {
      accountIds?: string[]
      entityIds?: string[]
      roleIds?: number[]
      locale?: Locale
      createDefaultAccount?: boolean
      /** Override the default account name when `createDefaultAccount=true`. */
      accountName?: string
    } = {}
  ): Promise<User> {
    const { accountIds = [], entityIds = [], roleIds = [], locale, createDefaultAccount = false, accountName } = options

    try {
      this.logger.debug(`Creating profile for user ${email}`, 'createAndActivateUserProfile')

      // Use a single transaction to ensure consistency for all operations
      return await this.prisma.$transaction(async (tx) => {
        // Bootstrap rule: if no platform-admin exists yet, this user becomes platform-admin.
        // Idempotent — runs only once on a fresh deployment.
        const existingPlatformAdmins = await tx.userRoleAssignment.count({
          where: { role: { name: UserDefaults.roles.platformAdmin } }
        })
        const awaitsPlatformAdmin = existingPlatformAdmins === 0

        // Create People record
        const person = await tx.people.create({
          data: {
            firstname,
            lastname,
            email
          }
        })

        // Create a default Account if needed and none specified
        let defaultAccountId: string | undefined = undefined
        if (!awaitsPlatformAdmin && createDefaultAccount && accountIds.length === 0 && entityIds.length === 0) {
          const defaultAccount = await tx.account.create({
            data: { name: accountName?.trim() || UserDefaults.accountName[locale || UserDefaults.preferences.locale] }
          })
          defaultAccountId = defaultAccount.id
        }

        // Update user with isActive status and link to person
        const updatedUser = await tx.user.update({
          where: { id: userId },
          data: {
            isActive: true,
            peopleId: person.id,
            preference: {
              create: {
                locale: locale || UserDefaults.preferences.locale
              }
            }
          }
        })

        // Add the specified accounts or the default account
        if (accountIds.length > 0 || defaultAccountId) {
          await tx.userAccountLink.createMany({
            data: [
              ...accountIds.map((accountId) => ({
                userId,
                accountId
              })),
              ...(defaultAccountId ? [{ userId, accountId: defaultAccountId }] : [])
            ]
          })
        }

        // Add the specified entities
        if (entityIds.length > 0) {
          await tx.userEntityLink.createMany({
            data: entityIds.map((entityId) => ({
              userId,
              entityId
            }))
          })
        }

        // Resolve the role(s) to assign and write scoped UserRoleAssignment rows.
        // Each assignment must satisfy the DB scope-check trigger:
        //   PLATFORM ⇒ no accountId, no entityId
        //   ACCOUNT  ⇒ accountId set, entityId NULL
        //   ENTITY   ⇒ entityId set, accountId NULL
        const rolesToAssign = await this.resolveRolesToAssign(tx, {
          awaitsPlatformAdmin,
          providedRoleIds: roleIds,
          hasDefaultAccount: Boolean(defaultAccountId)
        })

        const assignmentRows = this.buildAssignmentRows(userId, rolesToAssign, {
          accountIds,
          entityIds,
          defaultAccountId
        })

        if (assignmentRows.length === 0) {
          throw new BadRequestException('No valid role assignment could be derived from the provided scope context')
        }

        await tx.userRoleAssignment.createMany({ data: assignmentRows })

        return updatedUser
      })
    } catch (error) {
      this.logger.error(`Failed to create profile for ${email}: ${error.message}`, 'createAndActivateUserProfile')
      throw new BadRequestException(`Failed to create user profile: ${error.message}`)
    }
  }

  /**
   * Resolve the roles that should be assigned to a freshly activated user.
   *
   * - On platform bootstrap (no platform-admin yet), force the platform-admin role.
   * - Otherwise, honor the explicit roleIds if any.
   * - Otherwise, fall back to admin (when a default account is provisioned) or the default user role.
   */
  private async resolveRolesToAssign(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    ctx: { awaitsPlatformAdmin: boolean; providedRoleIds: number[]; hasDefaultAccount: boolean }
  ): Promise<{ id: number; scope: 'PLATFORM' | 'ACCOUNT' | 'ENTITY' }[]> {
    if (ctx.awaitsPlatformAdmin) {
      const platformAdmin = await tx.role.findFirst({
        where: { name: UserDefaults.roles.platformAdmin, isSystem: true, accountId: null }
      })
      if (!platformAdmin) throw new BadRequestException(`Platform bootstrap role '${UserDefaults.roles.platformAdmin}' not found`)
      return [{ id: platformAdmin.id, scope: platformAdmin.scope as 'PLATFORM' | 'ACCOUNT' | 'ENTITY' }]
    }

    if (ctx.providedRoleIds.length > 0) {
      const roles = await tx.role.findMany({ where: { id: { in: ctx.providedRoleIds } } })
      if (roles.length !== ctx.providedRoleIds.length) {
        throw new BadRequestException('One or more provided role ids could not be resolved')
      }
      return roles.map((r) => ({ id: r.id, scope: r.scope as 'PLATFORM' | 'ACCOUNT' | 'ENTITY' }))
    }

    const fallbackName = ctx.hasDefaultAccount ? UserDefaults.roles.admin : UserDefaults.roles.default
    const role = await tx.role.findFirst({
      where: { name: fallbackName, isSystem: true, accountId: null }
    })
    if (!role) throw new BadRequestException(`Default role '${fallbackName}' not found`)
    return [{ id: role.id, scope: role.scope as 'PLATFORM' | 'ACCOUNT' | 'ENTITY' }]
  }

  /**
   * Build the raw UserRoleAssignment rows from a list of resolved roles and the available scope targets.
   * The DB trigger validates scope coherence on insert; this builder keeps the call-site logic readable.
   */
  private buildAssignmentRows(
    userId: string,
    roles: { id: number; scope: 'PLATFORM' | 'ACCOUNT' | 'ENTITY' }[],
    targets: { accountIds: string[]; entityIds: string[]; defaultAccountId?: string }
  ): { userId: string; roleId: number; accountId?: string; entityId?: string }[] {
    const rows: { userId: string; roleId: number; accountId?: string; entityId?: string }[] = []
    const accountTargets = targets.accountIds.length > 0 ? targets.accountIds : targets.defaultAccountId ? [targets.defaultAccountId] : []

    for (const role of roles) {
      if (role.scope === 'PLATFORM') {
        rows.push({ userId, roleId: role.id })
        continue
      }
      if (role.scope === 'ACCOUNT') {
        for (const accountId of accountTargets) rows.push({ userId, roleId: role.id, accountId })
        continue
      }
      if (role.scope === 'ENTITY') {
        for (const entityId of targets.entityIds) rows.push({ userId, roleId: role.id, entityId })
      }
    }
    return rows
  }
}
