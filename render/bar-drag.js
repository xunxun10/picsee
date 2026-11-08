// 顶部操作条拖动定位（标注 / 添加水印 / 内容填充共用）
//
// 三个模式的操作条默认贴近视口顶部居中。按住操作条上的标题、状态文字或空白处
// 即可拖动到任意位置；按钮、输入框、下拉框等控件仍然正常点击，不会误触发拖动。
// 双击标题 / 空白处回到默认的顶部居中位置。
//
// 位置只在本次运行内记住（三个模式共用），不写盘：重新打开软件回到默认居中，
// 不会因为上次拖到别处、或换了窗口尺寸 / 操作条宽度而一启动就偏在一边。
// 窗口缩小时自动收回到可见区域内，避免操作条跑到视口外面。
//
// 水平位置保存的是「相对居中的偏移量」而不是绝对 left：操作条宽度（按钮增减、
// 文字变长）或窗口宽度变化后，操作条仍然跟着中心走，不会因为旧宽度算出的绝对
// 坐标而偏到一边。
(function (root) {
    'use strict'

    // 旧版本把位置写在 localStorage（绝对 left），已不再读取；顺手清掉残留
    const LEGACY_POS_KEY = 'picsee.bar-pos'
    // 三个模式共用一个位置：把一个模式的操作条拖到顺手的位置，切换模式后仍在原处
    let savedPos = null

    try { localStorage.removeItem(LEGACY_POS_KEY) } catch (e) { /* 不可用则忽略 */ }
    // 这些控件自身要响应点击 / 输入，不能当作拖动把手
    const NO_DRAG = 'button, input, select, textarea, option, label, a'
    const bars = new Set()
    let resizeBound = false

    function hostOf(bar) {
        // 操作条都在 #viewport 里，绝对定位的参照物也是它
        return bar.offsetParent || bar.parentElement
    }

    // 水平居中时的 left：与 CSS 的 left:50% + translateX(-50%) 等价
    function centeredLeft(bar, host) {
        return (host.clientWidth - bar.offsetWidth) / 2
    }

    // 取整到整像素：操作条宽度为奇数时，居中会落在 x.5 上；整个合成层被重采样后
    // 文字和图标边缘会发虚（和 AI 返回图弹窗半像素的问题一样）。
    function px(n) {
        return Math.round(n) + 'px'
    }

    // 按 __barPos 落到实际样式（不夹取，夹取交给 clamp）
    function place(bar) {
        const pos = bar.__barPos
        if (!pos) return
        const host = hostOf(bar)
        if (!host) return
        bar.style.left = px(centeredLeft(bar, host) + pos.dx)
        bar.style.top = px(pos.top)
        bar.style.transform = 'none'
    }

    function applyPos(bar, dx, top) {
        bar.__barPos = { dx, top }
        place(bar)
    }

    function savePos(pos) {
        savedPos = { dx: pos.dx, top: pos.top }
        // 三个模式共用位置：拖动一个操作条后，另外两个（此时隐藏）也记到同一处，
        // 下次切换模式时不会跳回默认的顶部居中。隐藏的操作条在显示时再落到样式上。
        bars.forEach((b) => {
            b.__barPos = { dx: pos.dx, top: pos.top }
            clamp(b)
        })
    }

    // 回到默认位置（顶部居中）
    function resetPos() {
        savedPos = null
        bars.forEach((b) => {
            b.__barPos = null
            b.style.left = ''
            b.style.top = ''
            b.style.transform = ''
            // 清掉内联样式后会回到 CSS 的 50% + translateX(-50%)，再立刻取整一次
            clamp(b)
        })
    }

    // 把操作条收进视口：拖动时、窗口缩放时、操作条自身变大 / 重新显示时调用
    // 只改样式，不改 __barPos，避免窗口临时变窄后偏移量被永久吃掉
    function clamp(bar) {
        if (!bar || bar.classList.contains('hidden')) return
        const host = hostOf(bar)
        if (!host) return
        const pos = bar.__barPos
        // 没有拖动过：默认位置也由这里落到整数像素，不依赖 CSS 的 50% + translateX(-50%)
        if (!pos) {
            bar.style.left = px(centeredLeft(bar, host))
            bar.style.transform = 'none'
            return
        }
        const maxLeft = Math.max(0, host.clientWidth - bar.offsetWidth)
        const maxTop = Math.max(0, host.clientHeight - bar.offsetHeight)
        const left = Math.min(Math.max(0, centeredLeft(bar, host) + pos.dx), maxLeft)
        const top = Math.min(Math.max(0, pos.top), maxTop)
        bar.style.left = px(left)
        bar.style.top = px(top)
        bar.style.transform = 'none'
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

        // 本次运行内拖过的话，切回来仍在原处；刚启动时没有，保持默认居中
        if (savedPos) bar.__barPos = { dx: savedPos.dx, top: savedPos.top }

        // 操作条显示 / 隐藏、内容变宽变高后重新收进视口（隐藏时跳过）；
        // 隐藏时量不到宽度，等它显示出来这里会再被调用一次，把位置落到样式上
        if (root.ResizeObserver) {
            const ro = new root.ResizeObserver(() => clamp(bar))
            ro.observe(bar)
        }
        // 已经显示的操作条先按整像素落位
        clamp(bar)

        bar.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || bar.classList.contains('hidden')) return
            if (e.target && e.target.closest && e.target.closest(NO_DRAG)) return
            const host = hostOf(bar)
            if (!host) return

            // 阻止拖动时选中文字；控件已在上面排除
            e.preventDefault()

            // 起始位置按当前实际渲染位置换算（可能还是 CSS 居中，也可能被夹在视口边），
            // 否则第一次拖动时操作条会瞬移。
            const r = bar.getBoundingClientRect()
            const hr = host.getBoundingClientRect()
            const start = {
                dx: (r.left - hr.left) - (hr.width - r.width) / 2,
                top: r.top - hr.top,
            }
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
                applyPos(bar, start.dx + dx, start.top + dy)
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

        // 双击标题 / 空白处：回到默认的顶部居中
        bar.addEventListener('dblclick', (e) => {
            if (e.target && e.target.closest && e.target.closest(NO_DRAG)) return
            resetPos()
        })
    }

    root.PicSeeBarDrag = { attach, clamp, reset: resetPos }
})(window)
