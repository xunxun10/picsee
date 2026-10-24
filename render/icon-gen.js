// 图标生成模块（浏览器端，独立于 renderer.js）
//
// 以当前图片为素材生成图标：画布 size×size，图片等比铺满所选形状（圆形 / 圆角正方形，
// 居中裁剪不拉伸），形状之外保持透明。ICO 的帧数据直接内嵌 PNG（Windows Vista 起支持），
// 可选同时输出同尺寸 PNG（Linux 桌面图标用），统一输出到图片所在目录的 iconed 子文件夹。
// 参数（尺寸 / 边距 / 形状 / 圆角 / 是否出 PNG）写入 localStorage，下次打开自动沿用。
//
// 交互分两步：
//   1. 弹窗里填参数，点「确定」；
//   2. 原图上出现与形状一致的取景遮罩（形状外压暗），拖动遮罩选择要生成的内容，
//      按 Enter 或点「生成」写出文件，Esc 取消。
//
// 对外只暴露 IconGen.open({ file, src, info, log, invoke, getView })：
//   file     当前图片路径（决定输出位置与文件名，弹窗期间翻页也不串图）
//   src      可直接给 <img> 的地址（RAW 由调用方换成 raw.cache 缓存 JPG）
//   info     状态栏 / toast 提示回调
//   log      应用日志回调（可选）
//   invoke   主进程调用（API.Invoke），用于写文件
//   getView  返回取景所需布局：{ natW, natH, dispW, dispH, centerX, centerY, angle }
//            centerX/centerY 为图片显示中心（视口坐标），angle 为 0~3 的 90° 倍数
(function (root) {
    'use strict'

    const MIN = 16
    const MAX = 256              // ICO 目录项的宽高各占 1 字节（256 记作 0），故单帧上限 256
    const CFG_KEY = 'picsee.icon-cfg'
    // 取景框边长限制：源图上不小于 MIN_CROP 像素，屏幕上不小于 MIN_CROP_SCREEN 像素（图很大时）
    const MIN_CROP = 16
    const MIN_CROP_SCREEN = 28

    let img = null               // 当前素材图片（弹窗打开时加载一次，避免每次输入都重新解码）
    let file = null              // 打开弹窗时的图片路径
    let loading = false
    let busy = false
    let hook = null              // 宿主回调 { info, log, invoke, getView }

    // 取景状态：crop 为源图像素坐标下的正方形裁剪区，view 为启动取景时的布局快照
    let crop = null
    let view = null
    let maskActive = false
    let drag = null
    let handles = []            // 遮罩四角的缩放手柄（模块初始化时缓存）
    let pendingFrame = false    // 图片还在解码时点了「确定」：等加载完自动进入取景

    const el = (id) => document.getElementById(id)
    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const appLog = (msg) => { if (hook && hook.log) hook.log(msg) }

    // 输出文件名：图片名去掉扩展名
    function baseName() {
        if (!file) return 'icon'
        const arr = String(file).replace(/\\/g, '/').split('/')
        return arr[arr.length - 1].replace(/\.[^.]*$/, '')
    }

    // ===== 参数记忆 =====
    // 把上次使用的参数回填到弹窗控件（首次使用则保持 HTML 里的默认值）
    function loadCfg() {
        try {
            const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null')
            if (!o) return
            if (typeof o.size === 'number') el('icon-size').value = o.size
            if (typeof o.margin === 'number') el('icon-margin').value = o.margin
            if (typeof o.radius === 'number') el('icon-radius').value = o.radius
            if (o.shape === 'circle' || o.shape === 'square') {
                const rd = document.querySelector('input[name="icon-shape"][value="' + o.shape + '"]')
                if (rd) rd.checked = true
            }
            if (typeof o.png === 'boolean') el('icon-out-png').checked = o.png
        } catch (e) { /* 配置损坏则用默认值 */ }
    }

    function clampNum(v, lo, hi, def) {
        const n = Math.round(Number(v))
        if (!isFinite(n)) return def
        return Math.min(hi, Math.max(lo, n))
    }

    // 读取并夹取输入参数（不写回输入框，避免边输入边被改写）
    function params() {
        const size = clampNum(el('icon-size').value, MIN, MAX, 256)
        // 边距不能把形状挤没：最多留到图形只剩 2px
        const pad = clampNum(el('icon-margin').value, 0, Math.floor((size - 2) / 2), 0)
        const shapeEl = document.querySelector('input[name="icon-shape"]:checked')
        const shape = shapeEl ? shapeEl.value : 'circle'
        const maxR = Math.floor(Math.max(2, size - pad * 2) / 2)
        const radius = clampNum(el('icon-radius').value, 0, maxR, 0)
        return { size, pad, shape, radius }
    }

    // 记录当前参数，供下次打开弹窗直接沿用（值按合法范围夹取后再存）
    function saveCfg() {
        try {
            const p = params()
            localStorage.setItem(CFG_KEY, JSON.stringify({
                size: p.size,
                margin: p.pad,
                radius: p.radius,
                shape: p.shape,
                png: el('icon-out-png').checked,
            }))
        } catch (e) { /* localStorage 不可用则忽略 */ }
    }

    // ===== 绘制 =====
    // 圆角矩形路径：arcTo 拼四条边（不依赖较新的 Canvas.roundRect）
    function roundRectPath(ctx, x, y, w, h, r) {
        const rr = Math.max(0, Math.min(r, w / 2, h / 2))
        ctx.beginPath()
        ctx.moveTo(x + rr, y)
        ctx.lineTo(x + w - rr, y)
        ctx.arcTo(x + w, y, x + w, y + rr, rr)
        ctx.lineTo(x + w, y + h - rr)
        ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr)
        ctx.lineTo(x + rr, y + h)
        ctx.arcTo(x, y + h, x, y + h - rr, rr)
        ctx.lineTo(x, y + rr)
        ctx.arcTo(x, y, x + rr, y, rr)
        ctx.closePath()
    }

    // 在 ctx 上按形状裁剪后把图片铺满：有 cropRect 时按取景框取源图，否则取正中正方形；
    // 无论哪种都等比映射到形状区域，避免拉长压扁。
    function fillShape(ctx, im, size, pad, shape, radius, cropRect) {
        const inner = Math.max(1, size - pad * 2)
        ctx.save()
        if (shape === 'circle') {
            ctx.beginPath()
            ctx.arc(size / 2, size / 2, inner / 2, 0, Math.PI * 2)
            ctx.closePath()
        } else {
            roundRectPath(ctx, pad, pad, inner, inner, radius)
        }
        ctx.clip()
        const iw = im.naturalWidth || im.width
        const ih = im.naturalHeight || im.height
        if (iw > 0 && ih > 0) {
            ctx.imageSmoothingEnabled = true
            ctx.imageSmoothingQuality = 'high'
            if (cropRect && cropRect.side > 0) {
                ctx.drawImage(im, cropRect.x, cropRect.y, cropRect.side, cropRect.side, pad, pad, inner, inner)
            } else {
                const s = Math.max(inner / iw, inner / ih)
                const dw = iw * s
                const dh = ih * s
                ctx.drawImage(im, pad + (inner - dw) / 2, pad + (inner - dh) / 2, dw, dh)
            }
        }
        ctx.restore()
    }

    // 生成一张图标画布（pad / radius 均为该画布的像素单位：预览按比例缩放后传入）
    function renderCanvas(im, size, pad, shape, radius, cropRect) {
        const c = document.createElement('canvas')
        c.width = size
        c.height = size
        fillShape(c.getContext('2d'), im, size, pad, shape, radius, cropRect)
        return c
    }

    // ===== 弹窗 =====
    // 刷新高亮、圆角可用状态、输出提示与预览；normalize=true 时把夹取值写回输入框并记忆参数
    function syncUi(normalize) {
        const p = params()
        if (normalize) {
            el('icon-size').value = p.size
            el('icon-margin').value = p.pad
            if (p.shape === 'square') el('icon-radius').value = p.radius
        }
        const square = p.shape === 'square'
        const rr = el('icon-radius')
        rr.disabled = !square
        el('icon-radius-row').classList.toggle('disabled', !square)
        document.querySelectorAll('#icon-quick .icon-quick-opt').forEach((opt) => {
            opt.classList.toggle('on', Number(opt.dataset.s) === p.size)
        })
        const base = baseName()
        const withPng = el('icon-out-png').checked
        el('icon-tip').textContent = '点「确定」后可在原图上拖动遮罩选择取景范围；输出到图片所在目录的 iconed 子文件夹：'
            + base + '.ico' + (withPng ? ' 与 ' + base + '.png' : '') + '（ICO 内嵌 PNG 帧），图形外侧透明。'
        if (normalize) saveCfg()
        renderPreview(p)
    }

    function renderPreview(p) {
        const c = el('icon-preview')
        if (!c) return
        const ctx = c.getContext('2d')
        ctx.clearRect(0, 0, c.width, c.height)
        if (!img) return
        const t = c.width / p.size
        // 预览按居中等比铺满展示；真实取景位置在下一步的遮罩里调整
        fillShape(ctx, img, c.width, p.pad * t, p.shape, p.radius * t)
    }

    function dialogOpen() {
        const d = el('dlg-icon')
        return !!d && !d.classList.contains('hidden')
    }

    function open(opts) {
        opts = opts || {}
        if (!opts.file) { info('请先打开图片'); return }
        hook = {
            info: opts.info,
            log: opts.log,
            invoke: opts.invoke,
            getView: opts.getView,
        }
        file = opts.file
        img = null
        loading = true
        pendingFrame = false
        el('dlg-icon').classList.remove('hidden')
        syncUi(true)
        const im = new Image()
        im.onload = () => {
            img = im
            loading = false
            // 弹窗可能在加载期间被取消关闭：仍刷新一次无副作用
            syncUi(true)
            if (pendingFrame) { pendingFrame = false; startFraming() }
        }
        im.onerror = () => {
            loading = false
            pendingFrame = false
            info('图片无法解码，无法生成图标')
        }
        im.src = opts.src
    }

    // ===== 取景遮罩 =====
    // 遮罩显示的是「会被画进图标的那块内容」：正方形裁剪区 + 所选形状。
    // 因为生成时裁剪区严格映射到形状内区域，所以遮罩边长换算到屏幕后与形状边界完全对应。
    // 可整体拖动换位置，也可拖四角改变边长（始终是正方形，且不越出原图）。

    // 取景框边长范围：最大不超过原图短边（再大就没有内容可填），最小兼顾源图像素与屏幕可操作性
    function cropLimits() {
        const max = Math.min(view.natW, view.natH)
        const min = Math.min(max, Math.max(MIN_CROP, Math.round(MIN_CROP_SCREEN * view.natW / view.dispW)))
        return { min, max }
    }

    // 视口坐标 -> 源图像素坐标（renderMask 的逆变换：先逆旋转，再按显示缩放换算）
    function clientToSource(x, y) {
        const dx = x - view.centerX
        const dy = y - view.centerY
        const ang = view.angle
        let lx = dx, ly = dy
        if (ang === 1) { lx = dy; ly = -dx }
        else if (ang === 2) { lx = -dx; ly = -dy }
        else if (ang === 3) { lx = -dy; ly = dx }
        return {
            x: (0.5 + lx / view.dispW) * view.natW,
            y: (0.5 + ly / view.dispH) * view.natH,
        }
    }

    // 边长与位置一起夹进原图（先夹边长，再夹位置，避免出现负的可用范围）
    function clampCrop() {
        const lim = cropLimits()
        crop.side = Math.min(lim.max, Math.max(lim.min, Math.round(crop.side)))
        crop.x = Math.min(view.natW - crop.side, Math.max(0, Math.round(crop.x)))
        crop.y = Math.min(view.natH - crop.side, Math.max(0, Math.round(crop.y)))
    }

    function renderMask() {
        if (!view || !crop) return
        const p = params()
        const scale = view.dispW / view.natW
        const dispSide = crop.side * scale
        // 源图坐标 -> 相对图片中心的偏移 -> 按显示旋转换算到屏幕
        const nu = (crop.x + crop.side / 2) / view.natW
        const nv = (crop.y + crop.side / 2) / view.natH
        const lx = (nu - 0.5) * view.dispW
        const ly = (nv - 0.5) * view.dispH
        let rx = lx, ry = ly
        const ang = view.angle
        if (ang === 1) { rx = -ly; ry = lx }
        else if (ang === 2) { rx = -lx; ry = -ly }
        else if (ang === 3) { rx = ly; ry = -lx }

        const maskEl = el('icon-mask')
        maskEl.style.left = (view.centerX + rx - dispSide / 2) + 'px'
        maskEl.style.top = (view.centerY + ry - dispSide / 2) + 'px'
        maskEl.style.width = dispSide + 'px'
        maskEl.style.height = dispSide + 'px'
        if (p.shape === 'circle') {
            maskEl.style.borderRadius = '50%'
        } else {
            // 圆角在图标里的单位是「图标像素」，按 形状区域 → 取景框 的比例换算到屏幕
            const innerIcon = Math.max(1, p.size - p.pad * 2)
            maskEl.style.borderRadius = (p.radius * dispSide / innerIcon) + 'px'
        }
        // 手柄位置：圆形贴在 45° 圆周上（14.645%），方形贴在四角
        const q = p.shape === 'circle' ? 14.645 : 0
        const at = { nw: [q, q], ne: [100 - q, q], se: [100 - q, 100 - q], sw: [q, 100 - q] }
        handles.forEach((h) => {
            const pt = at[h.dataset.corner]
            if (!pt) return
            h.style.left = pt[0] + '%'
            h.style.top = pt[1] + '%'
        })
        const sizeEl = el('icon-mask-size')
        if (sizeEl) sizeEl.textContent = '取景 ' + crop.side + ' × ' + crop.side
    }

    // 拖角缩放：方形保持「对角固定」，圆形以中心为基准均匀缩放（手柄在圆周 45° 上，绝对定位会产生跳变）。
    // 两者都夹在合法边长与原图范围内。
    function resizeFromCorner(corner, pt) {
        const lim = cropLimits()
        if (params().shape === 'circle') {
            const cx = crop.x + crop.side / 2
            const cy = crop.y + crop.side / 2
            // 手柄就在圆周上，故 边长 = 2 × 指针到圆心的距离
            const want = 2 * Math.hypot(pt.x - cx, pt.y - cy)
            const side = Math.min(lim.max, Math.max(lim.min, Math.round(want)))
            crop.side = side
            crop.x = cx - side / 2
            crop.y = cy - side / 2
            clampCrop()
            renderMask()
            return
        }
        const anchor = {
            nw: { x: crop.x + crop.side, y: crop.y + crop.side, dx: -1, dy: -1 },
            ne: { x: crop.x, y: crop.y + crop.side, dx: 1, dy: -1 },
            se: { x: crop.x, y: crop.y, dx: 1, dy: 1 },
            sw: { x: crop.x + crop.side, y: crop.y, dx: -1, dy: 1 },
        }[corner]
        if (!anchor) return
        // 锚点另一侧的空间决定边长上限
        const roomX = anchor.dx > 0 ? view.natW - anchor.x : anchor.x
        const roomY = anchor.dy > 0 ? view.natH - anchor.y : anchor.y
        const maxSide = Math.min(lim.max, roomX, roomY)
        // 取两个方向上的正向位移较大者；拖过对角点时变成负值，自然收拢到最小边
        const want = Math.max(
            anchor.dx * (pt.x - anchor.x),
            anchor.dy * (pt.y - anchor.y)
        )
        const side = Math.min(maxSide, Math.max(lim.min, Math.round(want)))
        crop.side = side
        crop.x = anchor.dx > 0 ? anchor.x : anchor.x - side
        crop.y = anchor.dy > 0 ? anchor.y : anchor.y - side
        clampCrop()
        renderMask()
    }

    function onMaskDown(e) {
        if (!maskActive || !crop || !view || e.button !== 0) return
        e.preventDefault()
        const maskEl = el('icon-mask')
        const corner = e.target && e.target.dataset ? e.target.dataset.corner : null
        if (corner) {
            // 拖角缩放：每帧按当前 crop 与指针位置重算（方形固定对角、圆形固定中心）
            drag = { mode: 'resize', corner, id: e.pointerId }
            maskEl.classList.add('resizing')
        } else {
            drag = { mode: 'move', id: e.pointerId, sx: e.clientX, sy: e.clientY, x0: crop.x, y0: crop.y }
            maskEl.classList.add('dragging')
        }
        try { maskEl.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
    }

    function onMaskMove(e) {
        if (!drag || !crop || !view || e.pointerId !== drag.id) return
        if (drag.mode === 'resize') {
            resizeFromCorner(drag.corner, clientToSource(e.clientX, e.clientY))
            return
        }
        const dx = e.clientX - drag.sx
        const dy = e.clientY - drag.sy
        // 屏幕位移按显示旋转逆变换回图片自身方向（与 renderer 的 imgNormFromClient 同一套）
        const ang = view.angle
        let lx = dx, ly = dy
        if (ang === 1) { lx = dy; ly = -dx }
        else if (ang === 2) { lx = -dx; ly = -dy }
        else if (ang === 3) { lx = -dy; ly = dx }
        const scale = view.dispW / view.natW
        // 裁剪区不能越出原图：短边方向没有余量，长边方向可拖动选择内容
        const maxX = Math.max(0, view.natW - crop.side)
        const maxY = Math.max(0, view.natH - crop.side)
        crop.x = Math.min(maxX, Math.max(0, drag.x0 + lx / scale))
        crop.y = Math.min(maxY, Math.max(0, drag.y0 + ly / scale))
        renderMask()
    }

    function onMaskUp(e) {
        if (!drag || e.pointerId !== drag.id) return
        drag = null
        el('icon-mask').classList.remove('dragging')
        el('icon-mask').classList.remove('resizing')
        try { el('icon-mask').releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
    }

    function startFraming() {
        if (!file) { info('请先打开图片'); return }
        if (!img) {
            if (loading) {
                pendingFrame = true
                info('图片加载中，正在准备取景…')
            } else {
                info('图片无法解码')
            }
            return
        }
        const v = hook && typeof hook.getView === 'function' ? hook.getView() : null
        if (!v || !v.natW || !v.natH || !v.dispW) { info('当前无法显示取景遮罩'); return }
        view = v
        const side = Math.min(v.natW, v.natH)
        crop = {
            x: Math.max(0, Math.round((v.natW - side) / 2)),
            y: Math.max(0, Math.round((v.natH - side) / 2)),
            side,
        }
        saveCfg()
        el('dlg-icon').classList.add('hidden')
        el('icon-mask-layer').classList.remove('hidden')
        maskActive = true
        renderMask()
    }

    // 取景结束：先把遮罩收起来，再按选中的取景框生成文件
    function finishFraming() {
        if (!maskActive) return
        hideMask()
        generate()
    }

    function cancelFraming() {
        if (!maskActive) return
        hideMask()
        crop = null
    }

    function hideMask() {
        maskActive = false
        drag = null
        el('icon-mask-layer').classList.add('hidden')
        el('icon-mask').classList.remove('dragging')
    }

    // ===== ICO 组装 =====
    // ICONDIR(6) + N×ICONDIRENTRY(16) + 各帧 PNG 数据。
    // 帧数据直接内嵌 PNG（Windows Vista 起支持；尺寸 256 在目录项里记作 0）。
    function buildIco(frames) {
        const count = frames.length
        const total = frames.reduce((s, f) => s + f.png.length, 0)
        const out = new Uint8Array(6 + count * 16 + total)
        const dv = new DataView(out.buffer)
        dv.setUint16(0, 0, true)      // 保留字段
        dv.setUint16(2, 1, true)      // 类型：1 = 图标
        dv.setUint16(4, count, true)  // 帧数
        let off = 6 + count * 16
        frames.forEach((f, i) => {
            const p = 6 + i * 16
            const dim = f.size >= 256 ? 0 : f.size
            out[p] = dim                        // 宽（0 表示 256）
            out[p + 1] = dim                    // 高
            // p+2 调色板数、p+3 保留，均为 0
            dv.setUint16(p + 4, 1, true)        // 平面数
            dv.setUint16(p + 6, 32, true)       // 位深
            dv.setUint32(p + 8, f.png.length, true) // 帧数据长度
            dv.setUint32(p + 12, off, true)     // 帧数据偏移
            out.set(f.png, off)
            off += f.png.length
        })
        return out
    }

    // ===== 生成并保存 =====
    async function generate() {
        if (!file) { info('请先打开图片'); return }
        if (busy) return
        if (!img) { info(loading ? '图片加载中，请稍候' : '图片无法解码'); return }
        if (!hook || typeof hook.invoke !== 'function') { info('图标生成不可用'); return }
        const p = params()
        const iw = img.naturalWidth || img.width
        const ih = img.naturalHeight || img.height
        // 取景坐标取整并夹到原图内，避免 drawImage 越界
        let cropRect = null
        if (crop && crop.side > 0) {
            const side = Math.min(Math.round(crop.side), iw, ih)
            cropRect = {
                side,
                x: Math.min(Math.max(0, Math.round(crop.x)), iw - side),
                y: Math.min(Math.max(0, Math.round(crop.y)), ih - side),
            }
        }
        const canvas = renderCanvas(img, p.size, p.pad, p.shape, p.radius, cropRect)
        const pngUrl = canvas.toDataURL('image/png')
        // toDataURL 的 base64 直接还原为字节，作为 ICO 的 PNG 帧与可选 PNG 文件
        const bin = atob(pngUrl.split(',')[1])
        const png = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) png[i] = bin.charCodeAt(i)
        const ico = buildIco([{ size: p.size, png }])
        const folder = file.substring(0, file.lastIndexOf('\\'))
        const base = baseName()
        const outDir = folder + '\\iconed'
        saveCfg()   // 万一用户输完直接点确定而没触发 change，这里再存一次最终参数
        busy = true
        try {
            const r = await hook.invoke({ type: 'save-format-bin', path: outDir + '\\' + base + '.ico', bytes: ico })
            if (!r || !r.ok) {
                info('生成失败: ' + ((r && r.err) || '写入文件出错'))
                return
            }
            let msg = '已生成图标 iconed\\' + base + '.ico'
            if (el('icon-out-png').checked) {
                const r2 = await hook.invoke({ type: 'save-format-bin', path: outDir + '\\' + base + '.png', bytes: png })
                if (r2 && r2.ok) msg += ' 与 ' + base + '.png'
                else appLog('图标 PNG 写入失败: ' + ((r2 && r2.err) || '未知错误'))
            }
            crop = null
            info(msg)
        } finally {
            busy = false
        }
    }

    // ===== 事件绑定 =====
    // 弹窗输入：实时预览，change 时把非法值修正为合法值并记忆参数
    loadCfg()   // 回填上次使用的参数
    el('icon-size').addEventListener('input', () => syncUi(false))
    el('icon-size').addEventListener('change', () => syncUi(true))
    el('icon-margin').addEventListener('input', () => syncUi(false))
    el('icon-margin').addEventListener('change', () => syncUi(true))
    el('icon-radius').addEventListener('input', () => syncUi(false))
    el('icon-radius').addEventListener('change', () => syncUi(true))
    document.querySelectorAll('input[name="icon-shape"]').forEach((r) => r.addEventListener('change', () => syncUi(true)))
    el('icon-out-png').addEventListener('change', () => syncUi(true))
    document.querySelectorAll('#icon-quick .icon-quick-opt').forEach((opt) => {
        opt.addEventListener('click', () => {
            el('icon-size').value = opt.dataset.s
            syncUi(true)
        })
    })
    el('icon-ok').onclick = () => startFraming()
    el('icon-cancel').onclick = () => { pendingFrame = false; el('dlg-icon').classList.add('hidden') }

    // 取景遮罩：拖动选择内容 + 确认/取消
    const maskEl = el('icon-mask')
    handles = Array.prototype.slice.call(maskEl.querySelectorAll('.icon-mask-h'))
    maskEl.addEventListener('pointerdown', onMaskDown)
    maskEl.addEventListener('pointermove', onMaskMove)
    maskEl.addEventListener('pointerup', onMaskUp)
    maskEl.addEventListener('pointercancel', onMaskUp)
    el('icon-mask-ok').onclick = () => finishFraming()
    el('icon-mask-cancel').onclick = () => cancelFraming()

    // 取景期间独占键盘：Enter 生成、Esc 取消，其它快捷键（翻页/缩放/旋转/删除等）一律屏蔽；
    // 弹窗打开期间同样屏蔽，避免图片被换掉后与已加载的素材不一致。
    document.addEventListener('keydown', (e) => {
        if (maskActive) {
            e.preventDefault()
            e.stopPropagation()
            if (e.key === 'Enter') finishFraming()
            else if (e.key === 'Escape') cancelFraming()
            return
        }
        if (dialogOpen()) {
            e.preventDefault()
            e.stopPropagation()
            if (e.key === 'Escape') { pendingFrame = false; el('dlg-icon').classList.add('hidden') }
        }
    }, true)

    // 遮罩期间滚轮不缩放图片（滚轮事件仍会冒泡到 renderer 的监听，故要一并拦截）
    el('icon-mask-layer').addEventListener('wheel', (e) => {
        if (!maskActive) return
        e.preventDefault()
        e.stopPropagation()
    }, { passive: false })

    // 窗口尺寸变化：renderer 会重排图片，这里等布局完成后重新取景（遮罩跟随图片）
    window.addEventListener('resize', () => {
        if (!maskActive) return
        requestAnimationFrame(() => {
            if (!maskActive) return
            const v = hook && typeof hook.getView === 'function' ? hook.getView() : null
            if (!v || !v.natW || !v.dispW) { cancelFraming(); info('当前无法显示取景遮罩'); return }
            view = v
            renderMask()
        })
    })

    root.IconGen = { open }
})(typeof self !== 'undefined' ? self : this)
