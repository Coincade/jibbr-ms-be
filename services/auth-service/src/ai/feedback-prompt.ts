import prisma from '../config/database.js';

export interface FeedbackPromptState {
  answered: number;
  next: number;
  due: boolean;
}

/** A whole number from 50 to 60. */
export function nextFeedbackThreshold(random: () => number = Math.random): number {
  const roll = random();
  const unit = Number.isFinite(roll) ? Math.min(Math.max(roll, 0), 0.999999) : 0;
  return 50 + Math.floor(unit * 11);
}

export function promptDue(answered: number, next: number): boolean {
  return next >= 50 && next <= 60 && answered >= next;
}

function stateOf(answered: number, next: number): FeedbackPromptState {
  return { answered, next, due: promptDue(answered, next) };
}

export const aiFeedbackPrompt = {
  async read(userId: string): Promise<FeedbackPromptState> {
    const row = await prisma.user.findUnique({
      where: { id: userId },
      select: { aiFeedbackAnswered: true, aiFeedbackNext: true },
    });
    return stateOf(row?.aiFeedbackAnswered ?? 0, row?.aiFeedbackNext ?? 0);
  },

  /** Count one finished answer. The first count picks the threshold. */
  async count(userId: string, random: () => number = Math.random): Promise<FeedbackPromptState> {
    const chosen = nextFeedbackThreshold(random);
    const rows = await prisma.$queryRaw<Array<{ aiFeedbackAnswered: number; aiFeedbackNext: number }>>`
      UPDATE "User"
      SET
        "aiFeedbackAnswered" = "aiFeedbackAnswered" + 1,
        "aiFeedbackNext" = CASE
          WHEN "aiFeedbackNext" BETWEEN 50 AND 60 THEN "aiFeedbackNext"
          ELSE ${chosen}
        END
      WHERE "id" = ${userId}
      RETURNING "aiFeedbackAnswered", "aiFeedbackNext"
    `;
    const row = rows[0];
    return stateOf(row?.aiFeedbackAnswered ?? 0, row?.aiFeedbackNext ?? 0);
  },

  /** The prompt was answered or dismissed. Start the next 50 to 60. */
  async finish(userId: string, random: () => number = Math.random): Promise<FeedbackPromptState> {
    const chosen = nextFeedbackThreshold(random);
    const rows = await prisma.$queryRaw<Array<{ aiFeedbackAnswered: number; aiFeedbackNext: number }>>`
      UPDATE "User"
      SET "aiFeedbackAnswered" = 0, "aiFeedbackNext" = ${chosen}
      WHERE "id" = ${userId}
      RETURNING "aiFeedbackAnswered", "aiFeedbackNext"
    `;
    const row = rows[0];
    return stateOf(row?.aiFeedbackAnswered ?? 0, row?.aiFeedbackNext ?? chosen);
  },
};
