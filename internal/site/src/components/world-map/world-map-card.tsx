import { useLingui } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import { ChevronUpIcon, GlobeIcon } from "lucide-react"
import { lazy, memo, Suspense, useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { SystemStatus } from "@/lib/enums"
import { resolveSystemLocation } from "@/lib/geo/resolve-location"
import { $mapOpen, $systems, toggleMapOpen } from "@/lib/stores"
import { cn } from "@/lib/utils"

const DottedWorldMap = lazy(() => import("./dotted-world-map"))

export default memo(function WorldMapCard() {
	const { t } = useLingui()
	const systems = useStore($systems)
	const open = useStore($mapOpen)
	const [hasOpened, setHasOpened] = useState(open)

	useEffect(() => {
		if (open) {
			setHasOpened(true)
		}
	}, [open])

	const { online, offline, regions } = useMemo(() => {
		let online = 0
		let offline = 0
		const countries = new Set<string>()
		for (const s of systems) {
			if (s.status === SystemStatus.Up) online++
			else if (s.status === SystemStatus.Down) offline++
			const c = resolveSystemLocation(s)?.country
			if (c) countries.add(c)
		}
		return { online, offline, regions: countries.size }
	}, [systems])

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
		>
			<div className="overflow-hidden">
				<Card className="px-4 py-3 sm:px-6">
					<div className="flex items-center justify-between gap-3">
						<span className="flex items-center gap-2 font-semibold">
							<GlobeIcon className="size-4 text-muted-foreground" />
							{t`Server Map`}
						</span>
						<span className="flex items-center gap-2 text-sm text-muted-foreground">
							<span className="hidden sm:inline">
								<span className="text-green-500">{online}</span> {t`online`} ·{" "}
								<span className="text-red-500">{offline}</span> {t`offline`} · {regions} {t`regions`}
							</span>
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
								<DottedWorldMap />
							</Suspense>
						</div>
					)}
				</Card>
			</div>
		</div>
	)
})
