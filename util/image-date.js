// 图片日期解析（水印等场景使用）
//
// 日期取值优先级：
//   1) EXIF 拍摄时间（交给 util/exif.js 的 ReadExifDate，只负责 EXIF 部分）
//   2) 文件名中的日期（20230615、2023-06-15、2023年6月5日，以及 10 位 epoch 秒 /
//      13 位 epoch 毫秒，如 IMG_1699999999.jpg、IMG_1699999999123.jpg）
//   3) 文件修改时间（mtime）
//
// 返回 { ok, date: 'YYYY-MM-DD', source: 'exif' | 'name' | 'mtime', guessed }，
// guessed 表示日期是推测出来的（文件名 / 修改时间），供渲染端提示用户。
// 文件名解析与文件系统读取都放在这里，不混进 EXIF 解析模块。

const fs = require('fs')

const Exif = require('./exif')

function pad2(n) { return String(n).padStart(2, '0') }

// 严格校验年月日：2 月 30 日、13 月等非法组合直接丢弃
function validYmd(y, m, d) {
    if (!(y >= 1900 && y <= 2099) || m < 1 || m > 12 || d < 1 || d > 31) return ''
    const t = new Date(y, m - 1, d)
    if (t.getFullYear() !== y || t.getMonth() !== m - 1 || t.getDate() !== d) return ''
    return y + '-' + pad2(m) + '-' + pad2(d)
}

// EXIF 日期形如 "2023:06:15 14:30:25"（也兼容 "-" / "." 分隔），只取日期部分
function dateOnlyFromExif(dt) {
    const m = String(dt || '').match(/(\d{4})[:\-.](\d{2})[:\-.](\d{2})/)
    return m ? validYmd(Number(m[1]), Number(m[2]), Number(m[3])) : ''
}

// 从文件名解析日期：
//   1) 带分隔符的写法（2023-06-15 / 2023.06.15 / 2023年6月5日 / 2023 06 15，允许 1~2 位月日）
//   2) 连续数字开头是 YYYYMMDD（20230615、IMG_20230615_143025、PXL_20230101123456789）
//   3) 10 位 epoch 秒 / 13 位 epoch 毫秒（如 IMG_1699999999、IMG_1699999999123）
// 三种都做合法性校验，非法日期（2 月 30 日等）直接跳过。
function dateFromFileName(fp) {
    const base = String(fp).replace(/\\/g, '/').split('/').pop() || ''
    const name = base.replace(/\.[^.]*$/, '')
    // 1) 带分隔符：月日可以是 1~2 位
    let m = name.match(/((?:19|20)\d{2})\s*[-_.年\s]\s*([01]?\d)\s*[-_.月\s]\s*([0-3]?\d)\s*日?/)
    if (m) {
        const d = validYmd(Number(m[1]), Number(m[2]), Number(m[3]))
        if (d) return d
    }
    const runs = name.match(/\d+/g) || []
    // 2) 数字串开头是 YYYYMMDD：兼容 8 位日期、14 位日期时间、手机相机长串等
    for (const run of runs) {
        if (run.length < 8) continue
        const d = validYmd(Number(run.slice(0, 4)), Number(run.slice(4, 6)), Number(run.slice(6, 8)))
        if (d) return d
    }
    // 3) epoch 秒 / 毫秒：必须整段数字刚好 10 / 13 位，且换算后落在合理年份范围内
    for (const run of runs) {
        const d = dateFromEpochRun(run)
        if (d) return d
    }
    return ''
}

// epoch 秒（10 位）或毫秒（13 位）→ YYYY-MM-DD，超出 1900~2099 视为普通数字串
function dateFromEpochRun(run) {
    if (run.length !== 10 && run.length !== 13) return ''
    const n = Number(run)
    if (!isFinite(n)) return ''
    const ms = run.length === 10 ? n * 1000 : n
    const d = new Date(ms)
    if (isNaN(d.getTime())) return ''
    const y = d.getFullYear()
    if (y < 1900 || y > 2099) return ''
    return y + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

// Date / 时间戳 → YYYY-MM-DD（按本地时区，与用户看到的文件时间一致）
function dateFromTime(t) {
    const d = t instanceof Date ? t : new Date(t)
    if (isNaN(d.getTime())) return ''
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

// 主入口：EXIF → 文件名 → 文件修改时间
async function ReadImageDate(fp) {
    try {
        let date = ''
        let source = ''
        // 1) EXIF 拍摄时间
        date = dateOnlyFromExif(await Exif.ReadExifDate(fp))
        if (date) source = 'exif'
        // 2) 文件名
        if (!date) {
            date = dateFromFileName(fp)
            if (date) source = 'name'
        }
        // 3) 文件修改时间
        if (!date) {
            try {
                date = dateFromTime(fs.statSync(fp).mtime)
                if (date) source = 'mtime'
            } catch (e) { /* 文件不存在等异常 */ }
        }
        // EXIF 属于拍摄时写入的信息，其余两种都是推测，渲染端据此给出提示
        return { ok: !!date, date, source, guessed: source === 'name' || source === 'mtime' }
    } catch (e) {
        return { ok: false, date: '', source: '', err: e.message }
    }
}

module.exports = { ReadImageDate, dateFromFileName, dateFromTime }
