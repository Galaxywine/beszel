import "flag-icons/css/flag-icons.min.css"
import { useLingui } from "@lingui/react/macro"
import { CheckIcon, ChevronsUpDownIcon, GlobeIcon, MapPinIcon, XIcon } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Input } from "@/components/ui/input"
import { cityPresetByLabel, cityPresets, type CityPreset, type CityRegion } from "@/lib/geo/city-presets"

export interface LocationValue {
	loc_country: string
	loc_city: string
	loc_lat: number
	loc_lon: number
}

export const EMPTY_LOCATION: LocationValue = {
	loc_country: "",
	loc_city: "",
	loc_lat: 0,
	loc_lon: 0,
}

export interface AutoGeoInfo {
	country?: string
	city?: string
	lat?: number
	lon?: number
}

interface LocationPickerProps {
	id?: string
	value: LocationValue
	onChange: (value: LocationValue) => void
	autoGeo?: AutoGeoInfo
}

const REGION_ORDER: CityRegion[] = ["cn", "ap", "na", "eu", "other"]

function isManual(v: LocationValue) {
	return Boolean(v.loc_country || v.loc_city || v.loc_lat || v.loc_lon)
}

function matchPreset(v: LocationValue): CityPreset | undefined {
	if (!v.loc_city) return undefined
	const p = cityPresetByLabel.get(v.loc_city.toLowerCase())
	if (p && Math.abs(p.lat - v.loc_lat) < 0.05 && Math.abs(p.lon - v.loc_lon) < 0.05) {
		return p
	}
	return undefined
}

export function LocationPicker({ id, value, onChange, autoGeo }: LocationPickerProps) {
	const { t, i18n } = useLingui()
	const isZh = i18n.locale.toLowerCase().startsWith("zh")

	const [open, setOpen] = useState(false)
	const [search, setSearch] = useState("")
	const manual = isManual(value)
	const matchedPreset = useMemo(() => matchPreset(value), [value])
	const [customOpen, setCustomOpen] = useState(() => manual && !matchedPreset)

	// Local text states for custom coordinates editing (allows typing "-" or partial decimals)
	const [latText, setLatText] = useState(() => (value.loc_lat ? String(value.loc_lat) : ""))
	const [lonText, setLonText] = useState(() => (value.loc_lon ? String(value.loc_lon) : ""))

	const containerRef = useRef<HTMLDivElement>(null)

	useEffect(() => {
		if (!open) return
		const onMouseDown = (e: MouseEvent) => {
			if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
				setOpen(false)
			}
		}
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation()
				setOpen(false)
			}
		}
		document.addEventListener("mousedown", onMouseDown)
		document.addEventListener("keydown", onKeyDown, true)
		return () => {
			document.removeEventListener("mousedown", onMouseDown)
			document.removeEventListener("keydown", onKeyDown, true)
		}
	}, [open])

	const regionLabels: Record<CityRegion, string> = useMemo(
		() => ({
			cn: t`Mainland China`,
			ap: t`Asia Pacific`,
			na: t`North America`,
			eu: t`Europe`,
			other: t`Other Regions`,
		}),
		[t]
	)

	const groupedPresets = useMemo(() => {
		const map = new Map<CityRegion, CityPreset[]>()
		for (const r of REGION_ORDER) map.set(r, [])
		for (const c of cityPresets) map.get(c.region)?.push(c)
		return REGION_ORDER.map((r) => ({ region: r, items: map.get(r) ?? [] }))
	}, [])

	const selectAuto = () => {
		onChange(EMPTY_LOCATION)
		setLatText("")
		setLonText("")
		setCustomOpen(false)
		setOpen(false)
		setSearch("")
	}

	const selectPreset = (c: CityPreset) => {
		onChange({
			loc_country: c.country,
			loc_city: c.label,
			loc_lat: c.lat,
			loc_lon: c.lon,
		})
		setLatText(String(c.lat))
		setLonText(String(c.lon))
		setCustomOpen(false)
		setOpen(false)
		setSearch("")
	}

	const openCustomWithCity = (cityName?: string) => {
		if (cityName && cityName.trim()) {
			onChange({
				...value,
				loc_city: cityName.trim().slice(0, 64),
			})
		}
		setCustomOpen(true)
		setOpen(false)
		setSearch("")
	}

	const handleLatChange = (raw: string) => {
		// Allow pasting "lat, lon" directly into the latitude box
		const pair = raw.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)\s*$/)
		if (pair) {
			const lat = Math.max(-90, Math.min(90, Number.parseFloat(pair[1])))
			const lon = Math.max(-180, Math.min(180, Number.parseFloat(pair[2])))
			setLatText(String(lat))
			setLonText(String(lon))
			onChange({ ...value, loc_lat: lat, loc_lon: lon })
			return
		}
		setLatText(raw)
		const n = Number.parseFloat(raw)
		if (!Number.isNaN(n)) {
			onChange({ ...value, loc_lat: Math.max(-90, Math.min(90, n)) })
		} else if (raw.trim() === "") {
			onChange({ ...value, loc_lat: 0 })
		}
	}

	const handleLonChange = (raw: string) => {
		setLonText(raw)
		const n = Number.parseFloat(raw)
		if (!Number.isNaN(n)) {
			onChange({ ...value, loc_lon: Math.max(-180, Math.min(180, n)) })
		} else if (raw.trim() === "") {
			onChange({ ...value, loc_lon: 0 })
		}
	}

	const autoDetectedLabel = useMemo(() => {
		if (!autoGeo?.country) return ""
		const cc = autoGeo.country.toUpperCase()
		return autoGeo.city ? `${cc} · ${autoGeo.city}` : cc
	}, [autoGeo])

	const triggerDisplay = () => {
		if (!manual) {
			return (
				<span className="flex items-center gap-2 truncate">
					<GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="truncate">{t`Auto (GeoIP)`}</span>
					{autoDetectedLabel && (
						<span className="flex items-center gap-1 text-xs text-muted-foreground truncate">
							· <span className={`fi fi-${autoGeo!.country!.toLowerCase()} shrink-0`} />
							<span className="truncate">{autoGeo!.city || autoGeo!.country}</span>
						</span>
					)}
				</span>
			)
		}
		const cc = (value.loc_country || autoGeo?.country || "").toLowerCase()
		const label = matchedPreset
			? isZh
				? `${matchedPreset.zh} · ${matchedPreset.label}`
				: matchedPreset.label
			: value.loc_city || value.loc_country || `${value.loc_lat.toFixed(2)}, ${value.loc_lon.toFixed(2)}`
		return (
			<span className="flex items-center gap-2 truncate">
				{cc ? <span className={`fi fi-${cc} shrink-0`} /> : <MapPinIcon className="size-3.5 shrink-0 text-muted-foreground" />}
				<span className="truncate">{label}</span>
			</span>
		)
	}

	return (
		<div ref={containerRef} className="relative w-full">
			<div className="flex items-center gap-1.5">
				<Button
					id={id}
					type="button"
					variant="outline"
					role="combobox"
					aria-expanded={open}
					onClick={() => setOpen((o) => !o)}
					className="w-full justify-between font-normal px-3 h-10 bg-background hover:bg-accent/50"
				>
					{triggerDisplay()}
					<ChevronsUpDownIcon className="size-4 shrink-0 opacity-50 ms-2" />
				</Button>
				{manual && (
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label={t`Auto (GeoIP)`}
						title={t`Auto (GeoIP)`}
						onClick={selectAuto}
						className="size-9 shrink-0 text-muted-foreground hover:text-foreground"
					>
						<XIcon className="size-4" />
					</Button>
				)}
			</div>

			{open && (
				<div className="absolute left-0 right-0 top-full z-50 mt-1 rounded-md border bg-popover text-popover-foreground shadow-lg overflow-hidden">
					<Command shouldFilter>
						<CommandInput
							autoFocus
							value={search}
							onValueChange={setSearch}
							placeholder={t`Search city, country, or code...`}
						/>
						<CommandList className="max-h-60">
							<CommandEmpty className="py-4 px-3 text-center text-sm">
								<p className="text-muted-foreground mb-2">{t`No matching city preset.`}</p>
								<Button type="button" variant="outline" size="sm" onClick={() => openCustomWithCity(search)}>
									<MapPinIcon className="size-3.5 me-1.5" />
									{search.trim() ? t`Use custom "${search.trim()}"` : t`Custom coordinates`}
								</Button>
							</CommandEmpty>

							<CommandGroup>
								<CommandItem value="auto geoip 自动 自动定位" onSelect={selectAuto} className="gap-2">
									<GlobeIcon className="size-4 shrink-0 text-muted-foreground" />
									<div className="flex-1 min-w-0">
										<div className="text-sm">{t`Auto (GeoIP)`}</div>
										{autoDetectedLabel && (
											<div className="text-xs text-muted-foreground flex items-center gap-1">
												<span className={`fi fi-${autoGeo!.country!.toLowerCase()}`} />
												<span>{autoDetectedLabel}</span>
											</div>
										)}
									</div>
									{!manual && <CheckIcon className="size-4 shrink-0" />}
								</CommandItem>
							</CommandGroup>

							{groupedPresets.map(({ region, items }) => (
								<CommandGroup key={region} heading={regionLabels[region]}>
									{items.map((c) => {
										const selected = matchedPreset?.id === c.id
										return (
											<CommandItem
												key={c.id}
												value={`${c.zh} ${c.label} ${c.country} ${c.aliases ?? ""}`}
												onSelect={() => selectPreset(c)}
												className="gap-2"
											>
												<span className={`fi fi-${c.country.toLowerCase()} shrink-0`} />
												<span className="flex-1 truncate">
													{isZh ? `${c.zh} · ${c.label}` : c.label}
												</span>
												<span className="text-xs text-muted-foreground">{c.country}</span>
												{selected && <CheckIcon className="size-4 shrink-0" />}
											</CommandItem>
										)
									})}
								</CommandGroup>
							))}
						</CommandList>

						<div className="border-t p-1.5 bg-muted/30">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="w-full justify-start text-xs text-muted-foreground hover:text-foreground h-7"
								onClick={() => openCustomWithCity()}
							>
								<MapPinIcon className="size-3.5 me-1.5" />
								{t`Custom city / coordinates...`}
							</Button>
						</div>
					</Command>
				</div>
			)}

			{customOpen && (
				<div className="mt-2 rounded-md border bg-muted/30 p-2.5 grid gap-2">
					<div className="flex items-center justify-between text-xs text-muted-foreground">
						<span>{t`Custom coordinates`}</span>
						<button
							type="button"
							onClick={() => setCustomOpen(false)}
							className="hover:text-foreground transition-colors cursor-pointer"
						>
							<XIcon className="size-3.5" />
						</button>
					</div>
					<div className="grid grid-cols-[5rem_1fr] gap-2">
						<Input
							placeholder="CN"
							maxLength={2}
							value={value.loc_country}
							onChange={(e) => onChange({ ...value, loc_country: e.target.value.toUpperCase().slice(0, 2) })}
							className="h-8 text-xs uppercase"
							aria-label={t`Country code`}
						/>
						<Input
							placeholder={t`City name`}
							maxLength={64}
							value={value.loc_city}
							onChange={(e) => onChange({ ...value, loc_city: e.target.value })}
							className="h-8 text-xs"
							aria-label={t`City name`}
						/>
					</div>
					<div className="grid grid-cols-2 gap-2">
						<Input
							placeholder={t`Lat (or paste "lat, lon")`}
							value={latText}
							onChange={(e) => handleLatChange(e.target.value)}
							className="h-8 text-xs tabular-nums"
							aria-label={t`Latitude`}
						/>
						<Input
							placeholder={t`Longitude`}
							value={lonText}
							onChange={(e) => handleLonChange(e.target.value)}
							className="h-8 text-xs tabular-nums"
							aria-label={t`Longitude`}
						/>
					</div>
				</div>
			)}
		</div>
	)
}
