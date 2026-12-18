import { atom, computed, map, type ReadableAtom } from "nanostores"
import type { AlertMap, ChartTimes, MeshState, PeerLink, SystemRecord, UpdateInfo, UserSettings } from "@/types"
import { pb } from "./api"
import { Unit } from "./enums"

/** Default layout width. Used as fallback when user setting is unset. */
export const defaultLayoutWidth = 1600

/** Store if user is authenticated */
export const $authenticated = atom(pb.authStore.isValid)

/** Map of system records by name */
export const $allSystemsByName = map<Record<string, SystemRecord>>({})
/** Map of system records by id */
export const $allSystemsById = map<Record<string, SystemRecord>>({})
/** Map of up systems by id */
export const $upSystems = map<Record<string, SystemRecord>>({})
/** Map of down systems by id */
export const $downSystems = map<Record<string, SystemRecord>>({})
/** Map of paused systems by id */
export const $pausedSystems = map<Record<string, SystemRecord>>({})
/** List of all system records */
export const $systems: ReadableAtom<SystemRecord[]> = computed($allSystemsById, Object.values)
/** Whether any system has Proxmox VE monitoring configured (shows the Proxmox page link) */
export const $hasProxmox: ReadableAtom<boolean> = computed($systems, (systems) =>
	systems.some((system) => !!system.info?.pvc)
)
/** Whether the initial systems list has been fetched */
export const $systemsLoaded = atom(false)

/** Map of alert records by system id and alert name */
export const $alerts = map<AlertMap>({})

/** SSH public key */
export const $publicKey = atom("")

/** New version info if an update is available, otherwise undefined */
export const $newVersion = atom<UpdateInfo | undefined>()

/** Chart time period used when user settings don't provide one */
export const defaultChartTime: ChartTimes = "1h"

/** Chart time period */
export const $chartTime = atom<ChartTimes>(defaultChartTime)

/** Whether to display average or max chart values */
export const $maxValues = atom(false)

function readStoredBool(key: string, fallback: boolean): boolean {
	try {
		const raw = globalThis.localStorage?.getItem(key)
		if (raw === null || raw === undefined) return fallback
		const parsed = JSON.parse(raw)
		return typeof parsed === "boolean" ? parsed : fallback
	} catch {
		return fallback
	}
}

function writeStoredBool(key: string, value: boolean): void {
	try {
		globalThis.localStorage?.setItem(key, JSON.stringify(value))
	} catch {
		// Ignore quota / privacy mode errors
	}
}

const logTimestampsKey = "besz-log-ts"

/** Whether to show timestamps in Docker and systemd logs */
export const $showLogTimestamps = atom<boolean>(readStoredBool(logTimestampsKey, true))

export function toggleLogTimestamps() {
	const next = !$showLogTimestamps.get()
	$showLogTimestamps.set(next)
	writeStoredBool(logTimestampsKey, next)
}

const mapOpenKey = "besz-map-open"

/** Whether the server world map is visible on the home page */
export const $mapOpen = atom<boolean>(readStoredBool(mapOpenKey, true))

export function toggleMapOpen() {
	const next = !$mapOpen.get()
	$mapOpen.set(next)
	writeStoredBool(mapOpenKey, next)
}

export interface LivePeerSnapshot {
	pl?: PeerLink[]
	bb?: number
}

/** Live in-memory peer link & bandwidth overrides polled on demand while the world map is open */
export const $livePeers = map<Record<string, LivePeerSnapshot>>({})

export type MapMode = "traffic" | "mesh"

/** Current world map visualization mode: active live traffic vs overseas mesh */
export const $mapMode = atom<MapMode>("traffic")

/** Overseas mesh state (roles, schedule config, probed links) polled while the world map is open */
export const $meshState = atom<MeshState | null>(null)

// export const UserSettingsSchema = v.object({
// 	chartTime: v.picklist(["1h", "12h", "24h", "1w", "30d"]),
// 	emails: v.optional(v.array(v.pipe(v.string(), v.email())), [pb?.authStore?.record?.email ?? ""]),
// 	webhooks: v.optional(v.array(v.string())),
// 	colorWarn: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(100))),
// 	colorDanger: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(100))),
// 	unitTemp: v.optional(v.enum(Unit)),
// 	unitNet: v.optional(v.enum(Unit)),
// 	unitDisk: v.optional(v.enum(Unit)),
// })

/** User settings */
export const $userSettings = map<UserSettings>({
	chartTime: defaultChartTime,
	emails: [pb.authStore.record?.email || ""],
	unitNet: Unit.Bytes,
	unitTemp: Unit.Celsius,
})

/** Chart time period stored in user settings, or the default if it's missing */
export function getUserChartTime(settings: UserSettings = $userSettings.get()): ChartTimes {
	return settings.chartTime || defaultChartTime
}

/**
 * Apply settings loaded from the database, including the default chart time.
 * Other settings writes don't touch $chartTime so they can't reset the active chart range.
 */
export function hydrateUserSettings(settings: UserSettings) {
	$userSettings.set(settings)
	$chartTime.set(getUserChartTime(settings))
}

/** Container chart filter */
export const $containerFilter = atom("")

/** Proxmox guest chart filter */
export const $proxmoxFilter = atom("")

/** Temperature chart filter */
export const $temperatureFilter = atom("")

/** Filter for network monitor charts (compare page and per-system monitor charts) */
export const $monitorFilter = atom("")

/** Fan-speed chart filter */
export const $fanFilter = atom("")

/** Fallback copy to clipboard dialog content */
export const $copyContent = atom("")

/** Direction for localization */
export const $direction = atom<"ltr" | "rtl">("ltr")
