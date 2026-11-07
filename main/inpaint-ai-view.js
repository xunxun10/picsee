// 「上次 AI 返回图」记录（主进程）
//
// 内容填充的「查看」窗口需要三份数据：实际发给模型的 ROI 图、随图上传的黑白遮罩、
// AI 返回的原始 ROI 图。以前只存在渲染进程内存里，退出填充模式 / 关闭软件后就没了，
// 本次没有执行 AI 时也就看不到上次的结果。
//
// 这里把最近一次的云端 / 本地结果写到 <userData>/inpaint-ai-view/，进入内容填充时
// 自动读回，只要当前图片（路径 + 大小 + 修改时间）与记录一致就恢复「查看」按钮。
// 只保留最近一张图的两份结果（云端 / 本地各一份），换图后旧文件会被清理。
'use strict'
const fs = require('fs')
const path = require('path')
const { app } = require('electron')

const STORE_DIR = 'inpaint-ai-view'
const META_FILE = 'meta.json'
const VERSION = 1
// 单个文件上限：ROI 最大 4096×4096，PNG 也远小于这个值
const MAX_FILE_BYTES = 48 * 1024 * 1024
const MTIME_TOLERANCE_MS = 2000

const FILES = {
    cloud: { result: 'cloud-result.bin', mask: 'cloud-mask.bin', base: 'cloud-base.bin' },
    local: { result: 'local-result.bin', mask: 'local-mask.bin', base: 'local-base.bin' },
}

function storeDir() {
    return path.join(app.getPath('userData'), STORE_DIR)
}
function metaPath() {
    return path.join(storeDir(), META_FILE)
}
function normPath(p) {
    const s = String(p || '')
    if (!s) return ''
    const unified = s.replace(/\//g, '\\')
    return process.platform === 'win32' ? unified.toLowerCase() : s
}
function statFile(file) {
    try {
        const st = fs.statSync(file)
        if (!st.isFile()) return null
        return { size: st.size, mtime: Math.round(st.mtimeMs) }
    } catch (e) {
        return null
    }
}
function clampInt(v, lo, hi) {
    const n = Math.round(Number(v))
    return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo
}
function toBuffer(v) {
    if (!v) return null
    if (Buffer.isBuffer(v)) return v
    if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
    if (v instanceof ArrayBuffer) return Buffer.from(v)
    return null
}
function cleanEngine(engine) {
    return engine === 'local' ? 'local' : 'cloud'
}

// 云端 / 本地的写入与读取都串行执行，避免连续点击时旧请求覆盖新文件
let queue = Promise.resolve()
function serial(fn) {
    const p = queue.then(fn, fn)
    queue = p.then(() => { }, () => { })
    return p
}

async function readMeta() {
    try {
        const o = JSON.parse(await fs.promises.readFile(metaPath(), 'utf8'))
        if (!o || o.v !== VERSION || typeof o.path !== 'string' || !o.views || typeof o.views !== 'object') return null
        return o
    } catch (e) {
        return null
    }
}
async function writeMeta(meta) {
    const file = metaPath()
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2)
    try {
        await fs.promises.mkdir(storeDir(), { recursive: true })
        await fs.promises.writeFile(tmp, JSON.stringify(meta), 'utf8')
        await fs.promises.rename(tmp, file)
        return { ok: true }
    } catch (e) {
        try { await fs.promises.unlink(tmp) } catch (e2) { /* 忽略 */ }
        return { ok: false, err: '记录 AI 返回图失败：' + ((e && e.message) || e) }
    }
}
async function wipeStore() {
    try { await fs.promises.rm(storeDir(), { recursive: true, force: true }) } catch (e) { /* 忽略 */ }
}
async function writeBin(name, buf) {
    const file = path.join(storeDir(), name)
    await fs.promises.mkdir(storeDir(), { recursive: true })
    await fs.promises.writeFile(file, buf)
}
async function removeFiles(names) {
    for (const n of Object.values(names || {})) {
        try { await fs.promises.unlink(path.join(storeDir(), n)) } catch (e) { /* 忽略 */ }
    }
}

// 读取最近一次 AI 返回图：路径 / 大小 / 修改时间一致才返回
function Get(msg) {
    const file = msg && typeof msg.path === 'string' ? msg.path : ''
    if (!file) return Promise.resolve({ ok: true, views: null })
    return serial(async () => {
        const st = statFile(file)
        if (!st) return { ok: true, views: null }
        const meta = await readMeta()
        if (!meta || normPath(meta.path) !== normPath(file)) return { ok: true, views: null }
        if (meta.size !== st.size || Math.abs(meta.mtime - st.mtime) > MTIME_TOLERANCE_MS) {
            return { ok: true, views: null }
        }
        const views = {}
        for (const engine of ['cloud', 'local']) {
            const e = meta.views[engine]
            if (!e || !e.result) continue
            let bytes = null
            try { bytes = await fs.promises.readFile(path.join(storeDir(), e.result)) } catch (err) { bytes = null }
            if (!bytes || !bytes.length) continue
            let maskBytes = null
            let baseBytes = null
            if (e.mask) {
                try { maskBytes = await fs.promises.readFile(path.join(storeDir(), e.mask)) } catch (err) { maskBytes = null }
            }
            if (e.base) {
                try { baseBytes = await fs.promises.readFile(path.join(storeDir(), e.base)) } catch (err) { baseBytes = null }
            }
            views[engine] = {
                bytes,
                mime: e.mime || 'image/png',
                width: clampInt(e.width, 1, 100000),
                height: clampInt(e.height, 1, 100000),
                roiW: clampInt(e.roiW, 1, 100000),
                roiH: clampInt(e.roiH, 1, 100000),
                engine,
                model: typeof e.model === 'string' ? e.model.slice(0, 200) : '',
                useFull: !!e.useFull,
                repasted: !!e.repasted,
                elapsedMs: Number(e.elapsedMs) || 0,
                at: Number(e.at) || 0,
                maskBytes,
                baseBytes,
                baseMime: e.baseMime || 'image/jpeg',
                persisted: true,
            }
        }
        return { ok: true, views: Object.keys(views).length ? views : null }
    })
}

// 保存一份 AI 返回图：同一张图上的另一引擎结果保留，换图则清空旧记录
function Save(msg) {
    const file = msg && typeof msg.path === 'string' ? msg.path : ''
    const src = msg && msg.view && typeof msg.view === 'object' ? msg.view : null
    if (!file || !src) return Promise.resolve({ ok: false, err: '缺少图片路径或返回图数据' })
    const engine = cleanEngine(src.engine)
    const bytes = toBuffer(src.bytes)
    const maskBytes = toBuffer(src.maskBytes)
    const baseBytes = toBuffer(src.baseBytes)
    if (!bytes || !bytes.length) return Promise.resolve({ ok: false, err: '返回图数据为空' })
    for (const [name, buf] of [['返回图', bytes], ['遮罩', maskBytes], ['发送图', baseBytes]]) {
        if (buf && buf.length > MAX_FILE_BYTES) {
            return Promise.resolve({ ok: false, err: name + '过大，未记录（下次进入无法查看）' })
        }
    }
    return serial(async () => {
        const st = statFile(file)
        if (!st) return { ok: false, err: '图片不存在，未记录 AI 返回图' }
        let meta = await readMeta()
        if (!meta || normPath(meta.path) !== normPath(file) ||
            meta.size !== st.size || Math.abs(meta.mtime - st.mtime) > MTIME_TOLERANCE_MS) {
            await wipeStore()
            meta = { v: VERSION, path: file, size: st.size, mtime: st.mtime, views: {} }
        } else {
            meta.size = st.size
            meta.mtime = st.mtime
        }
        const names = FILES[engine]
        try {
            await writeBin(names.result, bytes)
            if (maskBytes && maskBytes.length) await writeBin(names.mask, maskBytes)
            else { try { await fs.promises.unlink(path.join(storeDir(), names.mask)) } catch (e) { /* 忽略 */ } }
            if (baseBytes && baseBytes.length) await writeBin(names.base, baseBytes)
            else { try { await fs.promises.unlink(path.join(storeDir(), names.base)) } catch (e) { /* 忽略 */ } }
        } catch (e) {
            return { ok: false, err: '写入 AI 返回图失败：' + ((e && e.message) || e) }
        }
        meta.views[engine] = {
            result: names.result,
            mime: typeof src.mime === 'string' ? src.mime : 'image/png',
            width: clampInt(src.width, 1, 100000),
            height: clampInt(src.height, 1, 100000),
            roiW: clampInt(src.roiW, 1, 100000),
            roiH: clampInt(src.roiH, 1, 100000),
            engine,
            model: typeof src.model === 'string' ? src.model.slice(0, 200) : '',
            useFull: !!src.useFull,
            // 返回后在「改范围」里重新贴回过：遮罩文件记录的是实际贴回范围，不再是上传时的遮罩
            repasted: !!src.repasted,
            elapsedMs: Number(src.elapsedMs) || 0,
            at: Number(src.at) || Date.now(),
            mask: maskBytes && maskBytes.length ? names.mask : '',
            base: baseBytes && baseBytes.length ? names.base : '',
            baseMime: typeof src.baseMime === 'string' ? src.baseMime : 'image/jpeg',
        }
        return writeMeta(meta)
    })
}

// 清除：带 engine 只清该引擎，不带 engine 清空最近一份 AI 结果
function Clear(msg) {
    const file = msg && typeof msg.path === 'string' ? msg.path : ''
    const engine = msg && msg.engine ? cleanEngine(msg.engine) : ''
    return serial(async () => {
        const meta = await readMeta()
        if (!meta) return { ok: true }
        if (file && normPath(meta.path) !== normPath(file)) return { ok: true }
        if (!engine) {
            await wipeStore()
            return { ok: true }
        }
        if (meta.views[engine]) {
            await removeFiles(FILES[engine])
            delete meta.views[engine]
        }
        if (!Object.keys(meta.views).length) await wipeStore()
        else await writeMeta(meta)
        return { ok: true }
    })
}

module.exports = { Get, Save, Clear }
