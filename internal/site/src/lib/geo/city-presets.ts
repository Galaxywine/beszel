export type CityRegion = "cn" | "ap" | "na" | "eu" | "other"

export interface CityPreset {
	id: string
	label: string
	zh: string
	/** ISO 3166-1 alpha-2, uppercase */
	country: string
	region: CityRegion
	lat: number
	lon: number
	/** Extra search terms: airport codes, abbreviations, MJJ nicknames */
	aliases?: string
}

export const cityPresets: CityPreset[] = [
	// 中国大陆
	{ id: "beijing", label: "Beijing", zh: "北京", country: "CN", region: "cn", lat: 39.9042, lon: 116.4074, aliases: "bj pek bjs 华北" },
	{ id: "shanghai", label: "Shanghai", zh: "上海", country: "CN", region: "cn", lat: 31.2304, lon: 121.4737, aliases: "sh sha pvg 华东" },
	{ id: "guangzhou", label: "Guangzhou", zh: "广州", country: "CN", region: "cn", lat: 23.1291, lon: 113.2644, aliases: "gz can 华南 广东" },
	{ id: "shenzhen", label: "Shenzhen", zh: "深圳", country: "CN", region: "cn", lat: 22.5431, lon: 114.0579, aliases: "sz szx 华南 广东" },
	{ id: "hangzhou", label: "Hangzhou", zh: "杭州", country: "CN", region: "cn", lat: 30.2741, lon: 120.1551, aliases: "hz hgh 浙江 阿里云" },
	{ id: "nanjing", label: "Nanjing", zh: "南京", country: "CN", region: "cn", lat: 32.0603, lon: 118.7969, aliases: "nj nkg 江苏" },
	{ id: "zhangjiakou", label: "Zhangjiakou", zh: "张家口", country: "CN", region: "cn", lat: 40.7677, lon: 114.8863, aliases: "zjk 河北 华北" },
	{ id: "hohhot", label: "Hohhot", zh: "呼和浩特", country: "CN", region: "cn", lat: 40.8426, lon: 111.7492, aliases: "hhht het 内蒙" },
	{ id: "ulanchab", label: "Ulanqab", zh: "乌兰察布", country: "CN", region: "cn", lat: 40.9948, lon: 113.1326, aliases: "wlcb 内蒙" },
	{ id: "chengdu", label: "Chengdu", zh: "成都", country: "CN", region: "cn", lat: 30.5728, lon: 104.0668, aliases: "cd ctu 四川 西南" },
	{ id: "chongqing", label: "Chongqing", zh: "重庆", country: "CN", region: "cn", lat: 29.563, lon: 106.5516, aliases: "cq ckg 西南" },
	{ id: "qingdao", label: "Qingdao", zh: "青岛", country: "CN", region: "cn", lat: 36.0671, lon: 120.3826, aliases: "qd tao 山东" },
	{ id: "wuhan", label: "Wuhan", zh: "武汉", country: "CN", region: "cn", lat: 30.5928, lon: 114.3055, aliases: "wh wuh 湖北 华中" },
	{ id: "zhengzhou", label: "Zhengzhou", zh: "郑州", country: "CN", region: "cn", lat: 34.7466, lon: 113.6254, aliases: "zz cgo 河南" },
	{ id: "xian", label: "Xi'an", zh: "西安", country: "CN", region: "cn", lat: 34.3416, lon: 108.9398, aliases: "xa siy xiy 陕西 西北" },
	{ id: "xiamen", label: "Xiamen", zh: "厦门", country: "CN", region: "cn", lat: 24.4798, lon: 118.0894, aliases: "xm xmn 福建" },
	{ id: "suzhou", label: "Suzhou", zh: "苏州", country: "CN", region: "cn", lat: 31.2989, lon: 120.5853, aliases: "sz 江苏" },
	{ id: "tianjin", label: "Tianjin", zh: "天津", country: "CN", region: "cn", lat: 39.0842, lon: 117.201, aliases: "tj tsn" },
	{ id: "shenyang", label: "Shenyang", zh: "沈阳", country: "CN", region: "cn", lat: 41.8057, lon: 123.4315, aliases: "sy she 辽宁 东北" },
	{ id: "harbin", label: "Harbin", zh: "哈尔滨", country: "CN", region: "cn", lat: 45.8038, lon: 126.535, aliases: "heb hrb 黑龙江 东北" },

	// 港澳台 & 亚太
	{ id: "hongkong", label: "Hong Kong", zh: "香港", country: "HK", region: "ap", lat: 22.3193, lon: 114.1694, aliases: "hk hkg 港" },
	{ id: "macau", label: "Macau", zh: "澳门", country: "MO", region: "ap", lat: 22.1987, lon: 113.5439, aliases: "mo mfm" },
	{ id: "taipei", label: "Taipei", zh: "台北", country: "TW", region: "ap", lat: 25.033, lon: 121.5654, aliases: "tw tpe 台湾" },
	{ id: "tokyo", label: "Tokyo", zh: "东京", country: "JP", region: "ap", lat: 35.6762, lon: 139.6503, aliases: "jp tyo nrt hnd 日本" },
	{ id: "osaka", label: "Osaka", zh: "大阪", country: "JP", region: "ap", lat: 34.6937, lon: 135.5023, aliases: "jp kix osa 日本" },
	{ id: "seoul", label: "Seoul", zh: "首尔", country: "KR", region: "ap", lat: 37.5665, lon: 126.978, aliases: "kr icn sel 韩国 春川" },
	{ id: "singapore", label: "Singapore", zh: "新加坡", country: "SG", region: "ap", lat: 1.3521, lon: 103.8198, aliases: "sg sin 坡县 狮城" },
	{ id: "kualalumpur", label: "Kuala Lumpur", zh: "吉隆坡", country: "MY", region: "ap", lat: 3.139, lon: 101.6869, aliases: "my kul 马来" },
	{ id: "bangkok", label: "Bangkok", zh: "曼谷", country: "TH", region: "ap", lat: 13.7563, lon: 100.5018, aliases: "th bkk 泰国" },
	{ id: "jakarta", label: "Jakarta", zh: "雅加达", country: "ID", region: "ap", lat: -6.2088, lon: 106.8456, aliases: "id cgk 印尼" },
	{ id: "hochiminh", label: "Ho Chi Minh", zh: "胡志明市", country: "VN", region: "ap", lat: 10.8231, lon: 106.6297, aliases: "vn sgn 越南" },
	{ id: "manila", label: "Manila", zh: "马尼拉", country: "PH", region: "ap", lat: 14.5995, lon: 120.9842, aliases: "ph mnl 菲律宾" },
	{ id: "mumbai", label: "Mumbai", zh: "孟买", country: "IN", region: "ap", lat: 19.076, lon: 72.8777, aliases: "in bom 印度" },
	{ id: "sydney", label: "Sydney", zh: "悉尼", country: "AU", region: "ap", lat: -33.8688, lon: 151.2093, aliases: "au syd 澳洲 澳大利亚" },
	{ id: "melbourne", label: "Melbourne", zh: "墨尔本", country: "AU", region: "ap", lat: -37.8136, lon: 144.9631, aliases: "au mel 澳洲" },
	{ id: "auckland", label: "Auckland", zh: "奥克兰", country: "NZ", region: "ap", lat: -36.8485, lon: 174.7633, aliases: "nz akl 新西兰" },

	// 北美
	{ id: "losangeles", label: "Los Angeles", zh: "洛杉矶", country: "US", region: "na", lat: 34.0522, lon: -118.2437, aliases: "us la lax 美西 加州 9929 cn2" },
	{ id: "sanjose", label: "San Jose", zh: "圣何塞", country: "US", region: "na", lat: 37.3382, lon: -121.8863, aliases: "us sjc sv 硅谷 美西 旧金山" },
	{ id: "seattle", label: "Seattle", zh: "西雅图", country: "US", region: "na", lat: 47.6062, lon: -122.3321, aliases: "us sea 美西" },
	{ id: "phoenix", label: "Phoenix", zh: "凤凰城", country: "US", region: "na", lat: 33.4484, lon: -112.074, aliases: "us phx 美西" },
	{ id: "saltlakecity", label: "Salt Lake City", zh: "盐湖城", country: "US", region: "na", lat: 40.7608, lon: -111.891, aliases: "us slc 美西" },
	{ id: "dallas", label: "Dallas", zh: "达拉斯", country: "US", region: "na", lat: 32.7767, lon: -96.797, aliases: "us dfw dal 美中 德州" },
	{ id: "chicago", label: "Chicago", zh: "芝加哥", country: "US", region: "na", lat: 41.8781, lon: -87.6298, aliases: "us ord chi 美中" },
	{ id: "newyork", label: "New York", zh: "纽约", country: "US", region: "na", lat: 40.7128, lon: -74.006, aliases: "us ny nyc ewr jfk 美东 新泽西" },
	{ id: "ashburn", label: "Ashburn", zh: "阿什本", country: "US", region: "na", lat: 39.0438, lon: -77.4874, aliases: "us iad 弗吉尼亚 美东" },
	{ id: "atlanta", label: "Atlanta", zh: "亚特兰大", country: "US", region: "na", lat: 33.749, lon: -84.388, aliases: "us atl 美东" },
	{ id: "miami", label: "Miami", zh: "迈阿密", country: "US", region: "na", lat: 25.7617, lon: -80.1918, aliases: "us mia 美东 佛州" },
	{ id: "toronto", label: "Toronto", zh: "多伦多", country: "CA", region: "na", lat: 43.6532, lon: -79.3832, aliases: "ca yyz 加拿大" },
	{ id: "vancouver", label: "Vancouver", zh: "温哥华", country: "CA", region: "na", lat: 49.2827, lon: -123.1207, aliases: "ca yvr 加拿大" },
	{ id: "montreal", label: "Montreal", zh: "蒙特利尔", country: "CA", region: "na", lat: 45.5017, lon: -73.5673, aliases: "ca yul ovh 加拿大" },

	// 欧洲
	{ id: "london", label: "London", zh: "伦敦", country: "GB", region: "eu", lat: 51.5074, lon: -0.1278, aliases: "uk gb lhr lon 英国" },
	{ id: "frankfurt", label: "Frankfurt", zh: "法兰克福", country: "DE", region: "eu", lat: 50.1109, lon: 8.6821, aliases: "de fra 德国" },
	{ id: "falkenstein", label: "Falkenstein", zh: "法尔肯施泰因", country: "DE", region: "eu", lat: 50.4779, lon: 12.3713, aliases: "de fsn hetzner 德国" },
	{ id: "nuremberg", label: "Nuremberg", zh: "纽伦堡", country: "DE", region: "eu", lat: 49.4521, lon: 11.0767, aliases: "de nbg hetzner 德国" },
	{ id: "amsterdam", label: "Amsterdam", zh: "阿姆斯特丹", country: "NL", region: "eu", lat: 52.3676, lon: 4.9041, aliases: "nl ams 荷兰" },
	{ id: "paris", label: "Paris", zh: "巴黎", country: "FR", region: "eu", lat: 48.8566, lon: 2.3522, aliases: "fr cdg par 法国" },
	{ id: "luxembourg", label: "Luxembourg", zh: "卢森堡", country: "LU", region: "eu", lat: 49.6116, lon: 6.1319, aliases: "lu lux buyvm" },
	{ id: "zurich", label: "Zurich", zh: "苏黎世", country: "CH", region: "eu", lat: 47.3769, lon: 8.5417, aliases: "ch zrh 瑞士" },
	{ id: "vienna", label: "Vienna", zh: "维也纳", country: "AT", region: "eu", lat: 48.2082, lon: 16.3738, aliases: "at vie 奥地利" },
	{ id: "stockholm", label: "Stockholm", zh: "斯德哥尔摩", country: "SE", region: "eu", lat: 59.3293, lon: 18.0686, aliases: "se arn 瑞典" },
	{ id: "helsinki", label: "Helsinki", zh: "赫尔辛基", country: "FI", region: "eu", lat: 60.1699, lon: 24.9384, aliases: "fi hel hetzner 芬兰" },
	{ id: "warsaw", label: "Warsaw", zh: "华沙", country: "PL", region: "eu", lat: 52.2297, lon: 21.0122, aliases: "pl waw 波兰" },
	{ id: "dublin", label: "Dublin", zh: "都柏林", country: "IE", region: "eu", lat: 53.3498, lon: -6.2603, aliases: "ie dub 爱尔兰" },
	{ id: "madrid", label: "Madrid", zh: "马德里", country: "ES", region: "eu", lat: 40.4168, lon: -3.7038, aliases: "es mad 西班牙" },
	{ id: "milan", label: "Milan", zh: "米兰", country: "IT", region: "eu", lat: 45.4642, lon: 9.19, aliases: "it mil mxp 意大利" },
	{ id: "moscow", label: "Moscow", zh: "莫斯科", country: "RU", region: "eu", lat: 55.7558, lon: 37.6173, aliases: "ru mow svo 俄罗斯 俄" },
	{ id: "istanbul", label: "Istanbul", zh: "伊斯坦布尔", country: "TR", region: "eu", lat: 41.0082, lon: 28.9784, aliases: "tr ist 土耳其" },

	// 其他地区
	{ id: "dubai", label: "Dubai", zh: "迪拜", country: "AE", region: "other", lat: 25.2048, lon: 55.2708, aliases: "ae dxb 阿联酋 中东" },
	{ id: "saopaulo", label: "São Paulo", zh: "圣保罗", country: "BR", region: "other", lat: -23.5505, lon: -46.6333, aliases: "br gru 巴西 南美" },
	{ id: "santiago", label: "Santiago", zh: "圣地亚哥", country: "CL", region: "other", lat: -33.4489, lon: -70.6693, aliases: "cl scl 智利 南美" },
	{ id: "johannesburg", label: "Johannesburg", zh: "约翰内斯堡", country: "ZA", region: "other", lat: -26.2041, lon: 28.0473, aliases: "za jnb 南非 非洲" },
]

export const cityPresetById = new Map(cityPresets.map((c) => [c.id, c]))
export const cityPresetByLabel = new Map(cityPresets.map((c) => [c.label.toLowerCase(), c]))
