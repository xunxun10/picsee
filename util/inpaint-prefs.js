// 内容填充 / AI 提示词的共享配置（主进程）
//
// 为什么单独存文件：软件支持多开，main.js 为每个实例分配了独立的 sessionData
// （Chromium 的 Local Storage 也在其中），所以渲染进程里的 localStorage 不互通。
// AI 提示词、整图上传、翻译方式这类配置放在共享的 userData 配置文件里，
// 多个实例才能看到同样的设置。
//
// 文件：<userData>/inpaint-prefs.json，权限 0600；只保存提示词与开关，
// API Key 仍由 ai-inpaint.json 管理（safeStorage 加密，不进入渲染进程）。
'use strict'
const fs = require('fs')
const path = require('path')
const { app } = require('electron')

const CONFIG_FILE = 'inpaint-prefs.json'
const MAX_PROMPT_LEN = 800
const TRANSLATE_MODES = ['auto', 'offline', 'ai']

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

module.exports = { Get, Save }
