import prisma from '../config/database.js';
import type { ErpLinkRecord, ErpRepository } from './erp.js';

function toRecord(row: {
  userId: string;
  accessToken: string | null;
  refreshToken: string | null;
  accessExpiresAt: Date | null;
  employeeExternalId: string | null;
  employeeName: string | null;
  roleId: string | null;
  roleName: string | null;
  oauthState: string | null;
  oauthStateExpiresAt: Date | null;
}): ErpLinkRecord {
  return {
    userId: row.userId,
    accessToken: row.accessToken,
    refreshToken: row.refreshToken,
    accessExpiresAt: row.accessExpiresAt,
    employeeExternalId: row.employeeExternalId,
    employeeName: row.employeeName,
    roleId: row.roleId,
    roleName: row.roleName,
    oauthState: row.oauthState,
    oauthStateExpiresAt: row.oauthStateExpiresAt,
  };
}

export const erpRepository: ErpRepository = {
  async findByUser(userId) {
    const row = await prisma.erpLink.findUnique({ where: { userId } });
    return row ? toRecord(row) : null;
  },
  async findByState(state) {
    const row = await prisma.erpLink.findUnique({ where: { oauthState: state } });
    return row ? toRecord(row) : null;
  },
  async upsertPending(userId, state, expiresAt) {
    await prisma.erpLink.upsert({
      where: { userId },
      create: { userId, oauthState: state, oauthStateExpiresAt: expiresAt },
      update: { oauthState: state, oauthStateExpiresAt: expiresAt },
    });
  },
  async saveConnection(userId, connection) {
    await prisma.erpLink.update({
      where: { userId },
      data: {
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        accessExpiresAt: connection.accessExpiresAt,
        employeeExternalId: connection.employeeExternalId || null,
        employeeName: connection.employeeName || null,
        roleId: connection.roleId || null,
        roleName: connection.roleName || null,
        connectedAt: connection.connectedAt,
        oauthState: null,
        oauthStateExpiresAt: null,
      },
    });
  },
  async clearState(userId) {
    await prisma.erpLink.update({
      where: { userId },
      data: { oauthState: null, oauthStateExpiresAt: null },
    });
  },
  async deleteByUser(userId) {
    await prisma.erpLink.deleteMany({ where: { userId } });
  },
  async updateTokens(userId, tokens) {
    await prisma.erpLink.update({
      where: { userId },
      data: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresAt: tokens.accessExpiresAt,
      },
    });
  },
};

export const aiUsage = {
  async read(userId: string): Promise<number> {
    const row = await prisma.user.findUnique({
      where: { id: userId },
      select: { aiTokensUsed: true },
    });
    return row?.aiTokensUsed ?? 0;
  },
  /** Add billed tokens to the running total. A zero bill only reads. Nothing is refused. */
  async record(userId: string, billed: number): Promise<number> {
    const amount = Number.isFinite(billed) && billed > 0 ? Math.floor(billed) : 0;
    if (amount === 0) return this.read(userId);
    const rows = await prisma.$queryRaw<Array<{ aiTokensUsed: number }>>`
      UPDATE "User"
      SET "aiTokensUsed" = "aiTokensUsed" + ${amount}
      WHERE "id" = ${userId}
      RETURNING "aiTokensUsed"
    `;
    return rows[0]?.aiTokensUsed ?? 0;
  },
};
