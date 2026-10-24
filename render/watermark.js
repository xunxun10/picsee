// 添加水印模块（浏览器端，独立于 renderer.js）
//
// 交互与标记绘图一致：右键「添加水印」进入水印模式，水印直接画在图片上，
// 顶部操作条调整文字 / 日期 / 位置 / 不透明度 / 颜色，鼠标拖动水印可放到任意位置。
// 水印画布 #wm-canvas 的 left/top/width/height/transform 始终复制 #img-single，
// 所以缩放、旋转、翻页都跟着图片走；自定义位置按图片归一化中心坐标 (x, y) 保存。
//
// 保存：屏幕上只是预览，保存时按原图像素尺寸重新合成，输出到图片所在目录的
// watermarked 子文件夹；JPG / PNG / WebP 保持原扩展名，RAW 输出 JPG，其它输出 PNG。
//
// 对外只暴露 Watermark：
//   Watermark.init({ info, invoke, loadFull, currentFile, normFromClient })
//     info           状态栏 / toast 提示回调
//     invoke         主进程调用（API.Invoke），用于读取日期与写文件
//     loadFull       保存前加载全尺寸图片（RAW 用全尺寸缓存，其它返回原图）
//     currentFile    当前图片路径（翻页后水印跟着换图）
//     normFromClient 屏幕坐标 → 图片归一化坐标（含旋转换算，renderer 的 imgNormFromClient）
//   Watermark.toggle()      开关水印模式
//   Watermark.isActive()    是否处于水印模式（renderer 用来屏蔽平移等）
//   Watermark.sync()        drawSingle 之后调用：同步画布几何并重绘
//   Watermark.exit()        退出水印模式
(function (root) {
    'use strict'

    const CFG_KEY = 'picsee.watermark-cfg'
    const FONT_FAMILY = '"Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif'
    const DATE_TOKEN = '{date}'
    const TEXT_DEF = '{date}'   // 默认只显示日期
    const DATE_DEF = true
    const OPACITY_DEF = 55
    const COLOR_DEF = '#ffffff'
    const POSITION_DEF = 'bottom-right'
    const POSITIONS = ['bottom-center', 'bottom-left', 'bottom-right', 'full', 'custom']
    // 与 renderer / exif.js 的 RAW 列表保持一致：RAW 保存时输出 JPG
    const RAW_EXT = ['crw', 'cr2', 'nef', 'orf', 'raf', 'rw2', 'arw', 'dng']
    const DATE_SOURCE_TEXT = { exif: 'EXIF 拍摄时间', name: '文件名', mtime: '修改时间' }

    let hook = null
    let active = false
    let file = ''
    let busy = false
    let dateInfo = null      // { date: 'YYYY-MM-DD', source, guessed }
    let dateLoading = false
    let dateSeq = 0          // 换图 / 退出时丢弃上一次未完成的日期回调
    let customX = 0.5        // 自定义位置：水印中心在图上的归一化坐标
    let customY = 0.92
    let drag = null          // 拖动中：指针到水印中心的归一化偏移

    let canvas = null
    let bar = null
    let menuItem = null
    let textEl = null
    let dateEl = null
    let dateNoteEl = null
    let posEl = null
    let opacityEl = null
    let opacityValEl = null
    let colorEl = null

    const el = (id) => document.getElementById(id)
    const info = (msg) => { if (hook && hook.info) hook.info(msg) }

    // ===== 路径与名称 =====
    // 同时兼容 Windows 反斜杠与 Linux 正斜杠，避免 Linux 下拼出错误路径
    function splitPath(p) {
        const s = String(p || '')
        const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
        return {
            dir: i >= 0 ? s.slice(0, i) : '',
            name: i >= 0 ? s.slice(i + 1) : s,
            sep: i >= 0 ? s.charAt(i) : '\\',
        }
    }
    function baseName(p) {
        return splitPath(p).name.replace(/\.[^.]*$/, '') || 'watermark'
    }
    function extName(p) {
        const n = splitPath(p).name
        const i = n.lastIndexOf('.')
        return i === -1 ? '' : n.slice(i + 1).toLowerCase()
    }
    // 输出格式：尽量沿用原图；gif / bmp / tiff / ico / svg 等 canvas 不便按原格式
    // 编码的统一输出 PNG，RAW 输出 JPG。
    function outputExt(p) {
        const e = extName(p)
        if (e === 'jpg' || e === 'jpeg') return 'jpg'
        if (e === 'png') return 'png'
        if (e === 'webp') return 'webp'
        if (RAW_EXT.includes(e)) return 'jpg'
        return 'png'
    }

    // ===== 参数 =====
    function clampNum(v, lo, hi, def) {
        const n = Math.round(Number(v))
        return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
    }
    function clamp01(v, def) {
        const n = Number(v)
        return isFinite(n) ? Math.min(1, Math.max(0, n)) : def
    }
    function currentStyle() {
        return {
            color: /^#[0-9a-f]{6}$/i.test(colorEl.value) ? colorEl.value : COLOR_DEF,
            position: POSITIONS.includes(posEl.value) ? posEl.value : POSITION_DEF,
            opacity: clampNum(opacityEl.value, 0, 100, OPACITY_DEF) / 100,
        }
    }
    // 组装最终水印文字：勾选日期时把 {date} 替换为日期，没有占位符则追加在末尾
    function watermarkOptions() {
        const st = currentStyle()
        let text = textEl.value.trim()
        const withDate = dateEl.checked
        const date = dateInfo && dateInfo.date ? dateInfo.date : ''
        if (withDate && date) {
            if (text.indexOf(DATE_TOKEN) >= 0) text = text.split(DATE_TOKEN).join(date)
            else text = text ? text + ' ' + date : date
        } else {
            // 未勾选日期，或日期还没解析出来时，占位符不显示，
            // 避免把 {date} 原样印到图上
            text = text.split(DATE_TOKEN).join('').replace(/\s{2,}/g, ' ').trim()
        }
        return {
            text,
            position: st.position,
            opacity: st.opacity,
            color: st.color,
            x: customX,
            y: customY,
            dateUsed: !!(withDate && date),
            dateSource: withDate && date ? dateInfo.source : '',
            dateGuessed: !!(withDate && date && dateInfo.guessed),
        }
    }
    function saveCfg() {
        try {
            localStorage.setItem(CFG_KEY, JSON.stringify({
                text: textEl.value,
                date: dateEl.checked,
                position: posEl.value,
                opacity: clampNum(opacityEl.value, 0, 100, OPACITY_DEF),
                color: colorEl.value,
                x: customX,
                y: customY,
            }))
        } catch (e) { /* localStorage 不可用则忽略 */ }
    }
    function loadCfg() {
        let o = null
        try { o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null') } catch (e) { o = null }
        o = o || {}
        // 没有配置（首次打开 / 存储被清空）时回落到默认值：
        // 文字只显示日期、位置下右、不透明度 55%、白色
        textEl.value = typeof o.text === 'string' ? o.text : TEXT_DEF
        dateEl.checked = typeof o.date === 'boolean' ? o.date : DATE_DEF
        posEl.value = POSITIONS.includes(o.position) ? o.position : POSITION_DEF
        opacityEl.value = isFinite(o.opacity) ? clampNum(o.opacity, 0, 100, OPACITY_DEF) : OPACITY_DEF
        colorEl.value = /^#[0-9a-f]{6}$/i.test(o.color || '') ? o.color : COLOR_DEF
        customX = clamp01(o.x, 0.5)
        customY = clamp01(o.y, 0.92)
        opacityValEl.textContent = clampNum(opacityEl.value, 0, 100, OPACITY_DEF) + '%'
    }

    // ===== 水印排版 =====
    // 文字外框（图片局部坐标）：预览、拖动命中、最终保存共用同一套计算，
    // 保证「看到的在哪、拖到的在哪、存下来的就在哪」。
    function textBox(ctx, w, h, o) {
        const size = Math.max(1, Math.min(w, h) * 0.032)
        ctx.font = '700 ' + size + 'px ' + FONT_FAMILY
        const tw = ctx.measureText(o.text).width
        const th = size * 1.2
        const pad = Math.max(2, Math.min(w, h) * 0.035)
        let cx = w / 2
        let cy = h - pad - th / 2
        if (o.position === 'custom') {
            cx = o.x * w
            cy = o.y * h
        } else if (o.position === 'bottom-left') {
            cx = pad + tw / 2
        } else if (o.position === 'bottom-right') {
            cx = w - pad - tw / 2
        }
        // 收敛到图片内；文字比图片还宽 / 高时居中，避免跑出画面
        cx = (tw + pad * 2 >= w) ? w / 2 : Math.min(Math.max(cx, tw / 2 + pad), w - tw / 2 - pad)
        cy = (th + pad * 2 >= h) ? h / 2 : Math.min(Math.max(cy, th / 2 + pad), h - th / 2 - pad)
        return { cx, cy, w: tw, h: th, size }
    }

    // 在 (x, y, w, h) 的图片区域内绘制水印；屏幕预览与最终输出共用
    function paint(ctx, x, y, w, h, o) {
        const text = o.text
        if (!text || w <= 0 || h <= 0) return
        const size = Math.max(1, Math.min(w, h) * 0.032)
        ctx.save()
        ctx.beginPath()
        ctx.rect(x, y, w, h)
        ctx.clip()
        ctx.translate(x, y)
        ctx.globalAlpha = o.opacity
        ctx.fillStyle = o.color
        ctx.font = '700 ' + size + 'px ' + FONT_FAMILY
        // 轻微暗色阴影：浅色文字落在亮背景上也能辨认，且不改变所选颜色本身
        ctx.shadowColor = 'rgba(0, 0, 0, 0.5)'
        ctx.shadowBlur = Math.max(1, size * 0.18)
        ctx.shadowOffsetY = Math.max(1, size * 0.04)
        if (o.position === 'full') {
            // 全屏：以图片中心为原点旋转 -30°，在覆盖整张图的范围内平铺重复，
            // 相邻两行错开半格，避免文字排成一条条竖线。
            ctx.translate(w / 2, h / 2)
            ctx.rotate(-Math.PI / 6)
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            const tw = ctx.measureText(text).width
            const gx = Math.max(tw + size * 3, size * 10)
            const gy = size * 4
            const R = Math.sqrt(w * w + h * h) / 2 + Math.max(gx, gy)
            let row = 0
            for (let yy = -R; yy <= R; yy += gy) {
                const off = (row % 2) ? gx / 2 : 0
                for (let xx = -R; xx <= R; xx += gx) {
                    ctx.fillText(text, xx + off, yy)
                }
                row++
            }
        } else {
            // 下中 / 下左 / 下右 / 自定义：按文字外框居中绘制
            const b = textBox(ctx, w, h, o)
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.fillText(text, b.cx, b.cy)
        }
        ctx.restore()
    }

    // ===== 画布 =====
    // 画布几何跟随 #img-single（缩放 / 旋转 / 平移都只改它），
    // 位图按 devicePixelRatio 分配，文字在高 DPI 屏上也清晰。
    function sync() {
        if (!active || !canvas) return
        const img = el('img-single')
        if (!img) return
        ;['left', 'top', 'width', 'height', 'transform'].forEach((k) => {
            canvas.style[k] = img.style[k]
        })
        canvas.style.display = img.style.display === 'none' ? 'none' : 'block'
        canvas.style.pointerEvents = 'auto'
        const f = hook && hook.currentFile ? hook.currentFile() : ''
        if (f && f !== file) {
            file = f
            dateInfo = null
            loadDate()
        }
        draw()
    }

    // 画布位图上限：原图模式可放大到 20 倍，按显示尺寸 × devicePixelRatio 分配会达到
    // 上亿像素（几百 MB）甚至直接分配失败。超过预算时等比缩小位图，仍按 CSS 坐标绘制，
    // 水印位置不受影响；只有极端放大时文字会略微变软。
    const MAX_BITMAP_PIXELS = 16 * 1024 * 1024

    function draw() {
        if (!active || !canvas) return
        const w = canvas.clientWidth
        const h = canvas.clientHeight
        if (!w || !h) return
        const dpr = window.devicePixelRatio || 1
        let bw = Math.max(1, Math.round(w * dpr))
        let bh = Math.max(1, Math.round(h * dpr))
        const over = Math.sqrt(MAX_BITMAP_PIXELS / (bw * bh))
        if (over < 1) {
            bw = Math.max(1, Math.round(bw * over))
            bh = Math.max(1, Math.round(bh * over))
        }
        if (canvas.width !== bw) canvas.width = bw
        if (canvas.height !== bh) canvas.height = bh
        const ctx = canvas.getContext('2d')
        // 改过 width/height 会重置变换；按 CSS 像素坐标绘制（位图被缩小时同样按比例映射）
        ctx.setTransform(bw / w, 0, 0, bh / h, 0, 0)
        ctx.clearRect(0, 0, w, h)
        const o = watermarkOptions()
        paint(ctx, 0, 0, w, h, o)
        canvas.style.cursor = drag ? 'grabbing' : (o.position === 'full' ? 'default' : 'grab')
    }

    // ===== 日期 =====
    function updateDateNote() {
        if (!dateNoteEl) return
        if (!dateEl.checked) {
            dateNoteEl.classList.add('hidden')
            dateNoteEl.textContent = ''
            return
        }
        dateNoteEl.classList.remove('hidden')
        if (dateLoading) {
            dateNoteEl.textContent = '日期解析中…'
            dateNoteEl.classList.remove('guess')
            return
        }
        if (dateInfo && dateInfo.date) {
            const guessed = !!dateInfo.guessed || dateInfo.source !== 'exif'
            dateNoteEl.classList.toggle('guess', guessed)
            if (dateInfo.source === 'exif') {
                dateNoteEl.textContent = dateInfo.date + '（EXIF）'
            } else {
                dateNoteEl.textContent = dateInfo.date + '（' +
                    (DATE_SOURCE_TEXT[dateInfo.source] || '文件') + '推测，可能不准确）'
            }
        } else {
            dateNoteEl.textContent = '未找到日期'
            dateNoteEl.classList.remove('guess')
        }
    }
    // 解析日期：EXIF → 文件名 → 文件修改时间，异步不影响水印显示
    function loadDate() {
        const seq = ++dateSeq
        dateLoading = true
        updateDateNote()
        if (!hook || !hook.invoke) {
            dateLoading = false
            updateDateNote()
            return
        }
        Promise.resolve(hook.invoke({ type: 'image-date', path: file }))
            .then((r) => {
                if (seq !== dateSeq) return
                dateLoading = false
                dateInfo = (r && r.ok && r.date)
                    ? { date: r.date, source: r.source, guessed: !!r.guessed }
                    : null
                updateDateNote()
                draw()
            })
            .catch(() => {
                if (seq !== dateSeq) return
                dateLoading = false
                updateDateNote()
                draw()
            })
    }

    // ===== 拖动水印 =====
    function pointNorm(e) {
        if (!hook || !hook.normFromClient) return null
        return hook.normFromClient(e.clientX, e.clientY)
    }
    function onPointerDown(e) {
        if (!active || e.button !== 0) return
        const p = pointNorm(e)
        if (!p) return
        const o = watermarkOptions()
        if (o.position === 'full') {
            info('全屏重复模式不能拖动，可先在「位置」里换成其它选项')
            return
        }
        const w = canvas.clientWidth
        const h = canvas.clientHeight
        const b = textBox(canvas.getContext('2d'), w, h, o)
        const lx = p.nu * w
        const ly = p.nv * h
        const inText = o.position === 'custom' &&
            lx >= b.cx - b.w / 2 && lx <= b.cx + b.w / 2 &&
            ly >= b.cy - b.h / 2 && ly <= b.cy + b.h / 2
        if (inText) {
            // 按住已有的水印拖动：保持相对位置，不跳到指针处
            drag = { ox: customX - p.nu, oy: customY - p.nv }
        } else {
            // 点其它位置：把水印移到这里并继续拖动（收敛到图片内，避免点在图外时跑出画面）
            customX = clamp01(p.nu, customX)
            customY = clamp01(p.nv, customY)
            drag = { ox: 0, oy: 0 }
            posEl.value = 'custom'
        }
        try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        draw()
        e.preventDefault()
    }
    function onPointerMove(e) {
        if (!drag) return
        const p = pointNorm(e)
        if (!p) return
        customX = clamp01(p.nu + drag.ox, customX)
        customY = clamp01(p.nv + drag.oy, customY)
        draw()
        e.preventDefault()
    }
    function onPointerUp(e) {
        if (!drag) return
        drag = null
        saveCfg()
        draw()
        if (e && e.pointerId !== undefined) {
            try { canvas.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        }
    }

    // ===== 保存 =====
    function dataUrlToBytes(dataUrl) {
        const b64 = String(dataUrl).split(',')[1] || ''
        const bin = atob(b64)
        const out = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
        return out
    }
    async function save() {
        if (!active || busy) return
        const f = hook && hook.currentFile ? hook.currentFile() : ''
        if (!f) { info('请先打开一张图片'); return }
        file = f
        // 日期还没解析完就保存会漏掉日期，先等解析结果
        if (dateEl.checked && dateLoading) { info('正在解析日期，请稍候'); return }
        const o = watermarkOptions()
        if (!o.text) {
            if (dateEl.checked) info('未解析到可用日期，请输入水印文字')
            else info('请输入水印文字，或勾选「日期」')
            return
        }
        if (!hook.invoke || !hook.loadFull) return
        busy = true
        try {
            const img = await hook.loadFull(f)
            if (!img) { info('图片无法解码，无法保存水印'); return }
            const c = document.createElement('canvas')
            c.width = img.naturalWidth || img.width
            c.height = img.naturalHeight || img.height
            const ctx = c.getContext('2d')
            ctx.drawImage(img, 0, 0)
            paint(ctx, 0, 0, c.width, c.height, o)
            const ext = outputExt(f)
            let dataUrl
            if (ext === 'jpg') dataUrl = c.toDataURL('image/jpeg', 0.95)
            else if (ext === 'webp') dataUrl = c.toDataURL('image/webp', 0.95)
            else dataUrl = c.toDataURL('image/png')
            const bytes = dataUrlToBytes(dataUrl)
            const p = splitPath(f)
            const outPath = p.dir + p.sep + 'watermarked' + p.sep + baseName(f) + '.' + ext
            const r = await hook.invoke({ type: 'save-format-bin', path: outPath, bytes })
            if (!r || !r.ok) {
                info('水印图片保存失败：' + ((r && r.err) || '写入文件出错'))
                return
            }
            saveCfg()
            info('水印图片已保存：watermarked' + p.sep + baseName(f) + '.' + ext +
                (o.dateGuessed ? '（日期为推测：' + (DATE_SOURCE_TEXT[o.dateSource] || '文件') + '）' : ''))
        } finally {
            busy = false
        }
    }

    // ===== 模式开关 =====
    function start() {
        if (active) return
        const f = hook && hook.currentFile ? hook.currentFile() : ''
        if (!f) { info('请先打开一张图片'); return }
        active = true
        file = f
        dateInfo = null
        drag = null
        bar.classList.remove('hidden')
        if (menuItem) menuItem.textContent = '退出添加水印'
        loadDate()
        sync()
        info('拖动水印可调整位置；「保存」按原图分辨率输出到 watermarked 文件夹')
    }
    function exit() {
        if (!active) return
        active = false
        drag = null
        dateSeq++
        if (bar) bar.classList.add('hidden')
        if (canvas) {
            canvas.style.display = 'none'
            const ctx = canvas.getContext('2d')
            ctx.clearRect(0, 0, canvas.width, canvas.height)
        }
        if (menuItem) menuItem.textContent = '添加水印'
        info('已退出添加水印')
    }
    function toggle() {
        if (active) exit()
        else start()
    }
    function isActive() { return active }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        canvas = el('wm-canvas')
        bar = el('wm-bar')
        menuItem = document.querySelector('#ctxmenu .cm-item[data-cmd="watermark"]')
        textEl = el('wm-text')
        dateEl = el('wm-date')
        dateNoteEl = el('wm-date-note')
        posEl = el('wm-position')
        opacityEl = el('wm-opacity')
        opacityValEl = el('wm-opacity-val')
        colorEl = el('wm-color')

        loadCfg()

        textEl.addEventListener('input', draw)
        textEl.addEventListener('change', saveCfg)
        dateEl.addEventListener('change', () => {
            saveCfg()
            updateDateNote()
            draw()
        })
        posEl.addEventListener('change', () => {
            saveCfg()
            draw()
        })
        opacityEl.addEventListener('input', () => {
            opacityValEl.textContent = clampNum(opacityEl.value, 0, 100, OPACITY_DEF) + '%'
            draw()
        })
        opacityEl.addEventListener('change', saveCfg)
        colorEl.addEventListener('input', draw)
        colorEl.addEventListener('change', saveCfg)
        el('wm-save').addEventListener('click', save)
        el('wm-exit').addEventListener('click', exit)

        // 操作条里的输入不触发全局快捷键（翻页 / 删除等），Esc 仍可退出
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (e.key === 'Escape') exit()
        })

        canvas.addEventListener('pointerdown', onPointerDown)
        canvas.addEventListener('pointermove', onPointerMove)
        canvas.addEventListener('pointerup', onPointerUp)
        canvas.addEventListener('pointercancel', onPointerUp)
        canvas.addEventListener('lostpointercapture', () => onPointerUp(null))
    }

    root.Watermark = { init, toggle, isActive, sync, exit }
})(typeof self !== 'undefined' ? self : this)
