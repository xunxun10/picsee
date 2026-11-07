// 内容填充遮罩的「最近一次」记录（主进程）
//
// 渲染进程的笔迹保存在全尺寸画布上，关闭软件后就丢了。这里把最近一次的笔迹
// 序列化到 <userData>/inpaint-mask.json.gz，下次对同一张图进入内容填充时自动恢复。
// 只保留一份（用户选择「只记最近一次」）：在另一张图上绘制会覆盖上一份。
//
// 记录里带文件大小和修改时间：原图被其它软件改过（或同路径换了文件）时不再恢复，
// 避免把旧遮罩套到新画面上。笔迹按原图像素坐标存整数，压缩后通常只有几十 KB。
'use strict'
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { promisify } = require('util')
const { app } = require('electron')

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

const STORE_FILE = 'inpaint-mask.json.gz'
const VERSION = 1
// 原始 JSON 上限（压缩前）：极端情况下整张图涂满也远小于这个值
const MAX_RAW_BYTES = 64 * 1024 * 1024
const MAX_STROKES = 20000
const MAX_POINTS_PER_STROKE = 400000
// 修改时间允许的误差：不同文件系统 / 时钟精度下 stat 可能差几百毫秒
const MTIME_TOLERANCE_MS = 2000

function storePath() {
    return path.join(app.getPath('userData'), STORE_FILE)
}

// Windows 路径大小写不敏感，反斜杠 / 正斜杠也不应影响匹配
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

// 只接受自家格式的笔迹，顺手夹取坐标 / 粗细，避免异常数据把画布画坏
function cleanStrokes(list, w, h) {
    const out = []
    if (!Array.isArray(list)) return out
    for (const s of list.slice(0, MAX_STROKES)) {
        if (!s || typeof s !== 'object') continue
        const kind = s.k
        if (kind !== 'm' && kind !== 's' && kind !== 'em' && kind !== 'es') continue
        if (!Array.isArray(s.p) || s.p.length < 2) continue
        const points = []
        let bad = false
        for (let i = 0; i + 1 < s.p.length && points.length < MAX_POINTS_PER_STROKE * 2; i += 2) {
            const x = Number(s.p[i])
            const y = Number(s.p[i + 1])
            if (!isFinite(x) || !isFinite(y)) { bad = true; break }
            points.push(clampInt(x, 0, w), clampInt(y, 0, h))
        }
        if (bad || points.length < 2) continue
        const gaps = []
        if (Array.isArray(s.g)) {
            for (const g of s.g.slice(0, 10000)) {
                const n = Number(g)
                if (Number.isInteger(n) && n >= 0 && n * 2 < points.length) gaps.push(n)
            }
        }
        out.push({
            k: kind,
            // 「填充全图」用一笔覆盖整图的大圆点表示，宽度可能上万，不能按普通笔刷上限截断
            w: clampInt(s.w, 1, 100000),
            p: points,
            g: gaps,
            q: Number(s.q) || 0,
        })
    }
    return out
}

async function readRecord() {
    try {
        const buf = await fs.promises.readFile(storePath())
        const raw = await gunzip(buf)
        const o = JSON.parse(raw.toString('utf8'))
        if (!o || o.v !== VERSION || typeof o.path !== 'string') return null
        return o
    } catch (e) {
        return null
    }
}

async function writeRecord(rec) {
    const file = storePath()
    const raw = Buffer.from(JSON.stringify(rec), 'utf8')
    if (raw.length > MAX_RAW_BYTES) {
        return { ok: false, err: '遮罩数据过大，未记录（下次进入无法自动恢复）' }
    }
    const gz = await gzip(raw)
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2)
    try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true })
        await fs.promises.writeFile(tmp, gz)
        await fs.promises.rename(tmp, file)
        return { ok: true }
    } catch (e) {
        try { await fs.promises.unlink(tmp) } catch (e2) { /* 忽略 */ }
        return { ok: false, err: '记录遮罩失败：' + ((e && e.message) || e) }
    }
}

// 写入 / 清除 / 读取串行执行：落笔后可能连续触发多次保存，避免旧请求晚完成把新状态覆盖掉
let queue = Promise.resolve()
function serial(fn) {
    const p = queue.then(fn, fn)
    queue = p.then(() => { }, () => { })
    return p
}

async function clearRecord(file) {
    const rec = await readRecord()
    if (!rec) return { ok: true }
    // 只清当前图片自己那份，避免在另一张图上点「清除」误删上一张的遮罩
    if (file && normPath(rec.path) !== normPath(file)) return { ok: true }
    try { await fs.promises.unlink(storePath()) } catch (e) { /* 文件不存在 */ }
    return { ok: true }
}

// 读取最近一次遮罩：调用方传入当前图片路径，主进程核对路径 + 大小 + 修改时间
function Get(msg) {
    const file = msg && typeof msg.path === 'string' ? msg.path : ''
    if (!file) return Promise.resolve({ ok: true, mask: null })
    return serial(async () => {
        const st = statFile(file)
        if (!st) return { ok: true, mask: null }
        const rec = await readRecord()
        if (!rec || normPath(rec.path) !== normPath(file)) return { ok: true, mask: null }
        if (rec.size !== st.size || Math.abs(rec.mtime - st.mtime) > MTIME_TOLERANCE_MS) {
            return { ok: true, mask: null }
        }
        const w = clampInt(rec.w, 1, 100000)
        const h = clampInt(rec.h, 1, 100000)
        const strokes = cleanStrokes(rec.strokes, w, h)
        if (!strokes.length) return { ok: true, mask: null }
        return { ok: true, mask: { w, h, strokes, savedAt: Number(rec.savedAt) || 0 } }
    })
}

// 保存遮罩（没有笔迹时等同于清除）
function Save(msg) {
    const file = msg && typeof msg.path === 'string' ? msg.path : ''
    if (!file) return Promise.resolve({ ok: false, err: '缺少图片路径' })
    const w = clampInt(msg && msg.w, 1, 100000)
    const h = clampInt(msg && msg.h, 1, 100000)
    const strokes = cleanStrokes(msg && msg.strokes, w, h)
    if (!strokes.length) return serial(() => clearRecord(file))
    return serial(async () => {
        const st = statFile(file)
        if (!st) return { ok: false, err: '图片不存在，未记录遮罩' }
        return writeRecord({
            v: VERSION,
            path: file,
            size: st.size,
            mtime: st.mtime,
            w,
            h,
            strokes,
            savedAt: Date.now(),
        })
    })
}

function Clear(msg) {
    const file = msg && typeof msg.path === 'string' ? msg.path : ''
    return serial(() => clearRecord(file))
}

module.exports = { Get, Save, Clear }
