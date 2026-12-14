# VyapOne Decision Register

Track each unresolved decision here. Do not treat a suggested vendor, price, deadline or legal assumption as approved until its status changes.

| ID | Decision | Current source guidance / candidates | Required owner or evidence | Status | Tasks affected |
|---|---|---|---|---|---|
| ADR-001 | Frontend/backend application stack | FINAL recommends Next.js + TypeScript | Product/technical owner approval | PROVISIONAL | VO-003, VO-010+ |
| ADR-002 | Database | PostgreSQL (Supabase managed PostgreSQL 16+ with RLS) | Technical owner; region/backup assessment | PROVISIONAL | VO-003, VO-020+ |
| ADR-003 | Auth, database & storage | Supabase selected as full backend platform (Auth, DB, Storage) | Technical owner; RLS/security review | ACCEPTED_DIRECTION | VO-003, VO-016, VO-021+ |
| ADR-004 | Hosting and client-site runtime | Cloudflare selected as hosting direction (Pages/Workers edge runtime) | Technical owner; cost, edge routing, India performance | ACCEPTED_DIRECTION | VO-003, VO-016, VO-042, VO-049 |
| ADR-005 | Visual editor | Puck candidate, constrained to approved blocks | Prototype and mobile usability review | PENDING | VO-003, VO-044 |
| ADR-006 | Queue and cache | Redis/BullMQ or managed queue | Hosting and operations decision | PENDING | VO-003, VO-093, VO-097, VO-102 |
| ADR-007 | AI model routing and plan budgets | FINAL describes primary/fallback/small-task routing; budgets still open | Provider availability, price, quality and privacy review | PENDING | VO-050+ |
| ADR-008 | WhatsApp route/BSP | Cloud API via BSP or direct technology-provider route | Approval path, number ownership, pricing and support | PENDING | VO-090+ |
| ADR-009 | Merchant gateway(s) | Razorpay, Cashfree, PhonePe PG candidates | KYC, API, settlement, refunds and legal review | PENDING | VO-084+ |
| ADR-010 | Reseller split settlement | Provider product required; VyapOne must not hold/pool funds | Provider contract and legal sign-off | BLOCKING_FOR_LIVE_CLIENT_BILLING | VO-088 |
| ADR-011 | Subscription prices and plan matrix | Prices in FINAL are hypotheses, not final | Real reseller validation and unit economics | PENDING | VO-026, VO-087, VO-099 |
| ADR-012 | Domain, subdomain and white-label policy | Domain and rules TBD | DNS/brand/trademark review | PENDING | VO-042, VO-049, VO-111 |
| ADR-013 | Grace period, downgrade and expiry | Must not silently delete live data | Product and legal policy | PENDING | VO-026, VO-087 |
| ADR-014 | GST bill/tax/e-invoice rules | Must be verified; CA review required | Chartered accountant and GSP/IRP partner | BLOCKING_FOR_LIVE_GST | VO-081, VO-082 |
| ADR-015 | DPDP, retention and grievance policies | Legal review required. Route `/privacy` is a draft architectural placeholder | Legal counsel / privacy owner | BLOCKING_FOR_GA | VO-014, VO-024, VO-124, VO-137 |
| ADR-016 | Final launch language set and voice | English + Indian languages; PRD language review required | Translation and speech quality review | PENDING | VO-105, VO-106 |
| ADR-017 | Google Business Profile API access | Approval/access required | Google project/app review owner | PENDING_EXTERNAL_APPROVAL | VO-113 |
| ADR-018 | Meta app/business approvals and templates | Required for certain WhatsApp/social capabilities | Meta business verification and template approval | PENDING_EXTERNAL_APPROVAL | VO-091, VO-114 |
| ADR-019 | Delivery partners by city | Candidates in PRD; availability varies | Verified partner API + city coverage | PENDING | VO-115 |
| ADR-020 | Support model and staffing | Human support required; tiered support described in v3 | Business owner and support staffing plan | PENDING | VO-122, VO-137 |
| ADR-021 | Direct DIY plan at GA | Open in FINAL | Product decision | PENDING | VO-022, VO-026, VO-033, VO-137 |
| ADR-022 | Workspace & Git initialization model | Human developer initializes git for starter docs; canonical project workspace scaffolding in VO-010 | Technical Lead | ACCEPTED | VO-010 |
| ADR-023 | Observability, telemetry & health dashboard | OpenTelemetry + structured JSON logging + request IDs + health dashboard | Technical Lead | PROPOSED | VO-017, VO-123 |
| ADR-024 | Testing architecture & golden eval suite | Vitest (unit/component) + Playwright (mobile E2E) + Vya eval suite | Technical Lead | PROPOSED | VO-019, VO-051, VO-130 |
| ADR-025 | Security threat defense & disaster recovery | Dual-layer tenant isolation (RLS) + CERT-In 6hr runbook + hourly snapshots | Technical Lead | PROPOSED | VO-004, VO-131, VO-134 |
| ADR-026 | Media storage file limits & provider candidate | Provisional engineering defaults (Logo 2MB/2048px, Catalogue 5MB/4096px, Docs 10MB) | Technical Lead / Product Owner | PROVISIONAL | VO-032, VO-033, VO-040 |
| ADR-027 | Cloudflare Workers Production Deployment & Migration Preflight | OpenNext Cloudflare deployment preflight for existing worker `vyapone`. Production deployment BLOCKED pending clean-DB resolution (`ADR-028`), authorized Linux CI (`workflow_dispatch` incl. pgTAP & `verify-supabase-migrations.mjs`), verified git remote/branch rules, and manual execution of pending migrations `20261122000001`, `20261122000002`, `20261122000003`, and `20261125000001` in Supabase. | Technical Lead / User Authorization | BLOCKED_PENDING_MIGRATIONS | CLOUD-002, CLOUD-005, CLOUD-006, CLOUD-007, CLOUD-008, CLOUD-009 |
| ADR-028 | Historical Migration Clean-DB Bootstrap Blocker (`20261117000002`) | Immutable historical migration `20261117000002` invokes non-existent `public.update_updated_at_column()` (aborts empty DB DDL). Technically recommended gate (Option D): read-only production `schema_migrations` / `pg_proc` / schema-diff inspection first, then either verified production-backed baseline (`Option B` preserving `20261118000001` seed DML, `auth.users` trigger & ACLs + `migration repair`) OR narrowly signed 1-line `20261117000002` exception (`Option A`). `Option C` (CI-only stub) rejected. See `docs/CLOUD-008_RECOVERY_AND_CI_READINESS.md`. | Technical Lead / Database Owner | REQUIRES_APPROVAL | CLOUD-007, CLOUD-008 |
| ADR-029 | Persistent Concurrency-Safe AI Usage Budgets & Reservation RPC | Database schema & atomic RPC proposal for database-backed AI token budget reservations (`business_ai_budgets`, `ai_usage_ledger`, `fn_reserve_ai_budget`, `fn_settle_ai_budget`) using PostgreSQL row-level locks (`SELECT ... FOR UPDATE`) in integer micro-rupees. Application layer gateway implementation utilizes `IAiBudgetTracker` contract with `InMemoryAiBudgetTracker` thread-safe mutex locking for tests/local runtime; database migration deferred pending schema approval per VO-050 database invariants and ADR-028 baseline remediation. | Technical Lead / Database Owner | PROPOSED | VO-050, VO-052 |
| ADR-030 | Persistent Prompt Version Registry & AI Action Traceability Columns | Source-controlled immutable prompt/persona/eval configuration (`src/lib/ai/prompts/`, `src/lib/ai/eval/`) implements PRD §6.10 configuration-based versioning with cryptographic/deterministic `promptFingerprint` traceability on gateway responses. Optional PostgreSQL storage (`ai_prompt_versions`, `ai_action_logs.prompt_version`, `ai_eval_runs`) deferred without introducing unapproved SQL migrations in VO-051 pending schema approval for runtime `AIAction` persistence (`VO-052+`). | Technical Lead / Database Owner | PROPOSED | VO-051, VO-052 |
| ADR-031 | Durable Conversation History, Business Memory & AIAction Persistence Schema | `VO-052` Conversation Orchestrator defines `IConversationStore` port and fails closed (`ConversationPersistenceUnavailableError`, HTTP `501`) when `persistConversation=true` or `conversationId` is requested without provisioned PostgreSQL tables (`conversations`, `conversation_turns`, `business_memories`, `ai_actions`) enforcing `workspace_id`/`business_id` RLS (`SET LOCAL`) and atomic turn sequencing RPC (`fn_append_conversation_turn_atomic`). Migration creation deferred pending database schema approval. | Technical Lead / Database Owner | REQUIRES_APPROVAL | VO-052, VO-053+ |
| ADR-032 | Optional Read-Only Business Tool Extensions (Appointments, Per-SKU Stock & Aggregate Sales RPC) | `VO-053` implements 6 schema-validated read-only tools strictly against approved existing tables (`businesses`, `locations`, `business_modules`, `platform_modules`, `catalogue_items`, `orders`, `bills`, `customers`) without unapproved migrations. Per-SKU inventory counts (`catalogue_items.stock_quantity`), booking/appointment lookups (`appointments` table), and high-volume server-side sales aggregation RPC (`fn_get_business_sales_summary` for >1,000 orders/window without client-side row capping) require approved schema migrations before exposing corresponding read-only tools. | Technical Lead / Database Owner | REQUIRES_APPROVAL | VO-053, VO-054+ |
| ADR-033 | Durable Proposal Draft Storage & Confirmation Revision Schema (`business_proposals`) | `VO-054` defines `IProposalDraftStore` port and fails closed (`ProposalPersistenceUnavailableError`, HTTP `501 PROPOSAL_PERSISTENCE_SCHEMA_REQUIRED`) when `saveDraft=true` is requested without provisioned PostgreSQL tables (`business_proposals`, `proposal_revisions`) enforcing `workspace_id`/`business_id` RLS (`SET LOCAL`), draft-vs-confirmed status separation (`draft_pending_review` vs `confirmed`), and immutable snapshot versioning for `VO-057`. Migration creation deferred pending database schema approval. | Technical Lead / Database Owner | REQUIRES_APPROVAL | VO-054, VO-057 |

## New decision template

- ID:
- Decision question:
- Source PRD section(s):
- Options considered:
- Recommendation and trade-offs:
- Approval owner:
- Status: PENDING / PROVISIONAL / ACCEPTED / REJECTED / BLOCKED
- Tasks affected:
- Date and rationale:
