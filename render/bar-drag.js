// 顶部操作条拖动定位（涂鸦标注 / 添加水印 / 内容填充共用）
//
// 三个模式的操作条默认贴近视口顶部居中。按住操作条上的标题、状态文字或空白处
// 即可拖动到任意位置；按钮、输入框、下拉框等控件仍然正常点击，不会误触发拖动。
// 位置保存在本机（localStorage），三个模式共用同一个位置；窗口缩小时自动收回到
// 可见区域内，避免操作条跑到视口外面。
(function (root) {
    'use strict'

    // 三个模式共用一个位置：把一个模式的操作条拖到顺手的位置，切换模式后仍在原处
    const POS_KEY = 'picsee.bar-pos'
    // 这些控件自身要响应点击 / 输入，不能当作拖动把手
    const NO_DRAG = 'button, input, select, textarea, option, label, a'
    const bars = new Set()
    let resizeBound = false

    function hostOf(bar) {
        // 操作条都在 #viewport 里，绝对定位的参照物也是它
        return bar.offsetParent || bar.parentElement
    }

    function applyPos(bar, left, top) {
        bar.__barPos = { left, top }
        bar.style.left = left + 'px'
        bar.style.top = top + 'px'
        bar.style.transform = 'none'
    }

    function savePos(pos) {
        try { localStorage.setItem(POS_KEY, JSON.stringify(pos)) } catch (e) { /* 不可用则忽略 */ }
        // 三个模式共用位置：拖动一个操作条后，另外两个（此时隐藏）也移到同一处，
        // 下次切换模式时不会跳回默认的顶部居中。隐藏的操作条在显示时再收进视口。
        bars.forEach((b) => applyPos(b, pos.left, pos.top))
        bars.forEach(clamp)
    }

    function loadPos() {
        try {
            const o = JSON.parse(localStorage.getItem(POS_KEY) || 'null')
            if (o && isFinite(o.left) && isFinite(o.top)) {
                return { left: Number(o.left), top: Number(o.top) }
            }
        } catch (e) { /* 配置损坏则用默认位置 */ }
        return null
    }

    // 把操作条收进视口：拖动时、窗口缩放时、操作条自身变大 / 重新显示时调用
    function clamp(bar) {
        const pos = bar && bar.__barPos
        if (!pos || bar.classList.contains('hidden')) return
        const host = hostOf(bar)
        if (!host) return
        const maxLeft = Math.max(0, host.clientWidth - bar.offsetWidth)
        const maxTop = Math.max(0, host.clientHeight - bar.offsetHeight)
        const left = Math.min(Math.max(0, pos.left), maxLeft)
        const top = Math.min(Math.max(0, pos.top), maxTop)
        if (left !== pos.left || top !== pos.top) applyPos(bar, left, top)
    }

    function bindResize() {
        if (resizeBound) return
        resizeBound = true
        root.addEventListener('resize', () => { bars.forEach(clamp) })
    }

    function attach(bar) {
        if (!bar || bar.__barDragReady) return
        bar.__barDragReady = true
        bars.add(bar)
        bindResize()

        const saved = loadPos()
        if (saved) applyPos(bar, saved.left, saved.top)

        // 操作条显示 / 隐藏、内容变宽变高后重新收进视口（隐藏时跳过）
        if (root.ResizeObserver) {
            const ro = new root.ResizeObserver(() => clamp(bar))
            ro.observe(bar)
        }

        bar.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || bar.classList.contains('hidden')) return
            if (e.target && e.target.closest && e.target.closest(NO_DRAG)) return
            const host = hostOf(bar)
            if (!host) return

            // 阻止拖动时选中文字；控件已在上面排除
            e.preventDefault()

            // 先把当前视觉位置（可能是 CSS 的居中 + transform）换算成绝对坐标，
            // 否则第一次拖动时操作条会瞬移。
            if (!bar.__barPos) {
                const r = bar.getBoundingClientRect()
                const hr = host.getBoundingClientRect()
                applyPos(bar, r.left - hr.left, r.top - hr.top)
            }

            const start = { left: bar.__barPos.left, top: bar.__barPos.top }
            const sx = e.clientX
            const sy = e.clientY
            const pid = e.pointerId
            let moved = false

            const onMove = (ev) => {
                if (ev.pointerId !== pid) return
                const dx = ev.clientX - sx
                const dy = ev.clientY - sy
                // 小于 3px 视为点击，避免手抖导致操作条轻微偏移
                if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return
                moved = true
                applyPos(bar, start.left + dx, start.top + dy)
                clamp(bar)
            }
            const onUp = (ev) => {
                if (ev && ev.pointerId !== pid) return
                root.removeEventListener('pointermove', onMove)
                root.removeEventListener('pointerup', onUp)
                root.removeEventListener('pointercancel', onUp)
                bar.removeEventListener('lostpointercapture', onUp)
                bar.classList.remove('bar-dragging')
                if (bar.hasPointerCapture && bar.hasPointerCapture(pid)) {
                    try { bar.releasePointerCapture(pid) } catch (e) { /* 已释放则忽略 */ }
                }
                if (moved) savePos(bar.__barPos)
            }

            try { bar.setPointerCapture(pid) } catch (e) { /* 不支持时仍可用窗口事件拖动 */ }
            bar.classList.add('bar-dragging')
            root.addEventListener('pointermove', onMove)
            root.addEventListener('pointerup', onUp)
            root.addEventListener('pointercancel', onUp)
            bar.addEventListener('lostpointercapture', onUp)
        })
    }

    root.PicSeeBarDrag = { attach, clamp }
})(window)
