import "flag-icons/css/flag-icons.min.css"
import { useLingui } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import { getPagePath } from "@nanostores/router"
import DottedMap, { type MapData } from "dotted-map/without-countries"
import { ChevronRightIcon, MinusIcon, PlusIcon, RotateCcwIcon, XIcon, ZoomInIcon } from "lucide-react"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { $router, navigate } from "@/components/router"
import { Button } from "@/components/ui/button"
import { SystemStatus } from "@/lib/enums"
import { resolveSystemLocation, type SystemLocation } from "@/lib/geo/resolve-location"
import { $systems, $userSettings } from "@/lib/stores"
import { cn, decimalString, formatBytes } from "@/lib/utils"
import type { SystemRecord } from "@/types"
import mapJson from "./map-data.json"

const map = new DottedMap({ map: mapJson as unknown as MapData })
const baseSvg = map.getSVG({ radius: 0.22, color: "currentColor", shape: "circle", backgroundColor: "transparent" })
const { width: W, height: H } = map.image

const MIN_ZOOM = 1
const MAX_ZOOM = 8
/** Base clustering distance in SVG map units at zoom=1; shrinks proportionally as user zooms in */
const BASE_CLUSTER_DIST = 2.6

const COLORS = {
	up: "#22c55e",
	down: "#ef4444",
	mixed: "#f59e0b",
	paused: "#9ca3af",
	pending: "#eab308",
}

const STATUS_DOT: Record<string, string> = {
	up: "bg-green-500",
	down: "bg-red-500",
	paused: "bg-gray-400",
	pending: "bg-yellow-500",
}

interface PinnedSystem {
	system: SystemRecord
	loc: SystemLocation
	x: number
	y: number
}

interface Cluster {
	key: string
	x: number
	y: number
	items: PinnedSystem[]
	color: string
	hasUp: boolean
	hasMultipleLocations: boolean
}

function groupColor(items: PinnedSystem[]): string {
	const up = items.some((i) => i.system.status === SystemStatus.Up)
	const down = items.some((i) => i.system.status === SystemStatus.Down)
	if (up && down) return COLORS.mixed
	if (up) return COLORS.up
	if (down) return COLORS.down
	if (items.some((i) => i.system.status === SystemStatus.Pending)) return COLORS.pending
	return COLORS.paused
}

function clamp(val: number, min: number, max: number) {
	return Math.min(max, Math.max(min, val))
}

/** Exact 2D point-in-triangle test (works for both obtuse and acute triangles) */
function pointInTriangle(
	px: number,
	py: number,
	ax: number,
	ay: number,
	bx: number,
	by: number,
	cx: number,
	cy: number
) {
	const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by)
	const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy)
	const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay)
	const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
	const hasPos = d1 > 0 || d2 > 0 || d3 > 0
	return !(hasNeg && hasPos)
}

const BaseMap = memo(function BaseMap() {
	return (
		<div
			dangerouslySetInnerHTML={{ __html: baseSvg }}
			className="pointer-events-none w-full h-full [&>svg]:w-full [&>svg]:h-full [&>svg]:block"
		/>
	)
})

function overlayAlignment(leftPct: number) {
	if (leftPct < 22) return "translate-x-0"
	if (leftPct > 78) return "-translate-x-full"
	return "-translate-x-1/2"
}

export default function DottedWorldMap() {
	const { t } = useLingui()
	const systems = useStore($systems)
	const { unitNet } = useStore($userSettings, { keys: ["unitNet"] })

	const viewportRef = useRef<HTMLDivElement>(null)
	const popoverRef = useRef<HTMLDivElement>(null)
	const closeTimerRef = useRef<number | null>(null)
	const [viewportSize, setViewportSize] = useState({ width: W, height: H })
	const [zoom, setZoom] = useState(1)
	/** Pan offset in normalized viewport fractions, clamped to [1 - zoom, 0] */
	const [pan, setPan] = useState({ x: 0, y: 0 })
	const [dragging, setDragging] = useState(false)
	const [hoveredKey, setHoveredKey] = useState<string | null>(null)
	const [pinnedKey, setPinnedKey] = useState<string | null>(null)

	// Keep refs in sync for native wheel/drag handlers
	const viewRef = useRef({ zoom: 1, pan: { x: 0, y: 0 } })
	viewRef.current = { zoom, pan }

	const dragRef = useRef<{
		active: boolean
		pointerId: number
		startX: number
		startY: number
		startPanX: number
		startPanY: number
		moved: boolean
	}>({ active: false, pointerId: -1, startX: 0, startY: 0, startPanX: 0, startPanY: 0, moved: false })

	const cancelCloseTimer = useCallback(() => {
		if (closeTimerRef.current !== null) {
			window.clearTimeout(closeTimerRef.current)
			closeTimerRef.current = null
		}
	}, [])

	// Track viewport box dimensions so overlay positions match SVG xMidYMid meet letterbox math exactly
	useEffect(() => {
		const el = viewportRef.current
		if (!el) return
		const update = () => {
			const rect = el.getBoundingClientRect()
			if (rect.width > 0 && rect.height > 0) {
				setViewportSize((prev) =>
					Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
						? prev
						: { width: rect.width, height: rect.height }
				)
			}
		}
		update()
		const ro = new ResizeObserver(update)
		ro.observe(el)
		return () => ro.disconnect()
	}, [])

	// Convert SVG viewBox coordinates (0..W, 0..H) to normalized viewport fractions (0..1, 0..1)
	const mapPointToViewportFrac = useCallback(
		(mapX: number, mapY: number) => {
			const { width: vw, height: vh } = viewportSize
			const scale0 = Math.min(vw / W, vh / H)
			const padX = (vw - W * scale0) / 2
			const padY = (vh - H * scale0) / 2
			return {
				u: (padX + mapX * scale0) / vw,
				v: (padY + mapY * scale0) / vh,
			}
		},
		[viewportSize]
	)

	const { pinned, unlocated } = useMemo(() => {
		const pinned: PinnedSystem[] = []
		let unlocated = 0
		for (const s of systems) {
			const loc = resolveSystemLocation(s)
			const pin = loc && map.getPin({ lat: loc.lat, lng: loc.lon })
			if (!pin || !loc) {
				unlocated++
				continue
			}
			pinned.push({ system: s, loc, x: pin.x, y: pin.y })
		}
		// Sort deterministically so clustering stays stable across re-renders
		pinned.sort((a, b) => a.x - b.x || a.y - b.y || a.system.name.localeCompare(b.system.name))
		return { pinned, unlocated }
	}, [systems])

	const clusters = useMemo<Cluster[]>(() => {
		const threshold = Math.max(0.15, BASE_CLUSTER_DIST / zoom)
		const threshSq = threshold * threshold
		const raw: { sumX: number; sumY: number; x: number; y: number; items: PinnedSystem[] }[] = []

		for (const item of pinned) {
			let bestIdx = -1
			let bestDistSq = threshSq
			for (let i = 0; i < raw.length; i++) {
				const dx = item.x - raw[i].x
				const dy = item.y - raw[i].y
				const dSq = dx * dx + dy * dy
				if (dSq <= bestDistSq) {
					bestDistSq = dSq
					bestIdx = i
				}
			}
			if (bestIdx >= 0) {
				const c = raw[bestIdx]
				c.items.push(item)
				c.sumX += item.x
				c.sumY += item.y
				c.x = c.sumX / c.items.length
				c.y = c.sumY / c.items.length
			} else {
				raw.push({ sumX: item.x, sumY: item.y, x: item.x, y: item.y, items: [item] })
			}
		}

		return raw.map((c) => {
			const first = c.items[0]
			const hasMultipleLocations = c.items.some(
				(it) => Math.abs(it.x - first.x) > 0.05 || Math.abs(it.y - first.y) > 0.05
			)
			return {
				key: c.items.map((it) => it.system.id).join(","),
				x: c.x,
				y: c.y,
				items: c.items,
				color: groupColor(c.items),
				hasUp: c.items.some((it) => it.system.status === SystemStatus.Up),
				hasMultipleLocations,
			}
		})
	}, [pinned, zoom])

	const activeKey = pinnedKey ?? hoveredKey
	const activeCluster = useMemo(
		() => (activeKey ? clusters.find((c) => c.key === activeKey) ?? null : null),
		[clusters, activeKey]
	)

	const toScreenPct = useCallback(
		(c: Cluster) => {
			const { u, v } = mapPointToViewportFrac(c.x, c.y)
			return {
				left: (u * zoom + pan.x) * 100,
				top: (v * zoom + pan.y) * 100,
			}
		},
		[mapPointToViewportFrac, zoom, pan]
	)

	// Safe Triangle (safePolygon) hover bridge:
	// Keeps the floating interactive card open while moving from the dot vertex
	// into the obtuse triangle leading to both sides/corners of the card or inside the card itself.
	useEffect(() => {
		if (!hoveredKey || pinnedKey || !activeCluster || dragging) {
			cancelCloseTimer()
			return
		}
		const onMouseMove = (e: MouseEvent) => {
			const vp = viewportRef.current
			const pop = popoverRef.current
			if (!vp || !pop) return

			const vpRect = vp.getBoundingClientRect()
			const popRect = pop.getBoundingClientRect()
			const { left, top } = toScreenPct(activeCluster)
			const dotX = vpRect.left + (left / 100) * vpRect.width
			const dotY = vpRect.top + (top / 100) * vpRect.height
			const placeBelow = top < 38

			const mx = e.clientX
			const my = e.clientY

			// 1. Inside the floating card (with forgiving 6px edge padding)
			const inCard =
				mx >= popRect.left - 6 && mx <= popRect.right + 6 && my >= popRect.top - 6 && my <= popRect.bottom + 6

			// 2. Near the hovered marker dot itself
			const inDot = Math.hypot(mx - dotX, my - dotY) <= 18

			// 3. Inside the obtuse safe triangle connecting the marker vertex to the two nearest corners of the card
			const inSafeTriangle = placeBelow
				? pointInTriangle(mx, my, dotX, dotY - 10, popRect.left - 10, popRect.top + 2, popRect.right + 10, popRect.top + 2)
				: pointInTriangle(
						mx,
						my,
						dotX,
						dotY + 10,
						popRect.left - 10,
						popRect.bottom - 2,
						popRect.right + 10,
						popRect.bottom - 2
					)

			if (inCard || inDot || inSafeTriangle) {
				cancelCloseTimer()
			} else if (closeTimerRef.current === null) {
				closeTimerRef.current = window.setTimeout(() => {
					closeTimerRef.current = null
					setHoveredKey(null)
				}, 110)
			}
		}

		window.addEventListener("mousemove", onMouseMove, { passive: true })
		return () => {
			window.removeEventListener("mousemove", onMouseMove)
			cancelCloseTimer()
		}
	}, [hoveredKey, pinnedKey, activeCluster, dragging, toScreenPct, cancelCloseTimer])

	const applyZoom = useCallback(
		(nextZoomRaw: number, focusX = 0.5, focusY = 0.5) => {
			const { zoom: curZoom, pan: curPan } = viewRef.current
			const nextZoom = clamp(nextZoomRaw, MIN_ZOOM, MAX_ZOOM)
			if (Math.abs(nextZoom - curZoom) < 0.001) return
			const mapU = (focusX - curPan.x) / curZoom
			const mapV = (focusY - curPan.y) / curZoom
			const nextPanX = clamp(focusX - mapU * nextZoom, 1 - nextZoom, 0)
			const nextPanY = clamp(focusY - mapV * nextZoom, 1 - nextZoom, 0)
			setZoom(nextZoom)
			setPan({ x: nextPanX, y: nextPanY })
			setPinnedKey(null)
			setHoveredKey(null)
			cancelCloseTimer()
		},
		[cancelCloseTimer]
	)

	const zoomToMapPoint = useCallback(
		(mapX: number, mapY: number, targetZoom: number) => {
			const nextZoom = clamp(targetZoom, MIN_ZOOM, MAX_ZOOM)
			const { u, v } = mapPointToViewportFrac(mapX, mapY)
			setZoom(nextZoom)
			setPan({
				x: clamp(0.5 - u * nextZoom, 1 - nextZoom, 0),
				y: clamp(0.5 - v * nextZoom, 1 - nextZoom, 0),
			})
			setPinnedKey(null)
			setHoveredKey(null)
			cancelCloseTimer()
		},
		[mapPointToViewportFrac, cancelCloseTimer]
	)

	const resetView = useCallback(() => {
		setZoom(1)
		setPan({ x: 0, y: 0 })
		setPinnedKey(null)
		setHoveredKey(null)
		cancelCloseTimer()
	}, [cancelCloseTimer])

	// Strictly lock page scroll whenever the cursor is inside the map viewport
	useEffect(() => {
		const el = viewportRef.current
		if (!el) return
		const onWheel = (e: WheelEvent) => {
			e.preventDefault()
			e.stopPropagation()
			const { zoom: curZoom } = viewRef.current
			const rect = el.getBoundingClientRect()
			const fx = clamp((e.clientX - rect.left) / rect.width, 0, 1)
			const fy = clamp((e.clientY - rect.top) / rect.height, 0, 1)
			const factor = e.deltaY < 0 ? 1.25 : 1 / 1.25
			applyZoom(curZoom * factor, fx, fy)
		}
		el.addEventListener("wheel", onWheel, { passive: false })
		return () => el.removeEventListener("wheel", onWheel)
	}, [applyZoom])

	// Close pinned/hovered popover on Escape
	useEffect(() => {
		if (!activeKey) return
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				setPinnedKey(null)
				setHoveredKey(null)
				cancelCloseTimer()
			}
		}
		window.addEventListener("keydown", onKeyDown)
		return () => window.removeEventListener("keydown", onKeyDown)
	}, [activeKey, cancelCloseTimer])

	const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
		if ((e.target as HTMLElement).closest("[data-map-control]")) return
		const el = viewportRef.current
		if (!el) return
		const rect = el.getBoundingClientRect()
		const fx = clamp((e.clientX - rect.left) / rect.width, 0, 1)
		const fy = clamp((e.clientY - rect.top) / rect.height, 0, 1)
		applyZoom(viewRef.current.zoom * 1.8, fx, fy)
	}

	const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return
		if ((e.target as HTMLElement).closest("[data-map-control]")) return
		if (zoom <= MIN_ZOOM) return
		dragRef.current = {
			active: true,
			pointerId: e.pointerId,
			startX: e.clientX,
			startY: e.clientY,
			startPanX: pan.x,
			startPanY: pan.y,
			moved: false,
		}
	}

	const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		const d = dragRef.current
		if (!d.active || !viewportRef.current) return
		const dx = e.clientX - d.startX
		const dy = e.clientY - d.startY
		if (!d.moved && Math.hypot(dx, dy) < 4) return
		if (!d.moved) {
			d.moved = true
			setDragging(true)
			setPinnedKey(null)
			setHoveredKey(null)
			cancelCloseTimer()
			try {
				viewportRef.current.setPointerCapture(d.pointerId)
			} catch {}
		}
		const rect = viewportRef.current.getBoundingClientRect()
		const nextX = clamp(d.startPanX + dx / rect.width, 1 - zoom, 0)
		const nextY = clamp(d.startPanY + dy / rect.height, 1 - zoom, 0)
		setPan({ x: nextX, y: nextY })
	}

	const onPointerUpOrCancel = () => {
		const d = dragRef.current
		if (!d.active) return
		d.active = false
		if (d.moved) {
			setDragging(false)
			// Keep moved=true briefly so the trailing click event doesn't trigger marker selection
			setTimeout(() => {
				dragRef.current.moved = false
			}, 0)
		}
	}

	const onBackgroundClick = () => {
		if (dragRef.current.moved) return
		if (pinnedKey || hoveredKey) {
			setPinnedKey(null)
			setHoveredKey(null)
			cancelCloseTimer()
		}
	}

	const onClusterClick = (e: React.MouseEvent, c: Cluster) => {
		e.stopPropagation()
		if (dragRef.current.moved) return
		if (c.items.length === 1) {
			navigate(getPagePath($router, "system", { id: c.items[0].system.id }))
			return
		}
		setPinnedKey((prev) => (prev === c.key ? null : c.key))
		setHoveredKey(c.key)
		cancelCloseTimer()
	}

	// Keep markers crisp and well-proportioned as zoom increases
	const markerScale = 1 / Math.pow(zoom, 0.72)

	const renderSystemRow = (item: PinnedSystem) => {
		const s = item.system
		const cc = item.loc.country.toLowerCase()
		const up = s.status === SystemStatus.Up
		const net = up && s.info.bb !== undefined ? formatBytes(s.info.bb, true, unitNet, false) : null
		return (
			<button
				key={s.id}
				type="button"
				onClick={() => navigate(getPagePath($router, "system", { id: s.id }))}
				className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent transition-colors cursor-pointer"
			>
				<div className="min-w-0 flex-1 grid gap-0.5 text-start">
					<div className="flex items-center gap-1.5 font-medium text-sm leading-tight">
						{cc && <span className={`fi fi-${cc} shrink-0`} />}
						<span className={`size-2 rounded-full shrink-0 ${STATUS_DOT[s.status] ?? ""}`} />
						<span className="truncate">{s.name}</span>
						{item.loc.city && (
							<span className="text-xs font-normal text-muted-foreground shrink-0">· {item.loc.city}</span>
						)}
					</div>
					{up && (
						<div className="text-xs text-muted-foreground tabular-nums">
							{t`CPU`} {decimalString(s.info.cpu)}% · {t`Memory`} {decimalString(s.info.mp)}%
							{net && ` · ${t`Net`} ${decimalString(net.value, net.value >= 100 ? 1 : 2)} ${net.unit}`}
						</div>
					)}
				</div>
				<ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
			</button>
		)
	}

	const renderOverlay = (c: Cluster) => {
		const { left, top } = toScreenPct(c)
		if (left < -2 || left > 102 || top < -2 || top > 102) return null
		const clampedLeft = clamp(left, 3, 97)
		const placeBelow = top < 38
		const style: React.CSSProperties = placeBelow
			? { left: `${clampedLeft}%`, top: `${top}%` }
			: { left: `${clampedLeft}%`, bottom: `${100 - top}%` }
		const isMulti = c.items.length > 1

		return (
			<div
				ref={popoverRef}
				data-map-control
				style={style}
				onMouseEnter={cancelCloseTimer}
				onClick={(e) => e.stopPropagation()}
				className={cn(
					"absolute z-30 w-max max-w-80 rounded-md border bg-popover text-popover-foreground shadow-md overscroll-contain p-1.5 pointer-events-auto",
					overlayAlignment(clampedLeft),
					placeBelow ? "mt-3" : "mb-3"
				)}
			>
				{isMulti && (
					<div className="flex items-center justify-between gap-2 px-2 pb-1 mb-1 border-b text-xs text-muted-foreground">
						<span>{t`${c.items.length} systems`}</span>
						<div className="flex items-center gap-1">
							{c.hasMultipleLocations && zoom < MAX_ZOOM && (
								<button
									type="button"
									onClick={() => zoomToMapPoint(c.x, c.y, Math.min(MAX_ZOOM, Math.max(zoom * 2, 3)))}
									className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
								>
									<ZoomInIcon className="size-3" />
									{t`Zoom in`}
								</button>
							)}
							{pinnedKey === c.key && (
								<button
									type="button"
									aria-label={t`Close`}
									onClick={() => {
										setPinnedKey(null)
										setHoveredKey(null)
									}}
									className="rounded p-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
								>
									<XIcon className="size-3.5" />
								</button>
							)}
						</div>
					</div>
				)}
				<div className="grid gap-0.5 max-h-56 overflow-y-auto overscroll-contain">
					{c.items.map((item) => renderSystemRow(item))}
				</div>
			</div>
		)
	}

	return (
		<div>
			<div className="relative w-full">
				<div
					ref={viewportRef}
					onClick={onBackgroundClick}
					onDoubleClick={onDoubleClick}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUpOrCancel}
					onPointerCancel={onPointerUpOrCancel}
					className={cn(
						"relative w-full aspect-[139/70] max-h-[min(42vh,440px)] min-h-[200px] overflow-hidden rounded-sm select-none touch-none overscroll-contain text-muted-foreground/30",
						zoom > MIN_ZOOM && (dragging ? "cursor-grabbing" : "cursor-grab")
					)}
				>
					<div
						className={cn(
							"relative w-full h-full origin-top-left",
							!dragging && "transition-transform duration-150 ease-out"
						)}
						style={{ transform: `translate(${pan.x * 100}%, ${pan.y * 100}%) scale(${zoom})` }}
					>
						<BaseMap />
						<svg viewBox={`0 0 ${W} ${H}`} className="absolute inset-0 w-full h-full">
							{clusters.map((c) => {
								const isActive = c.key === activeKey
								const dotR = (c.items.length > 1 ? 0.72 : 0.6) * markerScale
								const pulseR = (c.items.length > 1 ? 0.85 : 0.7) * markerScale
								const hitR = 2.0 * markerScale
								return (
									<g
										key={c.key}
										className="cursor-pointer"
										onMouseEnter={() => {
											if (!dragging && !pinnedKey) {
												cancelCloseTimer()
												setHoveredKey(c.key)
											}
										}}
										onClick={(e) => onClusterClick(e, c)}
									>
										{c.hasUp && <circle className="map-pulse" cx={c.x} cy={c.y} r={pulseR} fill={c.color} />}
										{isActive && (
											<circle
												cx={c.x}
												cy={c.y}
												r={dotR * 1.9}
												fill="none"
												stroke={c.color}
												strokeWidth={0.25 * markerScale}
												opacity={0.85}
											/>
										)}
										<circle cx={c.x} cy={c.y} r={dotR} fill={c.color} />
										<circle cx={c.x} cy={c.y} r={hitR} fill="transparent" />
										{c.items.length > 1 && (
											<text
												x={c.x}
												y={c.y - 1.15 * markerScale}
												textAnchor="middle"
												fontSize={1.85 * markerScale}
												fontWeight={600}
												className="fill-foreground pointer-events-none"
											>
												{c.items.length}
											</text>
										)}
									</g>
								)
							})}
						</svg>
					</div>

					{/* Zoom controls */}
					<div
						data-map-control
						onClick={(e) => e.stopPropagation()}
						className="absolute bottom-2 right-2 z-20 flex items-center gap-0.5 rounded-md border bg-background/85 backdrop-blur-xs p-0.5 shadow-xs text-foreground"
					>
						{zoom > MIN_ZOOM && (
							<span className="px-1.5 text-[11px] tabular-nums text-muted-foreground select-none">
								{zoom.toFixed(1)}x
							</span>
						)}
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-6"
							disabled={zoom >= MAX_ZOOM}
							aria-label={t`Zoom in`}
							title={t`Zoom in`}
							onClick={() => applyZoom(zoom * 1.6)}
						>
							<PlusIcon className="size-3.5" />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-6"
							disabled={zoom <= MIN_ZOOM}
							aria-label={t`Zoom out`}
							title={t`Zoom out`}
							onClick={() => applyZoom(zoom / 1.6)}
						>
							<MinusIcon className="size-3.5" />
						</Button>
						{zoom > MIN_ZOOM && (
							<Button
								type="button"
								variant="ghost"
								size="icon"
								className="size-6"
								aria-label={t`Reset view`}
								title={t`Reset view`}
								onClick={resetView}
							>
								<RotateCcwIcon className="size-3.5" />
							</Button>
						)}
					</div>
				</div>

				{/* Interactive hover/click popover rendered outside overflow-hidden so it never clips */}
				{activeCluster && !dragging && renderOverlay(activeCluster)}
			</div>

			{unlocated > 0 && (
				<p className="text-xs text-muted-foreground mt-1">{t`${unlocated} systems without location`}</p>
			)}
		</div>
	)
}
