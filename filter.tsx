import { Button, GeometryReader, HStack, Image, List, Menu, Navigation, NavigationStack, Rectangle, Script, Section, Spacer, Text, VStack, useEffect, useMemo, useRef, useState } from "scripting"
import { Filter, RecordItem, Row, filterRows, object, parseMessages, readFilters, telegramDeepLink } from "./filter-core"

const FILTER_KEY = "warehouse.filters.v1"
const DATA_KEY = "warehouse.import.v1"
const MAX_BYTES = 20 * 1024 * 1024
type SavedImport = { version: 1; file: string; name: string; updated: string }
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e)
const cachePath = (file: string) => `${Script.directory}/${file}`
function savedImport(): SavedImport | null {
  const v = Storage.get<unknown>(DATA_KEY)
  if (v == null) return null
  if (!object(v) || v.version !== 1 || typeof v.file !== "string" || !/^\.warehouse-\d+-[a-z0-9]+\.json$/.test(v.file) || typeof v.name !== "string" || typeof v.updated !== "string") throw new Error("上次导入记录格式异常；原数据已保留，可重新导入。")
  return v as SavedImport
}
async function openRow(row: Row) {
  if (!row.href) { await Dialog.alert({ title: "没有链接", message: "这行内容和对应仓库没有可用链接。" }); return }
  try {
    const deep = telegramDeepLink(row.href)
    if (deep && await Safari.openURL(deep)) return
    if (!await Safari.openURL(row.href)) throw new Error("无法打开链接，请检查 Telegram 或浏览器。")
  } catch (e) { await Dialog.alert({ title: "打开失败", message: errorText(e) }) }
}

function FilterManager({ initial }: { initial: Filter[] }) {
  const dismiss = Navigation.useDismiss()
  const [filters, setFilters] = useState(initial)
  async function commit(next: Filter[]) {
    if (!Storage.set(FILTER_KEY, { version: 1, filters: next })) throw new Error("筛选项保存失败，请重试。")
    setFilters(next)
  }
  async function edit(filter?: Filter) {
    try {
      const action = filter ? await Dialog.actionSheet({ title: filter.name, actions: [{ label: "重命名" }, { label: "设置关键词" }, { label: "删除", destructive: true }] }) : -1
      if (action == null) return
      if (action === 2 && filter) { await commit(filters.filter(f => f.id !== filter.id)); return }
      let name = filter?.name ?? "", keywords = filter?.keywords ?? ""
      if (action === -1 || action === 0) {
        const value = await Dialog.prompt({ title: filter ? "重命名" : "新增筛选项", defaultValue: name, confirmLabel: "继续", cancelLabel: "取消" })
        if (value == null) return
        name = value.trim()
        if (!name) throw new Error("名称不能为空。")
      }
      if (action === -1 || action === 1) {
        const value = await Dialog.prompt({ title: "设置关键词", message: "多个关键词用空格分隔，命中任意一个即可；留空显示全部。", defaultValue: keywords, confirmLabel: "保存", cancelLabel: "取消" })
        if (value == null) return
        keywords = value.trim()
      }
      const item: Filter = { id: filter?.id ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`, name, keywords }
      await commit(filter ? filters.map(f => f.id === filter.id ? item : f) : [...filters, item])
    } catch (e) { await Dialog.alert({ title: "未保存", message: errorText(e) }) }
  }
  return <NavigationStack><List listStyle="plain" scrollContentBackground="hidden" background="systemBackground" navigationContainerBackground="systemBackground" navigationTitle="管理筛选项" toolbar={{
    confirmationAction: <Button title="完成" action={() => dismiss(filters)} />,
    primaryAction: <Button title="新增" systemImage="plus" action={() => { void edit() }} />
  }}>
    <Section footer={<Text>点击选项可重命名、修改关键词或删除。更改会自动保存在本机。</Text>}>
      {filters.length === 0 ? <Text>暂无筛选项，点击右上角新增。</Text> : null}
      {[...filters].sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN")).map(filter => <Button key={filter.id} action={() => { void edit(filter) }}>
        <VStack alignment="leading"><Text>{filter.name}</Text><Text foregroundStyle="secondary">{filter.keywords || "全部内容"}</Text></VStack>
      </Button>)}
    </Section>
  </List></NavigationStack>
}

export type LatestExport = { path: string; name: string; version: number }

export function FilterHome({ onExport, latest }: {
  onExport: () => void
  latest: LatestExport | null
}) {
  const [records, setRecords] = useState<RecordItem[]>([])
  const [filters, setFilters] = useState<Filter[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [filename, setFilename] = useState("未导入文件")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(true)
  const mounted = useRef(true)
  const importing = useRef(false)
  const dismiss = Navigation.useDismiss()
  useEffect(() => {
    mounted.current = true
    async function restore() {
      const warnings: string[] = []
      try {
        const value = Storage.get<unknown>(FILTER_KEY)
        if (value != null) setFilters(readFilters(value))
      } catch (e) { warnings.push(errorText(e)) }
      try {
        if (latest) {
          const source = await FileManager.readAsString(latest.path)
          const parsed = parseMessages(source)
          if (mounted.current) { setRecords(parsed); setFilename(latest.name) }
        } else {
        const info = savedImport()
        if (info) {
          const source = await FileManager.readAsString(cachePath(info.file))
          const parsed = parseMessages(source)
          if (mounted.current) { setRecords(parsed); setFilename(info.name) }
        }
        }
      } catch (e) { warnings.push(`上次文件恢复失败：${errorText(e)}。可重新导入，已保存数据未清空。`) }
      if (mounted.current) { setNotice(warnings.join("\n")); setBusy(false) }
    }
    void restore()
    return () => { mounted.current = false }
  }, [])

  const loadedVersion = useRef(0)
  useEffect(() => {
    if (!latest || latest.version === loadedVersion.current) return
    loadedVersion.current = latest.version
    void (async () => {
      try {
        const source = await FileManager.readAsString(latest.path)
        const parsed = parseMessages(source)
        if (mounted.current) {
          setRecords(parsed); setFilename(latest.name); setNotice("")
        }
      } catch (e) { if (mounted.current) setNotice(`最新导出文件载入失败：${errorText(e)}`) }
    })()
  }, [latest?.version])

  async function importFile() {
    if (importing.current || busy) return
    importing.current = true
    setBusy(true)
    try {
      const paths = await DocumentPicker.pickFiles({ types: ["public.json"], allowsMultipleSelection: false })
      if (!paths?.length || !mounted.current) return
      const path = paths[0]
      if ((await FileManager.stat(path)).size > MAX_BYTES) throw new Error("文件超过 20 MB，请在 Telegram 中缩小导出日期范围。")
      const source = await FileManager.readAsString(path)
      const parsed = parseMessages(source)
      if (!mounted.current) return
      let previous: SavedImport | null = null
      try { previous = savedImport() } catch { /* Keep unknown older cache intact. */ }
      const file = `.warehouse-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
      const info: SavedImport = { version: 1, file, name: path.split("/").pop() || "Telegram.json", updated: new Date().toLocaleString() }
      await FileManager.writeAsString(cachePath(file), source)
      if (!Storage.set(DATA_KEY, info)) {
        try { await FileManager.remove(cachePath(file)) } catch { /* Non-active orphan only. */ }
        throw new Error("导入保存失败，旧数据仍然保留。")
      }
      if (mounted.current) {
        setRecords(parsed); setFilename(info.name)
        setNotice(parsed.length ? "" : "导入成功，文件中没有可展示的文本消息。")
      }
      if (previous && previous.file !== file) try { await FileManager.remove(cachePath(previous.file)) } catch { /* A failed cleanup does not invalidate the new import. */ }
    } catch (e) { if (mounted.current) setNotice(`导入失败：${errorText(e)}`) }
    finally {
      DocumentPicker.stopAcessingSecurityScopedResources()
      importing.current = false
      if (mounted.current) setBusy(false)
    }
  }
  async function manage() {
    await Navigation.present({ element: <FilterManager initial={filters} /> })
    if (!mounted.current) return
    try {
      const value = Storage.get<unknown>(FILTER_KEY)
      const next = value == null ? [] : readFilters(value)
      setFilters(next)
      if (!next.some(f => f.id === selected)) setSelected(null)
    } catch (e) { setNotice(errorText(e)) }
  }
  async function addFilter() {
    try {
      const name = await Dialog.prompt({ title: "新增筛选项", placeholder: "选项名称", confirmLabel: "继续", cancelLabel: "取消" })
      if (name == null) return
      if (!name.trim()) throw new Error("名称不能为空。")
      const keywords = await Dialog.prompt({ title: "设置关键词", message: "多个关键词用空格分隔，命中任意一个即可。", confirmLabel: "保存", cancelLabel: "取消" })
      if (keywords == null || !mounted.current) return
      const item: Filter = { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, name: name.trim(), keywords: keywords.trim() }
      const next = [...filters, item]
      if (!Storage.set(FILTER_KEY, { version: 1, filters: next })) throw new Error("筛选项保存失败，请重试。")
      setFilters(next); setSelected(item.id)
    } catch (e) { if (mounted.current) setNotice(errorText(e)) }
  }
  const keywords = selected ? filters.find(f => f.id === selected)?.keywords ?? "" : ""
  const result = useMemo(() => filterRows(records, keywords), [records, keywords])
  const sortedFilters = [...filters].sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"))
  return <VStack spacing={10} padding={{ horizontal: 14, top: 8 }}
    frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
    background="secondarySystemBackground" navigationContainerBackground="secondarySystemBackground"
    navigationTitle="聊天记录筛选" navigationBarTitleDisplayMode="inline" toolbar={{
      cancellationAction: <Button title="退出" action={() => dismiss()} />,
      primaryAction: Script.supportsMinimization() ? <Button title="最小化" systemImage="minus.circle" action={() => { void Script.minimize().then(ok => { if (!ok) setNotice("当前窗口不能最小化。") }).catch(e => setNotice(errorText(e))) }} /> : undefined
    }}>
    <HStack spacing={8} frame={{ maxWidth: "infinity", height: 44 }}>
      <Menu buttonStyle="plain" frame={{ maxWidth: "infinity" }} label={
        <HStack spacing={8} padding={{ horizontal: 14 }} frame={{ maxWidth: "infinity", height: 44 }}
          contentShape="capsule" glassEffect={{ type: "rect", cornerRadius: 22 }}>
          <Text lineLimit={1} foregroundStyle="accentColor">{filters.find(f => f.id === selected)?.name ?? "显示全部"}</Text>
          <Spacer />
          <Image systemName="chevron.down" font="caption" foregroundStyle="accentColor" />
        </HStack>
      }>
        <Button title="显示全部" systemImage={selected == null ? "checkmark" : "list.bullet"} action={() => setSelected(null)} />
        {sortedFilters.map(filter => <Button key={filter.id} title={filter.name}
          systemImage={filter.id === selected ? "checkmark" : "line.3.horizontal.decrease.circle"}
          action={() => setSelected(filter.id)} />)}
      </Menu>
      <Button accessibilityLabel="新增筛选项" buttonStyle="glass"
        fixedSize={{ horizontal: true, vertical: false }} action={() => { void addFilter() }}>
        <Image systemName="plus" frame={{ minWidth: 20, minHeight: 28 }} />
      </Button>
      <Button accessibilityLabel="管理筛选项" buttonStyle="glass"
        fixedSize={{ horizontal: true, vertical: false }} action={() => { void manage().catch(e => setNotice(errorText(e))) }}>
        <Image systemName="slider.horizontal.3" frame={{ minWidth: 20, minHeight: 28 }} />
      </Button>
      <Button title="导入" buttonStyle="glass" disabled={busy}
        fixedSize={{ horizontal: true, vertical: false }} action={() => { void importFile() }} />
      <Button title="Telegram" buttonStyle="glass" systemImage="square.and.arrow.up"
        fixedSize={{ horizontal: true, vertical: false }} action={onExport} />
    </HStack>
    <HStack spacing={6} padding={{ horizontal: 2 }}>
      <Text font="caption" foregroundStyle="secondary" lineLimit={1} frame={{ maxWidth: "infinity", alignment: "leading" }}>{filename}</Text>
      <Text font="caption" foregroundStyle="secondary">{`${result.hits}/${records.length} 条 · ${result.rows.length} 行`}</Text>
    </HStack>
    {notice ? <HStack alignment="top" spacing={8} padding={{ vertical: 6 }}>
      <Text font="caption" frame={{ maxWidth: "infinity", alignment: "leading" }}>{notice}</Text>
      <Button accessibilityLabel="关闭提示" action={() => setNotice("")}><Image systemName="xmark.circle.fill" foregroundStyle="secondary" /></Button>
    </HStack> : null}
    <GeometryReader>{proxy => {
      const warehouseWidth = Math.max(0, (proxy.size.width - 40) / 3)
      return <VStack spacing={0} frame={{ width: proxy.size.width, height: proxy.size.height }}
        background="systemBackground" clipShape={{ type: "rect", cornerRadius: 14 }}>
      <HStack spacing={12} padding={{ horizontal: 14, vertical: 12 }}>
        <Text font="subheadline" foregroundStyle="secondary" frame={{ width: warehouseWidth, alignment: "leading" }}>仓库</Text>
        <Text font="subheadline" foregroundStyle="secondary" frame={{ maxWidth: "infinity", alignment: "leading" }}>内容</Text>
      </HStack>
      <Rectangle fill="separator" frame={{ height: 0.5 }} />
      {result.rows.length === 0 ? <VStack spacing={12} frame={{ maxWidth: "infinity", maxHeight: "infinity" }} padding={24}>
        <Image systemName={records.length ? "magnifyingglass" : "tray"} font="largeTitle" foregroundStyle="secondary" />
        <Text foregroundStyle="secondary">{busy ? "正在载入数据…" : records.length ? "没有匹配结果" : "还没有导入文件"}</Text>
        {!busy && !records.length ? <Text font="caption" foregroundStyle="secondary">点击“导出”获取聊天记录，或“导入”选择 JSON 文件</Text> : null}
      </VStack> : <List listStyle="plain" scrollContentBackground="hidden" background="systemBackground"
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        {result.rows.map(row => <Button key={row.id} buttonStyle="plain"
          listRowInsets={{ leading: 14, trailing: 14, top: 12, bottom: 12 }}
          listRowBackground={row.resting ? <Rectangle fill="rgba(229, 90, 90, 0.2)" /> : <Rectangle fill="systemBackground" />}
          action={() => { void openRow(row) }}>
          <HStack alignment="top" spacing={12} frame={{ maxWidth: "infinity", alignment: "leading" }}>
            <Text font="subheadline" foregroundStyle="primary" frame={{ width: warehouseWidth, alignment: "leading" }}>{row.warehouse}</Text>
            <Text font="subheadline" foregroundStyle="primary" frame={{ maxWidth: "infinity", alignment: "leading" }}>{row.content || "—"}</Text>
          </HStack>
        </Button>)}
      </List>}
    </VStack>
    }}</GeometryReader>
  </VStack>
}
