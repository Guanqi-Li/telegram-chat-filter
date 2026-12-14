import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { Archive, sleep } from "./archive"
import type { Checkpoint, Format } from "./archive"
import { Telegram, waitSeconds } from "./telegram"
import type { Channel } from "./telegram"

export const PAGE_ROOT = () => join(FileManager.appGroupDocumentsDirectory, "TelegramChannelExporter-v1")
const cooldownKey = (account: string) => `telegram-wait-${account}`

export function waitRemaining(account: string) {
  const resumeAt = Storage.get<number>(cooldownKey(account))
  return typeof resumeAt === "number" ? Math.max(0, Math.ceil((resumeAt - Date.now()) / 1000)) : 0
}

export function rememberWait(account: string, seconds: number) {
  if (seconds > waitRemaining(account)) Storage.set(cooldownKey(account), Date.now() + (seconds + 1) * 1000)
}

export async function readHistory(client: Telegram, channel: Channel, account: string, archive: Archive,
                                  signal: AbortSignal,
                                  progress: (state: Checkpoint, wait: number) => void) {
  let state = archive.read()
  let waitUntil = Date.now() + waitRemaining(account) * 1000
  let reported = ""
  let failures = 0
  const report = (wait: number) => {
    const key = `${state.pages}/${state.count}/${state.complete}/${wait}`
    if (key === reported) return
    reported = key
    progress(state, wait)
  }
  while (!state.complete) {
    if (signal.aborted) return
    const seconds = Math.ceil((waitUntil - Date.now()) / 1000)
    if (seconds > 0) {
      report(seconds)
      await sleep(1000, signal)
      continue
    }
    report(0)
    try {
      const page = await client.history(channel, state.cursor, signal)
      if (signal.aborted) return
      state = archive.advance(state, page)
      failures = 0
    } catch (error) {
      const wait = waitSeconds(error)
      if (wait) {
        rememberWait(account, wait)
        waitUntil = Date.now() + (wait + 1) * 1000
        continue
      }
      // Transient connection failures are common on reconnect; retry a
      // few times with backoff instead of making the user tap again.
      if (++failures > 5 || signal.aborted) throw error
      await sleep(1500 * failures, signal)
      continue
    }
    report(0)
    if (!state.complete) await sleep(1000, signal)
  }
}

export async function saveFile(archive: Archive, channel: Channel, format: Format,
                               progress: (status: string) => void) {
  const selected = await DocumentPicker.pickDirectory()
  if (!selected) return null
  const name = channel.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim()
  const safeName = [...name].slice(0, 36).join("") || "Telegram"
  const timestamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")
  const base = `${safeName}-${channel.id}-${timestamp}`
  let temporary: string | undefined
  try {
    temporary = join(FileManager.temporaryDirectory, `tg-export-${Date.now()}-${channel.id}`)
    mkdirSync(temporary, { recursive: true })
    let suffix = 1
    let fileName = `${base}.${format}`
    while (await FileManager.exists(join(selected, fileName))) fileName = `${base}-${++suffix}.${format}`

    const local = join(temporary, fileName)
    const file = FileEntity.openNewForWriting(local)
    try {
      await archive.writeOutput(exportChannel(channel), format, text => {
        const bytes = Data.fromRawString(text, "utf-8")
        if (!bytes) throw new Error("无法将导出内容编码为 UTF-8。")
        file.write(bytes)
      }, (done, total) => progress(`正在写入文件 · ${done} / ${total} 批`))
    } finally {
      file.close()
    }

    progress("正在将文件保存到所选文件夹…")
    await FileManager.copyFile(local, join(selected, fileName))
    return fileName
  } finally {
    try {
      if (temporary && await FileManager.exists(temporary)) await FileManager.remove(temporary)
    } finally {
      DocumentPicker.stopAcessingSecurityScopedResources()
    }
  }
}

export const EXPORT_FOLDER = "Telegram聊天记录筛选"

// Save as <channel name>.json inside a script-named subfolder of Scripting's
// documents directory, overwriting any same-name file.
export async function saveJsonToDocuments(archive: Archive, channel: Channel) {
  const { mkdirSync, openSync, writeSync, closeSync } = await import("node:fs")
  const name = channel.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim()
  const safeName = [...name].slice(0, 60).join("") || "Telegram"
  const fileName = `${safeName}.json`
  const folder = join(FileManager.documentsDirectory, EXPORT_FOLDER)
  mkdirSync(folder, { recursive: true })
  const path = join(folder, fileName)
  const fd = openSync(path, "w")
  try {
    await archive.writeOutput(exportChannel(channel), "json", text => {
      writeSync(fd, text)
    }, () => {})
  } finally {
    closeSync(fd)
  }
  return fileName
}

function exportChannel(channel: Channel) {
  return {
    name: channel.name,
    type: channel.username ? "public_channel" : "private_channel",
    id: Number(channel.id),
  }
}
