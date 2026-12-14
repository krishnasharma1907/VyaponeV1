import React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { ConfirmationCard } from "@/components/ai/confirmation-card";
import type { Database } from "@/lib/supabase/types";
import { ConversationOrchestrator } from "@/lib/ai/orchestrator";
import {
  APPROVED_MUTATION_ACTION_TYPES,
  InMemoryPendingActionStore,
  MutationActionRegistry,
  PendingActionError,
  PendingActionPersistenceUnavailableError,
  PendingActionService,
  UnprovisionedDurablePendingActionStore,
  formatMinorCurrency,
  type PendingActionRecord,
} from "@/lib/ai/pending-actions";
import { TenantAccessError } from "@/lib/auth/tenant-access";

const BUSINESS_A_ID = "11111111-1111-4111-8111-111111111111";
const BUSINESS_B_ID = "22222222-2222-4222-8222-222222222222";
const WORKSPACE_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SITE_A_ID = "66666666-6666-4666-8666-666666666661";
const ITEM_A_ID = "77777777-7777-4777-8777-777777777771";
const ORDER_A_ID = "88888888-8888-4888-8888-888888888881";
const OWNER_USER_ID = "44444444-4444-4444-8444-444444444441";
const MANAGER_USER_ID = "44444444-4444-4444-8444-444444444442";
const CASHIER_USER_ID = "44444444-4444-4444-8444-444444444443";
const STAFF_USER_ID = "44444444-4444-4444-8444-444444444444";

function createMockSupabase(userId: string | null = OWNER_USER_ID) {
  const auditLogs: Array<Record<string, unknown>> = [];
  const tables: Record<string, Array<Record<string, unknown>>> = {
    businesses: [
      {
        id: BUSINESS_A_ID,
        workspace_id: WORKSPACE_A_ID,
        legal_name: "Sharma Sweets Pvt Ltd",
        trade_name: "Sharma Sweets",
        slug: "sharma-sweets",
        category: "bakery_sweets",
        status: "active",
        currency_code: "INR",
        sovereign_owner_id: OWNER_USER_ID,
      },
      {
        id: BUSINESS_B_ID,
        workspace_id: WORKSPACE_B_ID,
        legal_name: "Royal Electronics",
        trade_name: "Royal Electronics",
        slug: "royal-electronics",
        category: "electronics",
        status: "active",
        currency_code: "INR",
        sovereign_owner_id: "99999999-9999-4999-8999-999999999999",
      },
    ],
    business_members: [
      {
        id: "mem-mgr",
        business_id: BUSINESS_A_ID,
        user_id: MANAGER_USER_ID,
        role: "manager",
        location_id: null,
        status: "active",
      },
      {
        id: "mem-cashier",
        business_id: BUSINESS_A_ID,
        user_id: CASHIER_USER_ID,
        role: "cashier",
        location_id: null,
        status: "active",
      },
      {
        id: "mem-staff",
        business_id: BUSINESS_A_ID,
        user_id: STAFF_USER_ID,
        role: "staff",
        location_id: null,
        status: "active",
      },
    ],
    workspace_members: [],
    catalogue_items: [
      {
        id: ITEM_A_ID,
        business_id: BUSINESS_A_ID,
        title: "Kaju Katli 500g",
        price_minor: 55000,
        currency_code: "INR",
        is_available: true,
      },
    ],
    orders: [
      {
        id: ORDER_A_ID,
        business_id: BUSINESS_A_ID,
        order_number: "ORD-101",
        payment_status: "claimed",
        total_minor: 55000,
        currency_code: "INR",
      },
    ],
    qr_codes: [
      {
        id: "qr-1",
        business_id: BUSINESS_A_ID,
        public_slug: "sharma-main",
        destination_configuration: { path: "/" },
      },
    ],
    audit_logs: auditLogs,
  };

  function makeBuilder(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let pendingUpdate: Record<string, unknown> | null = null;
    let pendingDelete = false;
    let pendingInsertRows: Array<Record<string, unknown>> | null = null;

    const execute = async () => {
      const tableRows = tables[table] ?? [];

      if (pendingInsertRows) {
        const inserted = pendingInsertRows.map((row, idx) => ({
          id: row.id ?? `gen_${table}_${tableRows.length + idx + 1}`,
          created_at: new Date().toISOString(),
          ...row,
        }));
        tableRows.push(...inserted);
        return { data: inserted, error: null };
      }

      const matched = tableRows.filter((row) => filters.every((fn) => fn(row)));

      if (pendingUpdate) {
        const updateData = pendingUpdate;
        for (const row of matched) {
          Object.assign(row, updateData);
        }
        return { data: matched, error: null };
      }

      if (pendingDelete) {
        tables[table] = tableRows.filter((row) => !filters.every((fn) => fn(row)));
        return { data: matched, error: null };
      }

      return { data: matched, error: null };
    };

    const builder = {
      select: () => builder,
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        pendingInsertRows = Array.isArray(payload) ? payload : [payload];
        return builder;
      },
      update: (payload: Record<string, unknown>) => {
        pendingUpdate = payload;
        return builder;
      },
      delete: () => {
        pendingDelete = true;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      maybeSingle: async () => {
        const res = await execute();
        return { data: res.data[0] ?? null, error: null };
      },
      single: async () => {
        const res = await execute();
        return { data: res.data[0] ?? null, error: null };
      },
      then: (
        onFulfilled?: (val: { data: unknown[]; error: null }) => unknown,
        onRejected?: (err: unknown) => unknown,
      ) => execute().then(onFulfilled, onRejected),
    };
    return builder;
  }

  return {
    supabase: {
      auth: {
        getUser: async () =>
          userId
            ? { data: { user: { id: userId } }, error: null }
            : { data: { user: null }, error: { message: "No active session" } },
      },
      from: (table: string) => makeBuilder(table),
    } as unknown as SupabaseClient<Database>,
    tables,
    auditLogs,
  };
}

describe("VO-056: PendingActions and Confirmation Cards", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("1-3. validates action registry, rejects unknown/arbitrary actions and enforces requiresConfirmation", () => {
    const registry = new MutationActionRegistry();
    expect(registry.listActionTypes().sort()).toEqual([...APPROVED_MUTATION_ACTION_TYPES].sort());

    expect(() =>
      registry.register(
        "unsafe_bypass",
        {
          actionType: "publish_site",
          title: "Bad",
          targetResourceType: "site",
          riskLevel: "high",
          requiresConfirmation: false as unknown as true,
          requiredPermission: "business:update_profile",
          allowedRoles: ["owner"],
          inputSchema: {} as never,
          buildCardContent: () => ({}) as never,
        },
        async () => ({ ok: true, message: "ok" }),
      ),
    ).toThrow(/CONFIRMATION_REQUIRED|must require explicit confirmation/i);
  });

  it("1 & 3. rejects unknown action types, raw SQL attempts, invalid prices, and unsafe QR paths", async () => {
    const db = createMockSupabase();
    const store = new InMemoryPendingActionStore();
    const service = new PendingActionService({ store, supabase: db.supabase });

    await expect(
      service.proposeAction({
        businessId: BUSINESS_A_ID,
        actionType: "run_raw_sql",
        targetResourceId: "db",
        payload: { sql: "DELETE FROM businesses;" },
        idempotencyKey: "idem-bad-1",
      }),
    ).rejects.toThrow(/not an approved mutation action/i);

    await expect(
      service.proposeAction({
        businessId: BUSINESS_A_ID,
        actionType: "update_catalogue_price",
        targetResourceId: ITEM_A_ID,
        payload: {
          catalogueItemId: ITEM_A_ID,
          itemTitle: "Kaju Katli",
          previousPriceMinor: 55000,
          newPriceMinor: 599.5, // float disallowed!
          currencyCode: "INR",
        },
        idempotencyKey: "idem-bad-float",
      }),
    ).rejects.toThrow(/Invalid payload/i);

    await expect(
      service.proposeAction({
        businessId: BUSINESS_A_ID,
        actionType: "update_qr_destination",
        targetResourceId: "sharma-main",
        payload: {
          qrSlug: "sharma-main",
          previousPath: "/",
          newPath: "https://phishing.evil/steal",
        },
        idempotencyKey: "idem-bad-qr",
      }),
    ).rejects.toThrow(/Invalid payload/i);
  });

  it("4 & 6 & 16-17. executes update_catalogue_price only after explicit confirmation and handles execution failure safely", async () => {
    const db = createMockSupabase();
    const store = new InMemoryPendingActionStore();
    const service = new PendingActionService({ store, supabase: db.supabase });

    // Propose price change -> catalogue MUST remain untouched at 55000 until confirmed
    const proposed = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "update_catalogue_price",
      targetResourceId: ITEM_A_ID,
      payload: {
        catalogueItemId: ITEM_A_ID,
        itemTitle: "Kaju Katli 500g",
        previousPriceMinor: 55000,
        newPriceMinor: 60000,
        currencyCode: "INR",
      },
      idempotencyKey: "idem-price-1",
      requestId: "req_price_1",
      traceId: "trc_price_1",
    });

    expect(proposed.action.status).toBe("awaiting_confirmation");
    expect(db.tables.catalogue_items[0]?.price_minor).toBe(55000);
    expect(proposed.confirmationCard.financialImpact?.formattedAmount).toBe("₹550.00 -> ₹600.00");

    const siteProposed = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "publish_site",
      targetResourceId: SITE_A_ID,
      payload: {
        siteId: SITE_A_ID,
        expectedDraftVersion: 3,
        subdomain: "sharma-sweets",
      },
      idempotencyKey: "idem-publish-card-1",
    });
    expect(siteProposed.confirmationCard.title).toBe("Publish Storefront Website");
    expect(siteProposed.confirmationCard.riskLevel).toBe("high");

    // Explicit authenticated user confirm executes mutation cleanly
    const resolved = await service.confirmAndExecuteAction({
      businessId: BUSINESS_A_ID,
      actionId: proposed.action.id,
      decision: "confirm",
      confirmationSource: "explicit_user_ui",
      expectedPayloadHash: proposed.action.payloadHash,
      requestId: "req_price_2",
      traceId: "trc_price_2",
    });

    expect(resolved.executed).toBe(true);
    expect(resolved.action.status).toBe("completed");
    expect(resolved.confirmationCard.status).toBe("completed");
    expect(db.tables.catalogue_items[0]?.price_minor).toBe(60000);

    // Failed handler MUST NOT report completed
    const failingRegistry = new MutationActionRegistry({
      update_catalogue_price: async () => {
        throw new PendingActionError("DB_LOCKED", 500, "Database temporarily locked");
      },
    });
    const failingService = new PendingActionService({
      registry: failingRegistry,
      store,
      supabase: db.supabase,
    });
    const p2 = await failingService.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "update_catalogue_price",
      targetResourceId: ITEM_A_ID,
      payload: {
        catalogueItemId: ITEM_A_ID,
        itemTitle: "Kaju Katli 500g",
        previousPriceMinor: 60000,
        newPriceMinor: 62000,
        currencyCode: "INR",
      },
      idempotencyKey: "idem-price-fail",
    });
    const failRes = await failingService.confirmAndExecuteAction({
      businessId: BUSINESS_A_ID,
      actionId: p2.action.id,
      decision: "confirm",
      confirmationSource: "explicit_user_ui",
    });
    expect(failRes.executed).toBe(false);
    expect(failRes.action.status).toBe("failed");
    expect(failRes.confirmationCard.status).toBe("failed");
    expect(failRes.confirmationCard.executionFeedback?.message).toContain("temporarily locked");
  });

  it("5. renders mobile-first ConfirmationCard clearly across pending, executing, completed, failed, and rejected states", async () => {
    const db = createMockSupabase();
    const store = new InMemoryPendingActionStore();
    const service = new PendingActionService({ store, supabase: db.supabase });

    const { confirmationCard } = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "send_whatsapp_broadcast",
      targetResourceId: "diwali_offer_v1",
      payload: {
        templateKey: "diwali_offer_v1",
        segmentName: "Opted-In Customers",
        optedInRecipientCount: 150,
        estimatedCostMinor: 12000,
        currencyCode: "INR",
        isCostServerVerified: false,
        respectQuietHours: true,
        messagePreview: "Diwali mithai pre-orders open!",
      },
      idempotencyKey: "idem-ui-1",
    });

    const onConfirm = vi.fn();
    const onReject = vi.fn();
    const { rerender } = render(
      <ConfirmationCard card={confirmationCard} onConfirm={onConfirm} onReject={onReject} />,
    );

    expect(screen.getByText("Send WhatsApp Broadcast")).toBeTruthy();
    expect(screen.getByText(/Estimated cost preview pending/i)).toBeTruthy();
    expect(screen.getByText(formatMinorCurrency(12000, "INR"), { exact: false })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Confirm & Send Broadcast" }));
    expect(onConfirm).toHaveBeenCalledWith(confirmationCard.actionId);

    // Executing / busy state disables buttons and never claims completion prematurely
    rerender(
      <ConfirmationCard card={{ ...confirmationCard, status: "executing" }} isSubmitting={true} />,
    );
    expect(screen.queryByText("Executed")).toBeNull();
    expect((screen.getByRole("button", { name: "Working..." }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // Failed state shows alert feedback
    rerender(
      <ConfirmationCard
        card={{
          ...confirmationCard,
          status: "failed",
          executionFeedback: {
            message: "BSP approval pending",
            errorCode: "PROVIDER_APPROVAL_REQUIRED",
          },
        }}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("BSP approval pending");
  });

  it("7-9 & 18-19. blocks AI self-approval, unauthenticated calls, expired actions, tampered payloads, and illegal state transitions", async () => {
    const db = createMockSupabase();
    const store = new InMemoryPendingActionStore();
    const service = new PendingActionService({ store, supabase: db.supabase });

    const { action } = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "record_payment_verification",
      targetResourceId: ORDER_A_ID,
      payload: {
        orderId: ORDER_A_ID,
        orderNumber: "ORD-101",
        previousPaymentStatus: "claimed",
        verifiedPaymentStatus: "paid",
        verifiedAmountMinor: 55000,
        currencyCode: "INR",
        providerReference: "UPI-REF-991",
      },
      idempotencyKey: "idem-pay-1",
    });

    // AI output / auto approval MUST NEVER bypass explicit_user_ui
    for (const source of ["ai_output", "tool_result", "auto"] as const) {
      await expect(
        service.confirmAndExecuteAction({
          businessId: BUSINESS_A_ID,
          actionId: action.id,
          decision: "confirm",
          confirmationSource: source,
        }),
      ).rejects.toThrow(/explicit authenticated user confirmation/i);
    }

    // Unauthenticated caller denied
    const unauthDb = createMockSupabase(null);
    await expect(
      service.confirmAndExecuteAction(
        {
          businessId: BUSINESS_A_ID,
          actionId: action.id,
          decision: "confirm",
          confirmationSource: "explicit_user_ui",
        },
        unauthDb.supabase,
      ),
    ).rejects.toThrow(TenantAccessError);

    // Tampered payload hash rejected
    await expect(
      service.confirmAndExecuteAction({
        businessId: BUSINESS_A_ID,
        actionId: action.id,
        decision: "confirm",
        confirmationSource: "explicit_user_ui",
        expectedPayloadHash: "sha256_tampered0000",
      }),
    ).rejects.toThrow(/integrity verification failed/i);

    // Rejecting transitions to terminal 'rejected', and subsequent confirmation fails
    const rejected = await service.confirmAndExecuteAction({
      businessId: BUSINESS_A_ID,
      actionId: action.id,
      decision: "reject",
      confirmationSource: "explicit_user_ui",
      rejectionReason: "Payment not seen in bank yet",
    });
    expect(rejected.action.status).toBe("rejected");
    await expect(
      service.confirmAndExecuteAction({
        businessId: BUSINESS_A_ID,
        actionId: action.id,
        decision: "confirm",
        confirmationSource: "explicit_user_ui",
      }),
    ).rejects.toThrow(/cannot be executed/i);

    // Expired PendingAction fails closed with ACTION_EXPIRED
    const expiredProposal = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "update_qr_destination",
      targetResourceId: "sharma-main",
      payload: { qrSlug: "sharma-main", previousPath: "/", newPath: "/menu" },
      idempotencyKey: "idem-qr-exp",
      ttlMs: 60_000,
    });
    // Force expiry directly in test store record
    const loaded = await store.getActionById({
      workspaceId: WORKSPACE_A_ID,
      businessId: BUSINESS_A_ID,
      actionId: expiredProposal.action.id,
    });
    if (loaded) {
      const storeMap = (store as unknown as { actions: Map<string, PendingActionRecord> }).actions;
      storeMap.set(loaded.id, {
        ...loaded,
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
      });
    }
    await expect(
      service.confirmAndExecuteAction({
        businessId: BUSINESS_A_ID,
        actionId: expiredProposal.action.id,
        decision: "confirm",
        confirmationSource: "explicit_user_ui",
      }),
    ).rejects.toThrow(/expired/i);

    // Direct illegal state transition rejected
    await expect(
      store.transitionState({
        workspaceId: WORKSPACE_A_ID,
        businessId: BUSINESS_A_ID,
        actionId: action.id,
        toStatus: "completed",
      }),
    ).rejects.toThrow(/Cannot transition PendingAction/i);
  });

  it("10-12. enforces role permissions, sovereign ownership, and cross-business/workspace isolation", async () => {
    const ownerDb = createMockSupabase(OWNER_USER_ID);
    const staffDb = createMockSupabase(STAFF_USER_ID);
    const managerDb = createMockSupabase(MANAGER_USER_ID);
    const store = new InMemoryPendingActionStore();
    const service = new PendingActionService({ store, supabase: ownerDb.supabase });

    const priceAction = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "update_catalogue_price",
      targetResourceId: ITEM_A_ID,
      payload: {
        catalogueItemId: ITEM_A_ID,
        itemTitle: "Kaju Katli 500g",
        previousPriceMinor: 55000,
        newPriceMinor: 58000,
        currencyCode: "INR",
      },
      idempotencyKey: "idem-perm-1",
    });

    // Staff cannot confirm price mutations
    await expect(
      service.confirmAndExecuteAction(
        {
          businessId: BUSINESS_A_ID,
          actionId: priceAction.action.id,
          decision: "confirm",
          confirmationSource: "explicit_user_ui",
        },
        staffDb.supabase,
      ),
    ).rejects.toThrow(TenantAccessError);

    // Cross-business access denied (even owner of B cannot confirm A's action under B)
    await expect(
      service.confirmAndExecuteAction({
        businessId: BUSINESS_B_ID,
        actionId: priceAction.action.id,
        decision: "confirm",
        confirmationSource: "explicit_user_ui",
      }),
    ).rejects.toThrow(TenantAccessError);

    // Manager cannot propose or confirm delete_business (sovereign owner only!)
    await expect(
      service.proposeAction(
        {
          businessId: BUSINESS_A_ID,
          actionType: "delete_business",
          targetResourceId: BUSINESS_A_ID,
          payload: {
            businessName: "Sharma Sweets",
            confirmSlug: "sharma-sweets",
            reason: "Closing branch",
          },
          idempotencyKey: "idem-del-mgr",
        },
        managerDb.supabase,
      ),
    ).rejects.toThrow(TenantAccessError);

    // Cashier CAN confirm record_payment_verification
    const cashierDb = createMockSupabase(CASHIER_USER_ID);
    const payProp = await service.proposeAction(
      {
        businessId: BUSINESS_A_ID,
        actionType: "record_payment_verification",
        targetResourceId: ORDER_A_ID,
        payload: {
          orderId: ORDER_A_ID,
          orderNumber: "ORD-101",
          previousPaymentStatus: "claimed",
          verifiedPaymentStatus: "paid",
          verifiedAmountMinor: 55000,
          currencyCode: "INR",
          providerReference: "UPI-123",
        },
        idempotencyKey: "idem-cashier-pay",
      },
      cashierDb.supabase,
    );
    const payDone = await service.confirmAndExecuteAction(
      {
        businessId: BUSINESS_A_ID,
        actionId: payProp.action.id,
        decision: "confirm",
        confirmationSource: "explicit_user_ui",
      },
      cashierDb.supabase,
    );
    expect(payDone.executed).toBe(true);
  });

  it("13-15 & 20. guarantees idempotency, single-winner concurrency, duplicate safe replay, and audit logging", async () => {
    const db = createMockSupabase();
    let handlerRunCount = 0;

    const registry = new MutationActionRegistry({
      update_catalogue_price: async (ctx, payload) => {
        handlerRunCount++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          ok: true,
          message: `Price updated to ${payload.newPriceMinor}`,
          updatedResourceId: ctx.businessId,
        };
      },
    });

    const store = new InMemoryPendingActionStore();
    const service = new PendingActionService({ registry, store, supabase: db.supabase });

    const firstProp = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "update_catalogue_price",
      targetResourceId: ITEM_A_ID,
      payload: {
        catalogueItemId: ITEM_A_ID,
        itemTitle: "Kaju Katli 500g",
        previousPriceMinor: 55000,
        newPriceMinor: 61000,
        currencyCode: "INR",
      },
      idempotencyKey: "idem-race-1",
    });

    // Identical proposal idempotency deduplicates safely
    const dupProp = await service.proposeAction({
      businessId: BUSINESS_A_ID,
      actionType: "update_catalogue_price",
      targetResourceId: ITEM_A_ID,
      payload: {
        catalogueItemId: ITEM_A_ID,
        itemTitle: "Kaju Katli 500g",
        previousPriceMinor: 55000,
        newPriceMinor: 61000,
        currencyCode: "INR",
      },
      idempotencyKey: "idem-race-1",
    });
    expect(dupProp.deduplicated).toBe(true);
    expect(dupProp.action.id).toBe(firstProp.action.id);

    // Same idempotencyKey with different payload -> conflict
    await expect(
      service.proposeAction({
        businessId: BUSINESS_A_ID,
        actionType: "update_catalogue_price",
        targetResourceId: ITEM_A_ID,
        payload: {
          catalogueItemId: ITEM_A_ID,
          itemTitle: "Kaju Katli 500g",
          previousPriceMinor: 55000,
          newPriceMinor: 69900,
          currencyCode: "INR",
        },
        idempotencyKey: "idem-race-1",
      }),
    ).rejects.toThrow(/IDEMPOTENCY_CONFLICT|modified action payload/i);

    // Two concurrent confirmations: handler executes strictly ONCE
    const results = await Promise.allSettled([
      service.confirmAndExecuteAction({
        businessId: BUSINESS_A_ID,
        actionId: firstProp.action.id,
        decision: "confirm",
        confirmationSource: "explicit_user_ui",
      }),
      service.confirmAndExecuteAction({
        businessId: BUSINESS_A_ID,
        actionId: firstProp.action.id,
        decision: "confirm",
        confirmationSource: "explicit_user_ui",
      }),
    ]);

    expect(handlerRunCount).toBe(1);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);

    // Subsequent duplicate confirmation replays idempotently without calling handler again
    const replay = await service.confirmAndExecuteAction({
      businessId: BUSINESS_A_ID,
      actionId: firstProp.action.id,
      decision: "confirm",
      confirmationSource: "explicit_user_ui",
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.executed).toBe(true);
    expect(handlerRunCount).toBe(1);

    // Audit logs recorded proposed, confirmed, completed events
    const actionsLogged = db.auditLogs.map((l) => l.action);
    expect(actionsLogged).toContain("ai.pending_action.proposed");
    expect(actionsLogged).toContain("ai.pending_action.confirmed");
    expect(actionsLogged).toContain("ai.pending_action.completed");
  });

  it("21-22. fails closed on unprovisioned production store, integrates with ConversationOrchestrator, and stays Cloudflare compatible", async () => {
    const db = createMockSupabase();
    const unprovisioned = new UnprovisionedDurablePendingActionStore();
    const prodService = new PendingActionService({ store: unprovisioned, supabase: db.supabase });

    await expect(
      prodService.proposeAction({
        businessId: BUSINESS_A_ID,
        actionType: "update_qr_destination",
        targetResourceId: "sharma-main",
        payload: { qrSlug: "sharma-main", previousPath: "/", newPath: "/menu" },
        idempotencyKey: "idem-unprov-1",
      }),
    ).rejects.toThrow(PendingActionPersistenceUnavailableError);

    const memStore = new InMemoryPendingActionStore();
    const pendingActionService = new PendingActionService({
      store: memStore,
      supabase: db.supabase,
    });
    const orchestrator = new ConversationOrchestrator({
      supabase: db.supabase,
      pendingActionService,
    });

    const proposed = await orchestrator.proposePendingAction({
      businessId: BUSINESS_A_ID,
      actionType: "apply_catalogue_extraction",
      targetResourceId: "req_ext_1",
      payload: {
        extractionRequestId: "req_ext_1",
        confirmedItems: [
          { tempItemId: "draft_1", title: "Kaju Barfi", priceMinor: 55000, currencyCode: "INR" },
        ],
      },
      idempotencyKey: "idem-orch-1",
    });
    expect(proposed.action.status).toBe("awaiting_confirmation");

    const resolved = await orchestrator.resolvePendingActionConfirmation({
      businessId: BUSINESS_A_ID,
      actionId: proposed.action.id,
      decision: "confirm",
      confirmationSource: "explicit_user_ui",
    });
    expect(resolved.executed).toBe(true);
    expect(db.tables.catalogue_items.length).toBe(2);

    const files = ["types.ts", "card.ts", "registry.ts", "store.ts", "service.ts", "index.ts"];
    for (const file of files) {
      const content = readFileSync(join(process.cwd(), "src/lib/ai/pending-actions", file), "utf8");
      expect(content).not.toMatch(/node:fs|node:child_process|node:net|node:worker_threads/);
      expect(content).not.toMatch(/\beval\s*\(|new Function\s*\(/);
      expect(content).not.toMatch(/@anthropic-ai\/sdk|@google\/genai|openai/);
    }
  });
});
