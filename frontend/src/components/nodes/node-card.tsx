import { memo, useState } from "react";
import {
  Activity,
  Check,
  CheckCircle2,
  Clock,
  Cpu,
  Edit2,
  PauseCircle,
  PlayCircle,
  SlidersHorizontal,
  Trash2,
  X,
  XCircle,
} from "lucide-react";

import { getRegionBadge } from "@/components/nodes/region-badge";
import { Button } from "@/components/ui/button";
import { fmtTime } from "@/lib/format";
import type { WorkerNodeWithInfo } from "@/lib/api-types";
import type { Lang } from "@/lib/i18n";

function NodeStatusBadge({ node }: { node: WorkerNodeWithInfo }) {
  if (!node.is_online) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-destructive/12 px-2.5 py-0.5 text-xs font-medium text-destructive">
        <XCircle className="h-3 w-3" aria-hidden="true" /> Offline
      </span>
    );
  }
  if (node.status === "paused" || node.status === "draining") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-warn/30 bg-warn/12 px-2.5 py-0.5 text-xs font-medium text-warn">
        <PauseCircle className="h-3 w-3" aria-hidden="true" />
        {node.status === "paused" ? "Paused" : "Draining"}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-status-live-border bg-status-live-soft px-2.5 py-0.5 text-xs font-medium text-status-live-text">
      <CheckCircle2 className="h-3 w-3" aria-hidden="true" /> Online
    </span>
  );
}

export const NodeCard = memo(function NodeCard({
  node,
  revoking,
  onSelectDetail,
  onUpdateNode,
  onRequestDelete,
  onRevoke,
  onRotate,
}: {
  node: WorkerNodeWithInfo;
  lang?: Lang;
  revoking: boolean;
  onSelectDetail: (node: WorkerNodeWithInfo) => void;
  onUpdateNode: (patch: { id: string; status?: string; max_slots?: number }) => void;
  onRequestDelete: (node: WorkerNodeWithInfo) => void;
  onRevoke: (id: string) => void;
  onRotate: (node: WorkerNodeWithInfo) => void;
}) {
  const [editingSlots, setEditingSlots] = useState(false);
  const [tempSlotsValue, setTempSlotsValue] = useState(String(node.max_slots));

  const parseTempSlots = () => {
    const parsed = Number.parseInt(tempSlotsValue, 10);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(100, parsed) : node.max_slots;
  };

  const reg = getRegionBadge(node.system_info?.geo?.country_code || node.region);
  const cpuPct = node.cpu_usage_pct ?? 0;
  const memPct = node.memory_usage_pct ?? 0;
  const diskPct = node.system_info?.disk?.percent;
  const cpuQuotaCores = node.system_info?.cpu?.quota_cores;
  const cpuCoresLabel =
    typeof cpuQuotaCores === "number" && cpuQuotaCores > 0 && cpuQuotaCores < 1
      ? `${Number(cpuQuotaCores.toFixed(2))} vCPU`
      : `${node.system_info?.cpu?.cores || 2}C`;
  const memUsedMb = node.system_info?.memory?.used_mb;
  const memUsedGb = node.system_info?.memory?.used_gb;
  const memUsedLabel =
    typeof memUsedMb === "number" && Number.isFinite(memUsedMb)
      ? memUsedMb >= 1024
        ? `${(memUsedMb / 1024).toFixed(2)} GB`
        : `${Math.round(memUsedMb)} MB`
      : typeof memUsedGb === "number" && memUsedGb > 0
        ? `${memUsedGb} GB`
        : null;

  return (
    <div className="panel flex flex-col justify-between p-4 transition-colors hover:border-border-accent-coral sm:p-5">
      <div>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onSelectDetail(node)}
                className="touch-expand rounded text-left font-display font-semibold text-foreground transition-colors hover:text-primary"
                title="View full configuration"
              >
                {node.node_name}
              </button>
              <NodeStatusBadge node={node} />
              <span className="inline-flex items-center gap-1 rounded-md border border-cobalt-border bg-cobalt-soft px-2 py-0.5 font-mono text-[11px] font-bold uppercase text-cobalt-text">
                <span>{reg.flag}</span>
                <span>{reg.label}</span>
              </span>
              {node.system_info?.os?.cloud_provider ? (
                <span className="hidden rounded-md border border-coral-border bg-coral-soft px-1.5 py-0.5 text-[10px] font-semibold text-coral-text sm:inline-flex">
                  {node.system_info.os.cloud_provider}
                </span>
              ) : null}
              {node.scheduler ? (
                <span
                  className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                    node.scheduler.health_multiplier < 0.85
                      ? "border-warn/30 bg-warn/12 text-warn"
                      : node.scheduler.tier === 1
                        ? "border-status-live-border bg-status-live-soft text-status-live-text"
                        : node.scheduler.tier === 2
                          ? "border-cobalt-border bg-cobalt-soft text-cobalt-text"
                          : "border-coral-border bg-coral-soft text-coral-text"
                  }`}
                  title={`Tier ${node.scheduler.tier} (${node.scheduler.tier_label}) • Weight ${node.scheduler.effective_weight} (HW ${node.scheduler.hardware_weight} × Health ${Math.round(node.scheduler.health_multiplier * 100)}%) • Target share in tier: ${node.scheduler.tier_share_pct}%`}
                >
                  <span>T{node.scheduler.tier}</span>
                  {node.is_online && node.status === "online" ? (
                    <>
                      <span aria-hidden="true">&middot;</span>
                      <span>
                        {node.scheduler.tier === 3 && node.scheduler.tier_share_pct >= 99.9
                          ? "Overflow"
                          : `${Math.round(node.scheduler.tier_share_pct)}%`}
                      </span>
                    </>
                  ) : null}
                </span>
              ) : null}
            </div>

            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>{node.hostname || "unknown-host"}</span>
              {node.ip_address ? (
                <>
                  <span>&bull;</span>
                  <span className="font-mono font-medium text-foreground">{node.ip_address}</span>
                </>
              ) : null}
              <span>&bull;</span>
              <span className="font-mono">v{node.version || "1.0.0"}</span>
            </p>

            {node.system_info ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                {node.system_info.cpu?.model ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface-2/80 px-2 py-0.5 font-semibold text-foreground"
                    title={node.system_info.cpu.model}
                  >
                    <Cpu className="h-3 w-3 text-primary" aria-hidden="true" />
                    <span className="max-w-[170px] truncate">
                      {node.system_info.cpu.model
                        .replace(" Processor", "")
                        .replace("64-Core", "")
                        .trim()}{" "}
                      ({cpuCoresLabel})
                    </span>
                  </span>
                ) : null}
                {node.system_info.memory?.total_gb ? (
                  <span className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface-2/80 px-2 py-0.5 text-foreground">
                    <span>RAM:</span>
                    <strong className="font-bold text-success">
                      {node.system_info.memory.total_gb}G
                    </strong>
                    {node.system_info.memory.swap_total_gb ? (
                      <span className="text-[10px] text-muted-foreground">
                        (+{node.system_info.memory.swap_total_gb}G Swap)
                      </span>
                    ) : null}
                  </span>
                ) : null}
                {node.system_info.disk?.total_gb ? (
                  <span className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface-2/80 px-2 py-0.5 text-foreground">
                    <span>Disk:</span>
                    <strong className="font-bold text-cobalt-text">
                      {node.system_info.disk.total_gb}G
                    </strong>
                    <span className="text-[10px] text-muted-foreground">
                      ({node.system_info.disk.free_gb}G free)
                    </span>
                  </span>
                ) : null}
                {node.system_info.os?.host_os ? (
                  <span
                    className="hidden items-center gap-1 rounded-md border border-border-subtle bg-surface-2/80 px-2 py-0.5 text-muted-foreground md:inline-flex"
                    title={node.system_info.os.distro}
                  >
                    <span className="max-w-[140px] truncate">{node.system_info.os.host_os}</span>
                  </span>
                ) : null}
                {node.system_info.runtime?.uptime_human ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-md border border-coral-border bg-coral-soft px-2 py-0.5 font-bold text-coral-text"
                    title={
                      node.system_info.runtime.uptime_scope === "worker"
                        ? "Edge Worker / Container uptime"
                        : "Host uptime"
                    }
                  >
                    <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                    {node.system_info.runtime.uptime_human}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1 sm:justify-end">
            <Button
              type="button"
              variant="ghost"
              size="iconSm"
              onClick={() => onSelectDetail(node)}
              title="View full node configuration"
              aria-label="View node configuration"
              className="text-muted-foreground hover:text-foreground"
            >
              <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
            </Button>
            {node.status === "online" ? (
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                onClick={() => onUpdateNode({ id: node.id, status: "paused" })}
                title="Pause job claiming"
                aria-label="Pause node"
                className="text-muted-foreground hover:text-foreground"
              >
                <PauseCircle className="h-4 w-4" aria-hidden="true" />
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                onClick={() => onUpdateNode({ id: node.id, status: "online" })}
                title="Resume"
                aria-label="Resume node"
                className="text-success hover:bg-success/10 hover:text-success"
              >
                <PlayCircle className="h-4 w-4" aria-hidden="true" />
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="iconSm"
              onClick={() => onRequestDelete(node)}
              aria-label="Delete node"
              title="Delete node"
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onRevoke(node.id)}
              disabled={revoking}
              title="Revoke this node now"
              aria-label="Revoke node"
              className="text-[11px] font-medium text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              Revoke node
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onRotate(node)}
              title="Rotate 90-day token"
              aria-label="Rotate token"
              className="text-[11px] font-medium text-warn hover:bg-warn/10 hover:text-warn"
            >
              Rotate token
            </Button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 border-t border-border-subtle pt-3 sm:grid-cols-3">
          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>CPU</span>
              <span className="font-mono tabular-nums">{cpuPct.toFixed(1)}%</span>
            </div>
            <div
              role="progressbar"
              aria-label="CPU"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(cpuPct)}
              className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
            >
              <div
                className={`h-full w-full origin-left rounded-full transition-[transform,background-color] duration-300 ease-smooth ${
                  cpuPct > 80 ? "bg-destructive" : cpuPct > 50 ? "bg-warn" : "bg-primary-fill"
                }`}
                style={{ transform: `scaleX(${Math.min(1, Math.max(0.02, cpuPct / 100))})` }}
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>RAM</span>
              <span className="font-mono tabular-nums">
                {memPct.toFixed(1)}%
                {memUsedLabel ? (
                  <span className="ml-1 text-[10px] text-muted-foreground">({memUsedLabel})</span>
                ) : null}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="RAM"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(memPct)}
              className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
            >
              <div
                className={`h-full w-full origin-left rounded-full transition-[transform,background-color] duration-300 ease-smooth ${
                  memPct > 80 ? "bg-destructive" : memPct > 50 ? "bg-warn" : "bg-success"
                }`}
                style={{ transform: `scaleX(${Math.min(1, Math.max(0.02, memPct / 100))})` }}
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Disk Free</span>
              <span className="font-mono tabular-nums">
                {(node.disk_free_gb ?? 0).toFixed(1)} GB
                {node.system_info?.disk?.total_gb ? ` / ${node.system_info.disk.total_gb} GB` : ""}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="Disk"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={diskPct ?? 0}
              className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
            >
              {diskPct !== undefined ? (
                <div
                  className={`h-full w-full origin-left rounded-full transition-[transform,background-color] duration-300 ease-smooth ${
                    diskPct > 85 ? "bg-destructive" : "bg-chart-2"
                  }`}
                  style={{ transform: `scaleX(${Math.min(1, Math.max(0.02, diskPct / 100))})` }}
                />
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3 text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <Activity className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>Active slots: </span>

          {editingSlots ? (
            <div className="flex items-center gap-1">
              <strong className="text-foreground tabular-nums">{node.active_slots} /</strong>
              <input
                type="number"
                name="max_slots"
                inputMode="numeric"
                aria-label="Max slots"
                min="1"
                max="100"
                value={tempSlotsValue}
                onChange={(e) => setTempSlotsValue(e.target.value)}
                onBlur={() => setTempSlotsValue(String(parseTempSlots()))}
                className="w-14 rounded border border-primary/50 bg-background px-1.5 py-0.5 font-mono text-xs font-bold tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onUpdateNode({ id: node.id, max_slots: parseTempSlots() });
                    setEditingSlots(false);
                  } else if (e.key === "Escape") {
                    setEditingSlots(false);
                  }
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                onClick={() => {
                  onUpdateNode({ id: node.id, max_slots: parseTempSlots() });
                  setEditingSlots(false);
                }}
                className="bg-primary/20 text-primary hover:bg-primary/30"
                title="Save"
                aria-label="Save"
              >
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="iconSm"
                onClick={() => setEditingSlots(false)}
                className="text-muted-foreground"
                title="Cancel"
                aria-label="Cancel"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <div className="group/slot flex items-center gap-1.5">
              <strong className="font-mono text-foreground tabular-nums">
                {node.active_slots} / {node.max_slots}
              </strong>
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                onClick={() => {
                  setTempSlotsValue(String(node.max_slots));
                  setEditingSlots(true);
                }}
                className="opacity-70 hover:text-primary hover:opacity-100"
                title="Edit Max Slots"
                aria-label="Edit slots"
              >
                <Edit2 className="h-3 w-3" aria-hidden="true" />
              </Button>
            </div>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="tabular-nums">
            {node.last_heartbeat_at ? fmtTime(node.last_heartbeat_at) : "N/A"}
          </span>
        </div>
      </div>
    </div>
  );
});
