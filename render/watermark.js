// 添加水印模块（浏览器端，独立于 renderer.js）
//
// 交互与标注一致：右键「添加水印」进入水印模式，水印直接画在图片上，
// 顶部操作条调整文字 / 日期 / 位置 / 不透明度 / 粗细 / 颜色，只有按住水印文字时才能拖动。
// 水印画布 #wm-canvas 的 left/top/width/height/transform 始终复制 #img-single，
// 所以缩放、旋转、翻页都跟着图片走；自定义位置按图片归一化中心坐标 (x, y) 保存。
// 文字支持用字面量 \n 换行，每行在水印外框内居中；日期来源提示显示在底部状态栏。
//
// 保存：屏幕上只是预览，保存时按原图像素尺寸重新合成，输出到图片所在目录的
// watermarked 子文件夹；JPG / PNG / WebP 保持原扩展名，RAW 输出 JPG，其它输出 PNG。
//
// 对外只暴露 Watermark：
//   Watermark.init({ info, invoke, loadFull, currentFile, normFromClient, widenWindow })
//     info           状态栏 / toast 提示回调
//     invoke         主进程调用（API.Invoke），用于读取日期与写文件
//     loadFull       保存前加载全尺寸图片（RAW 用全尺寸缓存，其它返回原图）
//     currentFile    当前图片路径（翻页后水印跟着换图）
//     normFromClient 屏幕坐标 → 图片归一化坐标（含旋转换算，renderer 的 imgNormFromClient）
//     widenWindow    操作条比窗口宽时请求主进程加宽窗口（可选）
//   Watermark.toggle()      开关水印模式
//   Watermark.isActive()    是否处于水印模式（renderer 用来屏蔽平移等）
//   Watermark.sync()        drawSingle 之后调用：同步画布几何并重绘
//   Watermark.save()        保存水印图片（操作条「保存」与 Enter 共用）
//   Watermark.exit()        退出水印模式
//   取消水印：操作条「取消水印」或 Ctrl+Z 只隐藏叠加层并跳过保存，
//   文字 / 位置 / 不透明度等参数保留；再按一次或改任一参数即可恢复。
(function (root) {
    'use strict'

    const CFG_KEY = 'picsee.watermark-cfg'
    // 保存时的重编码质量（共享常量见 util/constants.js，与格式转换 / 旋转保存 / 填充一致）
    const { IMG_QUALITY } = PICSEE_CONST
    const FONT_FAMILY = '"Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif'
    const DATE_TOKEN = '{date}'
    const TEXT_DEF = '{date}'   // 默认只显示日期
    const OPACITY_DEF = 55
    const WEIGHT_DEF = 400      // 文字线条粗细（font-weight），默认常规，比原来的粗体细
    const WEIGHT_MIN = 100
    const WEIGHT_MAX = 900
    const COLOR_DEF = '#ffffff'
    const POSITION_DEF = 'bottom-right'
    const POSITIONS = ['bottom-center', 'bottom-left', 'bottom-right', 'full', 'custom']
    // 与 renderer / exif.js 的 RAW 列表保持一致：RAW 保存时输出 JPG
    const RAW_EXT = ['crw', 'cr2', 'nef', 'orf', 'raf', 'rw2', 'arw', 'dng']
    const DATE_SOURCE_TEXT = { exif: 'EXIF 拍摄时间', name: '文件名', mtime: '修改时间' }

    let hook = null
    let active = false
    // 内容编辑模式下可能同时保留水印叠加层，但只有切到水印子模式时才接收指针
    let enabled = false
    let file = ''
    let busy = false
    let dateInfo = null      // { date: 'YYYY-MM-DD', source, guessed }
    let dateLoading = false
    let dateSeq = 0          // 换图 / 退出时丢弃上一次未完成的日期回调
    let customX = 0.5        // 自定义位置：水印中心在图上的归一化坐标
    let customY = 0.92
    let drag = null          // 拖动中：指针到水印中心的归一化偏移
    let hover = false        // 指针是否停在水印文字上（只有这时才显示抓手并允许拖动）
    // 取消水印：只隐藏当前画面里的水印并跳过保存，文字 / 位置 / 参数都保留；
    // 改任一参数、点「恢复水印」或再按一次 Ctrl+Z 就会重新显示。
    let visible = true

    let canvas = null
    let bar = null
    let menuItem = null
    let textEl = null
    let dateEl = null
    let posEl = null
    let opacityEl = null
    let weightEl = null
    let colorEl = null
    let cancelEl = null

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
        // 数字框清空时会得到空字符串，Number('') 为 0，直接参与计算会让水印瞬间消失 / 变细，
        // 这里按默认值处理，等用户重新输入有效数字再更新
        if (v === '' || v === null || v === undefined) return def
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
            weight: clampNum(weightEl.value, WEIGHT_MIN, WEIGHT_MAX, WEIGHT_DEF),
        }
    }
    // 组装最终水印文字：勾选日期时把 {date} 替换为日期。
    // {date} 是显示占位符，只有文字里保留它才会显示日期，不再自动追加到末尾。
    function watermarkOptions() {
        const st = currentStyle()
        // 输入框是单行，支持用字面量 \n 表示换行（也兼容直接粘贴进来的真实换行）
        let text = textEl.value.replace(/\\n/g, '\n').trim()
        const withDate = dateEl.checked
        const date = dateInfo && dateInfo.date ? dateInfo.date : ''
        const useDate = !!(withDate && date && text.indexOf(DATE_TOKEN) >= 0)
        if (withDate && date) {
            if (useDate) text = text.split(DATE_TOKEN).join(date)
        } else {
            // 未勾选日期，或日期还没解析出来时，占位符不显示，
            // 避免把 {date} 原样印到图上；逐行清理，保留换行结构
            text = text.split('\n').map((line) => line
                .split(DATE_TOKEN).join('')
                .replace(/[ \t]{2,}/g, ' ')
                .trim()).join('\n').trim()
        }
        return {
            text,
            position: st.position,
            opacity: st.opacity,
            color: st.color,
            weight: st.weight,
            x: customX,
            y: customY,
            dateUsed: useDate,
            dateSource: useDate ? dateInfo.source : '',
            dateGuessed: !!(useDate && dateInfo.guessed),
        }
    }
    function saveCfg() {
        try {
            localStorage.setItem(CFG_KEY, JSON.stringify({
                text: textEl.value,
                position: posEl.value,
                opacity: clampNum(opacityEl.value, 0, 100, OPACITY_DEF),
                weight: clampNum(weightEl.value, WEIGHT_MIN, WEIGHT_MAX, WEIGHT_DEF),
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
        // 文字只显示日期、位置下右、不透明度 55%、常规粗细、白色
        textEl.value = typeof o.text === 'string' ? o.text : TEXT_DEF
        // 复选框以文字里是否保留 {date} 为准，载入时也保持一致
        dateEl.checked = textEl.value.indexOf(DATE_TOKEN) >= 0
        posEl.value = POSITIONS.includes(o.position) ? o.position : POSITION_DEF
        opacityEl.value = isFinite(o.opacity) ? clampNum(o.opacity, 0, 100, OPACITY_DEF) : OPACITY_DEF
        weightEl.value = isFinite(o.weight) ? clampNum(o.weight, WEIGHT_MIN, WEIGHT_MAX, WEIGHT_DEF) : WEIGHT_DEF
        colorEl.value = /^#[0-9a-f]{6}$/i.test(o.color || '') ? o.color : COLOR_DEF
        customX = clamp01(o.x, 0.5)
        customY = clamp01(o.y, 0.92)
    }

    // ===== 日期占位符 =====
    // 勾选日期：文字里没有 {date} 就补到末尾；空文字则只保留占位符
    function addDateToken() {
        if (textEl.value.indexOf(DATE_TOKEN) >= 0) return
        const v = textEl.value
        if (!v.trim()) {
            textEl.value = DATE_TOKEN
            return
        }
        textEl.value = v.replace(/[ \t]+$/, '') + ' ' + DATE_TOKEN
    }
    // 取消日期：移除文字里的 {date}；占位符独占一行时整行删掉，避免留下空行
    function removeDateToken() {
        if (textEl.value.indexOf(DATE_TOKEN) < 0) return
        const out = []
        textEl.value.split('\n').forEach((line) => {
            if (line.indexOf(DATE_TOKEN) < 0) { out.push(line); return }
            const cleaned = line.split(DATE_TOKEN).join('').replace(/[ \t]{2,}/g, ' ').trim()
            if (cleaned) out.push(cleaned)
        })
        textEl.value = out.join('\n').trim()
    }

    // 文字里是否还有 {date}，日期复选框跟着同步：
    // 手动删掉占位符时取消勾选，手动加回来时自动勾选
    function syncDateCheckbox() {
        const has = textEl.value.indexOf(DATE_TOKEN) >= 0
        if (dateEl.checked === has) return
        dateEl.checked = has
        updateDateNote()
    }

    // ===== 水印排版 =====
    // 文字外框（图片局部坐标）：预览、拖动命中、最终保存共用同一套计算，
    // 保证「看到的在哪、拖到的在哪、存下来的就在哪」。
    // 文字可用 \n 换行；外框取最长一行的宽度、所有行的总高度，每一行都在框内水平居中。
    function fontOf(o, size) {
        const weight = clampNum(o.weight, WEIGHT_MIN, WEIGHT_MAX, WEIGHT_DEF)
        return weight + ' ' + size + 'px ' + FONT_FAMILY
    }
    function measureTextBlock(ctx, o, size) {
        const lines = String(o.text || '').split('\n')
        ctx.font = fontOf(o, size)
        let tw = 0
        for (let i = 0; i < lines.length; i++) {
            const lw = ctx.measureText(lines[i]).width
            if (lw > tw) tw = lw
        }
        // 行高拉开到字号的 1.5 倍，多行之间留出明显间距
        const lh = size * 1.5
        return { lines, tw, lh, th: lh * lines.length }
    }
    function textBox(ctx, w, h, o) {
        const size = Math.max(1, Math.min(w, h) * 0.032)
        const m = measureTextBlock(ctx, o, size)
        const tw = m.tw
        const th = m.th
        const pad = Math.max(2, Math.min(w, h) * 0.025)
        // 行框高度是字号的 1.5 倍，而中文字形的可见高度约为一个字号，
        // 所以行框底边到可见文字底边还有 (行高 - 字号) / 2 的空白。
        // 这里把它扣掉，让「看得见的底边」到图片底部正好是 pad；
        // 否则大图上这段空白会随字号一起放大，底部显得很空。
        const slack = (m.lh - size) / 2
        let cx = w / 2
        let cy = h - pad - th / 2 + slack
        if (o.position === 'custom') {
            cx = o.x * w
            cy = o.y * h
        } else if (o.position === 'bottom-left') {
            cx = pad + tw / 2
        } else if (o.position === 'bottom-right') {
            cx = w - pad - tw / 2
        }
        // 收敛到图片内；文字比图片还宽 / 高时居中，避免跑出画面。
        // 预设位置（下中 / 下左 / 下右）保留 pad，左右也留 pad；
        // 自定义位置按「可见文字」而不是 1.5 倍行高的外框限制，这样拖到最下面 /
        // 最左边时文字能真正贴边，不会留下看不见的最小边距。
        const custom = o.position === 'custom'
        const minCx = tw / 2 + (custom ? 0 : pad)
        const maxCx = w - tw / 2 - (custom ? 0 : pad)
        cx = (minCx >= maxCx) ? w / 2 : Math.min(Math.max(cx, minCx), maxCx)
        const minCy = th / 2 + (custom ? -slack : pad)
        const maxCy = h - th / 2 + (custom ? slack : 0)
        cy = (minCy >= maxCy) ? h / 2 : Math.min(Math.max(cy, minCy), maxCy)
        return { cx, cy, w: tw, h: th, size, lines: m.lines, lh: m.lh }
    }
    // 从外框顶部算起，每行文字的中心 y；所有行共用同一中心线，形成居中的文字块
    function lineCenters(box) {
        const out = []
        const top = box.cy - box.h / 2 + box.lh / 2
        for (let i = 0; i < box.lines.length; i++) out.push(top + i * box.lh)
        return out
    }

    // 在 (x, y, w, h) 的图片区域内绘制水印；屏幕预览与最终输出共用
    function paint(ctx, x, y, w, h, o) {
        const text = o.text
        if (!text || w <= 0 || h <= 0) return
        const size = Math.max(1, Math.min(w, h) * 0.032)
        const m = measureTextBlock(ctx, o, size)
        ctx.save()
        ctx.beginPath()
        ctx.rect(x, y, w, h)
        ctx.clip()
        ctx.translate(x, y)
        ctx.globalAlpha = o.opacity
        ctx.fillStyle = o.color
        ctx.font = fontOf(o, size)
        // 轻微暗色阴影：浅色文字落在亮背景上也能辨认，且不改变所选颜色本身。
        // 阴影比原来更收敛，避免文字看起来发虚、线条变粗。
        ctx.shadowColor = 'rgba(0, 0, 0, 0.5)'
        ctx.shadowBlur = Math.max(1, size * 0.12)
        ctx.shadowOffsetY = Math.max(1, size * 0.03)
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        if (o.position === 'full') {
            // 全屏：以图片中心为原点旋转 -30°，在覆盖整张图的范围内平铺重复，
            // 相邻两行错开半格，避免文字排成一条条竖线。
            ctx.translate(w / 2, h / 2)
            ctx.rotate(-Math.PI / 6)
            const gx = Math.max(m.tw + size * 3, size * 10)
            const gy = Math.max(m.th + size * 2, size * 4)
            const R = Math.sqrt(w * w + h * h) / 2 + Math.max(gx, gy)
            const blockTop = -m.th / 2 + m.lh / 2
            let row = 0
            for (let yy = -R; yy <= R; yy += gy) {
                const off = (row % 2) ? gx / 2 : 0
                for (let xx = -R; xx <= R; xx += gx) {
                    for (let i = 0; i < m.lines.length; i++) {
                        ctx.fillText(m.lines[i], xx + off, yy + blockTop + i * m.lh)
                    }
                }
                row++
            }
        } else {
            // 下中 / 下左 / 下右 / 自定义：按文字外框绘制，每一行都在框内水平居中
            const b = textBox(ctx, w, h, o)
            const ys = lineCenters(b)
            for (let i = 0; i < b.lines.length; i++) {
                ctx.fillText(b.lines[i], b.cx, ys[i])
            }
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
        canvas.style.pointerEvents = (active && enabled) ? 'auto' : 'none'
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
        if (!w || !h) { updateCancel(); return }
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
        if (!visible) {
            updateCancel()
            updateCursor()
            return
        }
        const o = watermarkOptions()
        paint(ctx, 0, 0, w, h, o)
        updateCancel()
        updateCursor()
    }

    // 用户改了文字 / 日期 / 位置 / 透明度 / 粗细 / 颜色或拖动水印时，
    // 说明又想显示水印了：先恢复可见再重绘。
    function refresh() {
        visible = true
        draw()
    }

    // 取消水印按钮的文案与可用状态：没有文字时没有水印可取消；
    // 隐藏后按钮变成「恢复水印」，再点一次或按 Ctrl+Z 恢复。
    function updateCancel() {
        if (!cancelEl) return
        // 已取消时始终可以恢复（即使当前图片的日期还没解析出来）
        if (!visible) {
            cancelEl.disabled = false
            cancelEl.textContent = '恢复水印'
            cancelEl.title = '恢复水印：重新显示已取消的水印（Ctrl+Z）'
            cancelEl.setAttribute('aria-label', '恢复水印')
            return
        }
        const hasText = !!watermarkOptions().text
        if (!hasText) {
            cancelEl.disabled = true
            cancelEl.textContent = '取消水印'
            cancelEl.title = '当前没有水印文字'
            cancelEl.setAttribute('aria-label', '取消水印')
            return
        }
        cancelEl.disabled = false
        cancelEl.textContent = '取消水印'
        cancelEl.title = '取消水印：从当前画面移除水印并跳过保存，保留文字与参数（Ctrl+Z）'
        cancelEl.setAttribute('aria-label', '取消水印')
    }

    // 取消 / 恢复水印：只切换叠加层的可见性，不修改配置。
    function toggleVisible() {
        if (!active) return
        // 只有已经显示水印时才需要「取消」；隐藏状态下直接恢复
        if (visible && !watermarkOptions().text) {
            info('当前没有水印文字，无需取消')
            return
        }
        visible = !visible
        draw()
        if (visible) {
            info('已恢复水印')
        } else {
            info('已取消水印：保存时不再叠加，文字与参数已保留（再按 Ctrl+Z 可恢复）')
        }
    }

    function updateCursor() {
        if (!canvas) return
        if (!enabled) { canvas.style.cursor = 'default'; return }
        canvas.style.cursor = drag ? 'grabbing' : (hover ? 'grab' : 'default')
    }

    // ===== 日期 =====
    // 日期来源提示放在底部状态栏的信息框里，不再占用操作条，
    // 操作条只保留文字 / 日期 / 位置 / 不透明度 / 粗细 / 颜色。
    function setStatus(msg) {
        const st = document.getElementById('st-info')
        if (st) st.textContent = msg || ''
    }
    function updateDateNote() {
        if (!dateEl.checked) {
            setStatus('')
            return
        }
        if (dateLoading) {
            setStatus('日期解析中…')
            return
        }
        if (dateInfo && dateInfo.date) {
            if (dateInfo.source === 'exif') {
                setStatus('日期：' + dateInfo.date + '（EXIF）')
            } else {
                setStatus('日期：' + dateInfo.date + '（' +
                    (DATE_SOURCE_TEXT[dateInfo.source] || '文件') + '推测，可能不准确）')
            }
        } else {
            setStatus('未找到日期')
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
    // 指针是否落在水印文字外框内（外框按多行文字计算，留 4px 容错便于点中）
    function isOverText(e, o) {
        if (o.position === 'full') return false
        const p = pointNorm(e)
        if (!p || !canvas) return false
        const w = canvas.clientWidth
        const h = canvas.clientHeight
        if (!w || !h) return false
        const b = textBox(canvas.getContext('2d'), w, h, o)
        if (!b.w || !b.h) return false
        const lx = p.nu * w
        const ly = p.nv * h
        const pad = 4
        return lx >= b.cx - b.w / 2 - pad && lx <= b.cx + b.w / 2 + pad &&
            ly >= b.cy - b.h / 2 - pad && ly <= b.cy + b.h / 2 + pad
    }
    function onPointerDown(e) {
        if (!active || !enabled || !visible || e.button !== 0) return
        const o = watermarkOptions()
        if (o.position === 'full') {
            info('全屏重复模式不能拖动，可先在「位置」里换成其它选项')
            return
        }
        // 只有按住水印本身才能拖动；点图片其它位置不移动水印
        if (!isOverText(e, o)) return
        const p = pointNorm(e)
        if (!p) return
        if (o.position !== 'custom') {
            // 从下中 / 下左 / 下右开始拖动时，先把当前位置记成自定义坐标，
            // 保持水印原来在哪就还在哪，不会跳到指针处
            const w = canvas.clientWidth
            const h = canvas.clientHeight
            const b = textBox(canvas.getContext('2d'), w, h, o)
            customX = clamp01(b.cx / w, customX)
            customY = clamp01(b.cy / h, customY)
            posEl.value = 'custom'
        }
        // 按住已有的水印拖动：保持相对位置，不跳到指针处
        drag = { ox: customX - p.nu, oy: customY - p.nv }
        hover = true
        try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        draw()
        e.preventDefault()
    }
    function onPointerMove(e) {
        if (!active || !enabled) return
        if (!visible) {
            if (hover) { hover = false; updateCursor() }
            return
        }
        if (!drag) {
            // 未拖动时只更新抓手状态：指针在水印上才显示 grab
            const o = watermarkOptions()
            hover = isOverText(e, o)
            updateCursor()
            return
        }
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
        // 拖到边缘时 textBox 会把中心收回来；把实际显示的中心存下来，
        // 避免保存值与显示值不一致导致下次拖动时跳一下。
        if (canvas) {
            const w = canvas.clientWidth
            const h = canvas.clientHeight
            if (w && h) {
                const b = textBox(canvas.getContext('2d'), w, h, watermarkOptions())
                customX = clamp01(b.cx / w, customX)
                customY = clamp01(b.cy / h, customY)
            }
        }
        saveCfg()
        draw()
        if (e && e.pointerId !== undefined) {
            try { canvas.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        }
    }
    function onPointerLeave() {
        if (drag) return
        hover = false
        updateCursor()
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
        // 日期还没解析完就保存会漏掉日期，先等解析结果。
        // 只有文字里保留 {date} 占位符时才需要等，否则日期根本不会显示。
        const needDate = dateEl.checked && textEl.value.indexOf(DATE_TOKEN) >= 0
        if (needDate && dateLoading) { info('正在解析日期，请稍候'); return }
        const o = watermarkOptions()
        if (!o.text) {
            if (needDate && !dateInfo) info('未解析到可用日期，请输入水印文字')
            else info('请输入水印文字（日期位置用 {date} 表示）')
            return
        }
        if (!visible) { info('水印已取消，保存时不会叠加水印'); return }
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
            if (ext === 'jpg') dataUrl = c.toDataURL('image/jpeg', IMG_QUALITY.ULTRA)
            else if (ext === 'webp') dataUrl = c.toDataURL('image/webp', IMG_QUALITY.ULTRA)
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
    // 操作条居中显示；若窗口宽度不足以完整放下一行控件，请主进程把窗口加宽
    // （受屏幕工作区限制，加宽后仍放不下时操作条才会自然换行）；不改变窗口高度。
    function fitBar() {
        if (!active || !bar || !hook) return
        const prevWidth = bar.style.width
        const prevMax = bar.style.maxWidth
        bar.style.width = 'max-content'
        bar.style.maxWidth = 'none'
        const need = Math.ceil(bar.getBoundingClientRect().width) + 20
        bar.style.width = prevWidth
        bar.style.maxWidth = prevMax
        const avail = document.documentElement.clientWidth || window.innerWidth
        if (need > avail && hook.widenWindow) hook.widenWindow(need)
    }
    function start() {
        if (active) return
        const f = hook && hook.currentFile ? hook.currentFile() : ''
        if (!f) { info('请先打开一张图片'); return }
        active = true
        enabled = true
        visible = true
        file = f
        dateInfo = null
        drag = null
        hover = false
        bar.classList.remove('hidden')
        loadDate()
        sync()
        // 等浏览器完成布局后再量操作条自然宽度
        if (window.requestAnimationFrame) window.requestAnimationFrame(fitBar)
        else setTimeout(fitBar, 0)
    }
    // 切换子模式时只开关指针事件，水印叠加层继续保留在画面上
    function setEnabled(on) {
        const next = !!on
        if (enabled === next) return
        enabled = next
        if (!next) {
            drag = null
            hover = false
        }
        if (canvas) canvas.style.pointerEvents = (active && enabled) ? 'auto' : 'none'
        updateCursor()
    }
    function showBar(on) {
        if (!bar) return
        bar.classList.toggle('hidden', !on)
    }
    // silent=true 时由内容编辑模式统一提示 / 重绘
    function exit(silent) {
        if (!active) return
        active = false
        enabled = false
        visible = true
        drag = null
        hover = false
        dateSeq++
        if (bar) bar.classList.add('hidden')
        if (canvas) {
            canvas.style.display = 'none'
            canvas.style.pointerEvents = 'none'
            const ctx = canvas.getContext('2d')
            ctx.clearRect(0, 0, canvas.width, canvas.height)
        }
        if (!silent) info('已退出添加水印')
    }

    // 把当前水印按原图分辨率画到任意 2D 上下文（内容编辑保存时与底图合成）
    function paintOn(ctx) {
        if (!ctx || !ctx.canvas) return false
        if (!visible) return false
        const o = watermarkOptions()
        if (!o.text) return false
        paint(ctx, 0, 0, ctx.canvas.width, ctx.canvas.height, o)
        return true
    }
    function toggle() {
        if (active) exit()
        else start()
    }
    function isActive() { return active }

    // 文本输入框里的 Ctrl+Z 保留浏览器自己的文字撤销（与标注 / 填充一致）；
    // 数字框、下拉框和画面上的 Ctrl+Z 用来取消 / 恢复水印。
    function isTextInput() {
        const ae = document.activeElement
        if (!ae) return false
        if (ae.isContentEditable || ae.tagName === 'TEXTAREA') return true
        if (ae.tagName !== 'INPUT') return false
        const t = (ae.type || 'text').toLowerCase()
        return t === 'text' || t === 'search' || t === 'url' ||
            t === 'email' || t === 'password' || t === 'tel'
    }
    function onKeyDown(e) {
        if (!active || !enabled) return
        if (document.querySelector('.modal:not(.hidden)')) return
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.code !== 'KeyZ') return
        if (isTextInput()) return
        e.preventDefault()
        e.stopPropagation()
        toggleVisible()
    }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        canvas = el('wm-canvas')
        bar = el('wm-bar')
        menuItem = document.querySelector('#ctxmenu .cm-item[data-cmd="watermark"]')
        textEl = el('wm-text')
        dateEl = el('wm-date')
        posEl = el('wm-position')
        opacityEl = el('wm-opacity')
        weightEl = el('wm-weight')
        colorEl = el('wm-color')
        cancelEl = el('wm-cancel')

        loadCfg()

        textEl.addEventListener('input', () => {
            syncDateCheckbox()
            refresh()
        })
        textEl.addEventListener('change', () => {
            syncDateCheckbox()
            saveCfg()
        })
        dateEl.addEventListener('change', () => {
            // 勾选 / 取消日期时同步文字里的 {date} 占位符：
            // 勾选时没有占位符就补上，取消时已有占位符就移除
            if (dateEl.checked) addDateToken()
            else removeDateToken()
            saveCfg()
            updateDateNote()
            refresh()
        })
        posEl.addEventListener('change', () => {
            saveCfg()
            refresh()
        })
        opacityEl.addEventListener('input', refresh)
        opacityEl.addEventListener('change', saveCfg)
        weightEl.addEventListener('input', refresh)
        weightEl.addEventListener('change', saveCfg)
        colorEl.addEventListener('input', refresh)
        colorEl.addEventListener('change', saveCfg)
        if (cancelEl) {
            cancelEl.addEventListener('click', toggleVisible)
            // 避免点完按钮后焦点留在按钮上，Enter / 空格误触
            cancelEl.addEventListener('mousedown', (e) => e.preventDefault())
        }
        // 保存按钮已移到内容编辑统一操作条（render/edit.js）

        // 操作条里的输入不触发全局快捷键（翻页 / 删除等）；Esc / Enter 交给
        // 内容编辑统一处理（Enter 保存，Esc 退出内容编辑）。
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (hook && hook.editKey && hook.editKey(e)) return
            if (e.key === 'Escape') exit()
            else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                save()
            }
        })

        canvas.addEventListener('pointerdown', onPointerDown)
        canvas.addEventListener('pointermove', onPointerMove)
        canvas.addEventListener('pointerup', onPointerUp)
        canvas.addEventListener('pointercancel', onPointerUp)
        canvas.addEventListener('pointerleave', onPointerLeave)
        canvas.addEventListener('lostpointercapture', () => onPointerUp(null))
        window.addEventListener('keydown', onKeyDown, true)
        updateCancel()
    }

    root.Watermark = { init, start, toggle, isActive, sync, save, exit, setEnabled, showBar, paintOn }
})(typeof self !== 'undefined' ? self : this)
