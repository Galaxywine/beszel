import { useLingui } from "@lingui/react/macro"
import {
	ArrowLeftRightIcon,
	ArrowRightIcon,
	Loader2Icon,
	NetworkIcon,
	RadarIcon,
	RefreshCwIcon,
	ShieldAlertIcon,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Switch } from "@/components/ui/switch"
import { toast } from "@/components/ui/use-toast"
import { isAdmin, isReadOnlyUser, pb } from "@/lib/api"
import { $meshState } from "@/lib/stores"
import { cn, decimalString, formatMicroseconds } from "@/lib/utils"
import type { MeshLink, MeshState, NodeMeshConfig, SystemRecord, TopoRole } from "@/types"
import { extractBackboneTag, getMeshRttTier, getNodeMeshConfig } from "./mesh-utils"

const STATUS_DOT: Record<string, string> = {
	up: "bg-green-500",
	down: "bg-red-500",
	paused: "bg-gray-400",
	pending: "bg-yellow-500",
}

export interface ProbeErrorState {
	status?: number
	message: string
}

interface HopTraceSheetProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	fromSystem: SystemRecord | null
	toSystem: SystemRecord | null
	link: MeshLink | null
	loading: boolean
	error: ProbeErrorState | null
	onReprobe: () => void
	onSwapDirection: () => void
}

export function HopTraceSheet({
	open,
	onOpenChange,
	fromSystem,
	toSystem,
	link,
	loading,
	error,
	onReprobe,
	onSwapDirection,
}: HopTraceSheetProps) {
	const { t } = useLingui()
	const tier = link ? getMeshRttTier(link.rttUs, link.reached) : "unreachable"
	const rttClass =
		tier === "fast"
			? "text-emerald-600 dark:text-emerald-400"
			: tier === "medium"
				? "text-amber-600 dark:text-amber-400"
				: "text-red-500 dark:text-red-400"

	const isPolicyBlocked = error?.status === 403
	const hops = link?.hops ?? []

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent side="right" className="w-full sm:max-w-lg flex flex-col gap-0 p-0">
				<SheetHeader className="border-b px-4 py-3.5 pe-10">
					<div className="flex items-center gap-2 min-w-0">
						<RadarIcon className="size-4 text-muted-foreground shrink-0" />
						<SheetTitle className="text-sm font-semibold truncate flex items-center gap-1.5">
							<span className="truncate">{fromSystem?.name ?? link?.from ?? "—"}</span>
							<ArrowRightIcon className="size-3.5 text-muted-foreground shrink-0" />
							<span className="truncate">{toSystem?.name ?? link?.to ?? "—"}</span>
						</SheetTitle>
					</div>
					<SheetDescription className="sr-only">{t`Path Trace`}</SheetDescription>

					<div className="flex flex-wrap items-center justify-between gap-2 pt-1.5">
						<div className="flex flex-wrap items-center gap-1.5 text-xs">
							{link ? (
								<>
									<span className={cn("font-semibold tabular-nums", rttClass)}>
										{link.reached && link.rttUs > 0 ? formatMicroseconds(link.rttUs) : t`Unreachable`}
									</span>
									{link.loss > 0 && (
										<span className="text-red-500 dark:text-red-400 tabular-nums">
											· {decimalString(link.loss, 1)}% {t`Loss`}
										</span>
									)}
									{link.mode && (
										<Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-mono">
											{link.mode}
										</Badge>
									)}
									{link.corridor && (
										<Badge variant="outline" className="px-1.5 py-0 text-[10px]">
											{link.corridor}
										</Badge>
									)}
								</>
							) : loading ? (
								<span className="inline-flex items-center gap-1.5 text-muted-foreground">
									<Loader2Icon className="size-3.5 animate-spin" />
									{t`Probing path...`}
								</span>
							) : null}
						</div>
						<div className="flex items-center gap-1">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-7 px-2 text-xs gap-1"
								disabled={loading || !fromSystem || !toSystem}
								onClick={onSwapDirection}
								title={t`Swap direction`}
							>
								<ArrowLeftRightIcon className="size-3.5" />
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								className="h-7 px-2.5 text-xs gap-1.5"
								disabled={loading || !fromSystem || !toSystem}
								onClick={onReprobe}
							>
								{loading ? <Loader2Icon className="size-3.5 animate-spin" /> : <RefreshCwIcon className="size-3.5" />}
								{t`Re-probe`}
							</Button>
						</div>
					</div>
				</SheetHeader>

				<div className="flex-1 overflow-y-auto p-4 space-y-3">
					{error && (
						<div
							className={cn(
								"rounded-md border p-3 text-xs flex items-start gap-2.5",
								isPolicyBlocked
									? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200"
									: "border-destructive/40 bg-destructive/10 text-destructive"
							)}
						>
							<ShieldAlertIcon className="size-4 shrink-0 mt-0.5" />
							<div className="space-y-1 min-w-0">
								<div className="font-semibold">{isPolicyBlocked ? t`Policy Blocked` : t`Probe failed`}</div>
								<p className="leading-relaxed opacity-90">
									{isPolicyBlocked
										? t`This probe was blocked by the security policy (e.g. isolated nodes or direct China-to-overseas probing is prohibited).`
										: error.message}
								</p>
								{isPolicyBlocked && error.message && (
									<p className="text-[11px] font-mono opacity-75 break-words">{error.message}</p>
								)}
							</div>
						</div>
					)}

					{loading && !hops.length ? (
						<div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
							<Loader2Icon className="size-5 animate-spin" />
							<span>{t`Probing path...`}</span>
						</div>
					) : hops.length > 0 ? (
						<div className="rounded-md border overflow-hidden">
							<table className="w-full text-xs">
								<thead>
									<tr className="border-b bg-muted/40 text-[11px] text-muted-foreground">
										<th className="py-1.5 px-2 text-start font-medium w-9">TTL</th>
										<th className="py-1.5 px-2 text-start font-medium">IP</th>
										<th className="py-1.5 px-2 text-start font-medium">{t`ASN / Backbone`}</th>
										<th className="py-1.5 px-2 text-start font-medium">{t`Location`}</th>
										<th className="py-1.5 px-2 text-end font-medium">RTT</th>
									</tr>
								</thead>
								<tbody className="divide-y">
									{hops.map((hop, idx) => {
										const tag = extractBackboneTag(hop)
										const cc = hop.country?.toLowerCase()
										const locText = [hop.city, hop.country].filter(Boolean).join(", ")
										return (
											<tr key={`${hop.ttl}-${idx}`} className={cn("hover:bg-muted/25", hop.loss && "opacity-55")}>
												<td className="py-1.5 px-2 font-mono text-muted-foreground tabular-nums">{hop.ttl}</td>
												<td className="py-1.5 px-2 font-mono text-[11px] whitespace-nowrap">
													{hop.loss ? "*" : (hop.ip || "*")}
												</td>
												<td className="py-1.5 px-2 min-w-0 max-w-[160px]">
													<div className="flex flex-wrap items-center gap-1">
														{tag && (
															<span
																className={cn(
																	"inline-flex items-center rounded border px-1 py-px text-[10px] font-semibold leading-tight",
																	tag.className
																)}
															>
																{tag.label}
															</span>
														)}
														{hop.asn ? (
															<span className="text-[10px] font-mono text-muted-foreground">AS{hop.asn}</span>
														) : null}
														{hop.org && (
															<span className="truncate text-[11px] text-muted-foreground" title={hop.org}>
																{hop.org}
															</span>
														)}
													</div>
												</td>
												<td className="py-1.5 px-2 whitespace-nowrap">
													{locText ? (
														<span className="inline-flex items-center gap-1 text-[11px]">
															{cc && cc.length === 2 && <span className={`fi fi-${cc} shrink-0`} />}
															<span className="truncate max-w-[96px]" title={locText}>
																{locText}
															</span>
														</span>
													) : (
														<span className="text-muted-foreground">—</span>
													)}
												</td>
												<td className="py-1.5 px-2 text-end tabular-nums whitespace-nowrap">
													{hop.loss ? (
														<span className="text-muted-foreground">{t`Timeout`}</span>
													) : (
														<div className="inline-flex items-center justify-end gap-1">
															{hop.inferred && (
																<span className="rounded bg-muted px-1 py-px text-[9px] text-muted-foreground">
																	{t`inferred`}
																</span>
															)}
															<span>
																{typeof hop.rttUs === "number" && hop.rttUs > 0
																	? formatMicroseconds(hop.rttUs)
																	: "—"}
															</span>
														</div>
													)}
												</td>
											</tr>
										)
									})}
								</tbody>
							</table>
						</div>
					) : !error ? (
						<p className="text-xs text-muted-foreground text-center py-8">{t`No intermediate hop data returned.`}</p>
					) : null}
				</div>
			</SheetContent>
		</Sheet>
	)
}

interface MeshSettingsDialogProps {
	open: boolean
	onOpenChange: (open: boolean) => void
	systems: SystemRecord[]
	meshState: MeshState | null
}

export function MeshSettingsDialog({ open, onOpenChange, systems, meshState }: MeshSettingsDialogProps) {
	const { t } = useLingui()
	const [enabled, setEnabled] = useState(false)
	const [intervalMin, setIntervalMin] = useState(30)
	const [roles, setRoles] = useState<Record<string, NodeMeshConfig>>({})
	const [saving, setSaving] = useState(false)
	const readOnly = isReadOnlyUser()
	const admin = isAdmin()

	const sortedSystems = useMemo(() => [...systems].sort((a, b) => a.name.localeCompare(b.name)), [systems])

	const intervalOptions = useMemo(() => {
		const set = new Set<number>([15, 30, 60])
		if (typeof meshState?.intervalMin === "number" && Number.isFinite(meshState.intervalMin) && meshState.intervalMin > 0) {
			set.add(meshState.intervalMin)
		}
		if (Number.isFinite(intervalMin) && intervalMin > 0) {
			set.add(intervalMin)
		}
		return Array.from(set).sort((a, b) => a - b)
	}, [meshState?.intervalMin, intervalMin])

	// Hydrate draft form whenever dialog opens
	useEffect(() => {
		if (!open) return
		setEnabled(Boolean(meshState?.enabled))
		const nextInterval =
			typeof meshState?.intervalMin === "number" && Number.isFinite(meshState.intervalMin) && meshState.intervalMin > 0
				? meshState.intervalMin
				: 30
		setIntervalMin(nextInterval)
		const initialRoles: Record<string, NodeMeshConfig> = {}
		for (const s of systems) {
			initialRoles[s.id] = getNodeMeshConfig(meshState, s.id)
		}
		setRoles(initialRoles)
	}, [open, meshState, systems])

	const handleRoleChange = (systemId: string, nextRole: TopoRole) => {
		setRoles((prev) => {
			const cur = prev[systemId] ?? { role: "isolated", mesh: false }
			return {
				...prev,
				[systemId]: {
					role: nextRole,
					// Enforce security boundary: only overseas_exit can join overseas mesh
					mesh: nextRole === "overseas_exit" ? cur.mesh : false,
				},
			}
		})
	}

	const handleMeshToggle = (systemId: string, checked: boolean) => {
		setRoles((prev) => {
			const cur = prev[systemId] ?? { role: "isolated", mesh: false }
			if (cur.role !== "overseas_exit") return prev
			return {
				...prev,
				[systemId]: { ...cur, mesh: checked },
			}
		})
	}

	const handleSave = async () => {
		if (readOnly) return
		setSaving(true)
		try {
			const payload = { enabled, intervalMin, roles }
			const res = await pb.send<Partial<MeshState>>("/api/beszel/mesh/config", {
				method: "POST",
				body: payload,
				requestKey: null,
			})
			const prev = $meshState.get()
			$meshState.set({
				enabled: res?.enabled !== undefined ? Boolean(res.enabled) : enabled,
				intervalMin: typeof res?.intervalMin === "number" && res.intervalMin > 0 ? res.intervalMin : intervalMin,
				roles: res?.roles && typeof res.roles === "object" ? res.roles : roles,
				links: Array.isArray(res?.links) ? res.links : (prev?.links ?? []),
			})
			toast({ title: t`Mesh configuration saved` })
			onOpenChange(false)
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err)
			toast({
				title: t`Failed to save mesh configuration`,
				description: msg,
				variant: "destructive",
			})
		} finally {
			setSaving(false)
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2 text-base">
						<NetworkIcon className="size-4 text-muted-foreground" />
						{t`Overseas Mesh & Node Roles`}
					</DialogTitle>
					<DialogDescription className="text-xs">
						{t`Configure node topology roles and scheduled overseas mesh weaving. Only overseas exit nodes can join the mesh.`}
					</DialogDescription>
				</DialogHeader>

				<div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/30 px-3 py-2.5">
					<div className="flex items-center gap-2.5">
						<Switch
							id="mesh-enabled-switch"
							checked={enabled}
							onCheckedChange={setEnabled}
							disabled={!admin || readOnly}
						/>
						<Label
							htmlFor="mesh-enabled-switch"
							className={cn("text-xs font-medium", admin && !readOnly ? "cursor-pointer" : "cursor-not-allowed opacity-70")}
						>
							{t`Enable scheduled overseas mesh`}
						</Label>
						{!admin && (
							<span className="text-[11px] text-muted-foreground">{t`Admin only`}</span>
						)}
					</div>
					<div className="flex items-center gap-2">
						<Label className="text-xs text-muted-foreground">{t`Interval`}</Label>
						<Select
							value={String(intervalMin)}
							onValueChange={(v) => setIntervalMin(Number(v) || 30)}
							disabled={!admin || readOnly || !enabled}
						>
							<SelectTrigger className="h-7 w-24 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{intervalOptions.map((mins) => (
									<SelectItem key={mins} value={String(mins)}>
										{t`${mins} min`}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				</div>

				<div className="rounded-md border overflow-hidden">
					<div className="grid grid-cols-[1fr_140px_64px] items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
						<span>{t`Node`}</span>
						<span>{t`Role`}</span>
						<span className="text-center">{t`Join mesh`}</span>
					</div>
					<div className="divide-y max-h-64 overflow-y-auto">
						{sortedSystems.map((s) => {
							const cfg = roles[s.id] ?? { role: "isolated" as TopoRole, mesh: false }
							const canJoinMesh = cfg.role === "overseas_exit"
							return (
								<div
									key={s.id}
									className="grid grid-cols-[1fr_140px_64px] items-center gap-2 px-3 py-1.5 text-xs"
								>
									<div className="min-w-0 flex items-center gap-1.5">
										<span className={cn("size-1.5 rounded-full shrink-0", STATUS_DOT[s.status] ?? "")} />
										<span className="truncate font-medium" title={s.name}>
											{s.name}
										</span>
									</div>
									<Select
										value={cfg.role}
										onValueChange={(val) => handleRoleChange(s.id, val as TopoRole)}
										disabled={readOnly}
									>
										<SelectTrigger className="h-7 text-[11px]">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="cn_edge">{t`CN Edge`}</SelectItem>
											<SelectItem value="relay_shield">{t`Relay Shield`}</SelectItem>
											<SelectItem value="overseas_exit">{t`Overseas Exit`}</SelectItem>
											<SelectItem value="isolated">{t`Isolated`}</SelectItem>
										</SelectContent>
									</Select>
									<div className="flex justify-center">
										<Switch
											checked={canJoinMesh && cfg.mesh}
											disabled={readOnly || !canJoinMesh}
											onCheckedChange={(checked) => handleMeshToggle(s.id, checked)}
											aria-label={t`Join mesh`}
										/>
									</div>
								</div>
							)
						})}
					</div>
				</div>

				<DialogFooter>
					<Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
						{readOnly ? t`Close` : t`Cancel`}
					</Button>
					{!readOnly && (
						<Button type="button" size="sm" onClick={handleSave} disabled={saving}>
							{saving && <Loader2Icon className="size-3.5 me-1.5 animate-spin" />}
							{saving ? t`Saving...` : t`Save`}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
