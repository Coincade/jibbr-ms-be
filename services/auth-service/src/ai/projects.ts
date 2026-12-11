import prisma from '../config/database.js';

export const MAX_AI_PROJECTS = 20;
const PROJECT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_NAME = 80;

export interface StoredAiProject {
  id: string;
  name: string;
  updatedAt: number;
}

export type SanitizeProjectResult =
  | { ok: true; project: StoredAiProject }
  | { ok: false; message: string };

export function sanitizeAiProject(id: string, body: unknown): SanitizeProjectResult {
  if (!PROJECT_ID.test(id)) return { ok: false, message: 'That project id is not valid.' };
  if (!body || typeof body !== 'object') return { ok: false, message: 'The project could not be read.' };
  const row = body as Record<string, unknown>;
  const name = typeof row.name === 'string' ? row.name.trim().replace(/\s+/g, ' ').slice(0, MAX_NAME) : '';
  if (!name) return { ok: false, message: 'A project needs a name.' };
  const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) && row.updatedAt > 0
    ? Math.floor(row.updatedAt)
    : Date.now();
  return { ok: true, project: { id, name, updatedAt } };
}

export const aiProjects = {
  async list(userId: string): Promise<StoredAiProject[]> {
    const rows = await prisma.aiProject.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: MAX_AI_PROJECTS,
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      updatedAt: row.updatedAt.getTime(),
    }));
  },

  /** `null` when another account owns the id. `full` when this user already has 20 projects. */
  async save(userId: string, project: StoredAiProject): Promise<StoredAiProject | null | 'full'> {
    const existing = await prisma.aiProject.findUnique({
      where: { id: project.id },
      select: { userId: true },
    });
    if (existing && existing.userId !== userId) return null;
    if (!existing) {
      const count = await prisma.aiProject.count({ where: { userId } });
      if (count >= MAX_AI_PROJECTS) return 'full';
    }
    const data = { name: project.name, updatedAt: new Date(project.updatedAt) };
    const saved = existing
      ? await prisma.aiProject.update({ where: { id: project.id }, data })
      : await prisma.aiProject.create({ data: { id: project.id, userId, ...data } });
    return { id: saved.id, name: saved.name, updatedAt: saved.updatedAt.getTime() };
  },

  async remove(userId: string, id: string): Promise<void> {
    await prisma.aiProject.deleteMany({ where: { id, userId } });
  },
};
