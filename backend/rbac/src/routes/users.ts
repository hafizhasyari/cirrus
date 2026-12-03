import type { FastifyInstance } from 'fastify';
import { eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { cloudConnections, userCloudAccounts, users } from '../db/schema.js';
import { toUserDto } from '../lib/userDto.js';
import { writeAudit } from '../lib/audit.js';
import { sendInviteEmail } from '../lib/resendClient.js';

const inviteSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  role: z.enum(['admin', 'viewer']),
  accountConnectionIds: z.array(z.string().uuid()).optional(),
});

const updateSchema = z.object({
  name: z.string().min(1).optional(),
  email: z.string().email().optional(),
  role: z.enum(['admin', 'viewer']).optional(),
  accountConnectionIds: z.array(z.string().uuid()).optional(),
});

async function assignedConnectionsFor(userIds: string[]) {
  if (userIds.length === 0) return new Map<string, (typeof cloudConnections.$inferSelect)[]>();
  const rows = await db
    .select({ userId: userCloudAccounts.userId, conn: cloudConnections })
    .from(userCloudAccounts)
    .innerJoin(cloudConnections, eq(userCloudAccounts.connectionId, cloudConnections.id))
    .where(inArray(userCloudAccounts.userId, userIds));
  const map = new Map<string, (typeof cloudConnections.$inferSelect)[]>();
  for (const row of rows) {
    const list = map.get(row.userId) ?? [];
    list.push(row.conn);
    map.set(row.userId, list);
  }
  return map;
}

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

async function setAssignedConnections(exec: DbExecutor, userId: string, connectionIds: string[]) {
  await exec.delete(userCloudAccounts).where(eq(userCloudAccounts.userId, userId));
  if (connectionIds.length > 0) {
    await exec.insert(userCloudAccounts).values(connectionIds.map((connectionId) => ({ userId, connectionId })));
  }
}

async function countAdmins(): Promise<number> {
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin'));
  return rows.length;
}

export async function registerUserRoutes(app: FastifyInstance) {
  app.get('/users', async () => {
    const rows = await db.select().from(users);
    const assigned = await assignedConnectionsFor(rows.map((r) => r.id));
    return rows.map((row) => toUserDto(row, assigned.get(row.id) ?? []));
  });

  app.post('/users', async (req, reply) => {
    const body = inviteSchema.parse(req.body);
    const [existing] = await db.select().from(users).where(sql`lower(${users.email}) = lower(${body.email})`);
    if (existing) {
      reply.code(409);
      return { error: { code: 'CONFLICT', message: 'A user with this email already exists.' } };
    }

    // One transaction: an assignment to a connection deleted in the
    // meantime (FK violation -> 400) must not leave a half-created user
    // behind, which the Admin's retry would then hit as a 409 CONFLICT.
    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(users)
        .values({ name: body.name, email: body.email, role: body.role, status: 'pending' })
        .returning();
      if (!row) throw new Error('insert returned no row');
      if (body.accountConnectionIds?.length) {
        await setAssignedConnections(tx, row.id, body.accountConnectionIds);
      }
      return row;
    });

    const actorUserId = (req.headers['x-actor-user-id'] as string) ?? null;
    await writeAudit({ actorUserId, action: 'user_invite', targetType: 'user', targetId: created.id, metadata: { email: body.email, role: body.role } });

    try {
      await sendInviteEmail({ to: created.email, name: created.name, role: created.role });
    } catch (err) {
      req.log.warn({ err, userId: created.id, email: created.email }, 'failed to send invite email');
    }

    const assigned = await assignedConnectionsFor([created.id]);
    reply.code(201);
    return toUserDto(created, assigned.get(created.id) ?? []);
  });

  app.patch<{ Params: { id: string } }>('/users/:id', async (req, reply) => {
    const body = updateSchema.parse(req.body);
    const { name, email, role, accountConnectionIds } = body;

    if (role === 'viewer') {
      const [target] = await db.select().from(users).where(eq(users.id, req.params.id));
      if (target?.role === 'admin' && (await countAdmins()) <= 1) {
        reply.code(409);
        return { error: { code: 'LAST_ADMIN', message: 'Cannot demote the last remaining admin.' } };
      }
    }

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({
          ...(name !== undefined ? { name } : {}),
          ...(email !== undefined ? { email } : {}),
          ...(role !== undefined ? { role } : {}),
          updatedAt: new Date(),
        })
        .where(eq(users.id, req.params.id))
        .returning();
      if (row && accountConnectionIds !== undefined) {
        await setAssignedConnections(tx, row.id, accountConnectionIds);
      }
      return row;
    });

    if (!updated) {
      reply.code(404);
      return { error: { code: 'NOT_FOUND', message: 'User not found.' } };
    }

    const actorUserId = (req.headers['x-actor-user-id'] as string) ?? null;
    await writeAudit({ actorUserId, action: 'user_update', targetType: 'user', targetId: updated.id, metadata: body });

    const assigned = await assignedConnectionsFor([updated.id]);
    return toUserDto(updated, assigned.get(updated.id) ?? []);
  });

  app.delete<{ Params: { id: string } }>('/users/:id', async (req, reply) => {
    const actorUserId = (req.headers['x-actor-user-id'] as string) ?? null;
    if (actorUserId === req.params.id) {
      reply.code(400);
      return { error: { code: 'CANNOT_REMOVE_SELF', message: 'You cannot remove your own account.' } };
    }

    const [target] = await db.select().from(users).where(eq(users.id, req.params.id));
    if (!target) {
      reply.code(404);
      return { error: { code: 'NOT_FOUND', message: 'User not found.' } };
    }
    if (target.role === 'admin' && (await countAdmins()) <= 1) {
      reply.code(409);
      return { error: { code: 'LAST_ADMIN', message: 'Cannot remove the last remaining admin.' } };
    }

    const [deleted] = await db.delete(users).where(eq(users.id, req.params.id)).returning();
    if (!deleted) {
      reply.code(404);
      return { error: { code: 'NOT_FOUND', message: 'User not found.' } };
    }
    await writeAudit({ actorUserId, action: 'user_remove', targetType: 'user', targetId: deleted.id, metadata: { email: deleted.email } });
    reply.code(204);
  });
}
