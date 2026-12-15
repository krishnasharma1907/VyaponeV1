"use server";

import { revalidatePath } from "next/cache";
import { TenantAccessError } from "@/lib/auth/tenant-access";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { BusinessMemoryError, BusinessMemoryService } from "./service";
import { MemoryPersistenceUnavailableError, MemoryStoreConflictError } from "./store";
import type {
  ApproveMemoryInput,
  BusinessMemoryRecord,
  CaptureMemoryCandidateInput,
  DeleteMemoryInput,
  MemoryActionResult,
  MemoryInspectionSummary,
  ShopProfilePreferences,
  UpdateMemoryInput,
  UpsertShopProfileInput,
} from "./types";

function mapMemoryActionError(error: unknown): { error: string; code: string } {
  if (error instanceof MemoryPersistenceUnavailableError) {
    return { error: error.message, code: error.code };
  }
  if (error instanceof MemoryStoreConflictError) {
    return { error: error.message, code: error.code };
  }
  if (error instanceof BusinessMemoryError) {
    return { error: error.message, code: error.code };
  }
  if (error instanceof TenantAccessError) {
    return { error: error.message, code: error.code };
  }
  if (error instanceof Error) {
    return { error: error.message, code: "INTERNAL_ERROR" };
  }
  return { error: "An unexpected error occurred", code: "UNKNOWN_ERROR" };
}

export async function inspectBusinessMemoryAction(
  businessId: string,
): Promise<MemoryActionResult<MemoryInspectionSummary>> {
  try {
    const supabase = await createServerSupabaseClient();
    const service = new BusinessMemoryService({ supabase });
    const data = await service.inspectMemories(businessId, supabase);
    return { success: true, data };
  } catch (error) {
    if (error instanceof MemoryPersistenceUnavailableError) {
      return {
        success: true,
        data: {
          businessId,
          workspaceId: "",
          shopProfile: null,
          shopProfileVersion: null,
          shopProfileUpdatedAt: null,
          memories: [],
          persistenceAvailable: false,
          statusMessage: error.message,
        },
      };
    }
    return { success: false, ...mapMemoryActionError(error) };
  }
}

export async function upsertShopProfileMemoryAction(
  rawInput: UpsertShopProfileInput,
): Promise<
  MemoryActionResult<{ preferences: ShopProfilePreferences; version: number; updatedAt: string }>
> {
  try {
    const supabase = await createServerSupabaseClient();
    const service = new BusinessMemoryService({ supabase });
    const data = await service.upsertShopProfile(rawInput, supabase);
    revalidatePath("/dashboard/settings");
    return { success: true, data };
  } catch (error) {
    return { success: false, ...mapMemoryActionError(error) };
  }
}

export async function captureBusinessMemoryAction(
  rawInput: CaptureMemoryCandidateInput,
): Promise<MemoryActionResult<BusinessMemoryRecord>> {
  try {
    const supabase = await createServerSupabaseClient();
    const service = new BusinessMemoryService({ supabase });
    const data = await service.captureCandidate(rawInput, supabase);
    revalidatePath("/dashboard/settings");
    return { success: true, data: data.memory };
  } catch (error) {
    return { success: false, ...mapMemoryActionError(error) };
  }
}

export async function confirmOrRejectMemoryAction(
  rawInput: ApproveMemoryInput,
): Promise<MemoryActionResult<BusinessMemoryRecord>> {
  try {
    const supabase = await createServerSupabaseClient();
    const service = new BusinessMemoryService({ supabase });
    const data = await service.confirmOrRejectMemory(rawInput, supabase);
    revalidatePath("/dashboard/settings");
    return { success: true, data };
  } catch (error) {
    return { success: false, ...mapMemoryActionError(error) };
  }
}

export async function updateBusinessMemoryAction(
  rawInput: UpdateMemoryInput,
): Promise<MemoryActionResult<BusinessMemoryRecord>> {
  try {
    const supabase = await createServerSupabaseClient();
    const service = new BusinessMemoryService({ supabase });
    const data = await service.updateMemory(rawInput, supabase);
    revalidatePath("/dashboard/settings");
    return { success: true, data };
  } catch (error) {
    return { success: false, ...mapMemoryActionError(error) };
  }
}

export async function deleteBusinessMemoryAction(
  rawInput: DeleteMemoryInput,
): Promise<MemoryActionResult<BusinessMemoryRecord>> {
  try {
    const supabase = await createServerSupabaseClient();
    const service = new BusinessMemoryService({ supabase });
    const data = await service.deleteMemory(rawInput, supabase);
    revalidatePath("/dashboard/settings");
    return { success: true, data };
  } catch (error) {
    return { success: false, ...mapMemoryActionError(error) };
  }
}
