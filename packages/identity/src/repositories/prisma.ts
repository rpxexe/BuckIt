import { Prisma, type BuckItPrismaClient } from "@buckit/db";

export type DbClient = BuckItPrismaClient | Prisma.TransactionClient;

export async function runInTransaction<T>(
  prisma: BuckItPrismaClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction((tx) => fn(tx));
}

export function isPrismaUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export function isPrismaRecordNotFound(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025";
}
