import prisma from '../config/database.js';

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
