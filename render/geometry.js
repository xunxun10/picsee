// 内容编辑 - 构图（镜头畸变 / 水平调平 / 裁切画面）
//
// 为什么单独成一个子模式，而不是塞进调色：
//   - 镜头畸变、水平调平和裁切改的是画面几何，调色改的是颜色与明暗；
//     两者放在同一套操作条里会让「调色」变得又长又杂，也不利于分别撤销 / 压平。
//   - 预览走的是「镜头校正 → 旋转」的整图重绘，导出和压平共用 render/geometry-warp.js
//     里的同一条反查路径；调色的 WebGL shader 不需要跟着改。
//   - 裁切只改变最终输出大小，不改变内容编辑底图的尺寸：底图仍按原图分辨率保存，
//     保存时再按裁切框裁出结果，所以切到其它子模式时坐标、笔刷和蒙版都不用换算。
//
// 状态：
//   angle   水平调平角度（-45° ~ +45°，顺时针为正）
//   distort 镜头畸变（-100 桶形 ~ +100 枕形，0 为关闭）
//   crop    裁切框（底图归一化坐标，{x,y,w,h}）
//
// 压平策略：
//   - 切换子模式 / 保存时，把镜头畸变 + 调平按原图分辨率渲染进底图（同尺寸，
//     画面外为透明）；裁切框保留到统一保存时再裁，避免底图尺寸变化影响其它子模式。
//   - 退出内容编辑（未保存）时清空裁切框，下次进入重新开始。
(function (root) {
    'use strict'

    const PREVIEW_MAX = 2.4e6      // 预览源图上限（超出时等比缩小，只影响预览速度）
    const MIN_CROP = 0.04          // 裁切框最小边长（归一化）
    const HANDLE_HIT = 12          // 边 / 角命中范围（CSS 像素）
    const HANDLE_LEN = 18          // 角上的 L 形把手长度（CSS 像素）

    // 裁切比例：free 不锁定比例，orig 锁定当前画面比例（原图 / 浏览时旋转后的屏幕方向），
    // 其它为常用长宽比（按屏幕方向：16:9 始终是横向 16:9，9:16 是竖向 9:16）。
    const ASPECT_VALUES = {
        free: 0,
        orig: 0,
        '1:1': 1,
        '4:3': 4 / 3,
        '3:2': 3 / 2,
        '16:9': 16 / 9,
        '9:16': 9 / 16,
        '2:1': 2,
        '3:1': 3,
    }

    function isAspectValue(v) {
        return typeof v === 'string' && Object.prototype.hasOwnProperty.call(ASPECT_VALUES, v)
    }

    // RAW 保存时输出 JPG（透明空边会变黑），与 renderer 的 RAW_EXT 保持一致
    const RAW_EXTS = ['crw', 'cr2', 'nef', 'orf', 'raf', 'rw2', 'arw', 'dng']

    let hook = null
    let active = false
    let enabled = false
    let busy = false
    let touched = false

    let canvas = null
    let overlay = null
    let bar = null
    let statusEl = null
    let cmpBtn = null
    let angleEl = null
    let angleVal = null
    let distortEl = null
    let distortVal = null
    let detectBtn = null
    let alignBtn = null
    let curveBtn = null
    let cropBtn = null
    let cropMenuEl = null

    let source = null
    let W = 0
    let H = 0
    let angle = 0
    let distort = 0
    let aspect = 'free'
    let crop = { x: 0, y: 0, w: 1, h: 1 }

    let previewSrc = null
    let previewLens = null
    let previewLensDistort = NaN

    let comparing = false
    let cmpDown = false
    let spaceDown = false
    let alignMode = false          // 拉线调平：拖一条线自动摆正
    let alignDrag = null           // { a, b, ax, ay, bx, by, pointerId }
    let cropMode = false           // 专注裁切：隐藏顶部操作条，只留裁切框；Esc 退出
    let curveMode = false          // 拉线校畸：沿弯曲的边拖线，反算镜头畸变
    let curveDrag = null           // { pts: [{nu,nv}], pointerId }
    let curveLines = []            // 已采样的线（预览源图像素坐标）
    let detecting = false          // 自动检测畸变进行中
    let cropSaved = false          // 当前裁切框是否已经随保存写进文件
    let cropManual = false         // 用户是否手动调过裁切框（是则不再自动收边）
    let drag = null               // { type: 'move' | 'resize' | 'new' | 'pan', ... }
    let raf = 0
    let overlayRaf = 0

    let unsavedReported = false

    function el(id) {
        return document.getElementById(id)
    }

    function clamp(v, lo, hi) {
        return v < lo ? lo : (v > hi ? hi : v)
    }

    function imgEl() {
        return el('img-single')
    }

    function warpLib() {
        return root.GeometryWarp
    }

    function linesLib() {
        return root.GeometryLines
    }

    function previewSize() {
        if (!previewSrc) return null
        const w = previewSrc.width | 0
        const h = previewSrc.height | 0
        return (w > 0 && h > 0) ? { w, h } : null
    }

    // 屏幕归一化坐标 -> 预览源图像素坐标（未旋转、未校正）
    function sourcePointAt(p) {
        const ps = previewSize()
        if (!ps || !warpLib()) return null
        try {
            return warpLib().mapToSource(p.nu * ps.w, p.nv * ps.h, ps.w, ps.h, angle, distort)
        } catch (e) {
            return null
        }
    }

    // 源图像素 -> 当前屏幕归一化坐标（给已采样的校畸线画回覆盖层）
    function displayPointOf(x, y) {
        const ps = previewSize()
        const lib = linesLib()
        if (!ps || !lib) return null
        const q = lib.sourceToOutputPoint(x, y, ps.w, ps.h, clamp(distort, -100, 100) / 100 * lib.DISTORT_MAX)
        if (!q || !q.valid) return null
        const rx = q.x - ps.w / 2
        const ry = q.y - ps.h / 2
        const rad = angle * Math.PI / 180
        const c = Math.cos(rad)
        const s = Math.sin(rad)
        const dx = rx * c - ry * s
        const dy = rx * s + ry * c
        return {
            nu: (ps.w / 2 + dx) / ps.w,
            nv: (ps.h / 2 + dy) / ps.h,
        }
    }

    function tick() {
        return new Promise((resolve) => setTimeout(resolve, 0))
    }

    function info(msg) {
        if (hook && hook.info) hook.info(msg)
    }

    function setStatus(msg) {
        if (!statusEl) return
        statusEl.textContent = msg
        statusEl.title = msg || ''
    }

    function fmtAngle(v) {
        return (Math.abs(v) < 0.05 ? '0' : (v > 0 ? '+' : '') + v.toFixed(1)) + '°'
    }

    // ===== 未保存提醒 =====
    function notifyUnsaved() {
        // 裁切框即使离开构图子模式也仍然生效（保存时才裁），所以要单独记住它有没有保存过
        const dirty = !!((active && touched) || (hasPendingCrop() && !cropSaved))
        if (dirty === unsavedReported) return
        unsavedReported = dirty
        if (!hook || !hook.invoke) return
        try {
            const r = hook.invoke({ type: 'inpaint-unsaved', unsaved: dirty })
            if (r && typeof r.catch === 'function') r.catch(() => { /* 忽略 */ })
        } catch (e) { /* 忽略 */ }
    }

    function setTouched(v) {
        touched = !!v
        notifyUnsaved()
    }

    function hasEffect() {
        return Math.abs(angle) > 0.001 || Math.abs(distort) > 0.001 ||
            (warpLib() && !warpLib().isFullRect(crop))
    }

    // ===== 画布几何 =====
    function hideUnderlying(hide) {
        const img = imgEl()
        if (img) img.style.visibility = hide ? 'hidden' : ''
        const base = el('edit-base-canvas')
        if (base) base.style.visibility = hide ? 'hidden' : ''
    }

    function updateOverlayState() {
        if (!overlay) return
        const hidden = !canvas || canvas.style.display === 'none'
        overlay.style.display = hidden ? 'none' : 'block'
        overlay.style.pointerEvents = (!hidden && enabled) ? 'auto' : 'none'
        if (hidden) overlay.style.cursor = ''
        else if (spaceDown) overlay.style.cursor = 'grab'
        else overlay.style.cursor = 'crosshair'
    }

    function sync() {
        if (!active || !canvas) return
        const img = imgEl()
        if (!img) return
        const props = ['left', 'top', 'width', 'height', 'transform']
        for (const k of props) {
            canvas.style[k] = img.style[k]
            if (overlay) overlay.style[k] = img.style[k]
        }
        const hide = img.style.display === 'none'
        canvas.style.display = hide ? 'none' : 'block'
        updateOverlayState()
        if (!hide) {
            schedulePreview()
            scheduleOverlay()
        }
    }

    // ===== 预览 =====
    function ensurePreview() {
        if (!source) return false
        const sw = source.width | 0
        const sh = source.height | 0
        if (!(sw > 0 && sh > 0)) return false
        const scale = Math.min(1, Math.sqrt(PREVIEW_MAX / (sw * sh)))
        const pw = Math.max(1, Math.round(sw * scale))
        const ph = Math.max(1, Math.round(sh * scale))
        const c = document.createElement('canvas')
        c.width = pw
        c.height = ph
        const ctx = c.getContext('2d')
        if (!ctx) return false
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(source, 0, 0, pw, ph)
        previewSrc = c
        previewLens = null
        previewLensDistort = NaN
        return true
    }

    function ensureLens() {
        if (!previewSrc) return null
        if (previewLens && previewLensDistort === distort) return previewLens
        previewLens = warpLib().warp(previewSrc, 0, distort)
        previewLensDistort = distort
        return previewLens
    }

    function drawPreview() {
        if (!active || !canvas) return
        const w = canvas.clientWidth
        const h = canvas.clientHeight
        if (!(w > 0 && h > 0)) return
        const dpr = window.devicePixelRatio || 1
        let bw = Math.max(1, Math.round(w * dpr))
        let bh = Math.max(1, Math.round(h * dpr))
        const over = Math.sqrt(PREVIEW_MAX / (bw * bh))
        if (over < 1) {
            bw = Math.max(1, Math.round(bw * over))
            bh = Math.max(1, Math.round(bh * over))
        }
        if (canvas.width !== bw) canvas.width = bw
        if (canvas.height !== bh) canvas.height = bh
        const ctx = canvas.getContext('2d')
        if (!ctx || !previewSrc) return
        ctx.setTransform(bw / w, 0, 0, bh / h, 0, 0)
        // 画面外的空边（旋转 / 正向畸变后露出来的部分）导出成 JPEG 时会被压成黑色，
        // 预览也铺成黑色，做到所见即所得；PNG / WebP 本来就保留透明，不清底色。
        if (emptyEdgeIsBlack()) {
            ctx.fillStyle = '#000'
            ctx.fillRect(0, 0, w, h)
        } else {
            ctx.clearRect(0, 0, w, h)
        }
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        if (comparing || spaceDown || cmpDown) {
            // 对比：直接显示没有畸变 / 调平的原始底图
            ctx.drawImage(previewSrc, 0, 0, w, h)
            return
        }
        const lens = ensureLens()
        if (!lens) return
        ctx.save()
        ctx.translate(w / 2, h / 2)
        ctx.rotate(angle * Math.PI / 180)
        ctx.drawImage(lens, -w / 2, -h / 2, w, h)
        ctx.restore()
    }

    function schedulePreview() {
        if (raf) return
        raf = requestAnimationFrame(() => {
            raf = 0
            drawPreview()
        })
    }

    // ===== 裁切框 =====
    function fullCrop() {
        return warpLib().fullRect()
    }

    // 浏览时的 90° 朝向（内容编辑期间已锁定）：裁切比例按屏幕方向给，
    // 例如画面转了 90° 时选 16:9，自然方向实际要按 9:16 裁，屏幕上才是 16:9。
    function viewTurned() {
        if (!hook || !hook.angle) return false
        try {
            const a = Number(hook.angle()) || 0
            return ((a % 2) + 2) % 2 === 1
        } catch (e) {
            return false
        }
    }

    function aspectNorm() {
        if (!(W > 0 && H > 0)) return 0
        // 原始比例：归一化坐标里就是 1:1（像素宽高比 = W/H）
        if (aspect === 'orig') return 1
        let ratio = ASPECT_VALUES[aspect] || 0
        if (!(ratio > 0)) return 0
        if (viewTurned()) ratio = 1 / ratio
        // 归一化坐标里的宽高比：像素宽高比 = (w*W)/(h*H)
        return ratio * H / W
    }

    function currentPixelRatio() {
        if (!(W > 0 && H > 0)) return 1
        return (crop.w * W) / Math.max(1e-6, crop.h * H)
    }

    // 把矩形调整到指定归一化宽高比；空间不够时等比缩小。
    function fitAspect(rect, aN) {
        if (!(aN > 0)) return rect
        let w = Math.max(1e-4, rect.w)
        let h = Math.max(1e-4, rect.h)
        if (w / h > aN) w = h * aN
        else h = w / aN
        if (w > 1) { const s = 1 / w; w *= s; h *= s }
        if (h > 1) { const s = 1 / h; w *= s; h *= s }
        const cx = rect.x + rect.w / 2
        const cy = rect.y + rect.h / 2
        let x = cx - w / 2
        let y = cy - h / 2
        x = clamp(x, 0, 1 - w)
        y = clamp(y, 0, 1 - h)
        return { x, y, w, h }
    }

    function clampCrop(rect) {
        const w = clamp(Number(rect.w) || MIN_CROP, MIN_CROP, 1)
        const h = clamp(Number(rect.h) || MIN_CROP, MIN_CROP, 1)
        return {
            x: clamp(Number(rect.x) || 0, 0, 1 - w),
            y: clamp(Number(rect.y) || 0, 0, 1 - h),
            w,
            h,
        }
    }

    // 锁定比例时的夹取：贴边 / 过小时都把宽高等比缩放到合法范围，不会因为分别夹取
    // 宽和高而把比例拉偏（例如窄竖幅缩到最小时，宽不能被单独抬到 MIN_CROP）。
    function clampCropAspect(rect, aN) {
        if (!(aN > 0)) return clampCrop(rect)
        let r = fitAspect(rect, aN)
        const maxW = Math.min(1, aN)
        const minW = Math.min(maxW, Math.max(MIN_CROP, MIN_CROP * aN))
        if (r.w < minW) {
            const w = minW
            const h = w / aN
            const cx = r.x + r.w / 2
            const cy = r.y + r.h / 2
            r = {
                x: clamp(cx - w / 2, 0, 1 - w),
                y: clamp(cy - h / 2, 0, 1 - h),
                w,
                h,
            }
        }
        return r
    }

    function setCrop(rect, keepAspect) {
        const aN = keepAspect ? aspectNorm() : 0
        crop = aN > 0 ? clampCropAspect(rect, aN) : clampCrop(rect)
        // 用户自己框过之后就以他的构图为谁，不再随调平 / 畸变自动收边
        cropManual = true
        cropSaved = false
        setTouched(hasEffect())
        refreshStatus()
        scheduleOverlay()
    }

    // 当前比例对应的「底图像素」宽高比（未按浏览朝向交换）：
    //   - orig 锁定当前画面比例：底图坐标里永远是 W/H（屏幕转了 90° 时显示宽高自动互换，
    //     归一化比例仍为 1:1，不能在这里再反转一次）
    //   - 显式比例：16:9 按屏幕方向理解，浏览时画面转了 90° 就要换成竖向 9:16 的底图比例
    //   - free 不锁定：沿用当前裁切框的形状，自动收边 / 自动裁切时不会改变选框比例
    function aspectPixelRatio() {
        if (!(W > 0 && H > 0)) return 0
        if (aspect === 'free') return currentPixelRatio()
        if (aspect === 'orig') return W / H
        let ratio = ASPECT_VALUES[aspect] || 0
        if (!(ratio > 0)) return W / H
        if (viewTurned()) ratio = 1 / ratio
        return ratio
    }

    // 调平 / 畸变之后，把裁切框自动收回到「完全落在画面内」的最大矩形。
    // 旋转 / 正向畸变会在画面四周留下透明空边：预览里是浅色背景，导出成 JPEG 后
    // 却会被压成黑色（整张画面看起来变暗、体积变小），所以默认直接把这些空边裁掉；
    // 用户手动拖过裁切框之后不再自动改，以他框好的构图为谁（此时状态栏会提示空边会变黑）。
    function autoFitCrop() {
        const lib = warpLib()
        if (!lib || !(W > 0 && H > 0)) return
        const r = lib.autoCrop(W, H, angle, distort, aspectPixelRatio())
        const aN = aspect === 'free' ? 0 : aspectNorm()
        crop = aN > 0 ? clampCropAspect(r, aN) : clampCrop(r)
        cropSaved = false
    }

    // 保存时画面外的空边会不会被压成黑色：JPEG（含 RAW → JPG）把透明当黑色，
    // PNG / WebP 则保留透明。预览和状态栏提示都按实际输出格式来。
    function emptyEdgeIsBlack() {
        let p = ''
        try { p = (hook && hook.currentFile) ? (hook.currentFile() || '') : '' } catch (e) { p = '' }
        const ext = p ? String(p).split('.').pop().toLowerCase() : ''
        if (!ext) return true
        // 与 renderer 的 contentOutputExt 一致：JPG / RAW → JPG（透明变黑），
        // 其它（PNG / WebP / BMP / GIF / TIFF）最终都写成 PNG，保留透明
        if (ext === 'jpg' || ext === 'jpeg') return true
        if (RAW_EXTS.indexOf(ext) >= 0) return true
        return false
    }

    function emptyEdgeHint() {
        return emptyEdgeIsBlack()
            ? '空边存成 JPEG 会变黑，可点「自动裁切」'
            : '空边会保留透明，可点「自动裁切」'
    }

    // 当前裁切框里是否包含透明空边（存成 JPEG 会变黑）。
    // 状态栏每次刷新都会问，按「角度 / 畸变 / 裁切框」缓存，拖动裁切框时不做重复的二分查找。
    let emptyCacheKey = ''
    let emptyCacheVal = false

    function cropHasEmpty() {
        const lib = warpLib()
        if (!lib || !(W > 0 && H > 0)) return false
        if (Math.abs(angle) < 0.001 && Math.abs(distort) < 0.001) return false
        const key = angle + '|' + distort + '|' +
            crop.x.toFixed(5) + ',' + crop.y.toFixed(5) + ',' +
            crop.w.toFixed(5) + ',' + crop.h.toFixed(5)
        if (key === emptyCacheKey) return emptyCacheVal
        const fit = lib.autoCrop(W, H, angle, distort, currentPixelRatio(), crop)
        emptyCacheKey = key
        emptyCacheVal = fit.w * fit.h < crop.w * crop.h * 0.995
        return emptyCacheVal
    }

    // 把指针位置限制在画面内再换算成归一化坐标；允许略微超出（自动夹回），
    // 这样拖到画面边缘时不会突然失去指针。
    function pointFromEvent(e) {
        if (!hook) return null
        let p = null
        if (hook.normFromClientFree) {
            try { p = hook.normFromClientFree(e.clientX, e.clientY) } catch (err) { p = null }
        }
        if (!p && hook.normFromClient) {
            try { p = hook.normFromClient(e.clientX, e.clientY) } catch (err) { p = null }
        }
        if (!p) return null
        return { nu: clamp(p.nu, 0, 1), nv: clamp(p.nv, 0, 1) }
    }

    function hitTest(p) {
        if (!overlay) return ''
        const w = overlay.clientWidth || 1
        const h = overlay.clientHeight || 1
        const tx = HANDLE_HIT / w
        const ty = HANDLE_HIT / h
        const r = crop
        const nearL = Math.abs(p.nu - r.x) <= tx
        const nearR = Math.abs(p.nu - (r.x + r.w)) <= tx
        const nearT = Math.abs(p.nv - r.y) <= ty
        const nearB = Math.abs(p.nv - (r.y + r.h)) <= ty
        const inX = p.nu >= r.x - tx && p.nu <= r.x + r.w + tx
        const inY = p.nv >= r.y - ty && p.nv <= r.y + r.h + ty
        if (nearL && nearT) return 'nw'
        if (nearR && nearT) return 'ne'
        if (nearL && nearB) return 'sw'
        if (nearR && nearB) return 'se'
        if (nearL && inY) return 'w'
        if (nearR && inY) return 'e'
        if (nearT && inX) return 'n'
        if (nearB && inX) return 's'
        if (p.nu > r.x && p.nu < r.x + r.w && p.nv > r.y && p.nv < r.y + r.h) {
            // 整图裁切框没有可移动的空间，框内按下从新框开始
            return warpLib().isFullRect(r) ? '' : 'move'
        }
        return ''
    }

    function cursorFor(handle) {
        if (handle === 'move') return 'move'
        if (handle === 'n' || handle === 's') return 'ns-resize'
        if (handle === 'e' || handle === 'w') return 'ew-resize'
        if (handle === 'nw' || handle === 'se') return 'nwse-resize'
        if (handle === 'ne' || handle === 'sw') return 'nesw-resize'
        return 'crosshair'
    }

    function rectFromPoints(a, p) {
        const x0 = Math.min(a.nu, p.nu)
        const x1 = Math.max(a.nu, p.nu)
        const y0 = Math.min(a.nv, p.nv)
        const y1 = Math.max(a.nv, p.nv)
        return { x: x0, y: y0, w: Math.max(MIN_CROP, x1 - x0), h: Math.max(MIN_CROP, y1 - y0) }
    }

    function resizeFree(handle, p, s) {
        let x0 = s.x
        let y0 = s.y
        let x1 = s.x + s.w
        let y1 = s.y + s.h
        if (handle.indexOf('w') >= 0) x0 = p.nu
        if (handle.indexOf('e') >= 0) x1 = p.nu
        if (handle.indexOf('n') >= 0) y0 = p.nv
        if (handle.indexOf('s') >= 0) y1 = p.nv
        if (x1 < x0) { const t = x0; x0 = x1; x1 = t }
        if (y1 < y0) { const t = y0; y0 = y1; y1 = t }
        return { x: x0, y: y0, w: Math.max(MIN_CROP, x1 - x0), h: Math.max(MIN_CROP, y1 - y0) }
    }

    // 锁定比例时以对边 / 对角为锚点缩放，并保证结果始终落在画面内：
    // 拖到画面边缘时等比缩小，不会因为单边被夹回 [0,1] 而把比例拉坏。
    //   - 角：锚定对角，按指针位置求目标宽高，取满足比例的最大值
    //   - 边：锚定对边，另一方向围绕原中心等比伸缩（可放大也可缩小）
    function resizeLocked(handle, p, s) {
        const aN = aspectNorm()
        if (!(aN > 0)) return resizeFree(handle, p, s)
        const hasW = handle.indexOf('w') >= 0
        const hasE = handle.indexOf('e') >= 0
        const hasN = handle.indexOf('n') >= 0
        const hasS = handle.indexOf('s') >= 0
        // 归一化坐标下要保持 w / h = aN，且宽高都 >= MIN_CROP
        const minW = Math.max(MIN_CROP, MIN_CROP * aN)
        if ((hasW || hasE) && (hasN || hasS)) {
            const ax = hasW ? s.x + s.w : s.x
            const ay = hasN ? s.y + s.h : s.y
            const maxW = hasW ? ax : 1 - ax
            const maxH = hasN ? ay : 1 - ay
            const limit = Math.min(maxW, maxH * aN)
            let w = Math.max(MIN_CROP, hasW ? ax - p.nu : p.nu - ax)
            let h = Math.max(MIN_CROP, hasN ? ay - p.nv : p.nv - ay)
            if (w / h > aN) w = h * aN
            else h = w / aN
            w = clamp(w, Math.min(minW, limit), limit)
            h = w / aN
            return {
                x: hasW ? ax - w : ax,
                y: hasN ? ay - h : ay,
                w,
                h,
            }
        }
        if (hasW || hasE) {
            const ax = hasW ? s.x + s.w : s.x
            const cy = s.y + s.h / 2
            const maxW = hasW ? ax : 1 - ax
            const maxH = 2 * Math.min(cy, 1 - cy)
            const limit = Math.min(maxW, maxH * aN)
            let w = hasW ? ax - p.nu : p.nu - ax
            w = clamp(w, Math.min(minW, limit), limit)
            const h = w / aN
            return {
                x: hasW ? ax - w : ax,
                y: cy - h / 2,
                w,
                h,
            }
        }
        const ay = hasN ? s.y + s.h : s.y
        const cx = s.x + s.w / 2
        const maxH = hasN ? ay : 1 - ay
        const maxW = 2 * Math.min(cx, 1 - cx)
        const limit = Math.min(maxW, maxH * aN)
        let w = aN * (hasN ? ay - p.nv : p.nv - ay)
        w = clamp(w, Math.min(minW, limit), limit)
        const h = w / aN
        return {
            x: cx - w / 2,
            y: hasN ? ay - h : ay,
            w,
            h,
        }
    }

    function applyDrag(p) {
        if (!drag) return
        if (drag.type === 'pan') {
            if (hook && hook.panBy) hook.panBy(p.clientX - drag.lastX, p.clientY - drag.lastY)
            drag.lastX = p.clientX
            drag.lastY = p.clientY
            return
        }
        const start = drag.startCrop
        if (drag.type === 'move') {
            const x = clamp(start.x + (p.nu - drag.start.nu), 0, 1 - start.w)
            const y = clamp(start.y + (p.nv - drag.start.nv), 0, 1 - start.h)
            setCrop({ x, y, w: start.w, h: start.h }, false)
            return
        }
        const locked = aspectNorm() > 0
        if (drag.type === 'new') {
            let r = rectFromPoints(drag.anchor, p)
            if (locked) r = fitAspect(r, aspectNorm())
            setCrop(r, locked)
            return
        }
        const r = locked
            ? resizeLocked(drag.handle, p, start)
            : resizeFree(drag.handle, p, start)
        // 锁定比例时再过一遍 fitAspect，避免浮点误差或边界夹取把比例拉偏
        setCrop(r, locked)
    }

    function onOverlayDown(e) {
        if (!active || !enabled || !overlay) return
        if (e.button !== 0 && e.button !== 1) return
        // 空格 / 中键：平移画面（和液化、填充里的习惯一致）
        if (e.button === 1 || spaceDown) {
            drag = {
                type: 'pan',
                lastX: e.clientX,
                lastY: e.clientY,
                pointerId: e.pointerId,
            }
            try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            overlay.style.cursor = 'grabbing'
            e.preventDefault()
            e.stopPropagation()
            return
        }
        const p = pointFromEvent(e)
        if (!p) return
        if (alignMode) {
            // 拉线调平：按住拖一条线，松开后按这条线的方向摆正
            alignDrag = {
                a: { nu: p.nu, nv: p.nv },
                b: { nu: p.nu, nv: p.nv },
                ax: e.clientX,
                ay: e.clientY,
                bx: e.clientX,
                by: e.clientY,
                pointerId: e.pointerId,
            }
            try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            scheduleOverlay()
            e.preventDefault()
            e.stopPropagation()
            return
        }
        if (curveMode) {
            // 拉线校畸：沿画面里弯曲的边拖一条折线，松开后按折线拟合畸变
            curveDrag = {
                pts: [{ nu: p.nu, nv: p.nv }],
                pointerId: e.pointerId,
            }
            try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            scheduleOverlay()
            e.preventDefault()
            e.stopPropagation()
            return
        }
        let hit = hitTest(p)
        // 裁切框铺满整张画面时没有「框外」可以拖新框：框内按下也从新框开始，
        // 否则用户只能先拖边框、缩一格才能重新框选。
        if (hit === 'move' && warpLib().isFullRect(crop)) hit = ''
        drag = {
            type: hit === 'move' ? 'move' : (hit ? 'resize' : 'new'),
            handle: hit,
            anchor: { nu: p.nu, nv: p.nv },
            start: p,
            startCrop: { x: crop.x, y: crop.y, w: crop.w, h: crop.h },
            pointerId: e.pointerId,
        }
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        e.preventDefault()
        e.stopPropagation()
    }

    function onOverlayMove(e) {
        if (!active || !enabled || !overlay) return
        const p = pointFromEvent(e)
        if (alignDrag) {
            if (p) {
                alignDrag.b.nu = p.nu
                alignDrag.b.nv = p.nv
                alignDrag.bx = e.clientX
                alignDrag.by = e.clientY
                scheduleOverlay()
            }
            return
        }
        if (curveDrag) {
            if (p) appendCurvePoint(p)
            return
        }
        if (!drag) {
            if (p) overlay.style.cursor = (alignMode || curveMode) ? 'crosshair' : cursorFor(hitTest(p))
            return
        }
        if (!p) return
        if (drag.type === 'pan') {
            p.clientX = e.clientX
            p.clientY = e.clientY
            applyDrag(p)
            return
        }
        applyDrag(p)
    }

    function endDrag(e) {
        if (curveDrag) {
            const d = curveDrag
            curveDrag = null
            if (overlay && d.pointerId !== undefined) {
                try { overlay.releasePointerCapture(d.pointerId) } catch (err) { /* 忽略 */ }
            }
            scheduleOverlay()
            applyCurveStroke(d.pts)
            if (e) {
                e.preventDefault()
                e.stopPropagation()
            }
            return
        }
        if (alignDrag) {
            const d = alignDrag
            alignDrag = null
            if (overlay && d.pointerId !== undefined) {
                try { overlay.releasePointerCapture(d.pointerId) } catch (err) { /* 忽略 */ }
            }
            scheduleOverlay()
            applyAlignLine(d.bx - d.ax, d.by - d.ay)
            if (e) {
                e.preventDefault()
                e.stopPropagation()
            }
            return
        }
        if (!drag) return
        const wasPan = drag.type === 'pan'
        const pointerId = drag.pointerId
        drag = null
        if (overlay && pointerId !== undefined) {
            try { overlay.releasePointerCapture(pointerId) } catch (err) { /* 忽略 */ }
        }
        if (wasPan) {
            if (overlay) overlay.style.cursor = spaceDown ? 'grab' : 'crosshair'
            return
        }
        setTouched(hasEffect())
        updateBarMetrics()
        scheduleOverlay()
        refreshStatus()
        if (e) {
            e.preventDefault()
            e.stopPropagation()
        }
    }

    // ===== 覆盖层绘制 =====
    function drawOverlay() {
        if (!active || !overlay || overlay.style.display === 'none') return
        const w = overlay.clientWidth
        const h = overlay.clientHeight
        if (!(w > 0 && h > 0)) return
        const dpr = window.devicePixelRatio || 1
        let bw = Math.max(1, Math.round(w * dpr))
        let bh = Math.max(1, Math.round(h * dpr))
        const over = Math.sqrt(PREVIEW_MAX / (bw * bh))
        if (over < 1) {
            bw = Math.max(1, Math.round(bw * over))
            bh = Math.max(1, Math.round(bh * over))
        }
        if (overlay.width !== bw) overlay.width = bw
        if (overlay.height !== bh) overlay.height = bh
        const ctx = overlay.getContext('2d')
        if (!ctx) return
        ctx.setTransform(bw / w, 0, 0, bh / h, 0, 0)
        ctx.clearRect(0, 0, w, h)
        if (comparing || spaceDown || cmpDown) return

        const x = crop.x * w
        const y = crop.y * h
        const cw = crop.w * w
        const ch = crop.h * h
        // 裁切框外压暗，保留一点画面亮度，方便看清裁掉的内容
        ctx.fillStyle = 'rgba(0, 0, 0, 0.46)'
        ctx.fillRect(0, 0, w, y)
        ctx.fillRect(0, y + ch, w, h - y - ch)
        ctx.fillRect(0, y, x, ch)
        ctx.fillRect(x + cw, y, w - x - cw, ch)

        // 三分线：只在框内画，细线不抢画面
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)'
        ctx.lineWidth = 1
        ctx.beginPath()
        for (let i = 1; i <= 2; i++) {
            const gx = x + cw * i / 3
            const gy = y + ch * i / 3
            ctx.moveTo(gx, y)
            ctx.lineTo(gx, y + ch)
            ctx.moveTo(x, gy)
            ctx.lineTo(x + cw, gy)
        }
        ctx.stroke()

        // 外框：先黑后白，压在任何颜色上都看得清
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)'
        ctx.lineWidth = 3
        ctx.strokeRect(x, y, cw, ch)
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.96)'
        ctx.lineWidth = 1.5
        ctx.strokeRect(x, y, cw, ch)

        // 四角 L 形把手
        const len = Math.min(HANDLE_LEN, cw / 3, ch / 3)
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
        ctx.lineWidth = 4
        drawHandles(ctx, x, y, cw, ch, len, 0)
        ctx.strokeStyle = 'rgba(255, 255, 255, 1)'
        ctx.lineWidth = 2
        drawHandles(ctx, x, y, cw, ch, len, 0)

        // 拉线调平：把用户正在拖的线画出来，并显示屏幕角度
        if (alignDrag) {
            const ax = alignDrag.a.nu * w
            const ay = alignDrag.a.nv * h
            const bx = alignDrag.b.nu * w
            const by = alignDrag.b.nv * h
            ctx.save()
            ctx.lineCap = 'round'
            // 只画一条细黄线，不加深色描边，避免干扰对画面的判断
            ctx.strokeStyle = '#ffd24a'
            ctx.lineWidth = 1.5
            ctx.beginPath()
            ctx.moveTo(ax, ay)
            ctx.lineTo(bx, by)
            ctx.stroke()
            ctx.fillStyle = '#ffd24a'
            for (const pt of [[ax, ay], [bx, by]]) {
                ctx.beginPath()
                ctx.arc(pt[0], pt[1], 2.5, 0, Math.PI * 2)
                ctx.fill()
            }
            // 角度标注放在线中点上方
            let deg = Math.atan2(alignDrag.by - alignDrag.ay, alignDrag.bx - alignDrag.ax) * 180 / Math.PI
            while (deg <= -90) deg += 180
            while (deg > 90) deg -= 180
            const text = (deg > 0 ? '+' : '') + deg.toFixed(1) + '°'
            const mx = (ax + bx) / 2
            const my = (ay + by) / 2
            ctx.font = '12px system-ui, sans-serif'
            ctx.textAlign = 'center'
            ctx.textBaseline = 'bottom'
            const tw = ctx.measureText(text).width
            ctx.fillStyle = 'rgba(0, 0, 0, 0.62)'
            ctx.fillRect(mx - tw / 2 - 5, my - 22, tw + 10, 18)
            ctx.fillStyle = '#ffd24a'
            ctx.fillText(text, mx, my - 6)
            ctx.restore()
        }

        // 拉线校畸：已采样的线按当前畸变 / 调平映射回画面，正在拖的折线实时显示
        if (curveLines.length || curveDrag) {
            ctx.save()
            ctx.lineCap = 'round'
            ctx.lineJoin = 'round'
            ctx.strokeStyle = 'rgba(122, 216, 255, 0.88)'
            ctx.lineWidth = 1.2
            for (let i = 0; i < curveLines.length; i++) {
                const line = curveLines[i]
                let started = false
                ctx.beginPath()
                for (let j = 0; j < line.length; j++) {
                    const d = displayPointOf(line[j].x, line[j].y)
                    if (!d) { started = false; continue }
                    const px = d.nu * w
                    const py = d.nv * h
                    if (!started) { ctx.moveTo(px, py); started = true }
                    else ctx.lineTo(px, py)
                }
                ctx.stroke()
            }
            if (curveDrag && curveDrag.pts.length > 1) {
                ctx.strokeStyle = '#ffd24a'
                ctx.lineWidth = 1.5
                ctx.beginPath()
                for (let i = 0; i < curveDrag.pts.length; i++) {
                    const p = curveDrag.pts[i]
                    const px = p.nu * w
                    const py = p.nv * h
                    if (i === 0) ctx.moveTo(px, py)
                    else ctx.lineTo(px, py)
                }
                ctx.stroke()
            }
            ctx.restore()
        }
    }

    function drawHandles(ctx, x, y, w, h, len, offset) {
        const x1 = x + w
        const y1 = y + h
        ctx.beginPath()
        ctx.moveTo(x + offset, y + len); ctx.lineTo(x + offset, y + offset); ctx.lineTo(x + len, y + offset)
        ctx.moveTo(x1 - len, y + offset); ctx.lineTo(x1 - offset, y + offset); ctx.lineTo(x1 - offset, y + len)
        ctx.moveTo(x1 - offset, y1 - len); ctx.lineTo(x1 - offset, y1 - offset); ctx.lineTo(x1 - len, y1 - offset)
        ctx.moveTo(x + len, y1 - offset); ctx.lineTo(x + offset, y1 - offset); ctx.lineTo(x + offset, y1 - len)
        ctx.stroke()
    }

    function scheduleOverlay() {
        if (overlayRaf) return
        overlayRaf = requestAnimationFrame(() => {
            overlayRaf = 0
            drawOverlay()
        })
    }

    // ===== 界面同步 =====
    function refreshStatus() {
        if (!W || !H) return
        const lib = warpLib()
        const px = lib.cropPixelSize(W, H, crop)
        const full = lib.isFullRect(crop)
        const rw = viewTurned() ? px.h : px.w
        const rh = viewTurned() ? px.w : px.h
        setStatus(
            (full ? '整张画面' : ('裁切 ' + rw + ' × ' + rh)) +
            ' · 调平 ' + fmtAngle(angle) +
            (Math.abs(distort) > 0.001 ? (' · 畸变 ' + (distort > 0 ? '+' : '') + Math.round(distort)) : '') +
            (cropHasEmpty() ? ' · ' + emptyEdgeHint() : '') +
            ' · 拖动框内移动、拖边 / 角缩放'
        )
    }

    function syncUi() {
        if (angleEl) angleEl.value = String(angle)
        if (angleVal) angleVal.textContent = fmtAngle(angle)
        if (distortEl) distortEl.value = String(distort)
        if (distortVal) distortVal.textContent = (distort > 0 ? '+' : '') + String(Math.round(distort))
        if (cmpBtn) cmpBtn.classList.toggle('on', !!(comparing || spaceDown || cmpDown))
        if (alignBtn) alignBtn.classList.toggle('on', !!alignMode)
        if (curveBtn) curveBtn.classList.toggle('on', !!curveMode)
        updateCropModeUi()
        updateCropMenuUi()
        refreshStatus()
    }

    // ===== 裁切右键菜单（退出裁切 + 比例选择） =====
    function updateCropMenuUi() {
        if (!cropMenuEl) return
        const items = cropMenuEl.querySelectorAll('[data-crop-aspect]')
        for (let i = 0; i < items.length; i++) {
            const v = items[i].dataset.cropAspect
            items[i].classList.toggle('mode-active', v === aspect)
        }
    }

    function showCropMenu(x, y) {
        if (!cropMenuEl) return
        updateCropMenuUi()
        cropMenuEl.classList.remove('hidden')
        cropMenuEl.style.left = x + 'px'
        cropMenuEl.style.top = y + 'px'
        const r = cropMenuEl.getBoundingClientRect()
        const vw = window.innerWidth
        const vh = window.innerHeight
        let nx = x
        let ny = y
        if (nx + r.width > vw - 4) nx = Math.max(4, vw - r.width - 4)
        if (ny + r.height > vh - 4) ny = Math.max(4, vh - r.height - 4)
        cropMenuEl.style.left = nx + 'px'
        cropMenuEl.style.top = ny + 'px'
    }

    function hideCropMenu() {
        if (cropMenuEl) cropMenuEl.classList.add('hidden')
    }

    // 「裁切」按钮只在进入专注裁切时按下高亮；默认不选中
    function updateCropModeUi() {
        if (!cropBtn) return
        const on = !!cropMode
        cropBtn.classList.toggle('on', on)
        cropBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
    }

    function refreshCompare() {
        if (cmpBtn) cmpBtn.classList.toggle('on', !!(comparing || spaceDown || cmpDown))
        schedulePreview()
        scheduleOverlay()
    }

    function updateBarMetrics() {
        const rootEl = document.documentElement
        if (!rootEl) return
        const vp = el('viewport')
        if (!active || !bar || !vp || bar.classList.contains('hidden')) {
            rootEl.style.removeProperty('--geometry-bar-h')
            return
        }
        const br = bar.getBoundingClientRect()
        const vr = vp.getBoundingClientRect()
        const h = Math.max(0, Math.round(br.bottom - vr.top + 12))
        if (h > 0) rootEl.style.setProperty('--geometry-bar-h', h + 'px')
    }

    function ensureBarFits() {
        if (!hook || !hook.widenWindow || !bar) { updateBarMetrics(); return }
        requestAnimationFrame(() => {
            if (!bar) return
            const w = bar.getBoundingClientRect().width
            if (w + 24 > window.innerWidth) hook.widenWindow(Math.ceil(w) + 24)
            updateBarMetrics()
        })
    }

    // ===== 按钮 / 滑块 =====
    function setAngle(v) {
        angle = clamp(Number(v) || 0, -45, 45)
        // 消除 -0 / 浮点尾差，让滑块和数值显示稳定
        if (Math.abs(angle) < 0.05) angle = 0
        if (!cropManual) autoFitCrop()
        setTouched(hasEffect())
        if (angleEl) angleEl.value = String(angle)
        if (angleVal) angleVal.textContent = fmtAngle(angle)
        schedulePreview()
        scheduleOverlay()
        refreshStatus()
    }

    function setDistort(v) {
        distort = clamp(Number(v) || 0, -100, 100)
        if (Math.abs(distort) < 0.5) distort = 0
        if (!cropManual) autoFitCrop()
        setTouched(hasEffect())
        if (distortEl) distortEl.value = String(distort)
        if (distortVal) distortVal.textContent = (distort > 0 ? '+' : '') + String(Math.round(distort))
        schedulePreview()
        refreshStatus()
    }

    // ===== 拉线调平 =====
    // dx / dy 是屏幕坐标下的拖动向量（顺时针为正）。画面在画布内旋转 angle，
    // 屏幕角度 = 画布内角度 + CSS 旋转，因此把当前线转到水平 / 垂直只需要
    // 在当前 angle 上叠加一个增量，与 CSS 的 90° 朝向无关。
    function applyAlignLine(dx, dy) {
        const len = Math.sqrt(dx * dx + dy * dy)
        if (!(len > 0.001)) return
        if (len < 14) {
            setStatus('拉线太短：请沿地平线或建筑边拖长一点再松开')
            return
        }
        let deg = Math.atan2(dy, dx) * 180 / Math.PI
        // 线没有方向，归一到 (-90, 90]
        while (deg <= -90) deg += 180
        while (deg > 90) deg -= 180
        // 接近水平就摆平，接近垂直就摆正（两者都只需要 ±45° 以内的旋转）
        let delta
        if (Math.abs(deg) <= 45) delta = -deg
        else delta = (deg > 0 ? 90 : -90) - deg
        const next = clamp(angle + delta, -45, 45)
        setAngle(Math.abs(next) < 0.05 ? 0 : next)
        // 一次拉线完成后回到默认的裁切操作，避免用户接着拖框时又画出一条线
        setAlignMode(false)
        setStatus(
            '已按拉线对齐：' + (Math.abs(deg) > 45 ? '垂直线' : '水平线') +
            '摆正，调平 ' + fmtAngle(angle)
        )
    }

    function setAlignMode(on) {
        alignMode = !!on
        alignDrag = null
        if (alignMode && cropMode) setCropMode(false)
        if (curveMode && alignMode) setCurveMode(false)
        if (alignBtn) alignBtn.classList.toggle('on', alignMode)
        updateOverlayState()
        scheduleOverlay()
        if (alignMode) {
            setStatus('拉线调平：沿地平线或建筑边拖一条线，松开后自动摆正；再点「拉线」退出')
        } else {
            refreshStatus()
        }
    }

    // ===== 拉线校畸 =====
    // 用户在画面上沿「本来笔直、现在被拉弯」的边拖一条折线，可以拖多条。
    // 折线点先换算回预览源图坐标，再交给 geometry-lines.js 拟合畸变。
    function appendCurvePoint(p) {
        if (!curveDrag) return
        const pts = curveDrag.pts
        const last = pts[pts.length - 1]
        if (last) {
            const dx = p.nu - last.nu
            const dy = p.nv - last.nv
            // 太密的点只会拖慢拟合，2px 左右采一个就够
            if (dx * dx + dy * dy < 4e-6) return
        }
        if (pts.length >= 400) return
        pts.push({ nu: p.nu, nv: p.nv })
        scheduleOverlay()
    }

    function curveLengthPx(pts, ps) {
        let len = 0
        for (let i = 1; i < pts.length; i++) {
            const dx = (pts[i].nu - pts[i - 1].nu) * ps.w
            const dy = (pts[i].nv - pts[i - 1].nv) * ps.h
            len += Math.sqrt(dx * dx + dy * dy)
        }
        return len
    }

    function applyCurveStroke(pts) {
        if (!pts || pts.length < 2) return
        const ps = previewSize()
        const lib = linesLib()
        if (!ps || !lib) {
            setStatus('拉线校畸：预览尚未准备好，请稍后再试')
            return
        }
        const diag = Math.sqrt(ps.w * ps.w + ps.h * ps.h)
        if (curveLengthPx(pts, ps) < diag * 0.10) {
            setStatus('拉线校畸：这条线太短了，请沿整条弯曲的边拖长一点')
            return
        }
        const line = []
        for (let i = 0; i < pts.length; i++) {
            const s = sourcePointAt(pts[i])
            // 画面外的透明角没有真实像素，跳过；剩下的点仍然按顺序连成一条线
            if (s && s.x >= 0 && s.x <= ps.w && s.y >= 0 && s.y <= ps.h) {
                line.push({ x: s.x, y: s.y })
            }
        }
        if (line.length < 6) {
            setStatus('拉线校畸：这条线有效点太少，请拖慢一点重画')
            return
        }
        curveLines.push(line)
        // 只保留最近 8 条，避免用户反复画之后拟合越来越慢
        if (curveLines.length > 8) curveLines.splice(0, curveLines.length - 8)
        const r = lib.fit(curveLines, ps.w, ps.h)
        if (!r) {
            setStatus('拉线校畸：无法读取预览画面')
            return
        }
        if (r.reason === 'short' || r.reason === 'noline') {
            // 这条线没资格参与拟合，撤掉，免得覆盖层上留一堆没用的短线
            curveLines.pop()
            scheduleOverlay()
            setStatus('拉线校畸：线太短或有效点不足，请沿画面里弯曲的边拖长一点')
            return
        }
        if (r.flat) {
            setStatus('拉线校畸：沿 ' + r.lines + ' 条线没有看出明显弯曲（可能照片本来就直，或线没有跟着弯曲的边走）')
            return
        }
        const v = Math.round(r.value)
        setDistort(v)
        setStatus(
            '拉线校畸：已用 ' + r.lines + ' 条线算出畸变 ' + (v > 0 ? '+' : '') + v +
            '（可再拉一条线校准，或点「拉线校畸」退出）'
        )
    }

    function setCurveMode(on) {
        curveMode = !!on
        curveDrag = null
        if (curveMode && cropMode) setCropMode(false)
        if (curveMode && alignMode) setAlignMode(false)
        if (!curveMode) curveLines = []
        if (curveBtn) curveBtn.classList.toggle('on', curveMode)
        updateOverlayState()
        scheduleOverlay()
        if (curveMode) {
            setStatus('拉线校畸：沿着画面里本该笔直、但现在弯曲的边（地平线、建筑边、网格线）拖一条线，松手后自动算畸变；可以多拉几条')
        } else {
            refreshStatus()
        }
    }

    // ===== 自动检测镜头畸变 =====
    async function doDetectDistort() {
        if (!active || detecting || busy) return
        const lib = root.GeometryDetect
        if (!lib || !previewSrc) {
            setStatus('自动检测：预览尚未准备好，请稍后再试')
            return
        }
        detecting = true
        if (detectBtn) detectBtn.disabled = true
        setStatus('正在检测镜头畸变…')
        await tick()
        try {
            const r = lib.detect(previewSrc, {
                onProgress: (p) => setStatus('正在检测镜头畸变… ' + Math.round(p * 100) + '%'),
            })
            if (!active || !enabled) return
            if (!r) {
                setStatus('自动检测失败：无法读取预览画面')
                return
            }
            if (r.reason === 'noline') {
                setStatus('自动检测：画面里没有找到足够的直线（至少 4 条），请手动微调，或换有建筑 / 网格的照片')
                return
            }
            if (r.flat) {
                if (Math.abs(distort) > 0.001) {
                    setDistort(0)
                    setStatus('自动检测：画面接近无畸变，已把畸变归零')
                } else {
                    setStatus('自动检测：画面接近无畸变')
                }
                return
            }
            const v = Math.round(r.value)
            setDistort(v)
            setStatus('自动检测：已把畸变设为 ' + (v > 0 ? '+' : '') + v + '，还可以再手动微调')
        } catch (e) {
            setStatus('自动检测失败：' + ((e && e.message) || '未知错误'))
        } finally {
            detecting = false
            if (detectBtn) detectBtn.disabled = false
        }
    }

    // 进入 / 退出专注裁切：进入时隐藏顶部操作条，只留裁切框，按 Esc 退出并恢复操作条。
    // 裁切框在普通构图状态下也可以直接拖动，这里只是让出画面方便构图。
    function setCropMode(on) {
        if (!active) return
        const next = !!on
        if (next === cropMode) return
        if (next) {
            if (alignMode) setAlignMode(false)
            if (curveMode) setCurveMode(false)
        }
        cropMode = next
        drag = null
        alignDrag = null
        curveDrag = null
        hideCropMenu()
        if (bar) bar.classList.toggle('hidden', next)
        updateCropModeUi()
        updateOverlayState()
        scheduleOverlay()
        if (next) {
            const ae = document.activeElement
            if (ae && bar && bar.contains(ae) && typeof ae.blur === 'function') {
                try { ae.blur() } catch (e) { /* 忽略 */ }
            }
            try { document.documentElement.style.removeProperty('--geometry-bar-h') } catch (e) { /* 忽略 */ }
            setStatus('裁切：拖动框内移动、拖边 / 角缩放；右键选择比例 / 退出，按 Esc 退出裁切')
            info('裁切：拖动框内移动、拖边 / 角缩放；右键选择比例 / 退出，按 Esc 退出裁切')
        } else {
            updateBarMetrics()
            ensureBarFits()
            refreshStatus()
            info('已退出裁切')
        }
    }

    function doAutoCrop() {
        const lib = warpLib()
        const ratio = aspectPixelRatio()
        const r = lib.autoCrop(W, H, angle, distort, ratio, crop)
        const aN = aspect === 'free' ? 0 : aspectNorm()
        crop = aN > 0 ? clampCropAspect(r, aN) : clampCrop(r)
        // 这是「自动收边」的结果，后面继续调平 / 畸变时仍然自动跟着收
        cropManual = false
        cropSaved = false
        setTouched(hasEffect())
        scheduleOverlay()
        refreshStatus()
        setStatus('已自动裁切：去掉调平 / 畸变后露出的空边，并保持当前比例')
    }

    function doFullCrop() {
        crop = fullCrop()
        // 恢复整图时比例回到默认的「不锁定（自由）」
        aspect = 'free'
        updateCropMenuUi()
        // 用户明确要整张画面：之后调平 / 畸变不再自动裁掉空边（状态栏会提示会变黑）
        cropManual = true
        cropSaved = false
        setTouched(hasEffect())
        scheduleOverlay()
        refreshStatus()
        setStatus(cropHasEmpty()
            ? '裁切范围已恢复到整张画面（不锁定比例）：' + emptyEdgeHint()
            : '裁切范围已恢复到整张画面（不锁定比例）')
    }

    function doReset() {
        angle = 0
        distort = 0
        crop = fullCrop()
        aspect = 'free'
        cropManual = false
        cropSaved = false
        curveDrag = null
        curveLines = []
        setTouched(false)
        previewLens = null
        previewLensDistort = NaN
        syncUi()
        schedulePreview()
        scheduleOverlay()
        setStatus('已复位：镜头畸变、水平调平归零，裁切恢复整张画面')
    }

    function applyAspect() {
        if (aspect === 'free') {
            // 自由比例只影响后续手动拖框，不改当前选框
        } else if (!cropManual) {
            // 还没手动框过：按新比例重新收边，同时避免把已经裁小的框越缩越小
            autoFitCrop()
        } else {
            const aN = aspectNorm()
            if (aN > 0) {
                crop = clampCropAspect(crop, aN)
                cropSaved = false
            }
        }
        setTouched(hasEffect())
        updateCropMenuUi()
        scheduleOverlay()
        refreshStatus()
    }

    // ===== 启停 =====
    function start(baseCanvas) {
        if (active) return true
        if (!baseCanvas || !baseCanvas.width || !baseCanvas.height) {
            info('构图：原图尚未准备好')
            return false
        }
        if (!canvas || !bar || !warpLib()) return false
        source = baseCanvas
        W = source.width | 0
        H = source.height | 0
        active = true
        enabled = true
        busy = false
        comparing = false
        cmpDown = false
        spaceDown = false
        drag = null
        alignMode = false
        alignDrag = null
        cropMode = false
        curveMode = false
        curveDrag = null
        curveLines = []
        detecting = false
        angle = 0
        distort = 0
        crop = warpLib().normalizeRect(crop)
        // 默认不锁定比例；进入裁切后可在右键菜单里选比例
        aspect = 'free'
        hideCropMenu()
        if (!ensurePreview()) {
            active = false
            enabled = false
            info('构图：底图读取失败')
            return false
        }
        hideUnderlying(true)
        if (canvas) canvas.style.pointerEvents = 'none'
        if (bar) bar.classList.remove('hidden')
        if (cmpBtn) cmpBtn.classList.remove('on')
        sync()
        syncUi()
        updateBarMetrics()
        ensureBarFits()
        setStatus('构图：调畸变 / 调平，或拖裁切框；「拉线」摆正，「拉线校畸」修畸变；Enter 保存，Esc 退出')
        return true
    }

    function exit(silent) {
        if (!active) return
        active = false
        enabled = false
        busy = false
        comparing = false
        cmpDown = false
        spaceDown = false
        drag = null
        alignMode = false
        alignDrag = null
        cropMode = false
        curveMode = false
        curveDrag = null
        curveLines = []
        detecting = false
        if (raf) { try { cancelAnimationFrame(raf) } catch (e) { /* 忽略 */ } raf = 0 }
        if (overlayRaf) { try { cancelAnimationFrame(overlayRaf) } catch (e) { /* 忽略 */ } overlayRaf = 0 }
        if (canvas) {
            canvas.style.display = 'none'
            canvas.style.pointerEvents = 'none'
            const ctx = canvas.getContext('2d')
            if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height)
        }
        if (overlay) {
            overlay.style.display = 'none'
            overlay.style.pointerEvents = 'none'
            overlay.style.cursor = ''
            const ctx = overlay.getContext('2d')
            if (ctx) ctx.clearRect(0, 0, overlay.width, overlay.height)
        }
        hideUnderlying(false)
        hideCropMenu()
        if (bar) bar.classList.add('hidden')
        if (cmpBtn) cmpBtn.classList.remove('on')
        if (alignBtn) alignBtn.classList.remove('on')
        if (curveBtn) curveBtn.classList.remove('on')
        if (cropBtn) cropBtn.classList.remove('on')
        previewSrc = null
        previewLens = null
        previewLensDistort = NaN
        source = null
        // 角度 / 畸变已经压进底图；裁切框若有未保存的改动，由 notifyUnsaved 里的
        // hasPendingCrop 继续报告，不会被这里清掉。
        setTouched(false)
        try { document.documentElement.style.removeProperty('--geometry-bar-h') } catch (e) { /* 忽略 */ }
        if (!silent) {
            if (hook && hook.render) hook.render()
            info('已退出构图')
        }
        // 裁切框保留到统一保存：切换子模式后仍然生效；真正退出内容编辑由 resetCommitted 清空。
    }

    async function requestExit(opts) {
        const dirty = (active && touched) || (hasPendingCrop() && !cropSaved)
        if (!dirty) {
            if (active) exit(!!(opts && opts.silent))
            return true
        }
        let ok = true
        if (hook && hook.invoke) {
            try {
                const r = await hook.invoke({ type: 'confirm-discard-inpaint' })
                ok = !!(r && r.ok)
            } catch (e) { ok = true }
        }
        if (!ok) return false
        if (active) exit(!!(opts && opts.silent))
        return true
    }

    // ===== 导出 / 压平 =====
    async function paintResults(ctx) {
        if (!ctx) return false
        if (!active) return true
        if (Math.abs(angle) < 0.001 && Math.abs(distort) < 0.001) return true
        if (busy) return false
        busy = true
        try {
            info('正在应用构图…')
            await tick()
            const out = await warpLib().warpChunked(source, angle, distort, {
                onProgress: (p) => {
                    if (p > 0 && p < 1) setStatus('正在应用构图… ' + Math.round(p * 100) + '%')
                },
            })
            if (!out) {
                info('构图应用失败：底图读取失败')
                return false
            }
            ctx.save()
            ctx.globalCompositeOperation = 'copy'
            ctx.drawImage(out, 0, 0)
            ctx.restore()
            return true
        } catch (e) {
            info('构图应用失败：' + ((e && e.message) || '未知错误'))
            return false
        } finally {
            busy = false
            // 应用过程中的进度提示会被留到最后一次回调（常见是 100%），
            // 完成后立即恢复成裁切 / 角度摘要，避免保存后一直显示「正在应用构图…」
            if (active) refreshStatus()
        }
    }

    // 统一保存时在合成结果上应用裁切；整图返回 null，调用方沿用原画布。
    function cropCanvas(canvasIn) {
        if (!warpLib()) return null
        return warpLib().cropCanvas(canvasIn, crop)
    }

    function hasPendingCrop() {
        return !!(warpLib() && !warpLib().isFullRect(crop))
    }

    // 保存后清掉「未保存」提醒，但保留裁切框：再次保存仍按同一个框裁，
    // 直到退出内容编辑时由 resetCommitted 清空。
    function markSaved() {
        if (active) setTouched(false)
        cropSaved = true
        notifyUnsaved()
    }

    function resetCommitted() {
        crop = fullCrop()
        cropManual = false
        cropSaved = false
        touched = false
        unsavedReported = false
        // 退出内容编辑后裁切框会清空，比例也回到「不锁定（自由）」，下次进入从头开始
        aspect = 'free'
        updateCropMenuUi()
        notifyUnsaved()
    }

    function setEnabled(on) {
        enabled = !!on
        if (!enabled) {
            drag = null
            alignDrag = null
            curveDrag = null
            cropMode = false
            hideCropMenu()
            updateCropModeUi()
            comparing = false
            cmpDown = false
        }
        updateOverlayState()
        if (enabled) {
            schedulePreview()
            scheduleOverlay()
        }
    }

    function showBar(on) {
        if (!bar) return
        bar.classList.toggle('hidden', !on)
        if (!on) {
            drag = null
            alignDrag = null
            curveDrag = null
            cropMode = false
            hideCropMenu()
            updateCropModeUi()
            if (overlay) overlay.style.cursor = ''
            try { document.documentElement.style.removeProperty('--geometry-bar-h') } catch (e) { /* 忽略 */ }
        } else {
            updateBarMetrics()
            ensureBarFits()
        }
    }

    function isActive() { return active }
    function isBusy() { return busy }
    function hasUnsaved() { return !!(touched || (hasPendingCrop() && !cropSaved)) }

    function debugState() {
        return {
            active, enabled, busy, touched, W, H, angle, distort, aspect,
            alignMode, aligning: !!alignDrag, detecting, cropMode,
            curveMode, curveLines: curveLines.length,
            curvePts: curveDrag ? curveDrag.pts.length : 0,
            crop: { ...crop }, comparing: comparing || spaceDown || cmpDown,
        }
    }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        canvas = el('geometry-canvas')
        overlay = el('geometry-overlay')
        bar = el('geometry-bar')
        statusEl = el('geometry-status')
        cmpBtn = el('geometry-compare')
        angleEl = el('geometry-angle')
        angleVal = el('geometry-angle-val')
        distortEl = el('geometry-distort')
        distortVal = el('geometry-distort-val')
        detectBtn = el('geometry-detect')
        alignBtn = el('geometry-align')
        curveBtn = el('geometry-curve')
        cropBtn = el('geometry-crop')
        cropMenuEl = el('cropmenu')

        if (root.PicSeeBarDrag && bar) root.PicSeeBarDrag.attach(bar)

        if (angleEl) {
            angleEl.addEventListener('input', () => setAngle(angleEl.value))
            angleEl.addEventListener('dblclick', () => { angleEl.value = '0'; setAngle(0) })
        }
        if (distortEl) {
            distortEl.addEventListener('input', () => setDistort(distortEl.value))
            distortEl.addEventListener('dblclick', () => { distortEl.value = '0'; setDistort(0) })
        }
        const autoBtn = el('geometry-auto')
        if (autoBtn) {
            autoBtn.addEventListener('click', doAutoCrop)
            autoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (alignBtn) {
            alignBtn.addEventListener('click', () => setAlignMode(!alignMode))
            alignBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (curveBtn) {
            curveBtn.addEventListener('click', () => setCurveMode(!curveMode))
            curveBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (cropBtn) {
            cropBtn.addEventListener('click', () => setCropMode(true))
            cropBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (cropMenuEl) {
            cropMenuEl.addEventListener('mousedown', (e) => e.preventDefault())
            cropMenuEl.addEventListener('click', (e) => {
                const act = e.target.closest ? e.target.closest('[data-crop-act]') : null
                if (act) {
                    hideCropMenu()
                    if (act.dataset.cropAct === 'exit') setCropMode(false)
                    return
                }
                const item = e.target.closest ? e.target.closest('[data-crop-aspect]') : null
                if (!item) return
                const v = item.dataset.cropAspect
                aspect = isAspectValue(v) ? v : 'free'
                applyAspect()
                updateCropMenuUi()
                hideCropMenu()
                info('裁切比例：' + item.textContent.trim())
            })
        }
        // 裁切模式下右键只弹退出 / 比例菜单，不弹应用主菜单
        window.addEventListener('contextmenu', (e) => {
            if (!active || !enabled || !cropMode) return
            if (cropMenuEl && cropMenuEl.contains(e.target)) {
                e.preventDefault()
                e.stopPropagation()
                return
            }
            if (document.querySelector('.modal:not(.hidden)')) return
            e.preventDefault()
            e.stopPropagation()
            showCropMenu(e.clientX, e.clientY)
        }, true)
        document.addEventListener('pointerdown', (e) => {
            if (!cropMenuEl || cropMenuEl.classList.contains('hidden')) return
            if (cropMenuEl.contains(e.target)) return
            hideCropMenu()
        }, true)
        if (detectBtn) {
            detectBtn.addEventListener('click', doDetectDistort)
            detectBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const fullBtn = el('geometry-full')
        if (fullBtn) {
            fullBtn.addEventListener('click', doFullCrop)
            fullBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const resetBtn = el('geometry-reset')
        if (resetBtn) {
            resetBtn.addEventListener('click', doReset)
            resetBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (cmpBtn) {
            const down = (e) => {
                if (!active) return
                cmpDown = true
                refreshCompare()
                e.preventDefault()
            }
            const up = () => {
                if (!cmpDown) return
                cmpDown = false
                refreshCompare()
            }
            cmpBtn.addEventListener('pointerdown', down)
            cmpBtn.addEventListener('pointerup', up)
            cmpBtn.addEventListener('pointerleave', up)
            cmpBtn.addEventListener('pointercancel', up)
            cmpBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }

        if (overlay) {
            overlay.addEventListener('pointerdown', onOverlayDown)
            overlay.addEventListener('pointermove', onOverlayMove)
            overlay.addEventListener('pointerup', endDrag)
            overlay.addEventListener('pointercancel', endDrag)
            overlay.addEventListener('pointerleave', () => {
                if (!drag && !alignDrag) overlay.style.cursor = 'crosshair'
            })
            // 普通滚轮缩放画面，Ctrl+滚轮也按缩放处理；绝不能冒泡成翻页
            overlay.addEventListener('wheel', (e) => {
                if (!active || !enabled) return
                e.preventDefault()
                e.stopPropagation()
                if (hook && hook.zoomAt) {
                    hook.zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX, e.clientY)
                }
            }, { passive: false })
        }

        // 操作条里的按键转给内容编辑，保证 Enter 保存 / Esc 退出不受焦点影响
        if (bar) {
            bar.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (hook && hook.editKey && hook.editKey(e)) return
            })
        }
        // 指针捕获失败（旧内核 / 特殊输入设备）时，松开鼠标仍然要结束拖动
        window.addEventListener('pointerup', (e) => {
            if (drag || alignDrag || curveDrag) endDrag(e)
        })

        // 专注裁切时 Esc 先退出裁切（恢复操作条），不直接退出内容编辑
        window.addEventListener('keydown', (e) => {
            if (!active || !enabled || !cropMode) return
            if (e.key !== 'Escape') return
            if (document.querySelector('.modal:not(.hidden)')) return
            e.preventDefault()
            e.stopPropagation()
            setCropMode(false)
        }, true)

        // 空格对比：和其它子模式一致，按住看构图前的原图；
        // 带 Ctrl / Alt 的组合不当作空格对比。
        window.addEventListener('keydown', (e) => {
            if (!active || !enabled) return
            if (e.code !== 'Space') return
            if (e.ctrlKey || e.metaKey || e.altKey) return
            if (drag && drag.type === 'pan') return
            e.preventDefault()
            e.stopPropagation()
            if (!spaceDown) {
                spaceDown = true
                updateOverlayState()
                refreshCompare()
            }
        }, true)
        window.addEventListener('keyup', (e) => {
            if (e.code !== 'Space' || !spaceDown) return
            e.preventDefault()
            e.stopPropagation()
            spaceDown = false
            updateOverlayState()
            refreshCompare()
            refreshStatus()
        }, true)
        window.addEventListener('blur', () => {
            comparing = false
            cmpDown = false
            spaceDown = false
            drag = null
            alignDrag = null
            curveDrag = null
            updateOverlayState()
            refreshCompare()
        })

        syncUi()
    }

    root.Geometry = {
        init, start, exit, requestExit, isActive, isBusy, hasUnsaved, hasEffect,
        paintResults, cropCanvas, hasPendingCrop, markSaved, resetCommitted,
        setEnabled, showBar, sync, debugState,
    }
})(typeof self !== 'undefined' ? self : this)
