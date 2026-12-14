import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export type TextEntity = { type: string; text: string; href?: string }
export type RecordEntry = {
  id: number; timestamp: number; text: string
  entities?: TextEntity[]
  buttons?: { type: string; text: string; data: string }[][]
}
export type ExportChannel = { name: string; type: string; id: number }
export type HistoryPage = { ids: number[]; entries: RecordEntry[] }
export type Format = "txt" | "json"
export type Checkpoint = {
  version: 1
  pages: number
  cursor: number
  count: number
  complete: boolean
}

const defaultCheckpoint: Checkpoint = { version: 1, pages: 0, cursor: 0, count: 0, complete: false }
const messageId = (value: number) => Number.isSafeInteger(value) && value > 0

function atomicWrite(path: string, contents: string) {
  const temporary = path + ".pending"
  writeFileSync(temporary, contents, "utf8")
  // Scripting's rename refuses to overwrite an existing file.
  rmSync(path, { force: true })
  renameSync(temporary, path)
}

export class Archive {
  private readonly directory: string
  private readonly checkpointFile: string

  constructor(root: string, account: string, channel: string) {
    if (!/^\d+$/.test(account) || !/^\d+$/.test(channel)) throw new Error("频道或账号标识无效。")
    this.directory = join(root, account, channel)
    this.checkpointFile = join(this.directory, "checkpoint.json")
  }

  read(): Checkpoint {
    if (!existsSync(this.checkpointFile)) return { ...defaultCheckpoint }
    const data: Checkpoint = JSON.parse(readFileSync(this.checkpointFile, "utf8"))
    if (data?.version !== 1 || !Number.isSafeInteger(data.pages) || data.pages < 0 ||
        !Number.isSafeInteger(data.count) || data.count < 0 || typeof data.complete !== "boolean" ||
        (data.pages ? !messageId(data.cursor) || !existsSync(this.pageFile(data.pages)) :
          data.cursor !== 0 || data.count !== 0)) throw new Error("频道的本地断点无法读取。")
    return data
  }

  advance(current: Checkpoint, page: HistoryPage): Checkpoint {
    if (current.complete) return current
    const ids = page.ids.filter(id => messageId(id) && (!current.cursor || id < current.cursor))
    if (!ids.length && page.ids.length) throw new Error("Telegram 返回的历史页未推进，已保留断点。")

    mkdirSync(this.directory, { recursive: true })
    if (!ids.length) {
      const done: Checkpoint = { ...current, complete: true }
      atomicWrite(this.checkpointFile, JSON.stringify(done))
      return done
    }

    const allowed = new Set(ids)
    const entries = page.entries.filter(entry => allowed.delete(entry.id))
      .sort((first, second) => first.id - second.id)
    const next: Checkpoint = {
      version: 1, pages: current.pages + 1, cursor: Math.min(...ids),
      count: current.count + entries.length, complete: ids.includes(1),
    }

    // A page becomes visible only when the checkpoint referencing it is committed.
    atomicWrite(this.pageFile(next.pages), JSON.stringify(entries))
    atomicWrite(this.checkpointFile, JSON.stringify(next))
    return next
  }

  async writeOutput(channel: ExportChannel, format: Format, write: (value: string) => void,
                    onProgress: (pages: number, total: number) => void) {
    const state = this.read()
    if (!state.complete) throw new Error("请先完成频道历史读取。")
    const { count, pages } = state
    const json = format === "json"
    // Match Telegram Desktop's JSON export structure exactly, so tools
    // built for Desktop exports (e.g. warehouse filter) can read this file.
    write(json ? `{"name":${JSON.stringify(channel.name)},"type":${JSON.stringify(channel.type)},"id":${channel.id},"messages":[` :
      `频道：${channel.name}\n共 ${count} 条文字消息 · 时间为 UTC\n\n`)
    let written = 0
    let previousId = 0
    for (let page = pages; page > 0; page--) {
      const entries: RecordEntry[] = JSON.parse(readFileSync(this.pageFile(page), "utf8"))
      const parts: string[] = []
      if (!Array.isArray(entries)) throw new Error("本地消息分段损坏。")
      for (const { id, timestamp, text, entities, buttons } of entries) {
        if (!messageId(id) || id <= previousId || !Number.isFinite(timestamp) || typeof text !== "string") {
          throw new Error("本地消息分段损坏或顺序异常。")
        }
        previousId = id
        const date = new Date(timestamp * 1000).toISOString()
        const local = new Date(timestamp * 1000)
        const pad = (n: number) => String(n).padStart(2, "0")
        const desktopDate = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}T${pad(local.getHours())}:${pad(local.getMinutes())}:${pad(local.getSeconds())}`
        const message: Record<string, unknown> = {
          id, type: "message", date: desktopDate, date_unixtime: String(timestamp),
          from: channel.name, from_id: `channel${channel.id}`,
          text: entities?.length ? desktopText(text, entities) : text,
          text_entities: entities?.length ? desktopEntities(text, entities)
            : [{ type: "plain", text }],
        }
        if (buttons?.length) message.inline_bot_buttons = buttons
        parts.push(json ? (written ? ",\n" : "\n") + JSON.stringify(message) :
          `[${date}] #${id}\n${text}\n\n`)
        written++
      }
      if (parts.length) write(parts.join(""))
      if ((pages - page + 1) % 24 === 0 || page === 1) {
        onProgress(pages - page + 1, pages)
        await sleep(1)
      }
    }
    if (written !== count) throw new Error("本地消息数量与断点不一致。")
    if (json) write(written ? "\n]}\n" : "]}\n")
  }

  remove() {
    rmSync(this.directory, { recursive: true, force: true })
  }

  private pageFile(index: number) { return join(this.directory, `page-${index}.json`) }
}

export function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const abort = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", abort, { once: true })
  })
}

// Desktop represents formatted text as an array mixing plain strings and
// entity objects; plain-only text stays a string.
function desktopText(text: string, entities: TextEntity[]): unknown[] {
  const parts: unknown[] = []
  let cursor = 0
  for (const entity of entities) {
    const start = text.indexOf(entity.text, cursor)
    if (start < 0) continue
    if (start > cursor) parts.push(text.slice(cursor, start))
    parts.push(entity)
    cursor = start + entity.text.length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts.length ? parts : [text]
}

function desktopEntities(text: string, entities: TextEntity[]): TextEntity[] {
  const result: TextEntity[] = []
  let cursor = 0
  for (const entity of entities) {
    const start = text.indexOf(entity.text, cursor)
    if (start < 0) continue
    if (start > cursor) result.push({ type: "plain", text: text.slice(cursor, start) })
    result.push(entity)
    cursor = start + entity.text.length
  }
  if (cursor < text.length) result.push({ type: "plain", text: text.slice(cursor) })
  return result.length ? result : [{ type: "plain", text }]
}
