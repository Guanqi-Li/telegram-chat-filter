export type Line = { text: string; href: string | null }
export type RecordItem = { lines: Line[]; warehouseHref: string | null }
export type Filter = { id: string; name: string; keywords: string }
export type Row = { id: string; warehouse: string; content: string; href: string | null; resting: boolean }
export const object = (v: unknown): v is { [key: string]: unknown } => v !== null && typeof v === "object" && !Array.isArray(v)
const web = (v: unknown): v is string => typeof v === "string" && /^https?:\/\//i.test(v)
function flatten(v: unknown): string {
  if (v == null) return ""
  if (typeof v === "string") return v
  if (Array.isArray(v)) return v.map(x => typeof x === "string" ? x : object(x) ? String(x.text ?? "") : "").join("")
  return String(v)
}
function href(v: unknown): string | null {
  for (const part of Array.isArray(v) ? v : [v]) {
    if (object(part) && web(part.href)) return part.href
    const text = object(part) ? part.text : part
    if (typeof text === "string") {
      const match = /https?:\/\/[^\s<>\"]+/i.exec(text)
      if (match) return match[0].replace(/[.,;，。；）)\]}]+$/, "")
    }
  }
  return null
}
export function linkedLines(value: unknown): Line[] {
  let plain = ""
  const spans: { start: number; end: number; href: string }[] = []
  for (const chunk of Array.isArray(value) ? value : [value]) {
    const text = flatten(object(chunk) ? [chunk] : chunk)
    const start = plain.length
    plain += text
    const url = object(chunk) ? href([chunk]) : null
    if (url && text) spans.push({ start, end: plain.length, href: url })
  }
  const result: Line[] = []
  let offset = 0
  for (const raw of plain.match(/[^\r\n\v\f\x85\u2028\u2029]*(?:\r\n|[\r\n\v\f\x85\u2028\u2029]|$)/g) ?? []) {
    const end = offset + raw.length
    if (raw.trim()) result.push({ text: raw.trim(), href: spans.find(s => s.start < end && s.end > offset)?.href ?? href(raw) })
    offset = end
  }
  return result
}
const CHANNEL_TYPES = new Set(["private_channel", "public_channel", "private_supergroup", "public_supergroup"])
const positiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0
const channelIdOf = (chat: unknown): number | null => object(chat) && typeof chat.type === "string" && CHANNEL_TYPES.has(chat.type) && positiveInt(chat.id) ? chat.id : null
const messageHref = (msg: { [key: string]: unknown }, cid: number | null): string | null => cid !== null && positiveInt(msg.id) ? `https://t.me/c/${cid}/${msg.id}` : null

export function parseMessages(source: string): RecordItem[] {
  let data: unknown
  try { data = JSON.parse(source.replace(/^\uFEFF/, "")) } catch { throw new Error("JSON 格式有误，请选择 Telegram 导出的 JSON 文件。") }
  const entries: [unknown, number | null][] = []
  if (Array.isArray(data)) {
    for (const msg of data) entries.push([msg, null])
  } else if (object(data) && "messages" in data) {
    if (!Array.isArray(data.messages)) throw new Error("messages 必须是列表。")
    const cid = channelIdOf(data)
    for (const msg of data.messages) entries.push([msg, cid])
  } else if (object(data) && object(data.chats)) {
    if (!Array.isArray(data.chats.list)) throw new Error("chats.list 必须是列表。")
    for (const chat of data.chats.list) {
      if (!object(chat)) continue
      const items = chat.messages ?? []
      if (!Array.isArray(items)) throw new Error("聊天中的 messages 必须是列表。")
      const cid = channelIdOf(chat)
      for (const msg of items) entries.push([msg, cid])
    }
  } else throw new Error("不支持的 JSON 结构，请选择 Telegram 消息导出文件。")
  const named = new Map<string, Set<string>>()
  for (const [msg] of entries) {
    if (!object(msg)) continue
    if (Array.isArray(msg.text)) {
      for (const entity of msg.text) {
        if (!object(entity) || entity.type !== "text_link" || typeof entity.text !== "string") continue
        const url = href([entity]), name = entity.text.trim()
        if (url && name) { if (!named.has(name)) named.set(name, new Set()); named.get(name)!.add(url) }
      }
    }
    if (Array.isArray(msg.inline_bot_buttons)) {
      for (const row of msg.inline_bot_buttons) {
        if (!Array.isArray(row)) continue
        for (const btn of row) {
          if (!object(btn) || btn.type !== "url" || typeof btn.text !== "string" || !web(btn.data)) continue
          const name = btn.text.trim()
          if (name) { if (!named.has(name)) named.set(name, new Set()); named.get(name)!.add(btn.data) }
        }
      }
    }
  }
  const candidates = [...named.keys()].sort((a, b) => [...b].length - [...a].length)
  const records: RecordItem[] = []
  for (const [msg, cid] of entries) {
    if (!object(msg)) continue
    const lines = linkedLines(msg.text ?? "")
    if (!lines.length) continue
    let warehouseHref = messageHref(msg, cid)
    if (!warehouseHref) {
      const matching = candidates.filter(name => lines[0].text.includes(name))
      const urls = new Set<string>()
      if (matching.length) for (const name of matching) {
        if ([...name].length !== [...matching[0]].length) break
        for (const url of named.get(name)!) urls.add(url)
      }
      warehouseHref = urls.size === 1 ? [...urls][0] : null
    }
    records.push({ lines, warehouseHref })
  }
  return records
}
// Python-compatible Unicode case folding; generated from Unicode data.
const CASE_FOLD: { [key: string]: string } = {"\u00b5":"\u03bc","\u00df":"ss","\u0149":"\u02bcn","\u017f":"s","\u01f0":"j\u030c","\u0345":"\u03b9","\u0390":"\u03b9\u0308\u0301","\u03b0":"\u03c5\u0308\u0301","\u03c2":"\u03c3","\u03d0":"\u03b2","\u03d1":"\u03b8","\u03d5":"\u03c6","\u03d6":"\u03c0","\u03f0":"\u03ba","\u03f1":"\u03c1","\u03f5":"\u03b5","\u0587":"\u0565\u0582","\u13a0":"\u13a0","\u13a1":"\u13a1","\u13a2":"\u13a2","\u13a3":"\u13a3","\u13a4":"\u13a4","\u13a5":"\u13a5","\u13a6":"\u13a6","\u13a7":"\u13a7","\u13a8":"\u13a8","\u13a9":"\u13a9","\u13aa":"\u13aa","\u13ab":"\u13ab","\u13ac":"\u13ac","\u13ad":"\u13ad","\u13ae":"\u13ae","\u13af":"\u13af","\u13b0":"\u13b0","\u13b1":"\u13b1","\u13b2":"\u13b2","\u13b3":"\u13b3","\u13b4":"\u13b4","\u13b5":"\u13b5","\u13b6":"\u13b6","\u13b7":"\u13b7","\u13b8":"\u13b8","\u13b9":"\u13b9","\u13ba":"\u13ba","\u13bb":"\u13bb","\u13bc":"\u13bc","\u13bd":"\u13bd","\u13be":"\u13be","\u13bf":"\u13bf","\u13c0":"\u13c0","\u13c1":"\u13c1","\u13c2":"\u13c2","\u13c3":"\u13c3","\u13c4":"\u13c4","\u13c5":"\u13c5","\u13c6":"\u13c6","\u13c7":"\u13c7","\u13c8":"\u13c8","\u13c9":"\u13c9","\u13ca":"\u13ca","\u13cb":"\u13cb","\u13cc":"\u13cc","\u13cd":"\u13cd","\u13ce":"\u13ce","\u13cf":"\u13cf","\u13d0":"\u13d0","\u13d1":"\u13d1","\u13d2":"\u13d2","\u13d3":"\u13d3","\u13d4":"\u13d4","\u13d5":"\u13d5","\u13d6":"\u13d6","\u13d7":"\u13d7","\u13d8":"\u13d8","\u13d9":"\u13d9","\u13da":"\u13da","\u13db":"\u13db","\u13dc":"\u13dc","\u13dd":"\u13dd","\u13de":"\u13de","\u13df":"\u13df","\u13e0":"\u13e0","\u13e1":"\u13e1","\u13e2":"\u13e2","\u13e3":"\u13e3","\u13e4":"\u13e4","\u13e5":"\u13e5","\u13e6":"\u13e6","\u13e7":"\u13e7","\u13e8":"\u13e8","\u13e9":"\u13e9","\u13ea":"\u13ea","\u13eb":"\u13eb","\u13ec":"\u13ec","\u13ed":"\u13ed","\u13ee":"\u13ee","\u13ef":"\u13ef","\u13f0":"\u13f0","\u13f1":"\u13f1","\u13f2":"\u13f2","\u13f3":"\u13f3","\u13f4":"\u13f4","\u13f5":"\u13f5","\u13f8":"\u13f0","\u13f9":"\u13f1","\u13fa":"\u13f2","\u13fb":"\u13f3","\u13fc":"\u13f4","\u13fd":"\u13f5","\u1c80":"\u0432","\u1c81":"\u0434","\u1c82":"\u043e","\u1c83":"\u0441","\u1c84":"\u0442","\u1c85":"\u0442","\u1c86":"\u044a","\u1c87":"\u0463","\u1c88":"\ua64b","\u1e96":"h\u0331","\u1e97":"t\u0308","\u1e98":"w\u030a","\u1e99":"y\u030a","\u1e9a":"a\u02be","\u1e9b":"\u1e61","\u1e9e":"ss","\u1f50":"\u03c5\u0313","\u1f52":"\u03c5\u0313\u0300","\u1f54":"\u03c5\u0313\u0301","\u1f56":"\u03c5\u0313\u0342","\u1f80":"\u1f00\u03b9","\u1f81":"\u1f01\u03b9","\u1f82":"\u1f02\u03b9","\u1f83":"\u1f03\u03b9","\u1f84":"\u1f04\u03b9","\u1f85":"\u1f05\u03b9","\u1f86":"\u1f06\u03b9","\u1f87":"\u1f07\u03b9","\u1f88":"\u1f00\u03b9","\u1f89":"\u1f01\u03b9","\u1f8a":"\u1f02\u03b9","\u1f8b":"\u1f03\u03b9","\u1f8c":"\u1f04\u03b9","\u1f8d":"\u1f05\u03b9","\u1f8e":"\u1f06\u03b9","\u1f8f":"\u1f07\u03b9","\u1f90":"\u1f20\u03b9","\u1f91":"\u1f21\u03b9","\u1f92":"\u1f22\u03b9","\u1f93":"\u1f23\u03b9","\u1f94":"\u1f24\u03b9","\u1f95":"\u1f25\u03b9","\u1f96":"\u1f26\u03b9","\u1f97":"\u1f27\u03b9","\u1f98":"\u1f20\u03b9","\u1f99":"\u1f21\u03b9","\u1f9a":"\u1f22\u03b9","\u1f9b":"\u1f23\u03b9","\u1f9c":"\u1f24\u03b9","\u1f9d":"\u1f25\u03b9","\u1f9e":"\u1f26\u03b9","\u1f9f":"\u1f27\u03b9","\u1fa0":"\u1f60\u03b9","\u1fa1":"\u1f61\u03b9","\u1fa2":"\u1f62\u03b9","\u1fa3":"\u1f63\u03b9","\u1fa4":"\u1f64\u03b9","\u1fa5":"\u1f65\u03b9","\u1fa6":"\u1f66\u03b9","\u1fa7":"\u1f67\u03b9","\u1fa8":"\u1f60\u03b9","\u1fa9":"\u1f61\u03b9","\u1faa":"\u1f62\u03b9","\u1fab":"\u1f63\u03b9","\u1fac":"\u1f64\u03b9","\u1fad":"\u1f65\u03b9","\u1fae":"\u1f66\u03b9","\u1faf":"\u1f67\u03b9","\u1fb2":"\u1f70\u03b9","\u1fb3":"\u03b1\u03b9","\u1fb4":"\u03ac\u03b9","\u1fb6":"\u03b1\u0342","\u1fb7":"\u03b1\u0342\u03b9","\u1fbc":"\u03b1\u03b9","\u1fbe":"\u03b9","\u1fc2":"\u1f74\u03b9","\u1fc3":"\u03b7\u03b9","\u1fc4":"\u03ae\u03b9","\u1fc6":"\u03b7\u0342","\u1fc7":"\u03b7\u0342\u03b9","\u1fcc":"\u03b7\u03b9","\u1fd2":"\u03b9\u0308\u0300","\u1fd3":"\u03b9\u0308\u0301","\u1fd6":"\u03b9\u0342","\u1fd7":"\u03b9\u0308\u0342","\u1fe2":"\u03c5\u0308\u0300","\u1fe3":"\u03c5\u0308\u0301","\u1fe4":"\u03c1\u0313","\u1fe6":"\u03c5\u0342","\u1fe7":"\u03c5\u0308\u0342","\u1ff2":"\u1f7c\u03b9","\u1ff3":"\u03c9\u03b9","\u1ff4":"\u03ce\u03b9","\u1ff6":"\u03c9\u0342","\u1ff7":"\u03c9\u0342\u03b9","\u1ffc":"\u03c9\u03b9","\uab70":"\u13a0","\uab71":"\u13a1","\uab72":"\u13a2","\uab73":"\u13a3","\uab74":"\u13a4","\uab75":"\u13a5","\uab76":"\u13a6","\uab77":"\u13a7","\uab78":"\u13a8","\uab79":"\u13a9","\uab7a":"\u13aa","\uab7b":"\u13ab","\uab7c":"\u13ac","\uab7d":"\u13ad","\uab7e":"\u13ae","\uab7f":"\u13af","\uab80":"\u13b0","\uab81":"\u13b1","\uab82":"\u13b2","\uab83":"\u13b3","\uab84":"\u13b4","\uab85":"\u13b5","\uab86":"\u13b6","\uab87":"\u13b7","\uab88":"\u13b8","\uab89":"\u13b9","\uab8a":"\u13ba","\uab8b":"\u13bb","\uab8c":"\u13bc","\uab8d":"\u13bd","\uab8e":"\u13be","\uab8f":"\u13bf","\uab90":"\u13c0","\uab91":"\u13c1","\uab92":"\u13c2","\uab93":"\u13c3","\uab94":"\u13c4","\uab95":"\u13c5","\uab96":"\u13c6","\uab97":"\u13c7","\uab98":"\u13c8","\uab99":"\u13c9","\uab9a":"\u13ca","\uab9b":"\u13cb","\uab9c":"\u13cc","\uab9d":"\u13cd","\uab9e":"\u13ce","\uab9f":"\u13cf","\uaba0":"\u13d0","\uaba1":"\u13d1","\uaba2":"\u13d2","\uaba3":"\u13d3","\uaba4":"\u13d4","\uaba5":"\u13d5","\uaba6":"\u13d6","\uaba7":"\u13d7","\uaba8":"\u13d8","\uaba9":"\u13d9","\uabaa":"\u13da","\uabab":"\u13db","\uabac":"\u13dc","\uabad":"\u13dd","\uabae":"\u13de","\uabaf":"\u13df","\uabb0":"\u13e0","\uabb1":"\u13e1","\uabb2":"\u13e2","\uabb3":"\u13e3","\uabb4":"\u13e4","\uabb5":"\u13e5","\uabb6":"\u13e6","\uabb7":"\u13e7","\uabb8":"\u13e8","\uabb9":"\u13e9","\uabba":"\u13ea","\uabbb":"\u13eb","\uabbc":"\u13ec","\uabbd":"\u13ed","\uabbe":"\u13ee","\uabbf":"\u13ef","\ufb00":"ff","\ufb01":"fi","\ufb02":"fl","\ufb03":"ffi","\ufb04":"ffl","\ufb05":"st","\ufb06":"st","\ufb13":"\u0574\u0576","\ufb14":"\u0574\u0565","\ufb15":"\u0574\u056b","\ufb16":"\u057e\u0576","\ufb17":"\u0574\u056d"}
const fold = (s: string) => Array.from(s, c => CASE_FOLD[c] ?? c.toLowerCase()).join("")
export function filterRows(records: RecordItem[], keywords: string): { rows: Row[]; hits: number } {
  const keys = keywords.trim().split(/\s+/).filter(Boolean).map(fold)
  // Ignore spaces when matching, so "你好" also matches "你 好" / "你　好".
  // Punctuation and newlines are kept as-is.
  const despaced = (text: string) => fold(text).replace(/[ \t\u3000]/g, "")
  const matches = (text: string) => !keys.length || keys.some(k => despaced(text).includes(k))
  const rows: Row[] = []
  let hits = 0
  records.forEach((rec, index) => {
    const [first, ...rest] = rec.lines
    if (!first) return
    const selected = rest.filter(line => matches(line.text))
    if (!matches(first.text) && !selected.length) return
    hits++
    ;(selected.length ? selected : [null]).forEach((line, i) => rows.push({
      id: `${index}:${i}`, warehouse: first.text, content: line?.text ?? "",
      href: rec.warehouseHref || line?.href || first.href, resting: first.text.includes("休息")
    }))
  })
  return { rows, hits }
}
export function telegramDeepLink(url: string): string | null {
  const match = /^https?:\/\/t\.me\/c\/(\d+)\/(\d+)\/?$/i.exec(url)
  return match ? `tg://privatepost?channel=${match[1]}&post=${match[2]}` : null
}
export function readFilters(value: unknown): Filter[] {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.filters)) throw new Error("筛选配置格式或版本不受支持。")
  if (!value.filters.every(f => object(f) && typeof f.id === "string" && typeof f.name === "string" && typeof f.keywords === "string")) throw new Error("筛选配置损坏。")
  return value.filters as Filter[]
}
