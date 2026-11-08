// AI 填充（主进程）：阿里云百炼「千问图像编辑 2.1」局部重绘。
//
// 为什么不是 DeepSeek：DeepSeek API 目前只提供文本 / 图片理解，没有图像生成或
// 图像编辑接口，无法返回填充后的像素。这里使用 qwen-image-2.1 系列做指令编辑，
// 按成功生成张数后付费（turbo 约 0.10 元/张，pro 约 0.25 元/张）。
//
// 调用流程（Qwen 系列，同步返回）：
//   1. POST {endpoint}/services/aigc/multimodal-generation/generation
//      input.messages[0].content = [ {image: 原图 ROI}, {image: 参考图（可选）}, {text: 提示词} ]
//      parameters.size = "宽*高"（512*512 ~ 2048*2048）
//      多图按顺序编号：图1 = ROI，图2 = 参考图；千问 2.1 系列支持 1~10 张。
//   2. 响应 output.choices[0].message.content[].image 是临时 URL
//   3. 主进程下载结果图片，把二进制交给渲染进程贴回 ROI
//
// 注意：Qwen 图像编辑没有原生 mask 参数，和本地 Qwen-Image 2.1 一样只上传 ROI +
// 提示词，由模型重画整块区域；渲染进程贴回时再按遮罩裁剪，遮罩外不受影响。
//
// 兼容：模型名不是 qwen-image 开头（wan* 系列，如 wanx2.1-imageedit）时，走旧的
// 「万相 + 原生遮罩」异步任务接口，方便以后换成其他万相模型。
//
// API Key 只保存在主进程：优先用 Electron safeStorage 加密，系统不支持时退回
// 明文（文件权限 0600）。渲染进程只能拿到 hasKey / 末四位提示，拿不到完整 Key。
'use strict'
const fs = require('fs')
const path = require('path')
const { app, net, safeStorage } = require('electron')

const CONFIG_FILE = 'ai-inpaint.json'
const DEFAULT_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1'
const DEFAULT_MODEL = 'qwen-image-2.1-turbo'
const DEFAULT_PROMPT = '去掉涂抹区域内的物体、人物、文字和水印，用周围原有的背景纹理自然补全，保持原有光照、亮度、色彩和透视与周围一致，不要留下边缘痕迹，不要出现新的物体。'
// 旧版本的默认提示词（万相时期）；升级后如果用户没改过，就换成新的默认写法
const OLD_DEFAULT_PROMPT = '将涂抹区域替换为与周围环境自然衔接的干净背景，保持原有光照、亮度、色彩、纹理和透视一致，不要出现新的物体、黑色阴影或暗角。'
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_PROMPT_LEN = 800
const TASK_TIMEOUT_MS = 120000
const POLL_INTERVAL_MS = 2000
// Qwen 编辑是同步接口，单次通常 5~30 秒；给足 3 分钟避免网络慢时误判超时
const QWEN_TIMEOUT_MS = 180000
// Qwen 图像编辑输出的尺寸范围：单边 512~2048、总像素不超过 2048²，宽高比 1:8~8:1
const QWEN_MIN_SIDE = 512
const QWEN_MAX_SIDE = 2048

function configPath() {
    return path.join(app.getPath('userData'), CONFIG_FILE)
}

function readRaw() {
    try {
        const o = JSON.parse(fs.readFileSync(configPath(), 'utf8') || '{}')
        if (!o || typeof o !== 'object') return {}
        // 旧版本的默认模型是 wanx2.1-imageedit，会被写进配置；升级后静默迁到千问。
        // 保存过一次设置（modelMigrated）后就不再覆盖，用户想用万相可以自己填回去。
        if (!o.modelMigrated && (!o.model || o.model === 'wanx2.1-imageedit')) {
            o.model = DEFAULT_MODEL
        }
        if (!o.promptMigrated && o.prompt === OLD_DEFAULT_PROMPT) {
            o.prompt = DEFAULT_PROMPT
        }
        return o
    } catch (e) {
        return {}
    }
}

function writeRaw(o) {
    const file = configPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(o, null, 2), { mode: 0o600 })
}

function decryptKey(raw) {
    if (raw.apiKeyEnc) {
        try {
            return safeStorage.decryptString(Buffer.from(raw.apiKeyEnc, 'base64'))
        } catch (e) { return '' }
    }
    return typeof raw.apiKey === 'string' ? raw.apiKey : ''
}

function keyHint(key) {
    if (!key) return ''
    return key.length <= 8 ? '****' : key.slice(0, 4) + '…' + key.slice(-4)
}

// 把用户从百炼控制台复制的各种地址统一成「原生 API Host」。
// 局部重绘走的是异步 image2image 接口，不是 OpenAI 兼容模式；如果用户复制的是
// https://ws-xxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1，
// 自动换成同业务空间的 https://ws-xxx.cn-beijing.maas.aliyuncs.com/api/v1。
function normalizeEndpoint(v) {
    let s = String(v || '').trim()
    if (!s) return DEFAULT_ENDPOINT
    s = s.replace(/[?#].*$/, '').replace(/\/+$/, '')
    // 允许直接粘贴完整接口地址；先去掉接口后缀，再处理兼容模式前缀
    s = s.replace(/\/images\/generations$/i, '')
    s = s.replace(/\/services\/aigc\/image2image\/image-synthesis$/i, '')
    s = s.replace(/\/services\/aigc\/multimodal-generation\/generation$/i, '')
    s = s.replace(/\/tasks\/[^/]+$/i, '')
    s = s.replace(/\/compatible-mode(?:\/v1)?$/i, '/api/v1')
    s = s.replace(/\/+$/, '')
    // 只填了域名（公共域名或业务空间专属域名）时补上 /api/v1
    if (/^https:\/\/[^/]+$/i.test(s)) s += '/api/v1'
    return s
}

// 渲染进程读取配置：只返回可公开展示的字段，绝不返回完整 API Key
function GetConfig() {
    const raw = readRaw()
    const key = decryptKey(raw)
    return {
        ok: true,
        endpoint: normalizeEndpoint(raw.endpoint),
        model: (raw.model || DEFAULT_MODEL).slice(0, 100),
        prompt: typeof raw.prompt === 'string' ? raw.prompt.slice(0, MAX_PROMPT_LEN) : '',
        hasKey: !!key,
        keyHint: keyHint(key),
        defaultPrompt: DEFAULT_PROMPT,
    }
}

function SaveConfig(msg) {
    const raw = readRaw()
    const endpoint = normalizeEndpoint(msg && msg.endpoint)
    if (!/^https:\/\/\S+$/i.test(endpoint)) {
        return { ok: false, err: '服务地址必须以 https:// 开头' }
    }
    if (/^https:\/\/bailian\.console\.aliyun\.com/i.test(endpoint)) {
        return { ok: false, err: '请填写 API Host（通常以 /api/v1 结尾），不是控制台页面地址' }
    }
    const model = String((msg && msg.model) || DEFAULT_MODEL).trim().slice(0, 100)
    if (!model) return { ok: false, err: '请填写模型名称' }
    const prompt = String((msg && msg.prompt) || '').trim().slice(0, MAX_PROMPT_LEN)

    let key = decryptKey(raw)
    if (msg && msg.clearKey) key = ''
    const newKey = String((msg && msg.apiKey) || '').trim()
    if (newKey) key = newKey

    const next = { endpoint, model, prompt, modelMigrated: true, promptMigrated: true }
    if (key) {
        let encrypted = false
        try {
            if (safeStorage.isEncryptionAvailable()) {
                next.apiKeyEnc = safeStorage.encryptString(key).toString('base64')
                encrypted = true
            }
        } catch (e) { /* 系统加密不可用时退回明文 */ }
        if (!encrypted) next.apiKey = key
    }
    try {
        writeRaw(next)
    } catch (e) {
        return { ok: false, err: '保存设置失败：' + ((e && e.message) || e) }
    }
    return {
        ok: true,
        endpoint,
        model,
        prompt,
        hasKey: !!key,
        keyHint: keyHint(key),
        defaultPrompt: DEFAULT_PROMPT,
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function toBuffer(v) {
    if (!v) return null
    if (Buffer.isBuffer(v)) return v
    if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
    if (v instanceof ArrayBuffer) return Buffer.from(v)
    if (v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data)
    if (Array.isArray(v)) return Buffer.from(v)
    return null
}

// 从文件头判断 data URL 的 MIME，避免把 JPEG 标成 PNG
function mimeOf(buf) {
    if (!buf || buf.length < 4) return 'image/png'
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp'
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image/webp'
    return 'image/png'
}

// Electron net 请求：跟随重定向，超时主动 abort。返回 { statusCode, headers, body }
function request(url, opts) {
    const o = opts || {}
    return new Promise((resolve, reject) => {
        let settled = false
        const done = (fn, val) => {
            if (settled) return
            settled = true
            fn(val)
        }
        let req
        try {
            req = net.request({
                method: o.method || 'GET',
                url,
                redirect: 'follow',
            })
        } catch (e) {
            done(reject, new Error('网络请求失败：' + ((e && e.message) || e)))
            return
        }
        const timer = setTimeout(() => {
            try { req.abort() } catch (e) { /* 忽略 */ }
            done(reject, new Error('网络请求超时，请检查网络或稍后重试'))
        }, o.timeout || 30000)
        const headers = o.headers || {}
        for (const k of Object.keys(headers)) {
            try { req.setHeader(k, headers[k]) } catch (e) { /* 忽略非法头 */ }
        }
        req.on('response', (res) => {
            const chunks = []
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
            res.on('end', () => {
                clearTimeout(timer)
                done(resolve, {
                    statusCode: res.statusCode,
                    headers: res.headers || {},
                    body: Buffer.concat(chunks),
                })
            })
            res.on('error', (e) => {
                clearTimeout(timer)
                done(reject, new Error('读取响应失败：' + ((e && e.message) || e)))
            })
        })
        req.on('error', (e) => {
            clearTimeout(timer)
            done(reject, new Error('网络请求失败：' + ((e && e.message) || e)))
        })
        if (o.body) {
            try { req.write(o.body) } catch (e) {
                clearTimeout(timer)
                done(reject, new Error('发送请求失败：' + ((e && e.message) || e)))
                return
            }
        }
        req.end()
    })
}

function parseJson(buf) {
    try {
        return JSON.parse(buf.toString('utf8') || '{}')
    } catch (e) {
        return null
    }
}

function errText(json, fallback) {
    if (!json) return fallback
    const out = json.output || {}
    return json.message || out.message || json.code || out.code || fallback
}

// 进度事件只带阶段 / 任务状态 / 已耗时；callId 由渲染端生成，用于丢弃旧请求的迟到事件
function emitProgress(onProgress, msg, data) {
    if (typeof onProgress !== 'function') return
    try {
        onProgress(Object.assign({
            callId: (msg && msg.callId) || '',
        }, data))
    } catch (e) { /* 进度回调失败不影响主流程 */ }
}

async function createTask(config, body) {
    const res = await request(normalizeEndpoint(config.endpoint) + '/services/aigc/image2image/image-synthesis', {
        method: 'POST',
        timeout: 30000,
        headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + config.apiKey,
            'X-DashScope-Async': 'enable',
        },
        body: Buffer.from(JSON.stringify(body), 'utf8'),
    })
    const json = parseJson(res.body)
    if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(errText(json, '创建任务失败（HTTP ' + res.statusCode + '）'))
    }
    if (!json || !json.output || !json.output.task_id) {
        throw new Error(errText(json, '创建任务失败：返回数据不完整'))
    }
    return { taskId: json.output.task_id, output: json.output }
}

async function waitTask(config, taskId, started, emit) {
    const deadline = Date.now() + TASK_TIMEOUT_MS
    let lastError = ''
    while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS)
        const res = await request(normalizeEndpoint(config.endpoint) + '/tasks/' + encodeURIComponent(taskId), {
            timeout: 30000,
            headers: { 'Authorization': 'Bearer ' + config.apiKey },
        })
        const json = parseJson(res.body)
        if (res.statusCode < 200 || res.statusCode >= 300) {
            lastError = errText(json, '查询任务失败（HTTP ' + res.statusCode + '）')
            continue
        }
        const out = (json && json.output) || {}
        const status = out.task_status
        if (status === 'SUCCEEDED') return out
        if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
            throw new Error(errText(json, 'AI 填充任务失败'))
        }
        // PENDING / RUNNING 时把服务端阶段回传，渲染端显示「排队中 / 生成中」和已耗时
        emit({
            stage: status === 'PENDING' ? 'queued' : 'running',
            taskStatus: status,
            elapsedMs: Date.now() - started,
        })
        lastError = ''
    }
    throw new Error('AI 填充超时（' + Math.round(TASK_TIMEOUT_MS / 1000) + ' 秒）' +
        (lastError ? '：' + lastError : '，请稍后在服务商控制台查看任务状态'))
}

async function Run(msg, onProgress) {
    const raw = readRaw()
    const config = {
        endpoint: normalizeEndpoint(raw.endpoint),
        model: (raw.model || DEFAULT_MODEL).slice(0, 100),
        apiKey: decryptKey(raw),
    }
    if (!config.apiKey) return { ok: false, err: '请先在「AI 设置」中填写 API Key' }
    if (!/^https:\/\//i.test(config.endpoint) ||
        /^https:\/\/bailian\.console\.aliyun\.com/i.test(config.endpoint)) {
        return { ok: false, err: 'AI 服务地址无效，请在「AI 设置」中填写 API Host' }
    }

    const image = toBuffer(msg && msg.image)
    const mask = toBuffer(msg && msg.mask)
    // 参考图（可选）：和 ROI 一起按顺序交给千问，提示词里用「图2」指代。
    // 万相系走异步遮罩接口，没有多图输入，带参考图时直接提示换模型。
    const ref = toBuffer(msg && msg.ref)
    const width = Number(msg && msg.width) | 0
    const height = Number(msg && msg.height) | 0
    if (!image || !mask) return { ok: false, err: 'AI 填充参数不完整' }
    const qwen = isQwenModel(config.model)
    if (ref && !qwen) {
        return { ok: false, err: '当前云端模型（万相）不支持参考图，请在「AI 设置」里切换到 qwen-image 模型' }
    }
    if (width < 512 || height < 512 || width > 4096 || height > 4096) {
        return { ok: false, err: 'AI 填充区域尺寸需在 512~4096 像素之间' }
    }
    if (qwen && (width > QWEN_MAX_SIDE || height > QWEN_MAX_SIDE)) {
        return { ok: false, err: '千问模型单边最多 2048 像素，请缩小涂抹范围后重试' }
    }
    if (image.length > MAX_IMAGE_BYTES || mask.length > MAX_IMAGE_BYTES ||
        (ref && ref.length > MAX_IMAGE_BYTES)) {
        return { ok: false, err: '上传图块超过 10MB，请缩小涂抹范围后重试' }
    }
    const prompt = String((msg && msg.prompt) || raw.prompt || DEFAULT_PROMPT).trim().slice(0, MAX_PROMPT_LEN)
    const started = Date.now()

    const emit = (data) => emitProgress(onProgress, msg, Object.assign({
        elapsedMs: Date.now() - started,
    }, data))

    try {
        emit({ stage: 'uploading' })
        let img
        if (qwen) {
            img = await runQwenEdit(config, { image, ref, width, height, prompt }, emit)
        } else {
            img = await runWanMask(config, { image, mask, width, height, prompt }, started, emit)
        }
        emit({ stage: 'done' })
        return {
            ok: true,
            image: img.body,
            mime: String(img.headers['content-type'] || 'image/png').split(';')[0],
            width,
            height,
            stats: { elapsedMs: Date.now() - started },
        }
    } catch (e) {
        const err = (e && e.message) || String(e)
        emit({ stage: 'error', err })
        return { ok: false, err }
    }
}

// 模型名以 qwen-image 开头时走千问图像编辑（同步多模态接口）
function isQwenModel(model) {
    return /^qwen-image/i.test(String(model || '').trim())
}

// Qwen 编辑的 size 参数：在 512² ~ 2048² 内保持比例，长边补到 1024 以上以保证细节，
// 最后对齐到 16 的倍数（接口本身也会把输出调到最近的 16 倍数）。
function qwenSize(width, height) {
    let w = Math.max(1, Math.round(width))
    let h = Math.max(1, Math.round(height))
    const long = Math.max(w, h)
    if (long < 1024) {
        const k = 1024 / long
        w *= k
        h *= k
    }
    const long2 = Math.max(w, h)
    if (long2 > QWEN_MAX_SIDE) {
        const k = QWEN_MAX_SIDE / long2
        w *= k
        h *= k
    }
    const px = w * h
    if (px > QWEN_MAX_SIDE * QWEN_MAX_SIDE) {
        const k = Math.sqrt((QWEN_MAX_SIDE * QWEN_MAX_SIDE) / px)
        w *= k
        h *= k
    }
    if (Math.min(w, h) < QWEN_MIN_SIDE) {
        const k = QWEN_MIN_SIDE / Math.min(w, h)
        w *= k
        h *= k
    }
    // 极细长的 ROI 再压回 8:1，避免接口报宽高比错误
    const ratio = Math.max(w / h, h / w)
    if (ratio > 8) {
        if (w > h) h = w / 8
        else w = h / 8
    }
    // 短边下限可能把长边顶回 2048 以上（只有长宽比 >4:1 才会遇到），最后再兜一次
    const long3 = Math.max(w, h)
    if (long3 > QWEN_MAX_SIDE) {
        const k = QWEN_MAX_SIDE / long3
        w *= k
        h *= k
    }
    return {
        w: Math.max(QWEN_MIN_SIDE, Math.round(w / 16) * 16),
        h: Math.max(QWEN_MIN_SIDE, Math.round(h / 16) * 16),
    }
}

// 千问图像编辑：仿照本地 Qwen-Image 2.1 的做法，只上传 ROI + 提示词，模型重画整块
// 区域，贴回时按遮罩裁剪。返回前把结果图的 URL 下载成 Buffer。
async function runQwenEdit(config, args, emit) {
    const size = qwenSize(args.width, args.height)
    // 和本地 Qwen-Image 2.1 保持一致：接口没有遮罩输入，只上传 ROI 和提示词，
    // 模型会重画整块区域，贴回时再按遮罩裁剪，所以提示词要按整块区域应该变成什么样来写。
    const prompt = String(args.prompt || DEFAULT_PROMPT).trim().slice(0, MAX_PROMPT_LEN)

    // 多图输入按数组顺序编号：图1 = 要编辑的 ROI，图2 = 用户选的参考图。
    // 千问 2.1 系列支持 1~10 张，输出尺寸仍由下面的 size 参数锁定，不会跟着参考图比例走。
    const requestContent = [
        { image: 'data:' + mimeOf(args.image) + ';base64,' + args.image.toString('base64') },
    ]
    if (args.ref) {
        requestContent.push({ image: 'data:' + mimeOf(args.ref) + ';base64,' + args.ref.toString('base64') })
    }
    requestContent.push({ text: prompt })

    const body = {
        model: config.model,
        input: {
            messages: [{
                role: 'user',
                content: requestContent,
            }],
        },
        parameters: {
            n: 1,
            watermark: false,
            // 提示词已经写得很具体，关闭自动改写避免模型自由发挥
            prompt_extend: false,
            size: size.w + '*' + size.h,
        },
    }

    // 同步接口：请求发出后基本都在生成，先切成「生成中」，避免整个等待期都显示上传
    emit({ stage: 'running' })
    const res = await request(config.endpoint + '/services/aigc/multimodal-generation/generation', {
        method: 'POST',
        timeout: QWEN_TIMEOUT_MS,
        headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + config.apiKey,
        },
        body: Buffer.from(JSON.stringify(body), 'utf8'),
    })
    const json = parseJson(res.body)
    if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(errText(json, 'AI 填充失败（HTTP ' + res.statusCode + '）'))
    }
    const choices = (json && json.output && json.output.choices) || []
    const content = (choices[0] && choices[0].message && choices[0].message.content) || []
    const hit = Array.isArray(content) ? content.find((c) => c && c.image) : null
    if (!hit) throw new Error(errText(json, 'AI 填充完成但没有返回图片'))

    emit({ stage: 'downloading' })
    const img = await request(hit.image, { timeout: 60000 })
    if (img.statusCode < 200 || img.statusCode >= 300) {
        throw new Error('下载 AI 结果失败（HTTP ' + img.statusCode + '）')
    }
    return img
}

// 万相系（wan*）：原生遮罩 + 异步任务接口。qwen-image* 以外的模型都走这里，
// 以后换成其他支持 description_edit_with_mask 的万相模型时不用改代码。
async function runWanMask(config, args, started, emit) {
    const body = {
        model: config.model,
        input: {
            function: 'description_edit_with_mask',
            prompt: args.prompt,
            base_image_url: 'data:' + mimeOf(args.image) + ';base64,' + args.image.toString('base64'),
            mask_image_url: 'data:' + mimeOf(args.mask) + ';base64,' + args.mask.toString('base64'),
        },
        parameters: { n: 1, watermark: false },
    }
    const created = await createTask(config, body)
    let output = created.output
    if (output.task_status !== 'SUCCEEDED') {
        emit({
            stage: output.task_status === 'RUNNING' ? 'running' : 'queued',
            taskStatus: output.task_status,
        })
        output = await waitTask(config, created.taskId, started, emit)
    }
    emit({ stage: 'downloading', taskStatus: 'SUCCEEDED' })
    const results = Array.isArray(output.results) ? output.results : []
    const hit = results.find((r) => r && r.url)
    if (!hit) throw new Error(errText({ output }, 'AI 填充完成但没有返回图片'))
    const img = await request(hit.url, { timeout: 60000 })
    if (img.statusCode < 200 || img.statusCode >= 300) {
        throw new Error('下载 AI 结果失败（HTTP ' + img.statusCode + '）')
    }
    return img
}

// ===== 提示词翻译（中文 → 英文）=====
// 本地 Flux Fill 对英文更敏感，但用户常常直接用中文写背景。翻译有三种方式：
//   auto（默认）：内置词库优先，词库覆盖不了的长句再调 MyMemory 免费网页翻译；
//   offline：只用内置词库，完全离线、不联网；
//   ai：借用百炼 API Key 调文本模型（qwen-turbo），质量最好，需要联网 + Key。
// 除 ai 外都不需要 Key；所有方式都只发送提示词文字，不上传任何图片。
const TRANSLATE_MODEL = 'qwen-turbo'
const TRANSLATE_MAX_LEN = 800
const TRANSLATE_MODES = ['auto', 'offline', 'ai']
const MYMEMORY_MAX_CHARS = 300
const TRANSLATE_SYSTEM = [
    '你是图像局部重绘的提示词助手。',
    '把用户给出的中文描述翻译成简短的英文提示词，供 Flux / Stable Diffusion 的局部重绘使用。',
    '要求：只输出英文提示词本身；不要解释、不要加引号、不要编号；60 个单词以内；',
    '保留原文中的材质、颜色、光照和空间关系；不要添加原文没有的新物体。',
].join('')

// 内置词库：常见局部重绘背景、材质、颜色、光照和连接词。扫描时按「最长优先」
// 匹配，所以「红砖墙」不会被拆成「红」+「砖墙」，「木地板」也不会只命中「地板」。
const GLOSSARY_PAIRS = [
    // 整句 / 常用搭配
    ['与周围环境自然衔接', 'blend naturally with the surroundings'],
    ['保持原有光照', 'keep the original lighting'],
    ['保持光照一致', 'consistent lighting'],
    ['保持色彩一致', 'consistent color'],
    ['保持颜色一致', 'consistent color'],
    ['保持纹理一致', 'consistent texture'],
    ['保持透视一致', 'consistent perspective'],
    ['阳光照射', 'sunlit'],
    ['涂抹区域', 'the masked area'],
    ['不要出现新的物体', 'no new objects'],
    ['不要生成新的物体', 'no new objects'],
    ['没有人物', 'no people'],
    ['没有文字', 'no text'],
    ['没有水印', 'no watermark'],
    ['干净背景', 'clean background'],
    ['简洁背景', 'simple background'],
    ['自然衔接', 'blend naturally'],
    ['无缝衔接', 'seamless blend'],
    ['光照一致', 'consistent lighting'],
    ['色彩一致', 'consistent color'],
    ['纹理一致', 'consistent texture'],
    ['透视一致', 'consistent perspective'],
    ['黑色阴影', 'dark shadows'],
    ['灰泥缝隙', 'mortar joints'],
    ['木地板缝隙', 'wood floor seams'],
    ['蓝天白云', 'blue sky with white clouds'],
    ['鹅卵石路', 'cobblestone path'],
    // 墙与建筑
    ['红砖墙', 'red brick wall'],
    ['砖墙', 'brick wall'],
    ['瓷砖墙', 'tiled wall'],
    ['混凝土墙', 'concrete wall'],
    ['石墙', 'stone wall'],
    ['木墙', 'wooden wall'],
    ['墙角', 'corner of the wall'],
    ['墙面', 'wall surface'],
    ['墙上', 'on the wall'],
    ['墙壁', 'wall'],
    ['墙', 'wall'],
    ['红砖', 'red brick'],
    ['砖', 'brick'],
    ['混凝土', 'concrete'],
    ['水泥地', 'concrete floor'],
    ['水泥', 'concrete'],
    ['柏油路', 'asphalt road'],
    ['沥青', 'asphalt'],
    ['人行道', 'sidewalk'],
    ['路面', 'road surface'],
    ['道路', 'road'],
    ['马路', 'road'],
    ['路', 'road'],
    ['瓷砖', 'tile'],
    ['地砖', 'floor tile'],
    ['大理石地砖', 'marble floor tile'],
    ['大理石', 'marble'],
    ['花岗岩', 'granite'],
    ['鹅卵石', 'cobblestone'],
    ['砾石', 'gravel'],
    ['石头', 'stone'],
    ['岩石', 'rock'],
    ['石膏', 'plaster'],
    ['灰泥', 'mortar'],
    ['石灰', 'lime'],
    ['壁纸', 'wallpaper'],
    ['天花板', 'ceiling'],
    ['屋顶', 'roof'],
    // 地面与自然
    ['木地板', 'wooden floor'],
    ['木板', 'wood plank'],
    ['木纹', 'wood grain'],
    ['木材', 'wood'],
    ['木头', 'wood'],
    ['地板', 'floor'],
    ['地面', 'ground'],
    ['草地', 'grass'],
    ['草坪', 'lawn'],
    ['草原', 'grassland'],
    ['绿草', 'green grass'],
    ['草丛', 'grass'],
    ['雪地', 'snowy ground'],
    ['雪', 'snow'],
    ['沙滩', 'beach'],
    ['沙子', 'sand'],
    ['沙', 'sand'],
    ['泥土', 'dirt'],
    ['土壤', 'soil'],
    ['泥地', 'dirt ground'],
    ['树叶', 'leaves'],
    ['树', 'tree'],
    ['森林', 'forest'],
    ['树林', 'woods'],
    ['田野', 'field'],
    ['田地', 'field'],
    ['绿植', 'green plant'],
    ['盆栽', 'potted plant'],
    ['植物', 'plant'],
    ['花', 'flowers'],
    ['花瓣', 'petals'],
    ['山', 'mountain'],
    ['山脉', 'mountains'],
    ['悬崖', 'cliff'],
    ['海水', 'seawater'],
    ['海洋', 'ocean'],
    ['海', 'sea'],
    ['湖', 'lake'],
    ['河', 'river'],
    ['池塘', 'pond'],
    ['水面', 'water surface'],
    ['水', 'water'],
    ['天空', 'sky'],
    ['蓝天', 'blue sky'],
    ['白云', 'white clouds'],
    ['云', 'clouds'],
    ['星空', 'starry sky'],
    ['夜空', 'night sky'],
    ['日落', 'sunset'],
    ['日出', 'sunrise'],
    ['黄昏', 'dusk'],
    ['雾气', 'fog'],
    ['雾', 'fog'],
    ['雨滴', 'raindrops'],
    ['雨', 'rain'],
    // 室内与材质
    ['桌面', 'tabletop'],
    ['桌子', 'table'],
    ['书桌', 'desk'],
    ['办公桌', 'desk'],
    ['桌', 'table'],
    ['地毯', 'carpet'],
    ['毛毯', 'rug'],
    ['窗帘', 'curtain'],
    ['沙发', 'sofa'],
    ['床', 'bed'],
    ['衣服', 'clothes'],
    ['皮肤', 'skin'],
    ['头发', 'hair'],
    ['毛发', 'hair'],
    ['羽毛', 'feather'],
    ['鳞片', 'scales'],
    ['玻璃', 'glass'],
    ['镜子', 'mirror'],
    ['不锈钢', 'stainless steel'],
    ['金属', 'metal'],
    ['纸张', 'paper'],
    ['纸', 'paper'],
    ['布料', 'fabric'],
    ['织物', 'fabric'],
    ['布', 'cloth'],
    ['皮革', 'leather'],
    ['塑料', 'plastic'],
    ['陶瓷', 'ceramic'],
    ['油漆', 'paint'],
    ['涂料', 'paint'],
    // 颜色
    ['红色', 'red'],
    ['红', 'red'],
    ['橙色', 'orange'],
    ['橙', 'orange'],
    ['黄色', 'yellow'],
    ['黄', 'yellow'],
    ['绿色', 'green'],
    ['绿', 'green'],
    ['蓝色', 'blue'],
    ['蓝', 'blue'],
    ['紫色', 'purple'],
    ['紫', 'purple'],
    ['黑色', 'black'],
    ['黑', 'black'],
    ['白色', 'white'],
    ['白', 'white'],
    ['灰色', 'gray'],
    ['灰', 'gray'],
    ['棕色', 'brown'],
    ['棕', 'brown'],
    ['褐色', 'brown'],
    ['米色', 'beige'],
    ['奶油色', 'cream'],
    ['粉色', 'pink'],
    ['粉', 'pink'],
    ['青色', 'teal'],
    ['金色', 'gold'],
    ['银色', 'silver'],
    ['深灰', 'dark gray'],
    ['浅灰', 'light gray'],
    ['深色', 'dark'],
    ['浅色', 'light'],
    ['明亮', 'bright'],
    ['鲜艳', 'vivid'],
    ['暗色', 'dark'],
    // 光照、纹理与画面
    ['自然光', 'natural light'],
    ['柔和的光', 'soft light'],
    ['柔光', 'soft light'],
    ['强光', 'bright light'],
    ['灯光', 'lamplight'],
    ['暖光', 'warm light'],
    ['冷光', 'cool light'],
    ['侧光', 'side light'],
    ['逆光', 'backlight'],
    ['顶光', 'top light'],
    ['高光', 'highlight'],
    ['阳光', 'sunlight'],
    ['日光', 'daylight'],
    ['阴影', 'shadow'],
    ['投影', 'cast shadow'],
    ['光照', 'lighting'],
    ['光线', 'light'],
    ['亮度', 'brightness'],
    ['色彩', 'color'],
    ['颜色', 'color'],
    ['透视', 'perspective'],
    ['比例', 'scale'],
    ['视角', 'viewpoint'],
    ['景深', 'depth of field'],
    ['背景', 'background'],
    ['前景', 'foreground'],
    ['周围', 'surroundings'],
    ['环境', 'environment'],
    ['场景', 'scene'],
    ['区域', 'area'],
    ['边缘', 'edge'],
    ['细节', 'detail'],
    ['风格', 'style'],
    ['照片', 'photo'],
    ['写实', 'photorealistic'],
    ['清晰', 'sharp'],
    ['模糊', 'blurry'],
    ['粗糙', 'rough'],
    ['光滑', 'smooth'],
    ['细腻', 'fine'],
    ['斑驳', 'mottled'],
    ['做旧', 'weathered'],
    ['干净', 'clean'],
    ['均匀', 'even'],
    ['自然', 'natural'],
    ['真实', 'realistic'],
    ['颗粒感', 'grainy'],
    ['哑光', 'matte'],
    ['潮湿', 'wet'],
    ['干燥', 'dry'],
    ['柔软', 'soft'],
    ['坚硬', 'hard'],
    ['透明', 'transparent'],
    ['图案', 'pattern'],
    ['纹理', 'texture'],
    ['材质', 'material'],
    ['反光', 'reflection'],
    ['划痕', 'scratches'],
    ['龟裂', 'cracked'],
    ['裂缝', 'crack'],
    ['裂纹', 'crack'],
    ['污渍', 'stains'],
    ['油污', 'oil stains'],
    ['水渍', 'water stains'],
    ['锈迹', 'rust'],
    ['灰尘', 'dust'],
    ['暗角', 'vignette'],
    // 物体与动作（动作只做直译，本地提示词仍建议写正向内容）
    ['垃圾桶', 'trash can'],
    ['电线', 'power line'],
    ['杆子', 'pole'],
    ['瓶子', 'bottle'],
    ['杯子', 'cup'],
    ['汽车', 'car'],
    ['人物', 'person'],
    ['人', 'person'],
    ['球', 'ball'],
    ['文字', 'text'],
    ['水印', 'watermark'],
    ['标志', 'logo'],
    ['物体', 'object'],
    ['以及', 'and'],
    ['和', 'and'],
    ['与', 'and'],
    ['及', 'and'],
    ['并', 'and'],
    ['带有', 'with'],
    ['带', 'with'],
    ['有', 'with'],
    ['是', 'is'],
    ['这里', 'here'],
    ['这个', 'this'],
    ['该', 'the'],
    ['一些', 'some'],
    ['一块', 'a piece of'],
    ['补成', 'fill with'],
    ['填充', 'fill with'],
    ['替换为', 'replace with'],
    ['换成', 'replace with'],
    ['改成', 'change to'],
    ['去掉', 'remove'],
    ['移除', 'remove'],
    ['去除', 'remove'],
    ['删除', 'remove'],
    ['保留', 'keep'],
    ['保持', 'keep'],
    ['不要', 'no'],
    ['避免', 'avoid'],
    ['添加', 'add'],
    ['覆盖', 'cover'],
    // 只占位、不输出的虚词
    ['的', ''],
    ['地', ''],
    ['得', ''],
    ['请', ''],
    ['把', ''],
    ['将', ''],
    ['上', ''],
    ['中', ''],
    ['里', ''],
    ['内', ''],
    ['在', ''],
]

const GLOSSARY = new Map()
let GLOSSARY_MAX = 1
for (const pair of GLOSSARY_PAIRS) {
    const zh = String(pair[0] || '').trim()
    if (!zh) continue
    if (!GLOSSARY.has(zh)) GLOSSARY.set(zh, String(pair[1] || ''))
    GLOSSARY_MAX = Math.max(GLOSSARY_MAX, zh.length)
}

function countHan(v) {
    const m = String(v || '').match(/[\u4e00-\u9fff]/g)
    return m ? m.length : 0
}

function pushEn(list, v) {
    const s = String(v || '').trim()
    if (!s) return
    if (list.length && list[list.length - 1].toLowerCase() === s.toLowerCase()) return
    list.push(s)
}

// 词库翻译：返回 { ok, text, confident, coverage }。confident 表示所有汉字都识别到了。
function glossaryTranslate(text) {
    const s = String(text || '').replace(/[，。；：、！？（）【】「」《》〈〉…—]/g, ' ')
    const out = []
    let i = 0
    let known = 0
    let unknown = 0
    while (i < s.length) {
        let hit = null
        const max = Math.min(GLOSSARY_MAX, s.length - i)
        for (let len = max; len >= 1; len--) {
            const word = s.slice(i, i + len)
            if (GLOSSARY.has(word)) { hit = { word, en: GLOSSARY.get(word), len }; break }
        }
        if (hit) {
            pushEn(out, hit.en)
            known += countHan(hit.word)
            i += hit.len
            continue
        }
        const ch = s[i]
        if (/[\u4e00-\u9fff]/.test(ch)) {
            unknown++
            i++
            continue
        }
        if (/[A-Za-z0-9]/.test(ch)) {
            let j = i + 1
            while (j < s.length && /[A-Za-z0-9.'_-]/.test(s[j])) j++
            pushEn(out, s.slice(i, j))
            i = j
            continue
        }
        i++
    }
    const total = known + unknown
    return {
        ok: out.length > 0,
        text: out.join(' ').replace(/\s+/g, ' ').trim(),
        confident: out.length > 0 && unknown === 0,
        coverage: total ? known / total : 0,
        total,
    }
}

function htmlDecode(v) {
    return String(v || '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
}

// MyMemory 免费网页翻译：无需 Key，匿名每天约 5000 字符；质量一般，仅供参照。
async function translateWithMyMemory(text) {
    const q = String(text || '').trim()
    if (q.length > MYMEMORY_MAX_CHARS) {
        throw new Error('提示词太长，MyMemory 免费接口最多支持 ' + MYMEMORY_MAX_CHARS + ' 字；请缩短或直接写英文')
    }
    const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(q) + '&langpair=zh-CN%7Cen'
    const res = await request(url, { timeout: 15000 })
    const json = parseJson(res.body)
    if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error('MyMemory 网页翻译失败（HTTP ' + res.statusCode + '）')
    }
    if (!json) throw new Error('MyMemory 网页翻译返回的数据无法解析')
    if (json.quotaFinished) throw new Error('MyMemory 今天的免费额度已用完，可改用内置词库或百炼 AI')
    const status = Number(json.responseStatus)
    if (status && status !== 200) {
        throw new Error(String(json.responseDetails || ('MyMemory 翻译失败（' + status + '）')))
    }
    const raw = json.responseData && json.responseData.translatedText
    const out = cleanTranslateText(htmlDecode(raw))
    if (!out) throw new Error('MyMemory 没有返回译文')
    if (/MYMEMORY WARNING|USED ALL AVAILABLE FREE TRANSLATIONS|QUERY LENGTH LIMIT/i.test(out)) {
        throw new Error('MyMemory 今天的免费额度已用完或文本过长，可改用内置词库或百炼 AI')
    }
    return out
}

function compatibleChatUrl(endpoint) {
    const base = normalizeEndpoint(endpoint)
    const host = base.replace(/\/+$/, '').replace(/\/api\/v1$/i, '')
    return host + '/compatible-mode/v1/chat/completions'
}

function chatErrText(json, statusCode) {
    const e = json && json.error
    const msg = (e && (e.message || e.code)) || (json && (json.message || json.code)) || ''
    if (msg) return String(msg)
    if (statusCode === 401 || statusCode === 403) return 'API Key 无效或没有文本模型权限（HTTP ' + statusCode + '）'
    if (statusCode === 404) return '文本模型不可用（HTTP 404），请检查服务地址是否为百炼 API Host'
    return '翻译失败（HTTP ' + statusCode + '）'
}

// 清理模型 / 网页返回的文本：去掉引号 / 代码块 / 「英文提示词：」之类的前缀，压成一行
function cleanTranslateText(v) {
    let s = String(v || '').trim()
    s = s.replace(/^```[a-z]*\s*/i, '').replace(/```$/i, '').trim()
    s = s.replace(/^(english\s*prompt|prompt|translation|英文提示词|英文|翻译)\s*[:：]\s*/i, '')
    s = s.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    s = s.replace(/\s+/g, ' ').trim()
    return s.slice(0, TRANSLATE_MAX_LEN)
}

async function translateWithAi(text) {
    const raw = readRaw()
    const apiKey = decryptKey(raw)
    if (!apiKey) {
        return {
            ok: false,
            code: 'no-key',
            err: 'AI 翻译需要「AI 设置」里的百炼 API Key。也可以在翻译确认框里改用「内置词库 + MyMemory」（默认，无需 Key）',
        }
    }
    const endpoint = normalizeEndpoint(raw.endpoint)
    if (!/^https:\/\//i.test(endpoint) || /^https:\/\/bailian\.console\.aliyun\.com/i.test(endpoint)) {
        return { ok: false, code: 'bad-endpoint', err: 'AI 服务地址无效，请在「AI 设置」中填写 API Host' }
    }
    const body = {
        model: TRANSLATE_MODEL,
        temperature: 0.2,
        max_tokens: 220,
        messages: [
            { role: 'system', content: TRANSLATE_SYSTEM },
            { role: 'user', content: text },
        ],
    }
    try {
        const res = await request(compatibleChatUrl(endpoint), {
            method: 'POST',
            timeout: 30000,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + apiKey,
            },
            body: Buffer.from(JSON.stringify(body), 'utf8'),
        })
        const json = parseJson(res.body)
        if (res.statusCode < 200 || res.statusCode >= 300) {
            return { ok: false, code: 'http', err: chatErrText(json, res.statusCode) }
        }
        const choices = (json && Array.isArray(json.choices)) ? json.choices : []
        const content = choices[0] && choices[0].message && choices[0].message.content
        const out = cleanTranslateText(content)
        if (!out) return { ok: false, code: 'empty-result', err: '翻译结果为空，请重试或直接手写英文' }
        return { ok: true, text: out, source: 'ai', model: TRANSLATE_MODEL }
    } catch (e) {
        return { ok: false, code: 'net', err: (e && e.message) || String(e) }
    }
}

async function Translate(msg) {
    const text = String((msg && msg.text) || '').trim().slice(0, TRANSLATE_MAX_LEN)
    if (!text) return { ok: false, code: 'empty', err: '请先填写提示词' }
    const mode = TRANSLATE_MODES.includes(msg && msg.mode) ? msg.mode : 'auto'
    if (mode === 'ai') return translateWithAi(text)

    const g = glossaryTranslate(text)
    if (mode === 'offline') {
        if (!g.ok) {
            return {
                ok: false,
                code: 'offline-miss',
                err: '内置词库没有覆盖这段提示词；请改成常见背景描述，或把翻译方式改为「内置词库 + MyMemory」/「百炼 AI」',
            }
        }
        return {
            ok: true, text: g.text, source: g.confident ? 'glossary' : 'glossary-partial',
            partial: !g.confident, mode,
            note: g.confident ? '' : '内置词库只翻译了能识别的部分，请检查后再使用',
        }
    }

    // auto：短句且词库能完整覆盖就直接用（离线、准确）；长句或生词再交给 MyMemory
    if (g.ok && g.confident && g.total <= 40) {
        return { ok: true, text: g.text, source: 'glossary', mode }
    }
    try {
        const out = await translateWithMyMemory(text)
        return { ok: true, text: out, source: 'mymemory', mode }
    } catch (e) {
        if (g.ok) {
            return {
                ok: true, text: g.text, source: 'glossary-partial',
                partial: true, mode,
                note: '网页翻译不可用（' + ((e && e.message) || e) + '），只翻译了词库能识别的部分，请检查',
            }
        }
        return {
            ok: false, code: 'net',
            err: '内置词库没有覆盖，网页翻译也不可用：' + ((e && e.message) || e),
        }
    }
}

module.exports = {
    GetConfig, SaveConfig, Run, Translate,
    DEFAULT_ENDPOINT, DEFAULT_MODEL, DEFAULT_PROMPT,
    // 纯函数，供尺寸 / 模型判断测试使用
    isQwenModel, qwenSize, normalizeEndpoint,
}
