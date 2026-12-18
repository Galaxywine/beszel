import { useLingui } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import { ChevronUpIcon, GlobeIcon } from "lucide-react"
import { lazy, memo, Suspense, useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { pb } from "@/lib/api"
import { SystemStatus } from "@/lib/enums"
import { resolveSystemLocation } from "@/lib/geo/resolve-location"
import { $authenticated, $livePeers, $mapMode, $mapOpen, $meshState, $systems, type LivePeerSnapshot, toggleMapOpen } from "@/lib/stores"
import { cn } from "@/lib/utils"
import type { MeshState } from "@/types"

const DottedWorldMap = lazy(() => import("./dotted-world-map"))

const LIVE_PEERS_POLL_MS = 4000
const MESH_POLL_MS = 30000
const MAX_CONSECUTIVE_POLL_FAILURES = 3

function livePeersEqual(
	a: Record<string, LivePeerSnapshot>,
	b: Record<string, LivePeerSnapshot>
): boolean {
	if (a === b) return true
	const aKeys = Object.keys(a)
	const bKeys = Object.keys(b)
	if (aKeys.length !== bKeys.length) return false
	if (aKeys.length === 0) return true
	return JSON.stringify(a) === JSON.stringify(b)
}

export default memo(function WorldMapCard() {
	const { t } = useLingui()
	const systems = useStore($systems)
	const open = useStore($mapOpen)
	const authenticated = useStore($authenticated)
	const livePeers = useStore($livePeers)
	const mapMode = useStore($mapMode)
	const meshState = useStore($meshState)
	const [hasOpened, setHasOpened] = useState(open)

	useEffect(() => {
		if (open) {
			setHasOpened(true)
		}
	}, [open])

	const hasSystems = systems.length > 0

	// Poll live in-memory peer links on demand strictly while open in traffic mode, authenticated, and visible
	useEffect(() => {
		if (!open) {
			if (Object.keys($livePeers.get()).length > 0) {
				$livePeers.set({})
			}
			return
		}
		if (!hasSystems || !authenticated || mapMode !== "traffic") return

		let cancelled = false
		let timer: number | null = null
		let controller: AbortController | null = null
		let consecutiveFailures = 0

		const clearTimer = () => {
			if (timer !== null) {
				window.clearTimeout(timer)
				timer = null
			}
		}

		const scheduleNext = () => {
			clearTimer()
			if (cancelled || document.hidden) return
			timer = window.setTimeout(() => {
				timer = null
				void fetchLivePeers()
			}, LIVE_PEERS_POLL_MS)
		}

		const fetchLivePeers = async () => {
			if (cancelled || document.hidden) return
			clearTimer()
			controller?.abort()
			const ac = new AbortController()
			controller = ac
			try {
				const data = await pb.send<Record<string, LivePeerSnapshot>>("/api/beszel/live-peers", {
					method: "GET",
					requestKey: null,
					signal: ac.signal,
				})
				if (cancelled || ac.signal.aborted) return
				if (data && typeof data === "object") {
					consecutiveFailures = 0
					if (!livePeersEqual($livePeers.get(), data)) {
						$livePeers.set(data)
					}
				}
			} catch {
				if (cancelled || ac.signal.aborted) return
				consecutiveFailures++
				if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES && Object.keys($livePeers.get()).length > 0) {
					$livePeers.set({})
				}
			} finally {
				if (controller === ac) {
					controller = null
				}
				if (!cancelled && !document.hidden) {
					scheduleNext()
				}
			}
		}

		const onVisibilityChange = () => {
			if (document.hidden) {
				clearTimer()
				controller?.abort()
				controller = null
			} else if (!cancelled) {
				void fetchLivePeers()
			}
		}

		if (!document.hidden) {
			void fetchLivePeers()
		}
		document.addEventListener("visibilitychange", onVisibilityChange)

		return () => {
			cancelled = true
			clearTimer()
			controller?.abort()
			controller = null
			document.removeEventListener("visibilitychange", onVisibilityChange)
		}
	}, [open, hasSystems, authenticated, mapMode])

	// Poll overseas mesh state on open and every 30s while open, authenticated, and visible
	useEffect(() => {
		if (!open || !hasSystems || !authenticated) return

		let cancelled = false
		let timer: number | null = null
		let controller: AbortController | null = null

		const clearTimer = () => {
			if (timer !== null) {
				window.clearTimeout(timer)
				timer = null
			}
		}

		const scheduleNext = () => {
			clearTimer()
			if (cancelled || document.hidden) return
			timer = window.setTimeout(() => {
				timer = null
				void fetchMesh()
			}, MESH_POLL_MS)
		}

		const fetchMesh = async () => {
			if (cancelled || document.hidden) return
			clearTimer()
			controller?.abort()
			const ac = new AbortController()
			controller = ac
			try {
				const data = await pb.send<MeshState>("/api/beszel/mesh", {
					method: "GET",
					requestKey: null,
					signal: ac.signal,
				})
				if (cancelled || ac.signal.aborted) return
				if (data && typeof data === "object") {
					const normalized: MeshState = {
						enabled: Boolean(data.enabled),
						intervalMin: typeof data.intervalMin === "number" && data.intervalMin > 0 ? data.intervalMin : 30,
						roles: data.roles && typeof data.roles === "object" ? data.roles : {},
						links: Array.isArray(data.links) ? data.links : [],
					}
					if (JSON.stringify($meshState.get()) !== JSON.stringify(normalized)) {
						$meshState.set(normalized)
					}
				}
			} catch {
				// Silently ignore transient poll errors; user can still trigger on-demand probe or open settings
			} finally {
				if (controller === ac) {
					controller = null
				}
				if (!cancelled && !document.hidden) {
					scheduleNext()
				}
			}
		}

		const onVisibilityChange = () => {
			if (document.hidden) {
				clearTimer()
				controller?.abort()
				controller = null
			} else if (!cancelled) {
				void fetchMesh()
			}
		}

		if (!document.hidden) {
			void fetchMesh()
		}
		document.addEventListener("visibilitychange", onVisibilityChange)

		return () => {
			cancelled = true
			clearTimer()
			controller?.abort()
			controller = null
			document.removeEventListener("visibilitychange", onVisibilityChange)
		}
	}, [open, hasSystems, authenticated])

	const { online, offline, regions, liveLinks } = useMemo(() => {
		let online = 0
		let offline = 0
		const countries = new Set<string>()
		const systemIds = new Set(systems.map((s) => s.id))
		const peerPairs = new Set<string>()
		for (const s of systems) {
			if (s.status === SystemStatus.Up) {
				online++
				const pl = Object.hasOwn(livePeers, s.id) ? livePeers[s.id]?.pl : s.info?.pl
				if (Array.isArray(pl)) {
					for (const p of pl) {
						if (p && typeof p.id === "string" && p.id !== s.id && systemIds.has(p.id)) {
							const key = s.id < p.id ? `${s.id}|${p.id}` : `${p.id}|${s.id}`
							peerPairs.add(key)
						}
					}
				}
			} else if (s.status === SystemStatus.Down) offline++
			const c = resolveSystemLocation(s)?.country
			if (c) countries.add(c)
		}
		return { online, offline, regions: countries.size, liveLinks: peerPairs.size }
	}, [systems, livePeers])

	const meshPairs = useMemo(() => {
		if (!meshState?.links?.length) return 0
		const pairs = new Set<string>()
		for (const l of meshState.links) {
			if (l?.from && l?.to && l.from !== l.to) {
				pairs.add(l.from < l.to ? `${l.from}|${l.to}` : `${l.to}|${l.from}`)
			}
		}
		return pairs.size
	}, [meshState])

	if (!systems.length) {
		return null
	}

	return (
		<div
			className={cn(
				"grid transition-[grid-template-rows,opacity,margin] duration-300 ease-in-out",
				open ? "grid-rows-[1fr] opacity-100 mb-4" : "grid-rows-[0fr] opacity-0 mb-0 pointer-events-none"
			)}
			aria-hidden={!open}
			inert={!open}
		>
			<div className="overflow-hidden">
				<Card className="px-4 py-3 sm:px-6">
					<div className="flex items-center justify-between gap-3">
						<span className="flex items-center gap-2 font-semibold">
							<GlobeIcon className="size-4 text-muted-foreground" />
							{t`Server Map`}
						</span>
						<span className="flex items-center gap-2 sm:gap-3 text-sm text-muted-foreground">
							<span className="hidden sm:inline">
								<span className="text-green-500">{online}</span> {t`online`} ·{" "}
								<span className="text-red-500">{offline}</span> {t`offline`} · {regions} {t`regions`}
								{mapMode === "traffic" && liveLinks > 0 && (
									<>
										{" "}
										· <span className="text-teal-500 dark:text-teal-400">{liveLinks}</span> {t`live`}
									</>
								)}
								{mapMode === "mesh" && meshPairs > 0 && (
									<>
										{" "}
										· <span className="text-emerald-500 dark:text-emerald-400">{meshPairs}</span> {t`mesh`}
									</>
								)}
							</span>
							<div
								role="tablist"
								aria-label={t`Server Map`}
								className="inline-flex items-center rounded-md border bg-muted/50 p-0.5 text-xs"
							>
								<button
									type="button"
									role="tab"
									aria-selected={mapMode === "traffic"}
									tabIndex={open ? 0 : -1}
									onClick={() => $mapMode.set("traffic")}
									className={cn(
										"rounded-xs px-2 py-0.5 font-medium transition-colors cursor-pointer",
										mapMode === "traffic"
											? "bg-background text-foreground shadow-2xs"
											: "text-muted-foreground hover:text-foreground"
									)}
								>
									{t`Live Traffic`}
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={mapMode === "mesh"}
									tabIndex={open ? 0 : -1}
									onClick={() => $mapMode.set("mesh")}
									className={cn(
										"rounded-xs px-2 py-0.5 font-medium transition-colors cursor-pointer",
										mapMode === "mesh"
											? "bg-background text-foreground shadow-2xs"
											: "text-muted-foreground hover:text-foreground"
									)}
								>
									{t`Overseas Mesh`}
								</button>
							</div>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="size-7 text-muted-foreground hover:text-foreground"
								onClick={toggleMapOpen}
								aria-label={t`Server Map`}
								tabIndex={open ? 0 : -1}
							>
								<ChevronUpIcon className="size-4" />
							</Button>
						</span>
					</div>
					{hasOpened && (
						<div className="mt-2">
							<Suspense fallback={<div className="h-40" />}>
								<DottedWorldMap open={open} />
							</Suspense>
						</div>
					)}
				</Card>
			</div>
		</div>
	)
})
