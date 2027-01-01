// 调色选区：人体识别（原「排除人体」）。
//
// 优先用 GradeSeg.analyzePerson（PP-HumanSegV2-Lite 专用人体分割模型）的 192×192
// 人体概率，旧实现（SegFormer-B0 ADE20K 的 person 概率）只作为模型不可用时的回退。
// 在 256px 缩略图上取出门限以上的连通人物区域，去掉零散误检，再把边缘柔化一层，
// 返回和天空 / 水面选区同格式的灰度蒙版（RGB 写权重、alpha 255）。
// 这是「选区」里的通用功能：grade.js 全局始终维护一份最终蒙版，人体识别只负责自动
// 选中人体区域，再把该区域内的蒙版数值调整到选区强度（100 = 完全套用效果，0 = 不应用 /
// 排除人体）；人体区域外已有的蒙版值、选区（天空 / 皮肤 / 水面）和手动笔迹保持不变。
// 识别后都能用「人体选区」操作行的补选 / 去除修改边界；模型不可用或没有检出人物时
// 返回空结果，由调用方开放空画布让用户手动画出人体选区。
(function (root) {
    'use strict'

    const R = root.GradeRegion

    function detectPersons(src, onStatus) {
        const S = root.GradeSeg
        if (!S || !R || !src || !src.width || !src.height) return Promise.resolve(null)
        if (!S.isSupported || !S.isSupported()) return Promise.resolve(null)
        const usePersonModel = typeof S.analyzePerson === 'function'
        const task = usePersonModel
            ? S.analyzePerson(src, onStatus, '人体')
            : S.analyze(src, onStatus, '人体')
        return task.then((seg) => {
            if (!seg) return null
            const th = R.readThumb(src, 256)
            const w = th.w
            const h = th.h
            const n = w * h
            if (!(w > 0 && h > 0)) return { canvas: null, coverage: 0 }
            const prob = R.resizeFloat(seg.person, seg.w, seg.h, w, h)
            // 专用人体模型输出的是校准过的二分类 softmax，取 0.5 作为人体 / 背景分界；
            // 旧 ADE20K 回退路径仍用略低的 0.38，把发丝 / 衣物边缘也划进保护范围。
            // 再用开运算和连通面积清掉零散误检（背景里的小块暖色、反光不会当成人物）。
            const gate = usePersonModel ? 0.5 : 0.38
            const hard = new Uint8Array(n)
            let cnt = 0
            for (let k = 0; k < n; k++) {
                if (prob[k] >= gate) {
                    hard[k] = 1
                    cnt++
                }
            }
            const minCount = Math.max(12, Math.round(n * (usePersonModel ? 0.003 : 0.0015)))
            if (cnt < minCount) return { canvas: null, coverage: 0 }
            let clean = R.openMask(hard, w, h)
            clean = R.dropSmall(clean, w, h, minCount)
            let kept = 0
            for (let k = 0; k < n; k++) if (clean[k]) kept++
            if (kept < minCount) return { canvas: null, coverage: 0 }
            const soft = new Float32Array(n)
            for (let k = 0; k < n; k++) soft[k] = clean[k] ? 1 : 0
            // 对称柔化约 2px（256px 缩略图），人物内部保持满权重，边缘过渡到 0。
            const blur = R.blurMask(soft, w, h, Math.max(1, Math.round(w / 128)))
            return {
                canvas: R.canvasFromMask(blur, w, h),
                coverage: kept / n,
            }
        }).catch(() => null)
    }

    root.GradeStyle = {
        detectPersons: detectPersons,
    }
})(typeof self !== 'undefined' ? self : this)
