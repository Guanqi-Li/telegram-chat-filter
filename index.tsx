import {
  Button, ForEach, HStack, Image, Label, List, Navigation, NavigationStack,
  ProgressView, Script, Section, SecureField, Spacer, Text, TextField, VStack,
  useObservable, useRef, useState,
} from "scripting"
import { rmSync } from "node:fs"
import { Archive } from "./archive"
import type { Checkpoint, Format } from "./archive"
import { PAGE_ROOT, readHistory, rememberWait, saveFile, waitRemaining } from "./exporter"
import {
  API_KEY, LOGIN_KEY, Telegram, clearSecret, explain, loadAPI, loadLogin,
  saveSecret, sessionExpired, validAPI, waitSeconds,
} from "./telegram"
import type { Channel, Credentials, SavedLogin } from "./telegram"

type Operation = "login" | "channels" | "export" | "save" | "settings" | "signout" | "erase"
type Page = "home" | "channels" | "settings" | "login" | "api"
type Notice = { kind: "info" | "error" | "success"; text: string }

const OPERATION_LABEL: Record<Operation, string> = {
  login: "登录", channels: "读取频道", export: "导出", save: "保存文件",
  settings: "处理设置", signout: "退出登录", erase: "清除进度",
}
const CANCELLED = "AUTH_USER_CANCEL"

type Challenge = { kind: "code" | "password" | "email"; title: string; detail?: string }
type PendingChallenge = { resolve: (value: string) => void; reject: (error: Error) => void }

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
  const [login, setLogin] = useState(saved)
  const [page, setPage] = useState<Page>("home")
  const [operation, setOperation] = useState<Operation | undefined>(undefined)
  const channels = useObservable<Channel[]>([])
  const visibleChannels = useObservable<Channel[]>([])
  const [selected, setSelected] = useState<Channel | null>(null)
  const [query, setQuery] = useState("")
  const [checkpoint, setCheckpoint] = useState<Checkpoint | null>(null)
  const [notice, setNotice] = useState<Notice | null>(
    startupError ? { kind: "error", text: startupError } : null)

  const [apiId, setApiId] = useState("")
  const [apiHash, setApiHash] = useState("")
  const [phone, setPhone] = useState("")
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [reply, setReply] = useState("")
  const pending = useRef<PendingChallenge | null>(null)

  const busy = !!operation
  const exporting = operation === "export"

  function show(kind: Notice["kind"], text: string) {
    if (!runtime.closing) setNotice({ kind, text })
  }

  function applyFilter(list: Channel[], text: string) {
    const search = text.trim().toLowerCase()
    const filtered = list
      .filter(channel => !search || channel.name.toLowerCase().includes(search) ||
        (channel.username && ("@" + channel.username.toLowerCase()).includes(search)))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans"))
    visibleChannels.setValue(filtered)
  }

  function updateChannels(list: Channel[]) {
    channels.setValue(list)
    applyFilter(list, query)
  }

  function openCredentials(destination: "api" | "login") {
    setApiId("")
    setApiHash("")
    setPhone("")
    setNotice(null)
    setPage(destination)
  }

  function credentials(reuseSaved: boolean): Credentials {
    const id = apiId.trim()
    const hash = apiHash.trim()
    if (reuseSaved && !id && !hash) {
      const api = loadAPI()
      if (api) return api
    }
    if (!/^\d+$/.test(id) || !validAPI(Number(id), hash)) {
      throw new Error("请填写数字 API ID 和 32 位十六进制 API Hash。")
    }
    return { apiId: Number(id), apiHash: hash }
  }

  function requestInput(input: Challenge) {
    if (runtime.closing) return Promise.reject(new Error(CANCELLED))
    return new Promise<string>((resolve, reject) => {
      pending.current = { resolve, reject }
      setReply("")
      setChallenge(input)
    })
  }

  function submitInput(cancel: boolean) {
    const waiting = pending.current
    if (!waiting) return
    const value = challenge?.kind === "password" ? reply : reply.trim()
    if (!cancel && !value) return
    pending.current = null
    setReply("")
    setChallenge(null)
    if (cancel) waiting.reject(new Error(CANCELLED))
    else waiting.resolve(value)
  }

  // Every long action goes through here. If something is already running the
  // tap is answered with an explanation instead of being silently dropped,
  // which previously made the whole UI look dead.
  function perform(kind: Operation, fallback: string, action: () => Promise<void>) {
    if (runtime.closing) return
    if (runtime.operation) {
      show("info", `正在${OPERATION_LABEL[runtime.operation]}，请等它完成，或先取消当前操作。`)
      return
    }
    runtime.operation = kind
    setOperation(kind)
    void action().catch(async error => {
      if (runtime.closing || (error instanceof Error && error.message === CANCELLED)) return
      if (login && waitSeconds(error)) rememberWait(login.account, waitSeconds(error))
      if (sessionExpired(error)) await closeClient(runtime)
      show("error", explain(error, fallback))
    }).finally(() => {
      runtime.operation = undefined
      if (!runtime.closing) setOperation(undefined)
    })
  }

  async function connection(account: SavedLogin, signal?: AbortSignal) {
    if (runtime.client) return runtime.client
    const client = new Telegram(account, account.session)
    runtime.client = client
    try {
      const current = await client.restore(signal)
      if (current.account !== account.account) {
        throw new Error("本机会话对应的 Telegram 账号发生变化，请清除会话后重新登录。")
      }
      if (current.session !== account.session) saveSecret(LOGIN_KEY, current)
      return client
    } catch (error) {
      await closeClient(runtime)
      throw error
    }
  }

  function signIn() {
    perform("login", "登录失败。请检查网络与 API 配置后重试。", async () => {
      // A saved session may exist even when the UI state has none (for example
      // after a startup keychain error). Restore it instead of dead-ending.
      let existing: SavedLogin | null = null
      try { existing = loadLogin() } catch { existing = null }
      if (existing) {
        setLogin(existing)
        setPage("home")
        show("success", "已恢复本机保存的登录会话。")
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
        show("info", "正在连接 Telegram…")
        const account = await client.signIn(number, {
          code: viaApp => requestInput({
            kind: "code", title: "Telegram 登录验证码",
            detail: viaApp ? "请打开已登录的 Telegram，查看官方发来的验证码。" : "请输入 Telegram 发给你的验证码。",
          }),
          password: hint => requestInput({
            kind: "password", title: "两步验证密码",
            detail: hint ? `密码提示：${hint}` : undefined,
          }),
          email: () => requestInput({ kind: "email", title: "Telegram 登录邮箱" }),
          emailCode: () => requestInput({ kind: "code", title: "邮箱验证码" }),
          invalid: async message => show("error", message),
        })
        if (!runtime.closing) {
          saveSecret(LOGIN_KEY, account)
          setLogin(account)
          setApiHash("")
          setPhone("")
          setPage("home")
          show("success", "登录成功。")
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
        show("info", "正在读取频道…")
        const client = await connection(login, controller.signal)
        const found = new Map<string, Channel>()
        await client.channels(batch => {
          if (runtime.closing) return
          for (const channel of batch) found.set(channel.id, channel)
          updateChannels([...found.values()])
        }, controller.signal)
        if (runtime.closing) return
        const latest = [...found.values()]
        updateChannels(latest)
        if (selected) {
          const updated = latest.find(channel => channel.id === selected.id)
          setSelected(updated ?? null)
          if (!updated) setCheckpoint(null)
        }
        if (controller.signal.aborted) {
          show("info", "已取消刷新，列表为已读到的部分。")
        } else if (!latest.length) {
          show("info", "当前账号没有已加入的频道。")
        } else {
          setNotice(null)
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
    runtime.channelsWork?.abort()
    setSelected(channel)
    setQuery("")
    applyFilter(channels.value, "")
    setPage("home")
    setNotice(null)
    try {
      setCheckpoint(new Archive(PAGE_ROOT(), login.account, channel.id).read())
    } catch (error) {
      setCheckpoint(null)
      show("error", explain(error, "无法读取此频道的本地断点。"))
    }
  }

  function start() {
    if (!login || !selected) return
    perform("export", "导出中断。已保存的分页可在下次继续。", async () => {
      const controller = new AbortController()
      runtime.work = controller
      try {
        show("info", "正在连接 Telegram…")
        const client = await connection(login, controller.signal)
        if (controller.signal.aborted) return
        const archive = new Archive(PAGE_ROOT(), login.account, selected.id)
        await readHistory(client, selected, login.account, archive, controller.signal, (state, wait) => {
          if (runtime.closing) return
          setCheckpoint(state)
          if (wait) show("info", `Telegram 限速，${wait} 秒后自动继续。`)
          else if (state.complete) show("success", "历史读取完成，可以保存文件了。")
          else setNotice(null)
        })
      } catch (error) {
        if (!controller.signal.aborted) throw error
      } finally {
        if (controller.signal.aborted && !runtime.closing) {
          show("info", "已暂停，断点已保留，下次可继续。")
        }
        delete runtime.work
      }
    })
  }

  function erase() {
    if (!login || !selected) return
    perform("erase", "无法清除本地进度。", async () => {
      if (!await Dialog.confirm({
        title: "清除此频道的导出进度？",
        message: "将删除本机的历史分页和断点。已经存入「文件」App 的导出文件会保留。",
        cancelLabel: "返回", confirmLabel: "清除",
      })) return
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
      setCheckpoint(archive.read())
      show("success", "已清除此频道的本地进度。")
    })
  }

  function save(format: Format) {
    if (!login || !selected) return
    perform("save", "文件保存失败，请检查目标位置的权限和剩余空间。", async () => {
      const archive = new Archive(PAGE_ROOT(), login.account, selected.id)
      const file = await saveFile(archive, selected, format,
        text => show("info", text))
      show(file ? "success" : "info", file ? `已保存 ${file}` : "已取消保存，可再次选择文件夹。")
    })
  }

  function signOut(remote: boolean) {
    perform("signout", "操作失败，请稍后重试。", async () => {
      if (!await Dialog.confirm({
        title: remote ? "退出 Telegram 登录？" : "清除本机登录信息？",
        message: remote ? "将撤销本脚本的 Telegram 登录，并移除钥匙串中的会话。" :
          "将移除本脚本钥匙串中的登录会话及 API 配置。",
        confirmLabel: remote ? "退出登录" : "清除", cancelLabel: "返回",
      })) return
      let serverConfirmed = true
      if (remote && login) {
        try { await (await connection(login)).signOut() }
        catch (error) { serverConfirmed = sessionExpired(error) }
      }
      await closeClient(runtime)
      clearSecret(LOGIN_KEY)
      if (!remote) clearSecret(API_KEY)
      setLogin(null)
      updateChannels([])
      setSelected(null)
      setCheckpoint(null)
      setQuery("")
      setPage("home")
      show("success", serverConfirmed ? "本机登录会话已清除。" :
        "本机登录会话已清除。Telegram 未确认撤销，请在 Telegram 的「设置 → 设备」中结束此会话。")
    })
  }

  function clearArchives() {
    perform("settings", "无法清除本地导出缓存。", async () => {
      if (!await Dialog.confirm({
        title: "删除本机导出缓存？",
        message: "将清除本机所有账号的频道分页和断点。已经保存的导出文件会保留。",
        cancelLabel: "返回", confirmLabel: "删除",
      })) return
      rmSync(PAGE_ROOT(), { force: true, recursive: true })
      setCheckpoint(null)
      show("success", "已删除本机导出缓存。")
    })
  }

  async function goBack() {
    if (challenge) {
      submitInput(true)
      return
    }
    if (page === "home") {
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
    setNotice(null)
    setPage(page === "api" ? "settings" : "home")
  }

  const titles: Record<Page, string> = {
    home: "Telegram 频道导出", channels: "选择频道", settings: "设置",
    login: "登录 Telegram", api: "Telegram API 配置",
  }
  const complete = !!checkpoint?.complete
  const hasProgress = !!checkpoint?.pages

  const banner = notice && <Section>
    <HStack spacing={10}>
      <Image systemName={notice.kind === "error" ? "exclamationmark.triangle.fill" :
        notice.kind === "success" ? "checkmark.circle.fill" : "info.circle.fill"}
        foregroundStyle={notice.kind === "error" ? "systemRed" : undefined} />
      <Text>{notice.text}</Text>
    </HStack>
  </Section>

  return <NavigationStack>
    <List navigationTitle={titles[page]} navigationBarTitleDisplayMode="inline"
      listStyle="insetGroup"
      toolbar={{
        cancellationAction: <Button
          title={challenge ? "取消登录" : page === "home" ? "关闭" : "返回"}
          action={() => { void goBack() }} />,
        primaryAction: page === "home" && Script.supportsMinimization() ?
          <Button title="最小化" action={async () => { await Script.minimize() }} /> : undefined,
      }}>
      {banner}

      {page === "home" && <>
        <Section header={<Text>账号</Text>}>
          <HStack spacing={12}>
            <Image systemName={login ? "person.crop.circle.fill" : "person.crop.circle"}
              font="title2" />
            <VStack alignment="leading" spacing={2}>
              <Text font="headline">{login ? login.label : "未登录"}</Text>
              <Text font="caption" foregroundStyle="secondaryLabel">
                {login ? "已登录，可以导出已加入的频道" : "登录后可导出你已加入的频道"}
              </Text>
            </VStack>
            <Spacer />
          </HStack>
          {!login && <Button title="登录 Telegram" systemImage="person.badge.key"
            buttonStyle="borderedProminent" controlSize="large" disabled={busy}
            action={() => openCredentials("login")} />}
        </Section>

        <Section header={<Text>频道</Text>}>
          {selected ?
            <HStack spacing={12}>
              <Image systemName={selected.username ? "megaphone.fill" : "lock.fill"} font="title3" />
              <VStack alignment="leading" spacing={2}>
                <Text font="headline">{selected.name}</Text>
                <Text font="caption" foregroundStyle="secondaryLabel">
                  {selected.username ? "@" + selected.username : "私人频道"}
                </Text>
              </VStack>
              <Spacer />
            </HStack> :
            <Text foregroundStyle="secondaryLabel">还没有选择频道</Text>}
          <Button title={selected ? "更换频道" : "选择频道"} systemImage="list.bullet"
            disabled={!login || busy} action={() => {
              setNotice(null)
              setPage("channels")
              if (!channels.value.length) loadChannels()
            }} />
        </Section>

        <Section header={<Text>导出</Text>}>
          <VStack alignment="leading" spacing={4}>
            <Text font="title2" monospacedDigit>{`${checkpoint?.count ?? 0} 条`}</Text>
            <Text font="caption" foregroundStyle="secondaryLabel">
              {!selected ? "先选择一个频道" :
                exporting ? "正在分页读取频道历史…" :
                complete ? "历史已全部读取完成" :
                hasProgress ? "有可继续的本地断点" : "将从最新消息读到最早可见的历史"}
            </Text>
            {exporting && <ProgressView />}
          </VStack>
          {!exporting && <Button
            title={hasProgress && !complete ? "继续导出" : "开始导出"}
            systemImage="arrow.down.circle.fill"
            buttonStyle="borderedProminent" controlSize="large"
            disabled={!selected || busy || complete} action={start} />}
          {exporting && <Button title="暂停导出" systemImage="pause.circle.fill"
            buttonStyle="bordered" controlSize="large"
            action={() => runtime.work?.abort()} />}
          {(hasProgress || complete) && <Button
            title="清除本频道进度…" systemImage="trash" role="destructive"
            disabled={busy && !exporting} action={erase} />}
        </Section>

        <Section header={<Text>保存文件</Text>}
          footer={!complete && selected ?
            <Text>读取完成后才能保存为文件。</Text> : undefined}>
          <Button title="保存 TXT 到「文件」" systemImage="doc.text"
            disabled={busy || !complete} action={() => save("txt")} />
          <Button title="保存 JSON 到「文件」" systemImage="curlybraces"
            disabled={busy || !complete} action={() => save("json")} />
        </Section>

        <Section>
          <Button title="设置" systemImage="gearshape" disabled={busy} action={() => {
            setNotice(null)
            setPage("settings")
          }} />
        </Section>
      </>}

      {page === "channels" && <>
        <Section>
          <TextField title="搜索" prompt="频道名称或 @用户名" value={query}
            onChanged={(text: string) => { setQuery(text); applyFilter(channels.value, text) }}
            autocorrectionDisabled />
          {operation === "channels" ?
            <Button title="取消刷新" systemImage="xmark.circle"
              action={() => runtime.channelsWork?.abort()} /> :
            <Button title="刷新频道列表" systemImage="arrow.clockwise"
              disabled={busy} action={loadChannels} />}
        </Section>
        <Section header={<Text>{`已加入的频道（${visibleChannels.value.length}）`}</Text>}>
          <ForEach data={visibleChannels} builder={(channel: Channel) =>
            <Button key={channel.id} action={() => select(channel)}>
              <HStack spacing={12}>
                <Image systemName={channel.username ? "megaphone" : "lock"} />
                <VStack alignment="leading" spacing={2}>
                  <Text>{channel.name}</Text>
                  <Text font="caption" foregroundStyle="secondaryLabel">
                    {channel.username ? "@" + channel.username : "私人频道"}
                  </Text>
                </VStack>
                <Spacer />
                {channel.id === selected?.id &&
                  <Image systemName="checkmark.circle.fill" />}
              </HStack>
            </Button>} />
          {!visibleChannels.value.length && <Text foregroundStyle="secondaryLabel">
            {operation === "channels" ? "正在读取…" :
              query ? "没有符合搜索的频道。" : "暂无频道，点上方刷新试试。"}
          </Text>}
        </Section>
      </>}

      {(page === "api" || page === "login") && !challenge && <>
        <Section header={<Text>第一步 · Telegram API</Text>}
          footer={<Text>
            {page === "login"
              ? "在 my.telegram.org 的 API development tools 申请。若之前在设置里保存过，这两项可以留空。"
              : "在 my.telegram.org 的 API development tools 申请，只保存在本机钥匙串。"}
          </Text>}>
          <TextField title="API ID" prompt="数字 API ID" value={apiId}
            onChanged={setApiId} keyboardType="numberPad" disabled={busy} />
          <SecureField title="API Hash" prompt="32 位 API Hash" value={apiHash}
            onChanged={setApiHash} autocorrectionDisabled disabled={busy} />
        </Section>
        {page === "login" ?
          <Section header={<Text>第二步 · 手机号</Text>}>
            <TextField title="手机号" prompt="含国际区号，例如 +86…" value={phone}
              onChanged={setPhone} keyboardType="phonePad" disabled={busy} />
            <Button title={operation === "login" ? "正在登录…" : "继续登录"}
              buttonStyle="borderedProminent" controlSize="large"
              disabled={busy} action={signIn} />
          </Section> :
          <Section>
            <Button title="保存 API 配置" buttonStyle="borderedProminent"
              controlSize="large" disabled={busy}
              action={() => perform("settings", "无法保存 API 配置。", async () => {
                saveSecret(API_KEY, credentials(false))
                setApiHash("")
                setPage("settings")
                show("success", "已保存 API 配置。")
              })} />
          </Section>}
      </>}

      {page === "login" && challenge && <Section header={<Text>{challenge.title}</Text>}>
        {challenge.detail && <Text>{challenge.detail}</Text>}
        {challenge.kind === "email" ?
          <TextField key="email" title="邮箱" prompt="请输入邮箱地址" value={reply}
            onChanged={setReply} keyboardType="emailAddress"
            autocorrectionDisabled autofocus /> :
          <SecureField key={challenge.kind} title={challenge.title}
            prompt={challenge.kind === "code" ? "请输入验证码" : "请输入密码"}
            value={reply} onChanged={setReply} autofocus
            keyboardType={challenge.kind === "code" ? "numberPad" : "default"} />}
        <Button title="提交" buttonStyle="borderedProminent" controlSize="large"
          disabled={!reply.trim()} action={() => submitInput(false)} />
        <Button title="取消登录" role="cancel" action={() => submitInput(true)} />
      </Section>}

      {page === "settings" && <>
        <Section header={<Text>登录与凭据</Text>}
          footer={login ? <Text>已登录时不能修改 API 配置，先退出登录再改。</Text> : undefined}>
          <Button title="设置 API ID 与 API Hash" systemImage="key"
            disabled={busy || !!login} action={() => openCredentials("api")} />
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
        <Section footer={<Text>Telegram 频道导出 1.1.0 · 凭据与会话只存在本机钥匙串</Text>}>
          <Label title={login ? `当前账号：${login.label}` : "当前未登录"}
            systemImage="person.crop.circle" />
        </Section>
      </>}

      {busy && !exporting && operation !== "channels" && !challenge &&
        <Section>
          <HStack spacing={10}>
            <ProgressView />
            <Text foregroundStyle="secondaryLabel">
              {`正在${OPERATION_LABEL[operation!]}…`}
            </Text>
          </HStack>
        </Section>}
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
    })
  } catch {
    await Dialog.alert({
      title: "Telegram 频道导出",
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
