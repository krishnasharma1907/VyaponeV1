"use client";

/**
 * VyapOne — Vya Per-Business Memory & Preferences Control Card [VO-058]
 *
 * Compact WCAG 2.2 AA mobile-first card allowing authorized owners/managers
 * to edit Vya's Shop Profile preferences, inspect learned facts & summaries
 * with provenance, confirm pending items, correct entries, and forget memories.
 * Never mutates prices, GST rates, or stock — those remain server-owned facts.
 */

import React, { useEffect, useState } from "react";
import { Badge } from "@/components/ui";
import {
  confirmOrRejectMemoryAction,
  deleteBusinessMemoryAction,
  inspectBusinessMemoryAction,
  updateBusinessMemoryAction,
  upsertShopProfileMemoryAction,
} from "@/lib/ai/memory/actions";
import type {
  BusinessMemoryRecord,
  MemoryInspectionSummary,
  ShopProfilePreferences,
} from "@/lib/ai/memory/types";

export interface BusinessMemoryControlsProps {
  businessId: string;
  initialSummary?: MemoryInspectionSummary;
  canManage?: boolean;
}

export function BusinessMemoryControls({
  businessId,
  initialSummary,
  canManage = true,
}: BusinessMemoryControlsProps) {
  const [summary, setSummary] = useState<MemoryInspectionSummary | null>(initialSummary ?? null);
  const [isLoading, setIsLoading] = useState<boolean>(!initialSummary);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [addressForm, setAddressForm] = useState<"aap" | "tum">(
    initialSummary?.shopProfile?.addressForm ?? "aap",
  );
  const [preferredTone, setPreferredTone] = useState<"warm" | "concise" | "formal" | "friendly">(
    initialSummary?.shopProfile?.preferredTone ?? "warm",
  );
  const [deliveryAreaSummary, setDeliveryAreaSummary] = useState<string>(
    initialSummary?.shopProfile?.deliveryAreaSummary ?? "",
  );
  const [paymentMethodsNote, setPaymentMethodsNote] = useState<string>(
    initialSummary?.shopProfile?.paymentMethodsNote ?? "",
  );
  const [keyPolicies, setKeyPolicies] = useState<string>(
    initialSummary?.shopProfile?.keyPolicies ?? "",
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValueText, setEditValueText] = useState<string>("");

  function syncFormFromPreferences(prefs: ShopProfilePreferences | null) {
    setAddressForm(prefs?.addressForm ?? "aap");
    setPreferredTone(prefs?.preferredTone ?? "warm");
    setDeliveryAreaSummary(prefs?.deliveryAreaSummary ?? "");
    setPaymentMethodsNote(prefs?.paymentMethodsNote ?? "");
    setKeyPolicies(prefs?.keyPolicies ?? "");
  }

  useEffect(() => {
    if (initialSummary) return;
    let active = true;
    async function load() {
      setIsLoading(true);
      try {
        const res = await inspectBusinessMemoryAction(businessId);
        if (!active) return;
        if (res.success && res.data) {
          setSummary(res.data);
          syncFormFromPreferences(res.data.shopProfile);
          setErrorMsg(null);
        } else if (!res.success && res.error) {
          setErrorMsg(res.error);
        }
      } catch (err) {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : "Unable to load Vya business memory");
        }
      } finally {
        if (active) setIsLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, [businessId, initialSummary]);

  const persistenceAvailable = summary?.persistenceAvailable ?? false;

  async function handleSaveShopProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!canManage || !persistenceAvailable || isSaving) return;
    setIsSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const res = await upsertShopProfileMemoryAction({
        businessId,
        approvalSource: "explicit_user_ui",
        expectedVersion: summary?.shopProfileVersion ?? undefined,
        preferences: {
          addressForm,
          preferredTone,
          ...(deliveryAreaSummary.trim()
            ? { deliveryAreaSummary: deliveryAreaSummary.trim() }
            : {}),
          ...(paymentMethodsNote.trim() ? { paymentMethodsNote: paymentMethodsNote.trim() } : {}),
          ...(keyPolicies.trim() ? { keyPolicies: keyPolicies.trim() } : {}),
        },
      });

      if (!res.success || !res.data) {
        setErrorMsg(res.error ?? "Failed to update Shop Profile memory");
        return;
      }

      const savedData = res.data;
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              shopProfile: savedData.preferences,
              shopProfileVersion: savedData.version,
              shopProfileUpdatedAt: savedData.updatedAt,
            }
          : prev,
      );
      setSuccessMsg("Shop profile preferences saved for Vya conversations.");
    } finally {
      setIsSaving(false);
    }
  }

  async function handleConfirmDecision(rec: BusinessMemoryRecord, decision: "approve" | "reject") {
    if (!canManage || !persistenceAvailable || isSaving) return;
    setIsSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await confirmOrRejectMemoryAction({
        businessId,
        memoryId: rec.id,
        decision,
        approvalSource: "explicit_user_ui",
        expectedVersion: rec.version,
      });
      if (!res.success || !res.data) {
        setErrorMsg(res.error ?? "Unable to update memory verification status");
        return;
      }
      const updated = res.data;
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) => (m.id === updated.id ? updated : m)),
            }
          : prev,
      );
      setSuccessMsg(
        decision === "approve"
          ? `Confirmed "${updated.label}" for Vya retrieval.`
          : `Rejected "${updated.label}". It will not appear in Vya context.`,
      );
    } finally {
      setIsSaving(false);
    }
  }

  async function handleSaveEdit(rec: BusinessMemoryRecord) {
    if (!canManage || !persistenceAvailable || isSaving || !editValueText.trim()) return;
    setIsSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await updateBusinessMemoryAction({
        businessId,
        memoryId: rec.id,
        valueText: editValueText.trim(),
        approvalSource: "explicit_user_ui",
        expectedVersion: rec.version,
      });
      if (!res.success || !res.data) {
        setErrorMsg(res.error ?? "Unable to update memory entry");
        return;
      }
      const updated = res.data;
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.map((m) => (m.id === updated.id ? updated : m)),
            }
          : prev,
      );
      setEditingId(null);
      setEditValueText("");
      setSuccessMsg(`Updated "${updated.label}".`);
    } finally {
      setIsSaving(false);
    }
  }

  async function handleDeleteMemory(rec: BusinessMemoryRecord) {
    if (!canManage || !persistenceAvailable || isSaving) return;
    setIsSaving(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await deleteBusinessMemoryAction({
        businessId,
        memoryId: rec.id,
        reason: "User deleted via settings",
      });
      if (!res.success) {
        setErrorMsg(res.error ?? "Unable to forget memory entry");
        return;
      }
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              memories: prev.memories.filter((m) => m.id !== rec.id),
            }
          : prev,
      );
      setSuccessMsg(`Forgot "${rec.label}". Removed from future Vya context.`);
    } finally {
      setIsSaving(false);
    }
  }

  const activeMemories = (summary?.memories ?? []).filter((m) => m.lifecycleStatus === "active");

  return (
    <section
      aria-label="Vya Business Memory and Preferences"
      className="rounded-2xl border border-stone-200 bg-[#FFFDF9] p-4 sm:p-5 space-y-4 text-stone-900"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-stone-200 pb-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base font-bold text-stone-900">Vya Assistant Memory</h2>
            <Badge variant={persistenceAvailable ? "success" : "warning"}>
              {persistenceAvailable ? "Active Controls" : "Schema Pending"}
            </Badge>
          </div>
          <p className="text-xs text-stone-600 leading-relaxed">
            Control communication style, store policies, and learned facts remembered by Vya. Live
            prices, stock counts, and GST rates are never read from memory.
          </p>
        </div>
      </div>

      {isLoading && (
        <p role="status" className="text-xs text-stone-600 animate-pulse">
          Loading Vya business memory...
        </p>
      )}

      {!isLoading && !persistenceAvailable && (
        <div
          role="note"
          className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
        >
          {summary?.statusMessage ??
            "Durable business memory storage requires approved PostgreSQL migration (ADR-031 / ADR-036)."}
        </div>
      )}

      {!canManage && (
        <div
          role="status"
          className="rounded-xl border border-stone-300 bg-stone-100 p-3 text-xs text-stone-800"
        >
          Only business owners or managers can edit or forget stored Vya memories.
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-xs text-rose-950 font-medium"
        >
          {errorMsg}
        </div>
      )}

      {successMsg && (
        <div
          role="status"
          className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-950 font-medium"
        >
          {successMsg}
        </div>
      )}

      {/* Editable Shop Profile Preferences */}
      <form onSubmit={handleSaveShopProfile} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-stone-700">Hindi Address Form</span>
            <select
              aria-label="Hindi Address Form"
              value={addressForm}
              disabled={!canManage || !persistenceAvailable || isSaving}
              onChange={(e) => setAddressForm(e.target.value as "aap" | "tum")}
              className="w-full min-h-[44px] rounded-xl border border-stone-300 bg-white px-3 text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-700"
            >
              <option value="aap">Aap (Respectful default)</option>
              <option value="tum">Tum (Informal)</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-stone-700">Preferred Assistant Tone</span>
            <select
              aria-label="Preferred Assistant Tone"
              value={preferredTone}
              disabled={!canManage || !persistenceAvailable || isSaving}
              onChange={(e) =>
                setPreferredTone(e.target.value as "warm" | "concise" | "formal" | "friendly")
              }
              className="w-full min-h-[44px] rounded-xl border border-stone-300 bg-white px-3 text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-700"
            >
              <option value="warm">Warm &amp; Helpful</option>
              <option value="concise">Short &amp; Concise</option>
              <option value="friendly">Friendly Shop Assistant</option>
              <option value="formal">Formal</option>
            </select>
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-stone-700">Delivery Area Note</span>
            <input
              type="text"
              value={deliveryAreaSummary}
              maxLength={240}
              disabled={!canManage || !persistenceAvailable || isSaving}
              onChange={(e) => setDeliveryAreaSummary(e.target.value)}
              placeholder="e.g., Within 5 km of Johari Bazaar"
              className="w-full min-h-[44px] rounded-xl border border-stone-300 bg-white px-3 text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-700"
            />
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-stone-700">Payment Policy Note</span>
            <input
              type="text"
              value={paymentMethodsNote}
              maxLength={240}
              disabled={!canManage || !persistenceAvailable || isSaving}
              onChange={(e) => setPaymentMethodsNote(e.target.value)}
              placeholder="e.g., UPI & cash accepted at counter"
              className="w-full min-h-[44px] rounded-xl border border-stone-300 bg-white px-3 text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-700"
            />
          </label>
        </div>

        <label className="block space-y-1 text-xs">
          <span className="font-semibold text-stone-700">Key Business Policies</span>
          <input
            type="text"
            value={keyPolicies}
            maxLength={400}
            disabled={!canManage || !persistenceAvailable || isSaving}
            onChange={(e) => setKeyPolicies(e.target.value)}
            placeholder="e.g., Custom bulk gift boxes require 24 hours advance confirmation"
            className="w-full min-h-[44px] rounded-xl border border-stone-300 bg-white px-3 text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-700"
          />
        </label>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={!canManage || !persistenceAvailable || isSaving}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-800 text-white text-xs font-semibold hover:bg-emerald-900 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-emerald-700 focus:ring-offset-2"
          >
            Save Shop Profile Memory
          </button>
        </div>
      </form>

      {/* Learned Facts & Summaries Inspection List */}
      <div className="border-t border-stone-200 pt-3 space-y-2.5">
        <h3 className="text-xs font-bold uppercase tracking-wide text-stone-700">
          Learned Facts &amp; Summaries ({activeMemories.length})
        </h3>

        {activeMemories.length === 0 ? (
          <p className="text-xs text-stone-600 rounded-xl border border-stone-200 bg-white p-3">
            No learned facts or rolling conversation summaries saved yet.
          </p>
        ) : (
          <ul className="space-y-2">
            {activeMemories.map((rec) => {
              const isEditing = editingId === rec.id;
              return (
                <li
                  key={rec.id}
                  className="rounded-xl border border-stone-200 bg-white p-3 space-y-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold text-stone-900">{rec.label}</span>
                      <Badge
                        variant={
                          rec.verificationStatus === "verified"
                            ? "success"
                            : rec.verificationStatus === "awaiting_approval"
                              ? "warning"
                              : "danger"
                        }
                      >
                        {rec.verificationStatus === "verified"
                          ? "Verified"
                          : rec.verificationStatus === "awaiting_approval"
                            ? "Awaiting Approval"
                            : "Rejected"}
                      </Badge>
                      <span className="px-1.5 py-0.5 rounded bg-stone-100 text-[11px] text-stone-600">
                        {rec.provenance}
                      </span>
                    </div>
                  </div>

                  {isEditing ? (
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        aria-label={`Edit ${rec.label}`}
                        value={editValueText}
                        maxLength={500}
                        onChange={(e) => setEditValueText(e.target.value)}
                        className="flex-1 min-h-[44px] rounded-lg border border-stone-300 px-2.5 text-xs text-stone-900"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => handleSaveEdit(rec)}
                          disabled={isSaving}
                          className="min-h-[44px] px-3 rounded-lg bg-emerald-800 text-white font-semibold"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(null);
                            setEditValueText("");
                          }}
                          className="min-h-[44px] px-3 rounded-lg border border-stone-300 text-stone-700"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-stone-700 leading-relaxed">{rec.valueText}</p>
                  )}

                  {rec.conflictNote && (
                    <p className="text-[11px] text-amber-800 font-medium">{rec.conflictNote}</p>
                  )}

                  {canManage && persistenceAvailable && !isEditing && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      {rec.verificationStatus === "awaiting_approval" && (
                        <>
                          <button
                            type="button"
                            disabled={isSaving}
                            onClick={() => handleConfirmDecision(rec, "approve")}
                            className="min-h-[44px] px-3 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-900 font-semibold hover:bg-emerald-100 focus:outline-none focus:ring-2 focus:ring-emerald-700"
                          >
                            Confirm Fact
                          </button>
                          <button
                            type="button"
                            disabled={isSaving}
                            onClick={() => handleConfirmDecision(rec, "reject")}
                            className="min-h-[44px] px-3 rounded-lg border border-stone-300 bg-white text-stone-700 hover:bg-stone-100"
                          >
                            Reject
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => {
                          setEditingId(rec.id);
                          setEditValueText(rec.valueText);
                        }}
                        className="min-h-[44px] px-3 rounded-lg border border-stone-300 bg-white text-stone-700 hover:bg-stone-100 focus:outline-none focus:ring-2 focus:ring-stone-500"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => handleDeleteMemory(rec)}
                        className="min-h-[44px] px-3 rounded-lg border border-rose-200 bg-rose-50 text-rose-900 font-medium hover:bg-rose-100 focus:outline-none focus:ring-2 focus:ring-rose-600"
                      >
                        Forget
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
