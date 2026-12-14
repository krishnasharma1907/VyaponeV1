"use client";

import React from "react";
import { Badge, Button, Card, CardContent } from "@/components/ui";
import type { ConfirmationCardModel } from "@/lib/ai/pending-actions/types";

export interface ConfirmationCardProps {
  card: ConfirmationCardModel;
  isSubmitting?: boolean;
  onConfirm?: (actionId: string) => void;
  onReject?: (actionId: string) => void;
}

function getStatusBadgeVariant(
  status: ConfirmationCardModel["status"],
): "warning" | "info" | "success" | "danger" | "default" {
  switch (status) {
    case "proposed":
    case "awaiting_confirmation":
      return "warning";
    case "confirmed":
    case "executing":
      return "info";
    case "completed":
      return "success";
    case "failed":
    case "expired":
      return "danger";
    default:
      return "default";
  }
}

function formatStatusLabel(status: ConfirmationCardModel["status"]): string {
  switch (status) {
    case "proposed":
      return "Proposed Action";
    case "awaiting_confirmation":
      return "Awaiting Confirmation";
    case "confirmed":
      return "Approved — Preparing";
    case "executing":
      return "Executing...";
    case "completed":
      return "Executed";
    case "rejected":
      return "Rejected";
    case "expired":
      return "Expired";
    case "failed":
      return "Execution Failed";
    case "cancelled":
      return "Cancelled";
  }
}

/**
 * WCAG 2.2 AA mobile-first Confirmation Card (`VO-056`) distinguishing
 * proposed, executing, completed, failed, rejected, expired, and cancelled states.
 */
export function ConfirmationCard({
  card,
  isSubmitting = false,
  onConfirm,
  onReject,
}: ConfirmationCardProps): React.JSX.Element {
  const isActionable =
    (card.status === "proposed" || card.status === "awaiting_confirmation") && !isSubmitting;
  const isBusy = isSubmitting || card.status === "confirmed" || card.status === "executing";

  return (
    <Card
      aria-label={`Confirmation card: ${card.title}`}
      style={{
        width: "100%",
        maxWidth: "100%",
        border: "1px solid var(--border-default, #cbd5e1)",
      }}
    >
      <CardContent style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "1rem", fontWeight: 600 }}>{card.title}</h3>
            <p style={{ margin: "2px 0 0", fontSize: "0.875rem", color: "#475569" }}>
              {card.businessName} · {card.targetResourceLabel}
            </p>
          </div>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            <Badge variant={card.riskLevel === "critical" ? "danger" : "warning"}>
              {card.riskLevel.toUpperCase()} RISK
            </Badge>
            <Badge variant={getStatusBadgeVariant(card.status)}>
              {formatStatusLabel(card.status)}
            </Badge>
          </div>
        </div>

        <p style={{ margin: 0, fontSize: "0.9375rem", lineHeight: 1.5 }}>{card.summary}</p>

        {card.changes.length > 0 && (
          <div
            role="region"
            aria-label="Proposed changes"
            style={{
              backgroundColor: "#f8fafc",
              borderRadius: "8px",
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
            }}
          >
            {card.changes.map((change, idx) => (
              <div
                key={`${change.label}-${idx}`}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "2px",
                  fontSize: "0.875rem",
                }}
              >
                <span style={{ fontWeight: 600 }}>{change.label}</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                  {change.beforeValue && (
                    <span style={{ color: "#64748b", textDecoration: "line-through" }}>
                      {change.beforeValue}
                    </span>
                  )}
                  <span style={{ fontWeight: 500, color: "#0f172a" }}>{change.afterValue}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        {card.financialImpact && (
          <div
            style={{
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "10px 12px",
              fontSize: "0.875rem",
            }}
          >
            <div style={{ fontWeight: 600 }}>
              Financial Impact ({card.financialImpact.currencyCode}):{" "}
              {card.financialImpact.formattedAmount}
            </div>
            {!card.financialImpact.isServerVerified && (
              <p style={{ margin: "4px 0 0", color: "#9a3412", fontSize: "0.8125rem" }}>
                {card.financialImpact.disclaimer || "Unverified estimate — not a confirmed charge."}
              </p>
            )}
          </div>
        )}

        {card.warnings.length > 0 && (
          <ul
            aria-label="Action warnings"
            style={{
              margin: 0,
              paddingLeft: "18px",
              fontSize: "0.8125rem",
              color: "#7c2d12",
            }}
          >
            {card.warnings.map((warning, i) => (
              <li key={i}>{warning}</li>
            ))}
          </ul>
        )}

        <p style={{ margin: 0, fontSize: "0.75rem", color: "#64748b" }}>
          Expires at: {card.expiresAt}
        </p>

        {card.executionFeedback && (
          <div
            role={card.status === "failed" ? "alert" : "status"}
            style={{
              padding: "10px 12px",
              borderRadius: "8px",
              fontSize: "0.875rem",
              backgroundColor: card.status === "failed" ? "#fef2f2" : "#f0fdf4",
              color: card.status === "failed" ? "#991b1b" : "#166534",
            }}
          >
            {card.executionFeedback.message}
          </div>
        )}

        {(card.status === "proposed" || card.status === "awaiting_confirmation" || isBusy) && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: "10px" }}>
            <Button
              type="button"
              variant="primary"
              disabled={!isActionable}
              onClick={() => onConfirm?.(card.actionId)}
              style={{ minHeight: "44px", minWidth: "120px" }}
            >
              {isBusy ? "Working..." : card.confirmLabel}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={!isActionable}
              onClick={() => onReject?.(card.actionId)}
              style={{ minHeight: "44px", minWidth: "100px" }}
            >
              {card.rejectLabel}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
