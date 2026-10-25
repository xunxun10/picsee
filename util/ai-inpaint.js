// AI 填充（主进程）：阿里云百炼「通义万相 2.1」局部重绘。
//
// 为什么不是 DeepSeek：DeepSeek API 目前只提供文本 / 图片理解，没有图像生成或
// 图像编辑接口，无法返回填充后的像素。这里使用支持「原图 + 黑白遮罩」的
// wanx2.1-imageedit，按张后付费（官方价约 0.14 元/张），只把遮罩区域交给服务端。
//
// 调用流程（HTTP 异步任务）：
//   1. POST {endpoint}/services/aigc/image2image/image-synthesis
//      input.function = description_edit_with_mask
//      base_image_url / mask_image_url 支持 data:image/...;base64,...
//   2. 轮询 GET {endpoint}/tasks/{task_id}，完成后返回图片 URL
//   3. 主进程下载结果图片，把二进制交给渲染进程贴回 ROI
//
// API Key 只保存在主进程：优先用 Electron safeStorage 加密，系统不支持时退回
// 明文（文件权限 0600）。渲染进程只能拿到 hasKey / 末四位提示，拿不到完整 Key。
'use strict'
const fs = require('fs')
const path = require('path')
const { app, net, safeStorage } = require('electron')

const CONFIG_FILE = 'ai-inpaint.json'
const DEFAULT_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1'
const DEFAULT_MODEL = 'wanx2.1-imageedit'
const DEFAULT_PROMPT = '将涂抹区域替换为与周围环境自然衔接的干净背景，保持原有光照、亮度、色彩、纹理和透视一致，不要出现新的物体、黑色阴影或暗角。'
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_PROMPT_LEN = 800
const TASK_TIMEOUT_MS = 120000
const POLL_INTERVAL_MS = 2000

function configPath() {
    return path.join(app.getPath('userData'), CONFIG_FILE)
}

function readRaw() {
    try {
        const o = JSON.parse(fs.readFileSync(configPath(), 'utf8') || '{}')
        return o && typeof o === 'object' ? o : {}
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

    const next = { endpoint, model, prompt }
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
    const width = Number(msg && msg.width) | 0
    const height = Number(msg && msg.height) | 0
    if (!image || !mask) return { ok: false, err: 'AI 填充参数不完整' }
    if (width < 512 || height < 512 || width > 4096 || height > 4096) {
        return { ok: false, err: 'AI 填充区域尺寸需在 512~4096 像素之间' }
    }
    if (image.length > MAX_IMAGE_BYTES || mask.length > MAX_IMAGE_BYTES) {
        return { ok: false, err: '上传图块超过 10MB，请缩小涂抹范围后重试' }
    }
    const prompt = String((msg && msg.prompt) || raw.prompt || DEFAULT_PROMPT).trim().slice(0, MAX_PROMPT_LEN)
    const started = Date.now()

    const body = {
        model: config.model,
        input: {
            function: 'description_edit_with_mask',
            prompt,
            base_image_url: 'data:' + mimeOf(image) + ';base64,' + image.toString('base64'),
            mask_image_url: 'data:' + mimeOf(mask) + ';base64,' + mask.toString('base64'),
        },
        parameters: { n: 1, watermark: false },
    }

    const emit = (data) => emitProgress(onProgress, msg, Object.assign({
        elapsedMs: Date.now() - started,
    }, data))

    try {
        emit({ stage: 'uploading' })
        const created = await createTask(config, body)
        let output = created.output
        if (output.task_status === 'SUCCEEDED') {
            emit({ stage: 'downloading', taskStatus: 'SUCCEEDED' })
        } else {
            emit({
                stage: output.task_status === 'RUNNING' ? 'running' : 'queued',
                taskStatus: output.task_status,
            })
            output = await waitTask(config, created.taskId, started, emit)
            emit({ stage: 'downloading', taskStatus: 'SUCCEEDED' })
        }
        const results = Array.isArray(output.results) ? output.results : []
        const hit = results.find((r) => r && r.url)
        if (!hit) throw new Error(errText({ output }, 'AI 填充完成但没有返回图片'))
        const img = await request(hit.url, { timeout: 60000 })
        if (img.statusCode < 200 || img.statusCode >= 300) {
            throw new Error('下载 AI 结果失败（HTTP ' + img.statusCode + '）')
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

module.exports = { GetConfig, SaveConfig, Run, DEFAULT_ENDPOINT, DEFAULT_MODEL, DEFAULT_PROMPT }
