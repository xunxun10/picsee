// 语义分割（天空 / 水面 / 倒影 / 人物）——本地小模型
//
// 用 SegFormer-B0（ADE20K 150 类）在图片缩略图上跑一次语义分割，取 sky、水面相关类
// 和 person 的概率，给 grade-sky / grade-water / grade-skin 做自动选区的精修。
//
// 体积与性能：
//   - 模型 int8 量化后 4.3 MB，onnxruntime-web 的 wasm 运行时约 11 MB
//   - 全部资源随安装包分发，不联网；只在第一次进入特殊模式时加载
//   - 正常看图、普通调色都不会触发这里；加载完成后按原图 canvas 缓存结果
//
// 输入固定 320×320（模型支持动态尺寸，320 在精度和 ARM 速度之间比较平衡），
// 输出 logits 是 80×80，再按比例放大回缩略图 / 可编辑选区。
//
// 人体识别单独使用 PP-HumanSegV2-Lite（PaddleSeg，Apache-2.0，12 MB）：
// 输入 192×192 RGB（v/127.5 - 1，拉伸到方形），输出 2 类 softmax（背景 / 人体），
// 直接取人体概率。专用模型比 ADE20K 通用分割的 person 类干净得多，不会把气球、石头、
// 马等容易与人物相邻 / 重叠的物体并进人体；只在第一次识别人体时加载。

(function (root) {
    'use strict'

    const ORT_SCRIPT = 'render/vendor/ort.wasm.min.js'
    const WASM_BASE = 'picsee-asset://seg/'
    const MODEL_URL = 'picsee-asset://seg/segformer-b0-ade20k.onnx'
    const INPUT = 320
    const PERSON_MODEL_URL = 'picsee-asset://seg/pphumansegv2-lite.onnx'
    const PERSON_INPUT = 192

    const MEAN = [0.485, 0.456, 0.406]
    const STD = [0.229, 0.224, 0.225]

    // ADE20K 类别：天空 / 水面 / 人物
    const SKY_CLASS = 2
    const WATER_CLASSES = [21, 26, 60, 109, 113, 128]   // water, sea, river, swimming pool, waterfall, lake
    const PERSON_CLASS = 12
    const CLASS_COUNT = 150

    const waterSet = new Uint8Array(CLASS_COUNT)
    for (const c of WATER_CLASSES) waterSet[c] = 1

    // 和 face-liquify 一样的最小 SIMD 探针：onnxruntime-web 只带 SIMD 构建
    const SIMD_PROBE = new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123,
        3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
    ])

    let simdOk = null
    let scriptPromise = null
    let sessionPromise = null
    let loadFailed = false
    let session = null
    let runCount = 0
    let personSession = null
    let personSessionPromise = null
    let personLoadFailed = false
    let personRunCount = 0
    const cache = typeof WeakMap === 'function' ? new WeakMap() : null
    const personCache = typeof WeakMap === 'function' ? new WeakMap() : null
    let canvas = null
    let ctx = null
    let personCanvas = null
    let personCtx = null
    // onnxruntime 的 session 和预处理画布都不保证并发安全：把「预处理 + 推理」串行化，
    // 快速连续切模式时不会两个 run 同时压进来。
    let jobChain = Promise.resolve()
    function enqueue(job) {
        const p = jobChain.then(job, job)
        jobChain = p.catch(() => { /* 队列继续 */ })
        return p
    }

    function isSupported() {
        if (simdOk != null) return simdOk
        try {
            simdOk = typeof WebAssembly === 'object' && !!WebAssembly.validate(SIMD_PROBE)
        } catch (e) {
            simdOk = false
        }
        return simdOk
    }

    // 按需插入 <script>：正常看图 / 普通调色时完全不加载 11 MB 的运行时与模型。
    function loadOrt() {
        if (root.ort) return Promise.resolve(root.ort)
        if (scriptPromise) return scriptPromise
        scriptPromise = new Promise((resolve, reject) => {
            const el = document.createElement('script')
            el.src = ORT_SCRIPT
            el.async = true
            el.onload = () => {
                if (root.ort) resolve(root.ort)
                else reject(new Error('onnxruntime 未初始化'))
            }
            el.onerror = () => reject(new Error('onnxruntime 加载失败'))
            document.head.appendChild(el)
        })
        scriptPromise.catch(() => { scriptPromise = null })
        return scriptPromise
    }

    function configure(ort) {
        try {
            ort.env.wasm.wasmPaths = WASM_BASE
            // 不做多线程：file:// 页面没有 COOP/COEP，单线程最稳，ARM 上也不会因为
            // SharedArrayBuffer 不可用而反复回退。
            ort.env.wasm.numThreads = 1
            ort.env.wasm.proxy = false
        } catch (e) { /* 忽略 */ }
    }

    function ensureSession(onStatus) {
        if (session) return Promise.resolve(session)
        if (loadFailed) return Promise.resolve(null)
        if (sessionPromise) return sessionPromise
        if (!isSupported()) {
            loadFailed = true
            return Promise.resolve(null)
        }
        if (typeof onStatus === 'function') onStatus('正在加载本地识别模型…')
        sessionPromise = loadOrt()
            .then((ort) => {
                configure(ort)
                return ort.InferenceSession.create(MODEL_URL, {
                    executionProviders: ['wasm'],
                    graphOptimizationLevel: 'all',
                })
            })
            .then((s) => {
                session = s
                return s
            })
            .catch((e) => {
                loadFailed = true
                sessionPromise = null
                try { console.warn('[GradeSeg] 模型加载失败：' + ((e && e.message) || e)) } catch (err) { /* 忽略 */ }
                return null
            })
        return sessionPromise
    }

    function ensurePersonSession(onStatus) {
        if (personSession) return Promise.resolve(personSession)
        if (personLoadFailed) return Promise.resolve(null)
        if (personSessionPromise) return personSessionPromise
        if (!isSupported()) {
            personLoadFailed = true
            return Promise.resolve(null)
        }
        if (typeof onStatus === 'function') onStatus('正在加载本地人体识别模型…')
        personSessionPromise = loadOrt()
            .then((ort) => {
                configure(ort)
                return ort.InferenceSession.create(PERSON_MODEL_URL, {
                    executionProviders: ['wasm'],
                    graphOptimizationLevel: 'all',
                })
            })
            .then((s) => {
                personSession = s
                return s
            })
            .catch((e) => {
                personLoadFailed = true
                personSessionPromise = null
                try { console.warn('[GradeSeg] 人体识别模型加载失败：' + ((e && e.message) || e)) } catch (err) { /* 忽略 */ }
                return null
            })
        return personSessionPromise
    }

    function ensureCanvas() {
        if (!canvas) {
            canvas = document.createElement('canvas')
            canvas.width = INPUT
            canvas.height = INPUT
            ctx = canvas.getContext('2d', { willReadFrequently: true })
        }
        return ctx
    }

    function ensurePersonCanvas() {
        if (!personCanvas) {
            personCanvas = document.createElement('canvas')
            personCanvas.width = PERSON_INPUT
            personCanvas.height = PERSON_INPUT
            personCtx = personCanvas.getContext('2d', { willReadFrequently: true })
        }
        return personCtx
    }

    // PP-HumanSegV2-Lite：RGB、拉伸到 192×192、归一化到 [-1, 1]
    function personTensorFromSource(source) {
        const c = ensurePersonCanvas()
        if (!c) return null
        c.imageSmoothingEnabled = true
        c.imageSmoothingQuality = 'high'
        c.drawImage(source, 0, 0, source.width || 1, source.height || 1, 0, 0, PERSON_INPUT, PERSON_INPUT)
        const px = c.getImageData(0, 0, PERSON_INPUT, PERSON_INPUT).data
        const n = PERSON_INPUT * PERSON_INPUT
        const f = new Float32Array(3 * n)
        for (let k = 0; k < n; k++) {
            const o = k * 4
            f[k] = px[o] / 127.5 - 1
            f[n + k] = px[o + 1] / 127.5 - 1
            f[n * 2 + k] = px[o + 2] / 127.5 - 1
        }
        return f
    }

    // 输出 [1,2,192,192] 已是背景 / 人体 softmax，取人体通道；再兼容一层 [1,1,h,w]
    function readPersonProb(out) {
        const tensor = out && (out.output || out[Object.keys(out)[0]])
        const dims = tensor && tensor.dims
        if (!dims || dims.length < 3) return null
        const h = dims[dims.length - 2]
        const w = dims[dims.length - 1]
        if (!(h > 0 && w > 0)) return null
        const n = w * h
        const d = tensor.data
        if (!d || d.length < n) return null
        let base = 0
        if (dims.length === 4 && dims[1] >= 2 && d.length >= 2 * n) base = n
        const person = new Float32Array(n)
        for (let k = 0; k < n; k++) {
            const v = d[base + k]
            person[k] = v < 0 ? 0 : (v > 1 ? 1 : v)
        }
        return { w: w, h: h, person: person }
    }

    function tensorFromSource(source) {
        const c = ensureCanvas()
        if (!c) return null
        c.imageSmoothingEnabled = true
        c.imageSmoothingQuality = 'high'
        c.drawImage(source, 0, 0, source.width || 1, source.height || 1, 0, 0, INPUT, INPUT)
        const px = c.getImageData(0, 0, INPUT, INPUT).data
        const n = INPUT * INPUT
        const f = new Float32Array(3 * n)
        for (let k = 0; k < n; k++) {
            const o = k * 4
            f[k] = (px[o] / 255 - MEAN[0]) / STD[0]
            f[n + k] = (px[o + 1] / 255 - MEAN[1]) / STD[1]
            f[n * 2 + k] = (px[o + 2] / 255 - MEAN[2]) / STD[2]
        }
        return f
    }

    // logits [1,150,h,w] -> sky / water / person 三类概率（0..1，80×80）
    function readProbs(logits) {
        const dims = logits && logits.dims
        if (!dims || dims.length !== 4) return null
        const c = dims[1]
        const h = dims[2]
        const w = dims[3]
        if (!(c >= CLASS_COUNT && h > 0 && w > 0)) return null
        const n = w * h
        const d = logits.data
        const sky = new Float32Array(n)
        const water = new Float32Array(n)
        const person = new Float32Array(n)
        // 逐像素 softmax：只有 80×80×150，桌面 / ARM 都是毫秒级
        for (let k = 0; k < n; k++) {
            let mx = -Infinity
            for (let ch = 0; ch < CLASS_COUNT; ch++) {
                const v = d[ch * n + k]
                if (v > mx) mx = v
            }
            let sum = 0
            for (let ch = 0; ch < CLASS_COUNT; ch++) sum += Math.exp(d[ch * n + k] - mx)
            const inv = sum > 0 ? 1 / sum : 0
            sky[k] = Math.exp(d[SKY_CLASS * n + k] - mx) * inv
            person[k] = Math.exp(d[PERSON_CLASS * n + k] - mx) * inv
            let wat = 0
            for (let ch = 0; ch < CLASS_COUNT; ch++) {
                if (waterSet[ch]) wat += Math.exp(d[ch * n + k] - mx)
            }
            water[k] = wat * inv
        }
        return { w: w, h: h, sky: sky, water: water, person: person }
    }

    // 对一张原图 canvas 做一次分割；同一个 canvas 只跑一次，切模式 / 反复进出来回复用。
    // onStatus 只用来在调色状态栏显示「正在加载 / 正在识别」，可以不传。
    function analyze(source, onStatus, label) {
        if (!source || !source.width || !source.height) return Promise.resolve(null)
        const R = root.GradeRegion
        const key = R && R.contentKey ? R.contentKey(source) : 0
        if (cache) {
            const hit = cache.get(source)
            if (hit && hit.key === key) return hit.task
        }
        const task = ensureSession(onStatus).then(async (s) => {
            if (!s) return null
            if (typeof onStatus === 'function' && label) onStatus('正在识别' + label + '…')
            return enqueue(async () => {
                const f = tensorFromSource(source)
                if (!f) return null
                // 先让状态栏把「正在识别…」画出来，再做会阻塞渲染线程的 wasm 推理
                await new Promise((r) => setTimeout(r, 16))
                const ort = root.ort
                const out = await s.run({ pixel_values: new ort.Tensor('float32', f, [1, 3, INPUT, INPUT]) })
                runCount++
                const logits = out && (out.logits || out[Object.keys(out)[0]])
                return readProbs(logits)
            })
        }).then((res) => {
            if (!res && cache) cache.delete(source)
            return res
        }).catch((e) => {
            try { console.warn('[GradeSeg] 识别失败：' + ((e && e.message) || e)) } catch (err) { /* 忽略 */ }
            if (cache) cache.delete(source)
            return null
        })
        if (cache) cache.set(source, { key: key, task: task })
        return task
    }

    // 人体识别：独立使用 PP-HumanSegV2-Lite，不依赖 ADE20K 模型。
    // 同样按原图 canvas 缓存（内容指纹兜底），同一张图反复识别只推理一次。
    function analyzePerson(source, onStatus, label) {
        if (!source || !source.width || !source.height) return Promise.resolve(null)
        const R = root.GradeRegion
        const key = R && R.contentKey ? R.contentKey(source) : 0
        if (personCache) {
            const hit = personCache.get(source)
            if (hit && hit.key === key) return hit.task
        }
        const task = ensurePersonSession(onStatus).then(async (s) => {
            if (!s) return null
            if (typeof onStatus === 'function') onStatus('正在识别' + (label || '人体') + '…')
            return enqueue(async () => {
                const f = personTensorFromSource(source)
                if (!f) return null
                // 先让状态栏把「正在识别…」画出来，再做会阻塞渲染线程的 wasm 推理
                await new Promise((r) => setTimeout(r, 16))
                const ort = root.ort
                const out = await s.run({ x: new ort.Tensor('float32', f, [1, 3, PERSON_INPUT, PERSON_INPUT]) })
                personRunCount++
                return readPersonProb(out)
            })
        }).then((res) => {
            if (!res && personCache) personCache.delete(source)
            return res
        }).catch((e) => {
            try { console.warn('[GradeSeg] 人体识别失败：' + ((e && e.message) || e)) } catch (err) { /* 忽略 */ }
            if (personCache) personCache.delete(source)
            return null
        })
        if (personCache) personCache.set(source, { key: key, task: task })
        return task
    }

    function isLoaded() {
        return !!session
    }

    function isPersonLoaded() {
        return !!personSession
    }

    // 应用到底稿 / 换图后由调色模块调用；内容指纹也能兜底，这里只是更快释放旧结果。
    function invalidate(source) {
        if (cache && source) cache.delete(source)
        if (personCache && source) personCache.delete(source)
    }

    function debugState() {
        return {
            runs: runCount,
            loaded: !!session,
            failed: loadFailed,
            personRuns: personRunCount,
            personLoaded: !!personSession,
            personFailed: personLoadFailed,
        }
    }

    function dispose() {
        try { if (session && session.release) session.release() } catch (e) { /* 忽略 */ }
        try { if (personSession && personSession.release) personSession.release() } catch (e) { /* 忽略 */ }
        session = null
        sessionPromise = null
        loadFailed = false
        personSession = null
        personSessionPromise = null
        personLoadFailed = false
        canvas = null
        ctx = null
        personCanvas = null
        personCtx = null
    }

    root.GradeSeg = {
        INPUT: INPUT,
        PERSON_INPUT: PERSON_INPUT,
        isSupported: isSupported,
        isLoaded: isLoaded,
        isPersonLoaded: isPersonLoaded,
        analyze: analyze,
        analyzePerson: analyzePerson,
        invalidate: invalidate,
        debugState: debugState,
        dispose: dispose,
    }
})(typeof self !== 'undefined' ? self : this)
