import {
  Button, HStack, Image, Label, List, Navigation, Menu, NavigationStack, Rectangle,
  ProgressView, Script, Section, Spacer, Text, TextField, VStack,
  useEffect, useObservable, useState,
} from "scripting"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Archive } from "./archive"
import type { Checkpoint } from "./archive"
import { EXPORT_FOLDER, PAGE_ROOT, readHistory, rememberWait, saveJsonToDocuments, waitRemaining } from "./exporter"
import {
  API_KEY, LOGIN_KEY, Telegram, clearSecret, explain, loadAPI, loadLogin,
  saveSecret, sessionExpired, validAPI, waitSeconds,
} from "./telegram"
import type { Channel, Credentials, SavedLogin } from "./telegram"
import { FilterHome } from "./filter"
import type { LatestExport } from "./filter"

type Operation = "login" | "channels" | "export" | "save" | "settings" | "signout" | "erase"
type Page = "filter" | "home" | "settings" | "login" | "api"
type Notice = { kind: "info" | "error" | "success"; text: string }

const OPERATION_LABEL: Record<Operation, string> = {
  login: "登录", channels: "读取频道", export: "导出", save: "保存文件",
  settings: "处理设置", signout: "退出登录", erase: "清除进度",
}
const CANCELLED = "AUTH_USER_CANCEL"

function hideKeyboard() {
  try {
    const keyboard = (globalThis as { Keyboard?: { hide(): void } }).Keyboard
    keyboard?.hide()
  } catch { /* never let keyboard handling break an action */ }
}

type Runtime = {
  client?: Telegram
  work?: AbortController
  channelsWork?: AbortController
  operation?: Operation
  closing: boolean
}

async function closeClient(runtime: Runtime) {
  const client = runtime.client
  delete runtime.client
  if (client) await client.close().catch(() => {})
}

function ExporterView({ runtime, saved, startupError }: {
  runtime: Runtime; saved: SavedLogin | null; startupError?: string
}) {
  const dismiss = Navigation.useDismiss()
  // State that changes from async callbacks (login prompts, export progress,
  // notices) lives in Observables so updates reliably reach the native UI.
  const loginState = useObservable<SavedLogin | null>(saved)
  const pageState = useObservable<Page>("filter")
  const operationState = useObservable<Operation | undefined>(undefined)
  const selectedState = useObservable<Channel | null>(null)
  const checkpointState = useObservable<Checkpoint | null>(null)
  const pressedState = useObservable<string | null>(null)
  const avatarState = useObservable<string | null>(() => {
    const path = join(PAGE_ROOT(), "avatar.jpg")
    return existsSync(path) ? path : null
  })
  const toastPresented = useObservable<boolean>(!!startupError)
  const toastMessage = useObservable<string>(startupError ?? "")
  const savedApiState = useObservable<Credentials | null>(() => loadAPI())
  const channels = useObservable<Channel[]>([])
  const statusState = useObservable<string>(
    saved ? "正在获取频道列表…" : "导出聊天记录")
  const latestState = useObservable<LatestExport | null>(() => {
    try {
      const v = Storage.get<LatestExport>("telegram.latestExport.v1")
      return v && typeof v.path === "string" ? v : null
    } catch { return null }
  })
  const [apiId, setApiId] = useState("")
  const [apiHash, setApiHash] = useState("")
  const [phone, setPhone] = useState("")

  const login = loginState.value
  const page = pageState.value
  const operation = operationState.value
  const selected = selectedState.value
  const checkpoint = checkpointState.value
  const savedApi = savedApiState.value
  const busy = !!operation
  const exporting = operation === "export"

  function show(_kind: Notice["kind"], text: string) {
    if (runtime.closing) return
    toastMessage.setValue(text)
    toastPresented.setValue(true)
  }

  function toast(text: string) { show("success", text) }

  const pressed = pressedState.value
  function press(id: string, action: () => void) {
    return () => {
      pressedState.setValue(id)
      setTimeout(() => {
        if (pressedState.value === id) pressedState.setValue(null)
      }, 300)
      action()
    }
  }
  function pressStyle(id: string) {
    // Whole-row grey highlight, like the native iOS list selection flash.
    return pressed === id
      ? { listRowBackground: <Rectangle fill="#d1d1d6" /> }
      : {}
  }

  function setStatus(text: string, revert = false) {
    statusState.setValue(text)
    if (revert) setTimeout(() => {
      if (statusState.value === text && !runtime.operation)
        statusState.setValue("导出聊天记录")
    }, 4000)
  }

  function maskApiId(id: number) {
    const text = String(id)
    return text.length > 4 ? `${text.slice(0, 2)}•••${text.slice(-2)}` : text
  }

  function updateChannels(list: Channel[]) {
    channels.setValue(
      [...list].sort((a, b) => a.name.localeCompare(b.name, "zh-Hans")))
  }

  function openCredentials(destination: "api" | "login") {
    hideKeyboard()
    const saved = loadAPI()
    savedApiState.setValue(saved)
    setApiId(destination === "login" && saved ? String(saved.apiId) : "")
    setApiHash("")
    setPhone("")
    toastPresented.setValue(false)
    pageState.setValue(destination)
  }

  function credentials(reuseSaved: boolean): Credentials {
    const id = apiId.trim()
    const hash = apiHash.trim()
    if (reuseSaved && !hash) {
      const api = loadAPI()
      if (api && (!id || Number(id) === api.apiId)) return api
      if (api && id) throw new Error("API ID 已更改，请同时填写新的 API Hash。")
    }
    if (!/^\d+$/.test(id) || !validAPI(Number(id), hash)) {
      throw new Error("请填写数字 API ID 和 32 位十六进制 API Hash。")
    }
    return { apiId: Number(id), apiHash: hash }
  }

  // Login challenges use a native prompt dialog. Rendering an inline form
  // from an async callback proved unreliable (the code field never appeared),
  // and the dialog also handles its own keyboard.
  async function promptInput(title: string, message?: string, placeholder?: string) {
    for (;;) {
      if (runtime.closing) throw new Error(CANCELLED)
      const value = await Dialog.prompt({
        title, message, placeholder,
        confirmLabel: "提交", cancelLabel: "取消登录",
      })
      if (value === null) throw new Error(CANCELLED)
      if (value.trim()) return value.trim()
      await Dialog.alert({ title, message: "输入不能为空，请重新输入。", buttonLabel: "好" })
    }
  }

  // Every long action goes through here. If something is already running the
  // tap is answered with an explanation instead of being silently dropped,
  // which previously made the whole UI look dead.
  async function performConfirmed(kind: Operation, fallback: string,
      confirm: { title: string; message: string; confirmLabel: string },
      action: () => Promise<void>) {
    if (runtime.operation) {
      show("info", `正在${OPERATION_LABEL[runtime.operation]}，请等它完成。`)
      return
    }
    if (!await Dialog.confirm({ ...confirm, cancelLabel: "返回" })) return
    perform(kind, fallback, action)
  }

  function perform(kind: Operation, fallback: string, action: () => Promise<void>) {
    if (runtime.closing) return
    if (runtime.operation) {
      show("info", `正在${OPERATION_LABEL[runtime.operation]}，请等它完成，或先取消当前操作。`)
      return
    }
    runtime.operation = kind
    operationState.setValue(kind)
    void action().catch(async error => {
      if (runtime.closing || (error instanceof Error && error.message === CANCELLED)) return
      if (login && waitSeconds(error)) rememberWait(login.account, waitSeconds(error))
      if (sessionExpired(error)) await closeClient(runtime)
      show("error", explain(error, fallback))
    }).finally(() => {
      runtime.operation = undefined
      if (!runtime.closing) operationState.setValue(undefined)
    })
  }

  async function connection(account: SavedLogin, _signal?: AbortSignal) {
    if (runtime.client) return runtime.client
    const client = new Telegram(account, account.session)
    runtime.client = client
    return client
  }

  function signIn() {
    hideKeyboard()
    perform("login", "登录失败。请检查网络与 API 配置后重试。", async () => {
      // A saved session may exist even when the UI state has none (for example
      // after a startup keychain error). Restore it instead of dead-ending.
      let existing: SavedLogin | null = null
      try { existing = loadLogin() } catch { existing = null }
      if (existing) {
        loginState.setValue(existing)
        await Dialog.alert({
          title: "已登录",
          message: `已恢复本机保存的登录会话：${existing.label}。请点左上角「返回」回到主页。`,
          buttonLabel: "好",
        })
        return
      }
      const number = phone.replace(/[\s()-]/g, "")
      if (!/^\+[1-9]\d{6,14}$/.test(number)) {
        throw new Error("请填写带国际区号的手机号，例如 +86 开头。")
      }
      const api = credentials(true)
      saveSecret(API_KEY, api)
      const client = new Telegram(api)
      runtime.client = client
      try {
        show("info", "正在连接 Telegram，验证码会以弹窗形式让你填写…")
        const account = await client.signIn(number, {
          code: viaApp => promptInput(
            "Telegram 登录验证码",
            viaApp ? "请打开已登录的 Telegram，查看官方发来的验证码。" : "请输入 Telegram 发给你的验证码。",
            "验证码"),
          password: hint => promptInput(
            "两步验证密码",
            hint ? `密码提示：${hint}` : "请输入你的两步验证密码。",
            "密码"),
          email: () => promptInput("Telegram 登录邮箱", "请输入邮箱地址。", "邮箱"),
          emailCode: () => promptInput("邮箱验证码", "请输入发送到邮箱的验证码。", "验证码"),
          invalid: async message => {
            await Dialog.alert({ title: "请重试", message, buttonLabel: "好" })
          },
        })
        if (!runtime.closing) {
          saveSecret(LOGIN_KEY, account)
          loginState.setValue(account)
          setApiHash("")
          setPhone("")
          await closeClient(runtime)
          await Dialog.alert({
            title: "登录成功",
            message: `已登录：${account.label}。请点左上角「返回」回到主页，再点「选择频道」。`,
            buttonLabel: "好",
          })
        }
      } catch (error) {
        await closeClient(runtime)
        throw error
      }
    })
  }

  function loadChannels() {
    if (!login) return
    perform("channels", "无法读取频道，请检查网络后重试。", async () => {
      const wait = waitRemaining(login.account)
      if (wait) {
        show("info", `Telegram 限速，请等待 ${wait} 秒再刷新。`)
        return
      }
      const controller = new AbortController()
      runtime.channelsWork = controller
      try {
        statusState.setValue("正在获取频道列表…")
        const client = await connection(login, controller.signal)
        const found = new Map<string, Channel>()
        let lastPaint = 0
        await client.channels(batch => {
          if (runtime.closing) return
          for (const channel of batch) found.set(channel.id, channel)
          const now = Date.now()
          if (now - lastPaint >= 800) {
            lastPaint = now
            updateChannels([...found.values()])
          }
        }, controller.signal)
        if (runtime.closing) return
        const latest = [...found.values()]
        updateChannels(latest)
        if (selected) {
          const updated = latest.find(channel => channel.id === selected.id)
          selectedState.setValue(updated ?? null)
          if (!updated) checkpointState.setValue(null)
        }
        try {
          const photo = await client.avatar()
          if (photo) {
            mkdirSync(PAGE_ROOT(), { recursive: true })
            const path = join(PAGE_ROOT(), "avatar.jpg")
            writeFileSync(path, photo)
            avatarState.setValue(null)
            avatarState.setValue(path)
          }
        } catch { /* avatar is optional */ }
        await closeClient(runtime)
        if (controller.signal.aborted) {
          statusState.setValue(`已取消获取，已找到 ${latest.length} 个频道`)
        } else if (!latest.length) {
          statusState.setValue("当前账号没有已加入的频道")
        } else {
          toastPresented.setValue(false)
          setStatus(`已获取 ${latest.length} 个频道`, true)
        }
      } finally {
        delete runtime.channelsWork
      }
    })
  }

  function select(channel: Channel) {
    if (!login) return
    if (runtime.operation && runtime.operation !== "channels") {
      show("info", `正在${OPERATION_LABEL[runtime.operation]}，请先完成或取消。`)
      return
    }
    selectedState.setValue(channel)
    toastPresented.setValue(false)
    try {
      checkpointState.setValue(new Archive(PAGE_ROOT(), login.account, channel.id).read())
    } catch (error) {
      checkpointState.setValue(null)
      show("error", explain(error, "无法读取此频道的本地断点。"))
    }
  }

  function start() {
    if (!login || !selected || runtime.operation) return
    const refetch = !!checkpoint?.complete
    if (refetch) {
      checkpointState.setValue(
        { version: 1, pages: 0, cursor: 0, count: 0, complete: false })
    }
    setStatus(refetch ? "正在重新获取聊天记录…" : "正在获取聊天记录…")
    setTimeout(() => perform("export", "获取中断，已保存的分页可在下次继续。", async () => {
      const controller = new AbortController()
      runtime.work = controller
      try {
        const client = await connection(login, controller.signal)
        if (controller.signal.aborted) return
        const archive = new Archive(PAGE_ROOT(), login.account, selected.id)
        if (archive.read().complete) {
          // Full re-fetch, not incremental: edited history must be fresh.
          archive.remove()
          checkpointState.setValue(archive.read())
        }
        await readHistory(client, selected, login.account, archive, controller.signal, (state, wait) => {
          if (runtime.closing) return
          checkpointState.setValue(state)
          statusState.setValue(wait
            ? `Telegram 限速，${wait} 秒后自动继续`
            : `正在获取聊天记录…已获取 ${state.count} 条`)
        })
        // Disconnect before announcing: while connected, update traffic
        // starves UI repaint, so progress/completion would be invisible.
        await closeClient(runtime)
        const done = archive.read()
        if (!controller.signal.aborted && done.complete) {
          checkpointState.setValue(done)
          setStatus(`获取完成，共 ${done.count} 条`, true)
          toast(`历史读取完成，共 ${done.count} 条，可以保存了`)
        }
      } catch (error) {
        setStatus("获取聊天记录失败", true)
        if (!controller.signal.aborted) throw error
      } finally {
        await closeClient(runtime)
        if (controller.signal.aborted && !runtime.closing) {
          setStatus("已暂停获取", true)
          show("info", "已暂停，断点已保留，下次可继续。")
        }
        delete runtime.work
      }
    }), 80)
  }

  function erase() {
    if (!login || !selected) return
    void performConfirmed("erase", "无法清除本地进度。", {
      title: "清除此频道的导出进度？",
      message: "将删除本机的历史分页和断点。已经保存的导出文件会保留。",
      confirmLabel: "清除",
    }, async () => {
      // Stop a running export first, but never wait forever for it.
      if (runtime.work) {
        runtime.work.abort()
        show("info", "正在停止导出…")
        const deadline = Date.now() + 10000
        while (runtime.work && Date.now() < deadline && !runtime.closing) {
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        if (runtime.work) throw new Error("导出仍在停止中，请稍后再清除进度。")
      }
      const archive = new Archive(PAGE_ROOT(), login.account, selected.id)
      archive.remove()
      checkpointState.setValue(archive.read())
      show("success", "已清除此频道的本地进度。")
    })
  }

  function save() {
    if (!login || !selected) return
    perform("save", "文件保存失败，请检查剩余空间。", async () => {
      const archive = new Archive(PAGE_ROOT(), login.account, selected.id)
      const file = await saveJsonToDocuments(archive, selected)
      const latest: LatestExport = {
        path: join(FileManager.documentsDirectory, EXPORT_FOLDER, file), name: file,
        version: Date.now(),
      }
      try { Storage.set("telegram.latestExport.v1", latest) } catch { /* optional */ }
      latestState.setValue(latest)
      toast(`已保存：${file}，已载入筛选`)
      pageState.setValue("filter")
    })
  }

  function signOut(remote: boolean) {
    void performConfirmed("signout", "操作失败，请稍后重试。", {
      title: remote ? "退出 Telegram 登录？" : "清除本机登录信息？",
      message: remote ? "将撤销本脚本的 Telegram 登录，并移除钥匙串中的会话。" :
        "将移除本脚本钥匙串中的登录会话及 API 配置。",
      confirmLabel: remote ? "退出登录" : "清除",
    }, async () => {
      let serverConfirmed = true
      if (remote && login) {
        try { await (await connection(login)).signOut() }
        catch (error) { serverConfirmed = sessionExpired(error) }
      }
      await closeClient(runtime)
      clearSecret(LOGIN_KEY)
      if (!remote) { clearSecret(API_KEY); savedApiState.setValue(null) }
      loginState.setValue(null)
      updateChannels([])
      selectedState.setValue(null)
      checkpointState.setValue(null)
      statusState.setValue("导出聊天记录")
      pageState.setValue("home")
      show("success", serverConfirmed ? "本机登录会话已清除。" :
        "本机登录会话已清除。Telegram 未确认撤销，请在 Telegram 的「设置 → 设备」中结束此会话。")
    })
  }

  function clearArchives() {
    void performConfirmed("settings", "无法清除本地导出缓存。", {
      title: "删除本机导出缓存？",
      message: "将清除本机所有账号的频道分页和断点。已经保存的导出文件会保留。",
      confirmLabel: "删除",
    }, async () => {
      rmSync(PAGE_ROOT(), { force: true, recursive: true })
      checkpointState.setValue(null)
      show("success", "已删除本机导出缓存。")
    })
  }

  async function goBack() {
    hideKeyboard()
    if (page === "filter") { dismiss(); return }
    if (page === "home") {
      if (!exporting) { pageState.setValue("filter"); return }
      if (exporting && !await Dialog.confirm({
        title: "导出还在进行",
        message: "关闭脚本会暂停导出，已读到的分页保存在断点里，下次打开可以继续。",
        cancelLabel: "继续导出", confirmLabel: "关闭",
      })) return
      dismiss()
      return
    }
    setApiHash("")
    setPhone("")
    toastPresented.setValue(false)
    pageState.setValue(page === "api" ? "settings" : "home")
    if (page !== "api" && loginState.value && !channels.value.length &&
        !runtime.operation) {
      statusState.setValue("正在获取频道列表…")
      setTimeout(loadChannels, 400)
    }
  }

  const titles: Record<Page, string> = {
    filter: "聊天记录筛选", home: "导出聊天记录", settings: "设置",
    login: "登录 Telegram", api: "Telegram API 配置",
  }

  const complete = !!checkpoint?.complete
  const hasProgress = !!checkpoint?.pages

  if (page === "filter") {
    return <NavigationStack>
      <FilterHome latest={latestState.value}
        onExport={() => {
          pageState.setValue("home")
          if (loginState.value && !channels.value.length && !runtime.operation) {
            statusState.setValue("正在获取频道列表…")
            setTimeout(loadChannels, 400)
          }
        }} />
    </NavigationStack>
  }

  if (page === "home") {
    // Export page in the same liquid-glass style as the filter home.
    return <NavigationStack>
      <VStack spacing={14} padding={{ horizontal: 14, top: 8 }}
        frame={{ maxWidth: "infinity", maxHeight: "infinity", alignment: "top" }}
        background="secondarySystemBackground"
        navigationContainerBackground="secondarySystemBackground"
        navigationTitle={statusState.value} navigationBarTitleDisplayMode="inline"
        toolbar={{
          cancellationAction: <Button title="筛选" action={() => { void goBack() }} />,
          primaryAction: Script.supportsMinimization() ?
            <Button title="最小化" action={async () => { await Script.minimize() }} /> : undefined,
        }}>
        <HStack spacing={14} padding={16}
          frame={{ maxWidth: "infinity", alignment: "leading" }}
          glassEffect={{ type: "rect", cornerRadius: 20 }}>
          {login && avatarState.value ?
            <Image filePath={avatarState.value} resizable scaleToFill
              frame={{ width: 40, height: 40 }} clipShape="circle" /> :
            <Image systemName={login ? "person.crop.circle.fill" : "person.crop.circle"}
              font="largeTitle" foregroundStyle="systemBlue" />}
          <VStack alignment="leading" spacing={3}>
            <Text font="title3">{login ? login.label : "未登录"}</Text>
            <Text font="caption" foregroundStyle="secondaryLabel">
              {login ? "已登录 · 可导出已加入的频道" : "登录后可导出你已加入的频道"}
            </Text>
          </VStack>
          <Spacer />
          {!login && <Button title="登录" buttonStyle="glass"
            action={() => openCredentials("login")} />}
        </HStack>

        <HStack spacing={8} frame={{ maxWidth: "infinity", height: 44 }}>
          {channels.value.length ?
            <Menu buttonStyle="plain" frame={{ maxWidth: "infinity" }} label={
              <HStack spacing={10} padding={{ horizontal: 14 }}
                frame={{ maxWidth: "infinity", height: 44 }}
                contentShape="capsule" glassEffect={{ type: "rect", cornerRadius: 22 }}>
                <Image systemName="megaphone.fill" foregroundStyle="systemOrange" />
                <Text foregroundStyle="accentColor" lineLimit={1}>
                  {selected ? selected.name : "请选择频道"}
                </Text>
                <Spacer />
                <Image systemName="chevron.down" font="caption" foregroundStyle="accentColor" />
              </HStack>}>
              {channels.value.map(channel =>
                <Button key={channel.id} title={channel.name}
                  systemImage={channel.id === selected?.id ? "checkmark" : undefined}
                  action={() => select(channel)} />)}
            </Menu> :
            <HStack padding={{ horizontal: 14 }}
              frame={{ maxWidth: "infinity", height: 44 }}
              glassEffect={{ type: "rect", cornerRadius: 22 }}>
              <Text foregroundStyle="secondaryLabel">
                {login ? "正在获取频道列表…" : "登录后自动获取频道列表"}
              </Text>
              <Spacer />
            </HStack>}
          {login && operation !== "channels" &&
            <Button accessibilityLabel="重新获取频道列表" buttonStyle="glass"
              fixedSize={{ horizontal: true, vertical: false }}
              action={() => setTimeout(loadChannels, 100)}>
              <Image systemName="arrow.clockwise" frame={{ minWidth: 20, minHeight: 28 }} />
            </Button>}
        </HStack>

        <VStack alignment="leading" spacing={12} padding={16}
          frame={{ maxWidth: "infinity", alignment: "leading" }}
          glassEffect={{ type: "rect", cornerRadius: 20 }}>
          <HStack spacing={10}>
            <Text font="largeTitle" monospacedDigit>{`${checkpoint?.count ?? 0}`}</Text>
            <Text foregroundStyle="secondaryLabel">条消息</Text>
            {exporting && <ProgressView />}
            {exporting && <Text foregroundStyle="secondaryLabel">正在获取…</Text>}
            <Spacer />
          </HStack>
          <Text font="caption" foregroundStyle="secondaryLabel">
            {!selected ? "先选择一个频道" :
              exporting ? "正在分页读取频道历史…" :
              complete ? "历史已全部读取完成" :
              hasProgress ? "有可继续的本地断点" : "将从最新消息读到最早可见的历史"}
          </Text>
          <HStack spacing={10}>
            {!exporting && <Button
              title={hasProgress && !complete ? "继续获取" : "获取聊天记录"}
              systemImage="arrow.down.circle.fill" buttonStyle="glass"
              frame={{ maxWidth: "infinity", height: 44 }}
              disabled={!selected || busy} action={start} />}
            {exporting && <Button title="暂停获取" systemImage="pause.circle.fill"
              buttonStyle="glass" frame={{ maxWidth: "infinity", height: 44 }}
              action={() => runtime.work?.abort()} />}
            <Button title="保存" systemImage="square.and.arrow.down"
              buttonStyle="glass" frame={{ maxWidth: "infinity", height: 44 }}
              disabled={busy || !complete} action={save} />
          </HStack>
          {(hasProgress || complete) && <Button
            title="清除本频道进度…" systemImage="trash" role="destructive"
            disabled={busy && !exporting} action={erase} />}
        </VStack>

        <Button title="设置" systemImage="gearshape" buttonStyle="glass"
          frame={{ maxWidth: "infinity", height: 44 }}
          action={() => {
            toastPresented.setValue(false)
            pageState.setValue("settings")
          }} />
        <Spacer />
      </VStack>
    </NavigationStack>
  }
  return <NavigationStack>
    <List navigationTitle={titles[page]}
      toast={{
        isPresented: toastPresented, message: toastMessage.value,
        duration: 3, position: "top",
      }} navigationBarTitleDisplayMode="inline"
      listStyle="insetGroup"
      scrollDismissesKeyboard="immediately"
      toolbar={{
        cancellationAction: <Button
          title="返回"
          action={() => { void goBack() }} />,
        primaryAction: Script.supportsMinimization() ?
          <Button title="最小化" action={async () => { await Script.minimize() }} /> : undefined,
        keyboard: <HStack padding>
          <Spacer />
          <Button title="完成" action={() => hideKeyboard()} />
        </HStack>,
      }}>

      {(page === "api" || page === "login") && <>
        {savedApi && <Section>
          <HStack spacing={10}>
            <Image systemName="checkmark.seal.fill" />
            <VStack alignment="leading" spacing={2}>
              <Text>已保存 API 配置</Text>
              <Text font="caption" foregroundStyle="secondaryLabel">
                {`API ID ${maskApiId(savedApi.apiId)} · ${page === "login" ? "Hash 留空将自动使用已保存的" : "在下方填写可更换"}`}
              </Text>
            </VStack>
            <Spacer />
          </HStack>
          {page === "api" && <Button title="清除已保存的 API 配置" role="destructive"
            disabled={busy} action={() => {
              void performConfirmed("settings", "无法清除 API 配置。", {
                title: "清除已保存的 API 配置？",
                message: "清除后登录时需要重新填写 API ID 和 API Hash。",
                confirmLabel: "清除",
              }, async () => {
                clearSecret(API_KEY)
                savedApiState.setValue(null)
                setApiId("")
                setApiHash("")
                show("success", "已清除保存的 API 配置。")
              })
            }} />}
        </Section>}
        <Section header={<Text>{savedApi && page === "api" ? "更换为新的配置" : "第一步 · Telegram API"}</Text>}
          footer={<Text>
            {page === "login"
              ? "在 my.telegram.org 的 API development tools 申请。若之前在设置里保存过，这两项可以留空。"
              : "在 my.telegram.org 的 API development tools 申请，只保存在本机钥匙串。"}
          </Text>}>
          <TextField title="API ID" prompt="数字 API ID" value={apiId}
            onChanged={setApiId} disabled={busy} />
          <TextField title="API Hash"
            prompt={savedApi && page === "login" ? "已保存，留空不变" : "32 位 API Hash"}
            value={apiHash}
            onChanged={setApiHash} autocorrectionDisabled disabled={busy} />
        </Section>
        {page === "login" ?
          <Section header={<Text>第二步 · 手机号</Text>}
            footer={<Text>点继续登录后，验证码和两步验证密码会以弹窗形式让你填写。</Text>}>
            <TextField title="手机号" prompt="含国际区号，例如 +86…" value={phone}
              onChanged={setPhone} disabled={busy} />
            <Button title={operation === "login" ? "正在登录…" : "继续登录"}
             
              disabled={busy} action={signIn} />
          </Section> :
          <Section>
            <Button title="保存 API 配置" disabled={busy}
              action={() => {
                hideKeyboard()
                perform("settings", "无法保存 API 配置。", async () => {
                  saveSecret(API_KEY, credentials(false))
                  savedApiState.setValue(loadAPI())
                  setApiHash("")
                  pageState.setValue("settings")
                  show("success", "已保存 API 配置。")
                })
              }} />
          </Section>}
      </>}

      {page === "settings" && <>
        <Section header={<Text>登录与凭据</Text>}
          footer={login ? <Text>已登录时不能修改 API 配置，先退出登录再改。</Text> : undefined}>
          <HStack spacing={12}>
            <Image systemName={savedApi ? "checkmark.seal.fill" : "key"} />
            <VStack alignment="leading" spacing={2}>
              <Text>{savedApi ? "API 配置已保存" : "API 配置未设置"}</Text>
              <Text font="caption" foregroundStyle="secondaryLabel">
                {savedApi ? `API ID ${maskApiId(savedApi.apiId)} · 登录时自动使用` : "登录前需要先填写"}
              </Text>
            </VStack>
            <Spacer />
          </HStack>
          <Button title={savedApi ? "查看或更换 API 配置" : "设置 API ID 与 API Hash"}
            systemImage="key" disabled={busy || !!login}
            action={() => openCredentials("api")} />
          <Button title="退出 Telegram 登录…" disabled={busy || !login}
            role="destructive" action={() => signOut(true)} />
          <Button title="清除本机登录信息…" disabled={busy}
            role="destructive" action={() => signOut(false)} />
        </Section>
        <Section header={<Text>本地导出缓存</Text>}
          footer={<Text>删除所有账号的频道分页和断点，已保存的导出文件不受影响。</Text>}>
          <Button title="删除导出缓存…" disabled={busy}
            role="destructive" action={clearArchives} />
        </Section>
        <Section footer={<Text>Telegram聊天记录筛选 2.2.0 · 凭据与会话只存在本机钥匙串</Text>}>
          <Label title={login ? `当前账号：${login.label}` : "当前未登录"}
            systemImage="person.crop.circle" />
        </Section>
      </>}

    </List>
  </NavigationStack>
}

async function main() {
  const runtime: Runtime = { closing: false }
  let initial: SavedLogin | null = null
  let startupError: string | undefined
  try {
    try { initial = loadLogin() }
    catch (error) { startupError = explain(error, "无法读取本机登录会话。") }
    await Navigation.present({
      element: <ExporterView runtime={runtime} saved={initial} startupError={startupError} />,
      modalPresentationStyle: "fullScreen",
    })
  } catch {
    await Dialog.alert({
      title: "Telegram聊天记录筛选",
      message: "脚本界面启动失败，请更新 Scripting 后重试。",
      buttonLabel: "好",
    })
  } finally {
    runtime.closing = true
    runtime.work?.abort()
    runtime.channelsWork?.abort()
    await closeClient(runtime)
    Script.exit()
  }
}

void main()
