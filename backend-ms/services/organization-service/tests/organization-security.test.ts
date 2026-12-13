import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import { Organization } from '../src/domain/entities/organization.entity.js';
import { OrganizationMember } from '../src/domain/entities/organization-member.entity.js';
import {
  FindOrganizationsFilter,
  IOrganizationRepository
} from '../src/domain/repositories/organization-repository.interface.js';
import {
  FindMembersFilter,
  IOrganizationMemberRepository
} from '../src/domain/repositories/organization-member-repository.interface.js';
import { createApp } from '../src/app.js';

class MockOrganizationRepository implements IOrganizationRepository {
  public organizations = new Map<string, Organization>();

  async save(org: Organization): Promise<void> {
    this.organizations.set(org.id, org);
  }

  async findById(id: string): Promise<Organization | null> {
    return this.organizations.get(id) || null;
  }

  async findBySlug(slug: string): Promise<Organization | null> {
    const sanitized = Organization.sanitizeSlug(slug);
    for (const org of this.organizations.values()) {
      if (org.slug === sanitized) return org;
    }
    return null;
  }

  async findAll(filter: FindOrganizationsFilter): Promise<{ items: Organization[]; total: number }> {
    return { items: Array.from(this.organizations.values()), total: this.organizations.size };
  }

  async delete(id: string): Promise<boolean> {
    return this.organizations.delete(id);
  }

  async exists(id: string): Promise<boolean> {
    return this.organizations.has(id);
  }

  async existsBySlug(slug: string, excludeId?: string): Promise<boolean> {
    const sanitized = Organization.sanitizeSlug(slug);
    for (const org of this.organizations.values()) {
      if (org.slug === sanitized && org.id !== excludeId) return true;
    }
    return false;
  }
}

class MockOrganizationMemberRepository implements IOrganizationMemberRepository {
  public members = new Map<string, OrganizationMember>();

  async save(member: OrganizationMember): Promise<void> {
    this.members.set(member.id, member);
  }

  async saveMember(member: OrganizationMember): Promise<void> {
    await this.save(member);
  }

  async findById(id: string): Promise<OrganizationMember | null> {
    return this.members.get(id) || null;
  }

  async findByOrgAndUser(organizationId: string, userId: string): Promise<OrganizationMember | null> {
    for (const member of this.members.values()) {
      if (member.organizationId === organizationId && member.userId === userId) {
        return member;
      }
    }
    return null;
  }

  async findAllByOrg(
    organizationId: string,
    filter: FindMembersFilter
  ): Promise<{ items: OrganizationMember[]; total: number }> {
    const items = Array.from(this.members.values()).filter(
      (m) => m.organizationId === organizationId
    );
    return { items, total: items.length };
  }

  async delete(id: string): Promise<boolean> {
    return this.members.delete(id);
  }

  async deleteByOrg(organizationId: string): Promise<number> {
    let count = 0;
    for (const [id, member] of this.members.entries()) {
      if (member.organizationId === organizationId) {
        this.members.delete(id);
        count++;
      }
    }
    return count;
  }

  async countByOrg(organizationId: string): Promise<number> {
    let count = 0;
    for (const member of this.members.values()) {
      if (member.organizationId === organizationId) count++;
    }
    return count;
  }
}

describe('V3 BOLA / Object-Level Authorization Security Tests', () => {
  let orgRepo: MockOrganizationRepository;
  let memberRepo: MockOrganizationMemberRepository;
  let orgA: Organization;
  let orgB: Organization;
  let ownerA: OrganizationMember;
  let memberA: OrganizationMember;
  let ownerB: OrganizationMember;

  beforeEach(async () => {
    orgRepo = new MockOrganizationRepository();
    memberRepo = new MockOrganizationMemberRepository();

    orgA = Organization.create({
      name: 'Alpha Corp',
      slug: 'alpha-corp',
      contactEmail: 'admin@alphacorp.com'
    }, 'org-alpha');
    await orgRepo.save(orgA);

    orgB = Organization.create({
      name: 'Beta LLC',
      slug: 'beta-llc',
      contactEmail: 'admin@betallc.com'
    }, 'org-beta');
    await orgRepo.save(orgB);

    ownerA = OrganizationMember.create({
      organizationId: 'org-alpha',
      userId: 'user-owner-a',
      email: 'owner@alphacorp.com',
      name: 'Alice Owner',
      role: 'OWNER',
      status: 'ACTIVE'
    }, 'mem-owner-a');
    await memberRepo.save(ownerA);

    memberA = OrganizationMember.create({
      organizationId: 'org-alpha',
      userId: 'user-member-a',
      email: 'member@alphacorp.com',
      name: 'Bob Member',
      role: 'MEMBER',
      status: 'ACTIVE'
    }, 'mem-member-a');
    await memberRepo.save(memberA);

    ownerB = OrganizationMember.create({
      organizationId: 'org-beta',
      userId: 'user-owner-b',
      email: 'owner@betallc.com',
      name: 'Charlie Owner',
      role: 'OWNER',
      status: 'ACTIVE'
    }, 'mem-owner-b');
    await memberRepo.save(ownerB);
  });

  async function invokeApp(
    app: any,
    options: {
      method: string;
      url: string;
      headers?: Record<string, string>;
      body?: any;
    }
  ): Promise<{ statusCode: number; data: any }> {
    return new Promise((resolve) => {
      let statusCode = 200;
      let data: any = null;

      const mockRes: any = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: any) {
          data = payload;
          resolve({ statusCode, data });
          return this;
        },
        send(payload: any) {
          data = payload;
          resolve({ statusCode, data });
          return this;
        },
        end() {
          resolve({ statusCode, data });
          return this;
        },
        setHeader() { return this; },
        getHeader() { return undefined; },
        removeHeader() { return this; }
      };

      const mockReq: any = {
        method: options.method,
        url: options.url,
        headers: {
          'content-type': 'application/json',
          'x-internal-secret': process.env.INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars',
          ...(options.headers || {})
        },
        header(name: string) {
          return this.headers[name.toLowerCase()];
        },
        body: options.body || {},
        query: {},
        params: {},
        socket: { remoteAddress: '127.0.0.1' }
      };

      (app as any).handle(mockReq, mockRes);
    });
  }

  test('Non-member cannot view organization (BOLA prevention -> 403)', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'GET',
      url: '/api/v1/organizations/org-alpha',
      headers: {
        'x-user-id': 'unrelated-user',
        'x-user-role': 'USER'
      }
    });

    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.data.status, false);
    assert.match(res.data.message, /Access denied/);
  });

  test('Active member can view organization -> 200', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'GET',
      url: '/api/v1/organizations/org-alpha',
      headers: {
        'x-user-id': 'user-member-a',
        'x-user-role': 'USER'
      }
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.status, true);
    assert.strictEqual(res.data.data.id, 'org-alpha');
  });

  test('Platform ADMIN can view any organization -> 200', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'GET',
      url: '/api/v1/organizations/org-alpha',
      headers: {
        'x-user-id': 'platform-admin',
        'x-user-role': 'ADMIN'
      }
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.status, true);
  });

  test('Regular member cannot update organization settings (BOLA prevention -> 403)', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'PATCH',
      url: '/api/v1/organizations/org-alpha',
      headers: {
        'x-user-id': 'user-member-a',
        'x-user-role': 'USER'
      },
      body: { name: 'Alpha Hacked' }
    });

    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.data.status, false);
    assert.match(res.data.message, /Access denied/);
  });

  test('Organization OWNER can update organization settings -> 200', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'PATCH',
      url: '/api/v1/organizations/org-alpha',
      headers: {
        'x-user-id': 'user-owner-a',
        'x-user-role': 'USER'
      },
      body: { name: 'Alpha Legitimate Update' }
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.status, true);
    assert.strictEqual(res.data.data.name, 'Alpha Legitimate Update');
  });

  test('Owner of Org B cannot update Org A (Cross-tenant IDOR prevention -> 403)', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'PATCH',
      url: '/api/v1/organizations/org-alpha',
      headers: {
        'x-user-id': 'user-owner-b',
        'x-user-role': 'USER'
      },
      body: { name: 'Alpha Hijacked by Beta' }
    });

    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.data.status, false);
  });

  test('Non-member cannot list organization members -> 403', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'GET',
      url: '/api/v1/organizations/org-alpha/members',
      headers: {
        'x-user-id': 'user-owner-b',
        'x-user-role': 'USER'
      }
    });

    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.data.status, false);
  });

  test('Regular member can list organization members -> 200', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'GET',
      url: '/api/v1/organizations/org-alpha/members',
      headers: {
        'x-user-id': 'user-member-a',
        'x-user-role': 'USER'
      }
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.status, true);
    assert.strictEqual(res.data.data.length, 2);
  });

  test('Regular member cannot add new member -> 403', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/v1/organizations/org-alpha/members',
      headers: {
        'x-user-id': 'user-member-a',
        'x-user-role': 'USER'
      },
      body: {
        userId: 'new-user',
        email: 'newuser@alphacorp.com',
        name: 'New User',
        role: 'MEMBER'
      }
    });

    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.data.status, false);
  });

  test('Organization OWNER can add new member -> 201', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/v1/organizations/org-alpha/members',
      headers: {
        'x-user-id': 'user-owner-a',
        'x-user-role': 'USER'
      },
      body: {
        userId: 'new-user',
        email: 'newuser@alphacorp.com',
        name: 'New User',
        role: 'MEMBER'
      }
    });

    assert.strictEqual(res.statusCode, 201);
    assert.strictEqual(res.data.status, true);
    assert.strictEqual(res.data.data.userId, 'new-user');
  });

  test('Cross-tenant member modification rejected (IDOR prevention -> 404 or 403)', async () => {
    const { app } = createApp({ orgRepo, memberRepo });
    // Owner of Org A attempts to modify member in Org B
    const res = await invokeApp(app, {
      method: 'PATCH',
      url: '/api/v1/organizations/org-beta/members/mem-owner-b',
      headers: {
        'x-user-id': 'user-owner-a',
        'x-user-role': 'USER'
      },
      body: {
        role: 'MEMBER'
      }
    });

    assert.strictEqual(res.statusCode, 403);
  });
});
