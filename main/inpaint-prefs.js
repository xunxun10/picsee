// 内容填充 / AI 提示词的共享配置（主进程）
//
// 为什么单独存文件：软件支持多开，main.js 为每个实例分配了独立的 sessionData
// （Chromium 的 Local Storage 也在其中），所以渲染进程里的 localStorage 不互通。
// AI 提示词、整图上传、翻译方式这类配置放在共享的 userData 配置文件里，
// 多个实例才能看到同样的设置。
//
// 文件：<userData>/inpaint-prefs.json，权限 0600；保存提示词、提示词历史与开关，
// API Key 仍由 ai-inpaint.json 管理（safeStorage 加密，不进入渲染进程）。
'use strict'
const fs = require('fs')
const path = require('path')
const { app } = require('electron')

const CONFIG_FILE = 'inpaint-prefs.json'
const MAX_PROMPT_LEN = 800
const TRANSLATE_MODES = ['auto', 'offline', 'ai']
// 提示词历史：按「去重键」合并，同一句话在不同模型上用过只留一条，各自记最后使用时间。
// cloud = 云端；flux / qwen / sd = 本地三种模型（切换模型后筛选各自的数据）。
const HISTORY_MODELS = ['cloud', 'flux', 'qwen', 'sd']
// 上限只是防止文件无限增长：每条最多 800 字，100 条约 80KB
const MAX_HISTORY = 100

function configPath() {
    return path.join(app.getPath('userData'), CONFIG_FILE)
}

function readRaw() {
    try {
        const o = JSON.parse(fs.readFileSync(configPath(), 'utf8') || '{}')
        return o && typeof o === 'object' ? o : {}
    } catch (e) {
        return {}
    }
}

function writeRaw(o) {
    const file = configPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(o, null, 2), { mode: 0o600 })
}

function cleanPrompt(v) {
    return typeof v === 'string' ? v.slice(0, MAX_PROMPT_LEN) : ''
}

// 去重键：忽略首尾空白和连续空白、忽略英文大小写。
// 这样「Remove  watermark」和「remove watermark」只留一条，但显示时仍保留用户输入的原样。
function promptKey(v) {
    return String(v || '').trim().replace(/\s+/g, ' ').toLowerCase()
}
function cleanHistoryItem(it) {
    if (!it || typeof it !== 'object') return null
    const text = cleanPrompt(it.text).trim()
    if (!text) return null
    const key = promptKey(text)
    const models = {}
    const src = it.models && typeof it.models === 'object' ? it.models : {}
    for (const m of HISTORY_MODELS) {
        const t = Math.round(Number(src[m]))
        if (Number.isFinite(t) && t > 0) models[m] = t
    }
    const last = Math.round(Number(it.last))
    let lastAt = 0
    if (Number.isFinite(last) && last > 0) lastAt = last
    // last 缺失时用各模型最后一次使用时间兜底
    for (const m of HISTORY_MODELS) lastAt = Math.max(lastAt, models[m] || 0)
    return { text, key, last: lastAt, models }
}
// 合并重复项（旧文件 / 手工编辑可能出现），并按最后使用时间倒序
function cleanHistory(list) {
    if (!Array.isArray(list)) return []
    const byKey = new Map()
    for (const it of list) {
        const e = cleanHistoryItem(it)
        if (!e) continue
        const old = byKey.get(e.key)
        if (!old) {
            byKey.set(e.key, e)
            continue
        }
        old.last = Math.max(old.last, e.last)
        for (const m of HISTORY_MODELS) {
            if (e.models[m]) old.models[m] = Math.max(old.models[m] || 0, e.models[m])
        }
    }
    const out = Array.from(byKey.values())
    out.sort((a, b) => (b.last || 0) - (a.last || 0))
    return out.slice(0, MAX_HISTORY)
}
function historyOf(raw) {
    return cleanHistory(raw && raw.aiPromptHistory)
}

function Get() {
    const raw = readRaw()
    const prompts = raw.aiPrompts && typeof raw.aiPrompts === 'object' ? raw.aiPrompts : {}
    return {
        ok: true,
        // saved=false 表示还没有这个文件（升级后首次启动），渲染端可把旧值迁移过来
        saved: Object.keys(raw).length > 0,
        aiPrompts: {
            cloud: cleanPrompt(prompts.cloud),
            local: cleanPrompt(prompts.local),
        },
        aiFull: raw.aiFull === true,
        translateMode: TRANSLATE_MODES.includes(raw.translateMode) ? raw.translateMode : '',
        aiPromptHistory: historyOf(raw),
    }
}

function Save(msg) {
    const src = msg && msg.prefs && typeof msg.prefs === 'object' ? msg.prefs : {}
    const next = readRaw()
    if (src.aiPrompts && typeof src.aiPrompts === 'object') {
        next.aiPrompts = {
            cloud: cleanPrompt(src.aiPrompts.cloud),
            local: cleanPrompt(src.aiPrompts.local),
        }
    }
    if (typeof src.aiFull === 'boolean') next.aiFull = src.aiFull
    if (TRANSLATE_MODES.includes(src.translateMode)) next.translateMode = src.translateMode
    try {
        writeRaw(next)
    } catch (e) {
        return { ok: false, err: '保存内容填充配置失败：' + ((e && e.message) || e) }
    }
    return Get()
}

// 记录一条实际使用的提示词：去重后更新时间与模型标记，返回最新的完整历史
function HistoryAdd(msg) {
    const text = cleanPrompt(msg && msg.text).trim()
    if (!text) return { ok: false, err: '提示词为空，未记录' }
    const model = HISTORY_MODELS.includes(msg && msg.model) ? msg.model : ''
    const now = Date.now()
    const raw = readRaw()
    const list = historyOf(raw)
    const key = promptKey(text)
    let item = list.find((e) => e.key === key)
    if (!item) {
        item = { text, key, last: now, models: {} }
        list.push(item)
    }
    // 同一句话后续输入可能改了空白 / 大小写，以最新一次的原样为准
    item.text = text
    item.last = now
    if (model) item.models[model] = now
    list.sort((a, b) => (b.last || 0) - (a.last || 0))
    raw.aiPromptHistory = list.slice(0, MAX_HISTORY)
    try {
        writeRaw(raw)
    } catch (e) {
        return { ok: false, err: '保存提示词历史失败：' + ((e && e.message) || e) }
    }
    return { ok: true, aiPromptHistory: raw.aiPromptHistory }
}

// 删除一条（按去重键）
function HistoryDel(msg) {
    const key = promptKey(msg && msg.key)
    if (!key) return { ok: false, err: '缺少要删除的提示词' }
    const raw = readRaw()
    const list = historyOf(raw).filter((e) => e.key !== key)
    raw.aiPromptHistory = list
    try {
        writeRaw(raw)
    } catch (e) {
        return { ok: false, err: '删除提示词历史失败：' + ((e && e.message) || e) }
    }
    return { ok: true, aiPromptHistory: list }
}

module.exports = { Get, Save, HistoryAdd, HistoryDel }
