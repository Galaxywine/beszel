import type { Messages } from "@lingui/core"
import { i18n } from "@lingui/core"
import { t } from "@lingui/core/macro"
import { detect, fromNavigator, fromStorage } from "@lingui/detect-locale"
import languages from "@/lib/languages"
import { messages as enMessages } from "@/locales/en/en"
import { BatteryState } from "./enums"
import { $direction } from "./stores"

const rtlLanguages = new Set(["ar", "fa", "he"])

const worldMapZhHantFallback: Messages = {
	"2JHAKe": ["尚未設定靜態連線。"],
	"3LuXw7": ["靜態連線"],
	"484LKL": ["移除連線"],
	"6Aih4U": ["離線"],
	FmL7Nw: ["閒置 TCP"],
	"Ix+NNF": ["條監控"],
	Iy0Cuv: ["在系統之間手動新增隧道連線（例如 WireGuard 或 UDP）。受監控系統之間的即時 TCP 連線會自動顯示。"],
	"KLe+JD": ["目標系統"],
	NshwOF: ["條即時連線"],
	SenapS: ["標籤（選填，例如 WG）"],
	X82Lxh: ["活躍 TCP"],
	bVP7du: ["來源系統"],
	k0YhIn: ["靜態"],
	nKi1Ym: ["條即時 TCP"],
	o9OZQs: ["靜態連線"],
	te1LLn: ["已儲存在本機"],
	zZADOU: ["條靜態"],
	"0Xa99f": ["間隔"],
	"1beFif": ["探測失敗"],
	"7imIIC": ["海外網格"],
	"7nRnkz": ["啟用海外定時織網"],
	Ah7JCB: ["節點"],
	BskWMl: ["不可達"],
	BxJDKW: ["海外網格與節點角色"],
	FQbOVj: ["未返回中間跳資料。"],
	FerB0N: ["網格設定"],
	FxX1kX: ["30 分鐘"],
	GDvlUT: ["角色"],
	HgA0Gc: ["探測路徑"],
	INj0yM: ["配置節點拓樸角色與海外定時織網。僅「海外落地」節點允許加入海外網格。"],
	JAjpFY: ["網格對端"],
	KTSwab: ["活躍流量"],
	KYAjf3: ["隔離預設"],
	NhHZw0: ["推算"],
	O965GM: ["丟包"],
	R0AZXO: ["配置網格"],
	"SPX+rb": ["海外落地"],
	URmyfc: ["詳情"],
	VBIhUs: ["暫無網格對端"],
	X8xKvD: ["跨境肉盾"],
	"Xsf/Pt": ["15 分鐘"],
	XvjC4F: ["儲存中…"],
	YSY4GI: ["網格配置已儲存"],
	YVKvCW: ["條網格"],
	bCLmFt: ["繞路"],
	cF6b7K: ["儲存網格配置失敗"],
	cafNUb: ["加入網格"],
	fjTgod: ["正在探測路徑…"],
	jL9aa6: ["切換方向"],
	kGcYQ2: ["該探測已被安全策略攔截（例如：隔離節點或禁止大陸節點直探海外落地節點）。"],
	kUSh0h: ["路徑探測"],
	pkLl2r: ["60 分鐘"],
	qfvZrX: ["暫無海外網格連線"],
	qmseUK: ["重新探測"],
	tyq3cp: ["ASN / 骨幹"],
	"uV+IFP": ["大陸節點"],
	wJijgU: ["城市/地區"],
	xY9s5E: ["逾時"],
	uMrJrX: ["僅管理員"],
	yTMERE: ["安全策略攔截"],
}

// Fallback entries for newly added world-map keys before `lingui compile` runs.
// Compiled locale catalogs take precedence when present.
const worldMapFallback: Record<string, Messages> = {
	en: {
		"2JHAKe": ["No static links configured yet."],
		"3LuXw7": ["Static links"],
		"484LKL": ["Remove link"],
		"6Aih4U": ["Offline"],
		FmL7Nw: ["Idle TCP"],
		"Ix+NNF": ["monitor"],
		Iy0Cuv: [
			"Add manual tunnel links (such as WireGuard or UDP) between systems. Live TCP connections between monitored systems appear automatically.",
		],
		"KLe+JD": ["To system"],
		NshwOF: ["live"],
		SenapS: ["Label (optional, e.g. WG)"],
		X82Lxh: ["Live TCP"],
		bVP7du: ["From system"],
		k0YhIn: ["Static"],
		nKi1Ym: ["live TCP"],
		o9OZQs: ["Static Links"],
		te1LLn: ["Saved locally"],
		zZADOU: ["static"],
		"0Xa99f": ["Interval"],
		"1beFif": ["Probe failed"],
		"7imIIC": ["Overseas Mesh"],
		"7nRnkz": ["Enable scheduled overseas mesh"],
		Ah7JCB: ["Node"],
		BskWMl: ["Unreachable"],
		BxJDKW: ["Overseas Mesh & Node Roles"],
		FQbOVj: ["No intermediate hop data returned."],
		FerB0N: ["Mesh Settings"],
		FxX1kX: ["30 min"],
		GDvlUT: ["Role"],
		HgA0Gc: ["Trace"],
		INj0yM: [
			"Configure node topology roles and scheduled overseas mesh weaving. Only overseas exit nodes can join the mesh.",
		],
		JAjpFY: ["Mesh Peers"],
		KTSwab: ["Live Traffic"],
		KYAjf3: ["Isolated"],
		NhHZw0: ["inferred"],
		O965GM: ["Loss"],
		R0AZXO: ["Configure mesh"],
		"SPX+rb": ["Overseas Exit"],
		URmyfc: ["Details"],
		VBIhUs: ["No mesh peers"],
		X8xKvD: ["Relay Shield"],
		"Xsf/Pt": ["15 min"],
		XvjC4F: ["Saving..."],
		YSY4GI: ["Mesh configuration saved"],
		YVKvCW: ["mesh"],
		bCLmFt: ["Detour"],
		cF6b7K: ["Failed to save mesh configuration"],
		cafNUb: ["Join mesh"],
		fjTgod: ["Probing path..."],
		jL9aa6: ["Swap direction"],
		kGcYQ2: [
			"This probe was blocked by the security policy (e.g. isolated nodes or direct China-to-overseas probing is prohibited).",
		],
		kUSh0h: ["Path Trace"],
		pkLl2r: ["60 min"],
		qfvZrX: ["No overseas mesh links yet"],
		qmseUK: ["Re-probe"],
		tyq3cp: ["ASN / Backbone"],
		"uV+IFP": ["CN Edge"],
		wJijgU: ["Location"],
		xY9s5E: ["Timeout"],
		uMrJrX: ["Admin only"],
		yTMERE: ["Policy Blocked"],
	},
	"zh-CN": {
		"2JHAKe": ["尚未配置静态连线。"],
		"3LuXw7": ["静态连线"],
		"484LKL": ["移除连线"],
		"6Aih4U": ["离线"],
		FmL7Nw: ["空闲 TCP"],
		"Ix+NNF": ["条监控"],
		Iy0Cuv: ["在系统之间手动添加隧道连线（例如 WireGuard 或 UDP）。被监控系统之间的实时 TCP 连接会自动显示。"],
		"KLe+JD": ["目标系统"],
		NshwOF: ["条实时连接"],
		SenapS: ["标签（可选，如 WG）"],
		X82Lxh: ["活跃 TCP"],
		bVP7du: ["源系统"],
		k0YhIn: ["静态"],
		nKi1Ym: ["条实时 TCP"],
		o9OZQs: ["静态连线"],
		te1LLn: ["已保存在本地"],
		zZADOU: ["条静态"],
		"0Xa99f": ["间隔"],
		"1beFif": ["探测失败"],
		"7imIIC": ["海外网格"],
		"7nRnkz": ["启用海外定时织网"],
		Ah7JCB: ["节点"],
		BskWMl: ["不可达"],
		BxJDKW: ["海外网格与节点角色"],
		FQbOVj: ["未返回中间跳数据。"],
		FerB0N: ["网格设置"],
		FxX1kX: ["30 分钟"],
		GDvlUT: ["角色"],
		HgA0Gc: ["探测路径"],
		INj0yM: ["配置节点拓扑角色与海外定时织网。仅「海外落地」节点允许加入海外网格。"],
		JAjpFY: ["网格对端"],
		KTSwab: ["活跃流量"],
		KYAjf3: ["隔离默认"],
		NhHZw0: ["推算"],
		O965GM: ["丢包"],
		R0AZXO: ["配置网格"],
		"SPX+rb": ["海外落地"],
		URmyfc: ["详情"],
		VBIhUs: ["暂无网格对端"],
		X8xKvD: ["跨境肉盾"],
		"Xsf/Pt": ["15 分钟"],
		XvjC4F: ["保存中…"],
		YSY4GI: ["网格配置已保存"],
		YVKvCW: ["条网格"],
		bCLmFt: ["绕路"],
		cF6b7K: ["保存网格配置失败"],
		cafNUb: ["加入网格"],
		fjTgod: ["正在探测路径…"],
		jL9aa6: ["切换方向"],
		kGcYQ2: ["该探测已被安全策略拦截（例如：隔离节点或禁止大陆节点直探海外落地节点）。"],
		kUSh0h: ["路径探测"],
		pkLl2r: ["60 分钟"],
		qfvZrX: ["暂无海外网格连线"],
		qmseUK: ["重新探测"],
		tyq3cp: ["ASN / 骨干"],
		"uV+IFP": ["大陆节点"],
		wJijgU: ["城市/地区"],
		xY9s5E: ["超时"],
		uMrJrX: ["仅管理员"],
		yTMERE: ["安全策略拦截"],
	},
	zh: worldMapZhHantFallback,
	"zh-HK": worldMapZhHantFallback,
}

// activates locale
function activateLocale(locale: string, messages: Messages = enMessages) {
	const merged =
		locale === "en"
			? { ...worldMapFallback.en, ...messages }
			: { ...worldMapFallback.en, ...enMessages, ...messages, ...(worldMapFallback[locale] ?? {}) }
	i18n.load(locale, merged)
	i18n.activate(locale)
	document.documentElement.lang = locale
	localStorage.setItem("lang", locale)
	$direction.set(rtlLanguages.has(locale) ? "rtl" : "ltr")
}

// dynamically loads translations for the given locale
export async function dynamicActivate(locale: string) {
	if (locale === "en") {
		activateLocale(locale)
	} else {
		try {
			const { messages }: { messages: Messages } = await import(`../locales/${locale}/${locale}.ts`)
			activateLocale(locale, messages)
		} catch (error) {
			console.error(`Error loading ${locale}`, error)
			activateLocale("en")
		}
	}
}

export function getLocale() {
	// let locale = detect(fromUrl("lang"), fromStorage("lang"), fromNavigator(), "en")
	let locale = detect(fromStorage("lang"), fromNavigator(), "en")
	// log if dev
	if (import.meta.env.DEV) {
		console.log("detected locale", locale)
	}
	// handle zh variants
	if (locale?.startsWith("zh-")) {
		// map zh variants to zh-CN
		const zhVariantMap: Record<string, string> = {
			"zh-HK": "zh-HK",
			"zh-TW": "zh",
			"zh-MO": "zh",
			"zh-Hant": "zh",
		}
		return zhVariantMap[locale] || "zh-CN"
	}
	// handle pt-BR (other pt variants fall back to pt)
	if (locale === "pt-BR") {
		return locale
	}
	locale = (locale || "en").split("-")[0]
	// use en if locale is not in languages
	if (!languages.some((l) => l[0] === locale)) {
		locale = "en"
	}
	return locale
}

////////////////////////////////////////////////////////

export const batteryStateTranslations = {
	[BatteryState.Unknown]: () => t({ message: "Unknown", comment: "Context: Battery state" }),
	[BatteryState.Empty]: () => t({ message: "Empty", comment: "Context: Battery state" }),
	[BatteryState.Full]: () => t({ message: "Full", comment: "Context: Battery state" }),
	[BatteryState.Charging]: () => t({ message: "Charging", comment: "Context: Battery state" }),
	[BatteryState.Discharging]: () => t({ message: "Discharging", comment: "Context: Battery state" }),
	[BatteryState.Idle]: () => t({ message: "Idle", comment: "Context: Battery state" }),
} as const
