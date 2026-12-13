import { IUserRoleRepository } from '../../domain/repositories/user-role-repository.interface.js';
import { UserRoleAssignment } from '../../domain/entities/user-role-assignment.entity.js';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';

export class PostgresUserRoleRepository implements IUserRoleRepository {
  async assignRole(assignment: UserRoleAssignment): Promise<UserRoleAssignment> {
    const tid = assignment.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `INSERT INTO rbac.user_roles (id, tenant_id, user_id, role_id, assigned_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, user_id, role_id) DO NOTHING`,
        [
          assignment.id,
          tid,
          assignment.userId,
          assignment.roleId,
          assignment.assignedBy,
          assignment.createdAt
        ]
      );
    });
    return assignment;
  }

  async revokeRole(tenantId: string, userId: string, roleId: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `DELETE FROM rbac.user_roles
         WHERE tenant_id = $1 AND user_id = $2 AND role_id = $3`,
        [tid, userId, roleId]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async getUserRoles(tenantId: string, userId: string): Promise<UserRoleAssignment[]> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT ur.id, ur.tenant_id, ur.user_id, ur.role_id, ur.assigned_by, ur.created_at, r.name as role_name
         FROM rbac.user_roles ur
         INNER JOIN rbac.roles r ON r.id = ur.role_id
         WHERE ur.tenant_id = $1 AND ur.user_id = $2
         ORDER BY ur.created_at DESC`,
        [tid, userId]
      );
      return res.rows.map(this.mapRowToEntity);
    }, { readOnly: true });
  }

  async getUsersByRole(tenantId: string, roleId: string): Promise<UserRoleAssignment[]> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT ur.id, ur.tenant_id, ur.user_id, ur.role_id, ur.assigned_by, ur.created_at, r.name as role_name
         FROM rbac.user_roles ur
         INNER JOIN rbac.roles r ON r.id = ur.role_id
         WHERE ur.tenant_id = $1 AND ur.role_id = $2
         ORDER BY ur.created_at DESC`,
        [tid, roleId]
      );
      return res.rows.map(this.mapRowToEntity);
    }, { readOnly: true });
  }

  async hasRole(tenantId: string, userId: string, roleIdOrName: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT 1
         FROM rbac.user_roles ur
         INNER JOIN rbac.roles r ON r.id = ur.role_id
         WHERE ur.tenant_id = $1
           AND ur.user_id = $2
           AND (ur.role_id = $3 OR UPPER(r.name) = UPPER($3))
         LIMIT 1`,
        [tid, userId, roleIdOrName]
      );
      return res.rows.length > 0;
    }, { readOnly: true });
  }

  async getUserPermissions(tenantId: string, userId: string): Promise<string[]> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT DISTINCT p.name
         FROM rbac.user_roles ur
         INNER JOIN rbac.role_permissions rp ON rp.role_id = ur.role_id
         INNER JOIN rbac.permissions p ON p.id = rp.permission_id
         WHERE ur.tenant_id = $1 AND ur.user_id = $2
         ORDER BY p.name ASC`,
        [tid, userId]
      );
      return res.rows.map(r => r.name);
    }, { readOnly: true });
  }

  async countAssignmentsByRoleId(tenantId: string, roleId: string): Promise<number> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT COUNT(*) as count
         FROM rbac.user_roles
         WHERE tenant_id = $1 AND role_id = $2`,
        [tid, roleId]
      );
      return parseInt(res.rows[0]?.count || '0', 10);
    }, { readOnly: true });
  }

  async assignmentExists(tenantId: string, userId: string, roleId: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT 1
         FROM rbac.user_roles
         WHERE tenant_id = $1 AND user_id = $2 AND role_id = $3
         LIMIT 1`,
        [tid, userId, roleId]
      );
      return res.rows.length > 0;
    }, { readOnly: true });
  }

  private mapRowToEntity(row: any): UserRoleAssignment {
    return new UserRoleAssignment({
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      roleId: row.role_id,
      roleName: row.role_name,
      assignedBy: row.assigned_by,
      createdAt: new Date(row.created_at)
    });
  }
}

