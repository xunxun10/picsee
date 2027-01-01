// 程序入口：窗口创建 + 系统/文件操作 IPC
const { app, BrowserWindow, Menu, ipcMain, dialog, clipboard, shell, nativeImage, screen, desktopCapturer, session, protocol } = require('electron')
const fs = require('fs')
const path = require('path')
const os = require('os')
const Exif = require('./util/exif')
const ImageDate = require('./util/image-date')
const JpegEncode = require('./util/jpeg-encode')
const { IMG_QUALITY } = require('./util/constants')
const { createRawPool } = require('./util/raw-pool')
const { rotateBGRA } = require('./util/raw-rotate')
const { loadInpaintAddon } = require('./main/inpaint')
const AiInpaint = require('./main/ai-inpaint')
const InpaintPrefs = require('./main/inpaint-prefs')
const InpaintMask = require('./main/inpaint-mask')
const InpaintAiView = require('./main/inpaint-ai-view')
const Comfyui = require('./main/comfyui')
const ComfyuiEnhance = require('./main/comfyui-enhance')
const ComfyuiSeedvr = require('./main/comfyui-seedvr')

const is_mac = process.platform === 'darwin'
const is_windows = process.platform === 'win32'

// ===== 内置资源协议 picsee-asset://<host>/<文件名> =====
// 页面用 loadFile('index.html') 加载，来源是 file://；fetch('file://') 和动态 <script>
// 读取本地文件都会被拦（webSecurity 开着），而液化的人脸识别 / 调色选区需要运行时加载
// wasm 与模型。所以注册一个只读的私有协议，把 res 下的资源暴露给渲染进程：
//   - mediapipe：人脸 / 姿态关键点的运行库与模型
//   - seg：天空 / 水面用的 ONNX 模型与 onnxruntime-web 的 wasm 加载器
//   - 只放行白名单里的文件，路径先取 basename，天然挡掉 ../ 穿越
//   - 返回正确的 MIME（.wasm 必须是 application/wasm，.mjs 必须是 text/javascript）
//   - 带 Access-Control-Allow-Origin: *（MediaPipe 插入的 <script crossorigin=anonymous> 会走 CORS，
//     onnxruntime 的动态 import 也按跨源脚本处理）
// 必须在 app.ready 之前声明 privileges，之后才能注册 handler。
const ASSET_SCHEME = 'picsee-asset'
const ASSET_SETS = {
    mediapipe: {
        dir: path.join(__dirname, 'res', 'mediapipe'),
        files: {
            'vision_bundle.js': 'text/javascript',
            'vision_wasm_internal.js': 'text/javascript',
            'vision_wasm_internal.wasm': 'application/wasm',
            'face_landmarker.task': 'application/octet-stream',
            'pose_landmarker_lite.task': 'application/octet-stream',
        },
    },
    seg: {
        dir: path.join(__dirname, 'res', 'seg'),
        files: {
            'segformer-b0-ade20k.onnx': 'application/octet-stream',
            'pphumansegv2-lite.onnx': 'application/octet-stream',
            'ort-wasm-simd-threaded.wasm': 'application/wasm',
            'ort-wasm-simd-threaded.mjs': 'text/javascript',
        },
    },
}
protocol.registerSchemesAsPrivileged([{
    scheme: ASSET_SCHEME,
    privileges: {
        standard: true,         // 按 host/path 解析 URL，便于相对路径拼装
        secure: true,           // 视为安全来源，wasm / WebGL 等特性可用
        supportFetchAPI: true,  // wasm 由 emscripten 用 fetch 拉取
        corsEnabled: true,      // 允许跨源读取（页面是 file://）
        stream: true,
    },
}])

const AssetCache = new Map()

function RegisterAssetProtocol() {
    protocol.registerBufferProtocol(ASSET_SCHEME, (request, callback) => {
        let host = ''
        let name = ''
        try {
            const u = new URL(request.url)
            host = u.hostname
            name = path.basename(decodeURIComponent(u.pathname))
        } catch (e) {
            return callback({ error: -6 })
        }
        const set = ASSET_SETS[host]
        if (!set) return callback({ error: -6 })
        const mime = set.files[name]
        if (!mime) return callback({ error: -6 })   // -6 = ERR_FILE_NOT_FOUND
        const key = host + '/' + name
        const cached = AssetCache.get(key)
        if (cached) {
            return callback({
                mimeType: mime,
                data: cached,
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Cross-Origin-Resource-Policy': 'cross-origin',
                    'Cache-Control': 'no-cache',
                },
            })
        }
        fs.readFile(path.join(set.dir, name), (err, buf) => {
            if (err) return callback({ error: -6 })
            // wasm / 模型只读一次就缓存，避免同一次会话重复读盘
            AssetCache.set(key, buf)
            callback({
                mimeType: mime,
                data: buf,
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Cross-Origin-Resource-Policy': 'cross-origin',
                    'Cache-Control': 'no-cache',
                },
            })
        })
    })
}

// Windows 10 2004（build 19041）起 WDA_EXCLUDEFROMCAPTURE 才会把窗口真正从捕获画面里移除；
// 更旧的系统会表现为黑块，因此截屏只在受支持的系统上走「不最小化」流程。
function CanExcludeFromCapture() {
    if (!is_windows) return false
    const m = /^10\.0\.(\d+)/.exec(os.release() || '')
    return !!m && parseInt(m[1], 10) >= 19041
}

// 截屏默认保存目录：系统图片目录下的 picsee截图（自动创建）。
function ScreenshotDir() {
    let dir
    try { dir = path.join(app.getPath('pictures'), 'picsee截图') }
    catch (e) { dir = path.join(app.getPath('home'), 'picsee截图') }
    fs.mkdirSync(dir, { recursive: true })
    return dir
}

// 文件名沿用截屏时间戳，重名时追加 _1、_2……，不会覆盖旧截图。
function ScreenshotSavePath(fileName) {
    const dir = ScreenshotDir()
    const ext = path.extname(fileName) || '.jpg'
    const base = path.basename(fileName, ext) || 'screenshot'
    let p = path.join(dir, base + ext)
    for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, base + '_' + i + ext)
    return p
}

// ===== 多开支持：隔离各实例会互相争抢锁的会话数据目录 =====
// 多个 Electron 实例共享同一 userData 时，Chromium 的磁盘缓存 / LevelDB（Local Storage 等）
// 会互相争抢文件锁，后启动的实例要等前一个释放锁，表现为「第二个窗口空白几秒才显示内容」。
// 实测（本机，8000×6000 JPEG）：两个实例共用 userData 时第二个实例约 6.3 秒才显示完图片，
// 隔离 sessionData 后约 0.6 秒；多出来的 6 秒几乎都卡在页面首次访问 Local Storage 等会话数据上。
// 所以不要为了「共享 localStorage」把 sessionData 合回去：需要跨实例一致的设置走共享配置文件
// （见 main/inpaint-prefs.js，如 AI 提示词 / 整图上传 / 翻译方式），其余按实例保存在 localStorage。
// 只把冲突的会话数据（Session 生成的缓存、Local Storage、Network 等）按实例分到子目录，
// userData 本身保持共享，Preferences/窗口等配置不复制。
// 第一个实例继续用默认目录（保留已有配置），之后依次尝试 <userData>/instances/2、<userData>/instances/3……
// 并用「锁文件 + PID 存活检测」占用空闲槽位，不在 %APPDATA% 等顶层目录额外生成 picsee-2 之类的目录。
// 正常退出删除锁文件；异常退出留下的旧锁会在下次启动时按 PID 判断后回收，槽位可重复使用。
const MAX_INSTANCE_SLOTS = 16
function PidAlive(pid) {
    if (!pid) return false
    try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } // EPERM 说明进程存在但无权限
}
function AcquireInstanceDataDir() {
    // 启动器/用户显式指定 --user-data-dir 时尊重该设置，不再自动分配槽位
    if (process.argv.some((a) => a.startsWith('--user-data-dir'))) return null
    const base = app.getPath('userData')
    for (let i = 1; i <= MAX_INSTANCE_SLOTS; i++) {
        const dir = i === 1 ? base : path.join(base, 'instances', String(i))
        const lock = path.join(dir, 'instance.lock')
        try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { continue }
        // 槽位已被存活实例占用则跳过
        let holder = 0
        try { holder = parseInt(fs.readFileSync(lock, 'utf8'), 10) || 0 } catch (e) { /* 无锁文件 */ }
        if (holder && holder !== process.pid && PidAlive(holder)) continue
        // 'wx' 抢占：两个实例同时启动时只有一个能创建成功
        try {
            fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
        } catch (e) {
            // 创建失败：若锁已被另一个存活实例持有则换下一个槽位，否则接管失效旧锁
            let h = 0
            try { h = parseInt(fs.readFileSync(lock, 'utf8'), 10) || 0 } catch (e2) { /* 读不到按失效处理 */ }
            if (h && h !== process.pid && PidAlive(h)) continue
            try { fs.writeFileSync(lock, String(process.pid)) } catch (e2) { continue }
        }
        return { dir, lock }
    }
    // 槽位用尽：绝不能退回与第一个实例共用的默认目录——实测两个实例共用 sessionData 时，
    // 后启动的实例会在首次访问 Local Storage 时被 LevelDB 锁卡住约 6 秒。这里改用临时会话目录，
    // 只是缓存是冷的（启动多花几百毫秒），不会互相等待；退出时尽量删除，残留由下次启动清理。
    const dir = path.join(app.getPath('temp'), 'picsee-session-' + process.pid)
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { return null }
    return { dir, lock: null, temp: true }
}
// 清理上次异常退出（或退出时文件仍被占用）留下的临时会话目录
function CleanupTempSessions() {
    const tmp = app.getPath('temp')
    let names = []
    try { names = fs.readdirSync(tmp) } catch (e) { return }
    for (const name of names) {
        const m = /^picsee-session-(\d+)$/.exec(name)
        if (!m) continue
        const pid = parseInt(m[1], 10) || 0
        if (pid === process.pid || PidAlive(pid)) continue
        try { fs.rmSync(path.join(tmp, name), { recursive: true, force: true }) } catch (e) { /* 忽略 */ }
    }
}
const instanceData = AcquireInstanceDataDir()
if (instanceData) {
    try {
        // 只切换 Session 数据目录：缓存、Local Storage、Network 等按实例隔离，
        // userData 仍共享（Preferences 等不复制），避免整个档案目录都换成新目录
        app.setPath('sessionData', instanceData.dir)
        app.on('will-quit', () => {
            if (instanceData.lock) { try { fs.unlinkSync(instanceData.lock) } catch (e) { /* 忽略 */ } }
            if (instanceData.temp) { try { fs.rmSync(instanceData.dir, { recursive: true, force: true }) } catch (e) { /* 忽略 */ } }
        })
    } catch (e) { /* 设置失败时继续使用默认目录 */ }
}
CleanupTempSessions()

let G_MAIN_WINDOW = null
// 渲染进程通知的「内容填充结果尚未保存」状态：关闭窗口时据此决定是否弹确认
let G_INPAINT_UNSAVED = false
let G_CLOSE_CONFIRMING = false
// 截屏标注窗口：--shot 启动的新实例，关闭时把未保存的标注写回截图并更新剪贴板
let G_SHOT_ANNOTATE = false
let G_SHOT_SAVE_PENDING = false
let G_SHOT_SAVE_DONE = null
// 截屏进入全屏的序号：退出截屏/普通全屏切换时递增，用于作废之前排队的全屏重试
let G_CAPTURE_FS_SEQ = 0

// 支持的图片后缀（与原生 GetFiles 保持一致，含 raw）
const PIC_EXT = ['bmp', 'png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'avif', 'svg', 'ico', 'tiff', 'tif', 'crw', 'cr2', 'nef', 'raf', 'arw', 'rw2', 'dng', 'orf']
const RAW_EXT = ['crw', 'cr2', 'nef', 'orf', 'raf', 'rw2', 'arw', 'dng']
// 由 PIC_EXT 同源构建的启动参数匹配正则，避免两份清单不同步（历史上加 webp 时曾漏改导致双击无法打开）
const PIC_EXT_RE = new RegExp('\\.(' + PIC_EXT.map((e) => e.replace(/[.+^${}()|[\]\\?*]/g, '\\$&')).join('|') + ')$', 'i')

function GetExt(fp) {
    const base = path.basename(fp)
    const i = base.lastIndexOf('.')
    return i === -1 ? '' : base.slice(i + 1)
}

function IsImageFile(fp) {
    return PIC_EXT.includes(GetExt(fp).toLowerCase())
}

function IsRawFile(fp) {
    return RAW_EXT.includes(GetExt(fp).toLowerCase())
}

// RAW 缓存路径：与原 CMyImage::GetRawCachePath 一致，缓存名保留原始文件名（含原后缀），
// 即 a/b/c.CR2 -> a/b/raw.cache/c.CR2.jpg，以便与原程序生成的缓存互相复用
function RawCachePath(fp) {
    const dir = path.join(path.dirname(fp), 'raw.cache')
    return path.join(dir, path.basename(fp) + '.jpg')
}

// RAW 全尺寸缓存路径（格式转换用）：a/b/c.CR2 -> a/b/raw.cache/c.CR2.full.jpg。
// 显示缓存是半尺寸解码产物（约为全尺寸 1/4），转换需另行全尺寸解码，避免分辨率损失。
function RawFullCachePath(fp) {
    const dir = path.join(path.dirname(fp), 'raw.cache')
    return path.join(dir, path.basename(fp) + '.full.jpg')
}

// 从 RAW 文件字节流中提取内嵌的整幅 JPEG 预览图（多数 RAW 都内嵌一张全尺寸 JPEG）。
// 用栈按嵌套深度配对 SOI/EOI：只有最外层 SOI..EOI 才算一个完整候选，
// 这样内嵌缩略图不会把整幅大图截断。RAW 像素数据可能误命中 0xFFD8，产生
// 夹带大量数据的伪候选（实测可达 32MB），故每个候选都需 nativeImage 验证可解码，
// 从大到小取第一个有效者。
function ExtractValidEmbeddedJpeg(buf) {
    const candidates = []
    const stack = []
    for (let i = 0; i + 1 < buf.length; i++) {
        if (buf[i] !== 0xFF) continue
        const b = buf[i + 1]
        if (b === 0xD8) {
            stack.push(i)
            i++
        } else if (b === 0xD9 && stack.length > 0) {
            const start = stack.pop()
            if (stack.length === 0) candidates.push({ start: start, size: i + 2 - start })
        }
    }
    candidates.sort((a, b) => b.size - a.size)
    for (const c of candidates) {
        if (c.size < 1024 || c.size > 20 * 1024 * 1024) continue
        try {
            const img = nativeImage.createFromBuffer(buf.slice(c.start, c.start + c.size))
            if (!img.isEmpty()) return img
        } catch (e) { /* 候选无效，继续下一个 */ }
    }
    return null
}

// ===== RAW 缓存后台解码 =====
// RAW 无法被浏览器解码，需由主进程解码为 raw.cache/<原名>.jpg（如 xx.CR2.jpg）供渲染端显示。
// 解码是 CPU 密集的原生调用，若在主进程执行会长期占用事件循环导致界面卡顿；
// 改为投递给 worker 线程池（util/raw-pool.js），主进程只做调度与罕见的内嵌预览兜底。
// 约束：写入缓存时像素必须已按 EXIF 朝向摆正（完整旋转方案见 util/raw-rotate.js 顶部说明），
// 因为渲染端对 RAW 不再旋转（exif-info 返回 baked=true）。
const rawPool = createRawPool({
    workerPath: path.join(__dirname, 'rawcache-worker.js'),
    poolSize: 2,
    timeoutMs: 60000,
    onReady: (cache) => {
        // 缓存已就绪，通知渲染端刷新（若该 RAW 正在显示）
        SendToWeb('send-to-web', { type: 'raw-cache-ready', data: cache })
    },
    onLog: (msg) => {
        // 后台解码等日志：打控制台，并走专用 app-log 频道供菜单弹窗查看（不进状态栏）
        try { console.log(msg) } catch (e) {}
        try { SendToWeb('app-log', String(msg)) } catch (e) {}
    },
})

// 按 RAW 的 EXIF 朝向旋转 nativeImage（Electron 未提供直接旋转接口，故走位图搬运）。
// 仅内嵌预览兜底路径需要调用；LibRaw 解码路径的朝向已由 LibRaw 自行烘进像素，不要在此再转。
function RotateNativeImage(img, orientation) {
    try {
        const size = img.getSize()
        const bmp = img.toBitmap()   // BGRA
        // 朝向 1 时 rotateBGRA 原样返回同一引用，据此跳过重建
        const r = rotateBGRA(bmp, size.width, size.height, orientation)
        if (r.data === bmp) return img
        return nativeImage.createFromBitmap(r.data, { width: r.width, height: r.height })
    } catch (e) {
        return img
    }
}

// 内嵌预览兜底：从 RAW 中取整幅内嵌 JPEG，按 RAW 的 EXIF 朝向摆正后写缓存。
// 这一步是旋转方案里的路径 B（详见 util/raw-rotate.js 顶部说明）：内嵌 JPEG 是传感器
// 原始朝向且无可用 EXIF 标记，必须靠这一步转正，否则缓存会表现为“没有自动旋转”。
// maxSide：最大边上限（0 = 不限制）；显示缓存用 3200，全尺寸缓存（格式转换）不限制。
function WriteEmbeddedFallback(fp, cache, maxSide) {
    const buf = fs.readFileSync(fp)
    const img = ExtractValidEmbeddedJpeg(buf)
    if (!img) return false
    const size = img.getSize()
    const maxSideSide = Math.max(size.width, size.height)
    let out = img
    if (maxSide > 0 && maxSideSide > maxSide) {
        const scale = maxSide / maxSideSide
        out = img.resize({ width: Math.round(size.width * scale), height: Math.round(size.height * scale) })
    }
    const orientation = Exif.RawExifOrientation(fp)
    if (orientation > 1) out = RotateNativeImage(out, orientation)
    fs.mkdirSync(path.dirname(cache), { recursive: true })
    // 内嵌预览只作兜底显示，用 FINE（精细）档即可；nativeImage.toJPEG 取 0~100 整数
    fs.writeFileSync(cache, out.toJPEG(Math.round(IMG_QUALITY.FINE * 100)))
    return true
}

// 保证 RAW 有可显示的缓存 JPG，返回可显示路径（失败时返回原路径）。
// 两条缓存生成路径（旋转方案见 util/raw-rotate.js 顶部说明）：
//   路径 A：内置 LibRaw 自研插件后台线程解码（half_size 快，失败自动退全尺寸）——朝向由 LibRaw 自行摆正；
//   路径 B：内嵌预览兜底 —— 按 RAW 的 EXIF 朝向旋转后再写出。
// 无论走哪条，缓存像素都已是摆正的，故渲染端对 RAW 不再旋转。
// 本函数保证不向调用方抛异常：任一环节出错都退化为“返回原路径”，
// 以免单个文件的问题影响整批缓存生成（后续文件仍会继续尝试）。
async function EnsureRawCache(fp) {
    try {
        if (!IsRawFile(fp) || !IsExist(fp)) return fp
        const cache = RawCachePath(fp)
        if (IsExist(cache)) return cache
        // 路径 A：后台 worker 解码；失败/超时/异常都会以 false 返回，继续走兜底
        try {
            if (await rawPool.decode(fp, cache)) return cache
            console.log('[raw] 后台解码未成功，改走内嵌预览兜底: ' + fp)
        } catch (e) { /* 落到内嵌预览兜底 */ }
        // 路径 B：内嵌预览兜底（自带按 EXIF 朝向摆正）
        try {
            if (WriteEmbeddedFallback(fp, cache)) return cache
        } catch (e) { /* 兜底也失败则回退原路径 */ }
        try {
            // 关键失败信息保留状态栏展示（与原程序一致）；详细线程日志走 app-log 弹窗
            SendToWeb('trace', { level: 'error', msg: 'RAW 解码失败: ' + path.basename(fp) })
            SendToWeb('app-log', 'RAW 解码失败: ' + path.basename(fp))
        } catch (e) { /* 提示失败不影响返回 */ }
    } catch (e) {
        // 兜底捕获：任何意外都不外抛，避免中断整个文件夹的缓存生成
    }
    return fp
}

// 扫描某文件所在文件夹内的所有图片，返回排序后的数组和当前文件索引
async function ScanFolder(firstFile) {
    if (!firstFile) return { files: [], curIndex: -1 }
    const folder = path.dirname(firstFile)
    let names = []
    try {
        names = fs.readdirSync(folder)
    } catch (e) {
        return { files: [], curIndex: -1 }
    }
    const files = names.filter(IsImageFile).map(n => path.join(folder, n))
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    // RAW 无法被浏览器直接解码，需生成 raw.cache/<原名>.jpg（如 xx.CR2.jpg）供渲染进程显示。
    // 全部在后台线程解码：仅等待本次打开的图片就绪保证立即显示，其余入队，
    // 生成完成后主进程推送 raw-cache-ready，渲染端再刷新，故不阻塞出列表。
    // 健壮性：逐文件隔离异常，任一文件失败/超时都不影响后续文件继续生成缓存。
    try {
        const lowFirst = String(firstFile).toLowerCase()
        let rawCount = 0
        for (const f of files) { if (IsRawFile(f)) rawCount++ }
        if (rawCount > 0) console.log(`[raw] 文件夹内 RAW 共 ${rawCount} 个，开始后台缓存预热（线程池=2）`)
        for (const f of files) {
            try {
                if (!IsRawFile(f)) continue
                if (f.toLowerCase() === lowFirst) {
                    // 本次打开的图片优先等待缓存就绪，保证立即显示；异常不阻断出列表
                    await EnsureRawCache(f)
                } else {
                    // 后台排队生成，不阻塞出列表；失败也不影响其它文件
                    EnsureRawCache(f).catch(() => {})
                }
            } catch (e) {
                // 单个文件异常：跳过该文件，继续处理后续文件
            }
        }
    } catch (e) {
        // 缓存预热整体异常也不能阻断返回文件列表
    }
    let curIndex = -1
    const low = firstFile.toLowerCase()
    for (let i = 0; i < files.length; i++) {
        if (files[i].toLowerCase() === low) { curIndex = i; break }
    }
    return { files, curIndex }
}

// 删除文件（与原 DelFile(path, true) 行为一致）：
// 优先放入系统回收站；回收站不可用时（网络盘、Linux ARM 无回收站等）移动到同目录的 _del 目录，绝不直接抹掉
async function DeleteFile(fp) {
    if (!IsExist(fp)) return { ok: false, via: '', err: '文件不存在' }
    try {
        await shell.trashItem(fp)
        return { ok: true, via: 'trash' }
    } catch (e) {
        const dst = AddChildDirAndMake(fp, '_del')
        try {
            fs.renameSync(fp, dst)
            return { ok: true, via: 'del-dir', dst }
        } catch (e2) {
            return { ok: false, via: '', err: '回收站与 _del 目录均不可用' }
        }
    }
}

// 判断路径是否存在
function IsExist(p) { try { return fs.existsSync(p) } catch (e) { return false } }

// 生成添加子目录后的目标路径并创建子目录: src -> folder/child/fileName.ext
function AddChildDirAndMake(src, child) {
    const folder = path.dirname(src)
    const newDir = path.join(folder, child)
    const newPath = path.join(newDir, path.basename(src))
    try { fs.mkdirSync(newDir, { recursive: true }) } catch (e) {}
    return newPath
}

// 生成不重名的备份路径：同目录下已有同名文件时追加 (1)、(2)…
function UniqueFilePath(p) {
    if (!IsExist(p)) return p
    const dir = path.dirname(p)
    const ext = path.extname(p)
    const name = path.basename(p, ext)
    let i = 1
    let q = path.join(dir, name + ' (' + i + ')' + ext)
    while (IsExist(q)) {
        i++
        q = path.join(dir, name + ' (' + i + ')' + ext)
    }
    return q
}

// 编辑类保存的备份：把原图复制到同目录的子文件夹。
// 已有同名备份时不覆盖（保留最早的原始文件），返回备份路径；失败返回空串。
function BackupCopyToDir(src, dir) {
    if (!src || !dir || !IsExist(src)) return ''
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) {}
    const dst = path.join(dir, path.basename(src))
    // 源文件本来就在备份目录里（直接覆盖自身），不需要再复制一份
    if (path.resolve(dst) === path.resolve(src)) return dst
    if (IsExist(dst)) return dst
    try {
        fs.copyFileSync(src, dst)
        return dst
    } catch (e) {
        return ''
    }
}

// 输出扩展名与原图不同时：把原图移进备份子文件夹，原目录只留下新格式的结果。
// 移动后若目标文件名已被占用，自动加序号，绝不覆盖已有备份。
function MoveToBackupDir(src, dir) {
    if (!src || !dir || !IsExist(src)) return ''
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) {}
    const dst = UniqueFilePath(path.join(dir, path.basename(src)))
    if (path.resolve(dst) === path.resolve(src)) return dst
    try {
        fs.renameSync(src, dst)
        return dst
    } catch (e) {
        // 跨盘等 rename 失败时退回复制 + 删除
        try {
            fs.copyFileSync(src, dst)
            fs.unlinkSync(src)
            return dst
        } catch (e2) {
            return ''
        }
    }
}

// 原地覆盖保存用的临时文件序号（避免同一进程内连续保存撞名）
let saveBinSeq = 0

// 拷贝文件（返回新路径）
function CopyFileTo(src, dst) {
    try {
        fs.copyFileSync(src, dst)
        return true
    } catch (e) {
        return false
    }
}

// 将文件放入剪贴板（Windows 下用 Set-Clipboard -LiteralPath 写入 CF_HDROP，
// 可在资源管理器中直接粘贴；Electron 的 clipboard.writeBuffer 无法写入该格式）
function ClipboardPutFiles(files) {
    const list = (files || []).filter(IsExist)
    if (list.length === 0) return false
    if (!is_windows) {
        try { clipboard.writeText(list.join('\n')) ; return true } catch (e) { return false }
    }
    const { execFile } = require('child_process')
    // PowerShell 单引号字符串转义：内部单引号写成两个
    const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'"
    const cmd = 'Set-Clipboard -LiteralPath @(' + list.map(psQuote).join(',') + ')'
    try {
        execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', cmd], () => {})
        return true
    } catch (e) {
        return false
    }
}

// 截图放入剪贴板：除了文件（CF_HDROP，可在资源管理器直接粘贴）之外，同时写入真正的
// 图片数据（PNG / DIB / Bitmap），这样微信、Word、浏览器等只认图片的应用也能直接 Ctrl+V。
// Electron 的 clipboard 每次写入都会清空剪贴板，写图片会冲掉 CF_HDROP，写 CF_HDROP 又
// 只能靠外部命令，所以 Windows 下用 PowerShell 构造一个同时带文件与图片的 DataObject，
// 一次写入全部格式。SetDataObject 的第二个参数为 true，PowerShell 退出后内容仍然保留。
function ClipboardPutImage(filePath) {
    if (!filePath || !IsExist(filePath)) return Promise.resolve({ ok: false, err: '文件不存在' })
    if (!is_windows) {
        // Linux 下没有 CF_HDROP；同时放文本会让部分应用优先粘贴出路径，
        // 所以只写图片，保证微信 / 浏览器 / 文档等直接粘贴到图片
        try {
            const img = nativeImage.createFromPath(filePath)
            if (img.isEmpty()) return Promise.resolve({ ok: false, err: '无法读取图片' })
            clipboard.writeImage(img)
            return Promise.resolve({ ok: true })
        } catch (e) {
            return Promise.resolve({ ok: false, err: e.message })
        }
    }
    const { execFile } = require('child_process')
    // 路径用单引号包住并转义内部单引号；整段脚本再以 UTF-16LE Base64 传给 -EncodedCommand，
    // 中文路径（picsee截图）、空格、引号都不会被命令行拆开
    const psPath = "'" + String(filePath).replace(/'/g, "''") + "'"
    const script = [
        '$ErrorActionPreference = "Stop"',
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$path = ' + psPath,
        '$img = [System.Drawing.Bitmap]::FromFile($path)',
        '$data = New-Object System.Windows.Forms.DataObject',
        '$files = New-Object System.Collections.Specialized.StringCollection',
        '[void]$files.Add($path)',
        '$data.SetFileDropList($files)',
        '$data.SetImage($img)',
        // PNG：Chromium 系应用（浏览器 / Electron 聊天工具）优先读取
        '$png = New-Object System.IO.MemoryStream',
        '$img.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)',
        '$png.Position = 0',
        '$data.SetData("PNG", $false, $png)',
        // DeviceIndependentBitmap：Word、部分聊天工具用这个；.NET 的 BMP 去掉 14 字节文件头即为 DIB
        '$bmp = New-Object System.IO.MemoryStream',
        '$img.Save($bmp, [System.Drawing.Imaging.ImageFormat]::Bmp)',
        '$bytes = $bmp.ToArray()',
        '$dib = New-Object System.IO.MemoryStream',
        '$dib.Write($bytes, 14, $bytes.Length - 14)',
        '$dib.Position = 0',
        '$data.SetData("DeviceIndependentBitmap", $false, $dib)',
        '[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)',
        '$img.Dispose()',
    ].join('; ')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    return new Promise((resolve) => {
        execFile(
            'powershell.exe',
            ['-NoProfile', '-STA', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
            { windowsHide: true, timeout: 8000 },
            (err) => {
                if (!err) { resolve({ ok: true }); return }
                // PowerShell / 剪贴板被占用时退回 Electron 图片写入：至少保证图片能粘贴，
                // 代价是剪贴板里不再有文件格式
                try {
                    const img = nativeImage.createFromPath(filePath)
                    if (img.isEmpty()) { resolve({ ok: false, err: err.message }); return }
                    clipboard.writeImage(img)
                    resolve({ ok: true, fallback: true })
                } catch (e) {
                    resolve({ ok: false, err: e.message })
                }
            }
        )
    })
}

// 截屏取屏：Electron 未内置 navigator.mediaDevices.getDisplayMedia 的默认实现，
// 必须注册该处理器，渲染端调用 getDisplayMedia 时才能拿到窗口所在显示器的画面。
// 这里只指定源、不生成缩略图（thumbnailSize 为 0），画面走桌面捕获原始帧，分辨率即屏幕原生分辨率。
function RegisterDisplayMedia() {
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
        try {
            const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
            if (!sources || sources.length === 0) { callback({}); return }
            let display = null
            if (G_MAIN_WINDOW && !G_MAIN_WINDOW.isDestroyed()) {
                const b = G_MAIN_WINDOW.getBounds()
                display = screen.getDisplayNearestPoint({
                    x: Math.round(b.x + b.width / 2),
                    y: Math.round(b.y + b.height / 2),
                })
            }
            // 优先取窗口所在显示器，display_id 对不上时退回第一个
            const src = (display && sources.find(s => String(s.display_id) === String(display.id))) || sources[0]
            callback({ video: src })
        } catch (e) {
            callback({})
        }
    })
}

// 打开目录并选中文件
async function OpenDirSelect(fp) {
    if (is_windows) {
        const { execFile } = require('child_process')
        execFile('explorer.exe', ['/select,', fp], () => {})
        return true
    }
    shell.showItemInFolder(fp)
    return true
}

// 通过 <image> 关联的程序打开文件
function OpenExternal(fp) {
    return shell.openPath(fp)
}

// 用新实例（新进程）打开图片：截屏保存后在新窗口打开截图并进入标注，
// 当前窗口的浏览位置、模式、缩放都保持不变。
// 开发模式下 process.execPath 是 electron 可执行文件，需要把应用目录作为首个参数；
// 打包后 execPath 就是 picsee 本体，直接接图片路径。--draw 让新窗口打开后进入标注，
// --shot 标记这是截屏标注窗口，关闭时把未保存的标注写回截图并更新剪贴板。
function OpenInNewInstance(fp, draw, shot) {
    if (!fp || !IsExist(fp)) return { ok: false, err: '文件不存在' }
    const { spawn } = require('child_process')
    const args = []
    if (!app.isPackaged) args.push(app.getAppPath())
    args.push(fp)
    if (draw) args.push('--draw')
    if (shot) args.push('--shot')
    try {
        const child = spawn(process.execPath, args, {
            detached: true, // 新进程独立运行，当前窗口后续关掉也不影响它
            stdio: 'ignore',
        })
        child.on('error', (e) => {
            SendToWeb('trace', { level: 'error', msg: '新窗口打开失败: ' + e.message })
        })
        child.unref()
        return { ok: true }
    } catch (e) {
        return { ok: false, err: e.message }
    }
}

// 应用自身占用的额外尺寸：状态栏 26px + 相框模式图片四周各留 5px 边距
const UI_PAD_W = 10
const UI_PAD_H = 26 + 10

// 默认打开尺寸：加大到 1200x800，启动时直接有足够大的看图画布
const DEFAULT_WIN_W = 1200
const DEFAULT_WIN_H = 800

// 手动拖拽可缩到的最小尺寸：默认尺寸只作为初始大小，不再是下限，
// 否则用户无法把窗口拖到比 1200x800 更小
const MIN_WIN_W = 600
const MIN_WIN_H = 400

// 自动贴合图片时窗口的下限：沿用默认尺寸，保证打开小图时仍是大窗口，
// 与手动拖拽的最小尺寸分开，两者互不影响
const FIT_MIN_WIN_W = DEFAULT_WIN_W
const FIT_MIN_WIN_H = DEFAULT_WIN_H

// 轻量读取图片像素尺寸：只解析文件头，避免为大图做整幅解码。
// 覆盖 JPEG/PNG/GIF/BMP，其余格式回退到 Electron 解码。
function ReadImageSize(fp) {
    try {
        const fd = fs.openSync(fp, 'r')
        try {
            const head = Buffer.alloc(64)
            const n = fs.readSync(fd, head, 0, head.length, 0)
            if (n >= 8) {
                // PNG: IHDR 宽高为大端 32 位
                if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47 && n >= 24) {
                    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
                }
                // GIF: 逻辑屏幕宽高为小端 16 位
                if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && n >= 10) {
                    return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) }
                }
                // BMP: 宽高为小端 32 位（高度可能为负，表示自上而下）
                if (head[0] === 0x42 && head[1] === 0x4D && n >= 26) {
                    return { width: Math.abs(head.readInt32LE(18)), height: Math.abs(head.readInt32LE(22)) }
                }
            }
        } finally {
            fs.closeSync(fd)
        }
        // JPEG: 逐段扫描定位 SOFn 帧头
        const buf = fs.readFileSync(fp)
        if (buf.length > 4 && buf[0] === 0xFF && buf[1] === 0xD8) {
            let off = 2
            while (off + 9 < buf.length) {
                if (buf[off] !== 0xFF) { off++; continue }
                const marker = buf[off + 1]
                // 无长度字段的标记直接跳过
                if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { off += 2; continue }
                if (marker === 0xDA) break // 进入压缩数据，后面不会再有帧头
                const len = buf.readUInt16BE(off + 2)
                if (len < 2) break
                const isSOF = (marker >= 0xC0 && marker <= 0xC3) ||
                              (marker >= 0xC5 && marker <= 0xC7) ||
                              (marker >= 0xC9 && marker <= 0xCB) ||
                              (marker >= 0xCD && marker <= 0xCF)
                if (isSOF) {
                    return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }
                }
                off += 2 + len
            }
        }
    } catch (e) { /* 解析失败则回退 */ }
    try {
        const img = nativeImage.createFromPath(fp)
        if (img && !img.isEmpty()) return img.getSize()
    } catch (e) { /* 无法读取尺寸 */ }
    return null
}

// 按图片尺寸调整窗口大小并居中（对应原 setWindowSizeWithPic）
// 无参启动时按默认图 res/index.jpg 调整，避免用固定 1200x800 导致留白过大
async function FitWindowToImage(fp) {
    if (!G_MAIN_WINDOW) return false
    let showPath = fp
    if (!showPath || !IsExist(showPath)) {
        showPath = path.join(__dirname, 'res', 'index.jpg')
        if (!IsExist(showPath)) return false
    }
    if (IsRawFile(showPath)) showPath = await EnsureRawCache(showPath)
    const size = ReadImageSize(showPath)
    if (!size || !size.width || !size.height) return false
    const imgW = size.width
    const imgH = size.height

    // 实测窗口边框（含标题栏）占位，避免硬编码导致四周留白过大
    let frameW = 16
    let frameH = 39
    // 底部不可见的拖拽边框厚度（Windows DWM 外框上下不对称：顶部是可见标题栏，
    // 底部还有一条约 8px 看不见的边框，导致按矩形居中时视觉上窗口偏上）
    let frameBottom = 8
    try {
        const b = G_MAIN_WINDOW.getBounds()
        const c = G_MAIN_WINDOW.getContentBounds()
        frameW = Math.max(0, b.width - c.width)
        frameH = Math.max(0, b.height - c.height)
        frameBottom = Math.max(0, (b.y + b.height) - (c.y + c.height))
    } catch (e) { /* 取不到时用默认值 */ }

    // 贴合图片：只缩小不放大，窗口铺满任务栏以上区域（工作区），图片尽量大。
    // 注意：任务栏占了屏幕底部一条，窗口按工作区居中后，顶边距屏幕顶部只剩几像素，
    // 屏幕下方那 40px 是任务栏本身——这是"图片最大"换来代价，不再为视觉居中缩小窗口。
    let dsp = null
    try { dsp = screen.getDisplayMatching(G_MAIN_WINDOW.getBounds()) } catch (e) { dsp = null }
    if (!dsp) dsp = screen.getPrimaryDisplay()
    const wa = dsp.workArea
    const maxImgW = Math.max(120, wa.width - frameW - UI_PAD_W - 4)
    const maxImgH = Math.max(120, wa.height - frameH - UI_PAD_H - 4)
    // 只缩小不放大，保证整图可见且铺满可用区域
    const scale = Math.min(1, maxImgW / imgW, maxImgH / imgH)
    let dispW = Math.round(imgW * scale)
    let dispH = Math.round(imgH * scale)
    // 最小尺寸不超过图片本身，小图不额外留白（原实现为 480x300 下限）
    dispW = Math.max(Math.min(480, imgW), dispW)
    dispH = Math.max(Math.min(300, imgH), dispH)

    try {
        // 一次性 setBounds 同时定尺寸与位置：setContentSize 后立刻 center() 可能
        // 读到未同步的旧外框尺寸，按 1200x800 计算位置导致窗口偏高、底部留白偏大。
        // 统一按「内容 + 实测边框」算出目标外框（并受最小尺寸约束）。
        const winW = Math.max(FIT_MIN_WIN_W, dispW + UI_PAD_W + frameW)
        const winH = Math.max(FIT_MIN_WIN_H, dispH + UI_PAD_H + frameH)
        // 纵向用「可见高度」居中：底部那 8px 不可见边框不算视觉留白，
        // 否则可见底边会比顶边多出这一段，看起来就是"下面空得多"。
        const visH = Math.max(1, winH - frameBottom)
        const x = Math.round(wa.x + Math.max(0, (wa.width - winW) / 2))
        const y = Math.round(wa.y + Math.max(0, (wa.height - visH) / 2))
        G_MAIN_WINDOW.setBounds({ x, y, width: winW, height: winH })
    } catch (e) { /* 忽略窗口调整异常 */ }
    return true
}

// 按目标内容宽度把窗口加宽（只加宽、不缩小），用于水印操作条放不下时。
// 窗口保持原水平中心与纵向位置，并限制在屏幕工作区内。
function WidenWindow(contentWidth) {
    if (!G_MAIN_WINDOW || G_MAIN_WINDOW.isDestroyed()) return { ok: false, changed: false }
    if (G_MAIN_WINDOW.isFullScreen() || G_MAIN_WINDOW.isMaximized()) return { ok: true, changed: false }
    const need = Math.ceil(Number(contentWidth))
    if (!isFinite(need) || need <= 0) return { ok: false, changed: false }
    const b = G_MAIN_WINDOW.getBounds()
    const c = G_MAIN_WINDOW.getContentBounds()
    const frameW = Math.max(0, b.width - c.width)
    let dsp = null
    try { dsp = screen.getDisplayMatching(b) } catch (e) { dsp = null }
    if (!dsp) dsp = screen.getPrimaryDisplay()
    const wa = dsp.workArea
    const targetW = Math.min(wa.width, Math.max(b.width, need + frameW))
    if (targetW <= b.width) return { ok: true, changed: false }
    const cx = b.x + b.width / 2
    const x = Math.round(Math.max(wa.x, Math.min(wa.x + wa.width - targetW, cx - targetW / 2)))
    G_MAIN_WINDOW.setBounds({ x, y: b.y, width: targetW, height: b.height })
    return { ok: true, changed: true }
}

// 构造窗口
function createWindow() {
    G_INPAINT_UNSAVED = false
    G_CLOSE_CONFIRMING = false
    G_SHOT_SAVE_PENDING = false
    G_SHOT_SAVE_DONE = null
    let startFile = null
    let unsupportedArg = null
    // 截屏保存后由已运行的实例拉起的窗口会带 --draw：打开图片后直接进入标注；
    // 带 --shot 表示这是截屏标注窗口，关闭时把未保存的标注写回截图并更新剪贴板
    const startDraw = process.argv.slice(1).some((a) => a === '--draw')
    G_SHOT_ANNOTATE = process.argv.slice(1).some((a) => a === '--shot')
    // 解析启动参数中的图片路径
    for (const arg of process.argv.slice(1)) {
        if (PIC_EXT_RE.test(arg)) {
            const p = path.resolve(arg)
            if (IsExist(p)) { startFile = p; break }
        } else {
            // 参数是存在的文件但不属受支持类型（如强行用 picsee 打开 txt）：稍后提醒
            try { if (!unsupportedArg && fs.statSync(arg).isFile()) unsupportedArg = arg } catch (e) { /* 非文件参数忽略 */ }
        }
    }

    // 窗口图标：打包后 res/ 里的图标位于 app.asar 内，Windows 创建窗口时需要真实文件路径，
    // 会把 asar 里的图标解压成 %TEMP%\{GUID}.tmp.ico（Electron 只在重启时清），每启动一次多一份。
    // extraResources 已把 icon.ico / icon.png 复制到 resources/，打包后直接用真实路径。
    // Windows 用多尺寸 .ico；Linux 用 .png（GTK 对 ICO 支持不稳定）。开发环境仍用 res/ 下的同名文件。
    const WINDOW_ICON_FILE = process.platform === 'win32' ? 'icon.ico' : 'icon.png'
    const WINDOW_ICON = app.isPackaged
        ? path.join(process.resourcesPath, WINDOW_ICON_FILE)
        : path.join(__dirname, 'res', WINDOW_ICON_FILE)

    G_MAIN_WINDOW = new BrowserWindow({
        width: DEFAULT_WIN_W,
        height: DEFAULT_WIN_H,
        center: true, // 初始即居中，避免贴合图片尺寸前窗口停在系统默认位置
        minWidth: MIN_WIN_W,
        minHeight: MIN_WIN_H,
        autoHideMenuBar: false,
        icon: WINDOW_ICON,
        backgroundColor: '#f4f5f7',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            // 允许渲染进程加载本地图片文件，并严格限制为图片可被 <img>/canvas 读取
            webSecurity: true,
            // 截屏回退路径会短暂最小化窗口，若让 Chromium 在后台节流定时器/rAF，
            // 取屏与恢复窗口的工作会积压到还原后才执行，表现为「卡一下」
            backgroundThrottling: false,
        }
    })

    G_MAIN_WINDOW.setMenuBarVisibility(false)

    // 关闭窗口时，如果渲染进程报告内容填充结果还没保存，先确认一次。
    // 结果只存在画布上，关掉就没有了；不能因为用户误点关闭而丢掉。
    // 截屏标注窗口例外：关闭前把标注结果写回截图文件并同步剪贴板（没有标注则直接关闭），不弹确认。
    G_MAIN_WINDOW.on('close', async (e) => {
        // 保存 / 确认进行中再次点关闭：继续等当前流程完成，避免窗口提前销毁
        if (G_SHOT_SAVE_PENDING || G_CLOSE_CONFIRMING) { e.preventDefault(); return }
        if (G_INPAINT_UNSAVED && !G_CLOSE_CONFIRMING) {
            e.preventDefault()
            G_CLOSE_CONFIRMING = true
            try {
                const r = await dialog.showMessageBox(G_MAIN_WINDOW, {
                    type: 'warning',
                    title: '内容编辑结果尚未保存',
                    message: '内容编辑结果还没有保存，退出后会丢失。',
                    detail: '可以点「返回保存」回到软件，再点内容编辑操作条上的「保存」；结果会写回原图位置，原图自动备份到同目录的 edited.src 子文件夹。',
                    buttons: ['返回保存', '放弃并退出'],
                    defaultId: 0,
                    cancelId: 0,
                    noLink: true,
                })
                if (r.response === 1 && G_MAIN_WINDOW && !G_MAIN_WINDOW.isDestroyed()) {
                    G_INPAINT_UNSAVED = false
                    G_CLOSE_CONFIRMING = false   // 放行下面的 close()，否则会被顶部的确认中判断拦住
                    G_MAIN_WINDOW.close()
                }
            } finally {
                G_CLOSE_CONFIRMING = false
            }
            return
        }
        if (!G_SHOT_ANNOTATE) return
        // 截屏标注窗口：让渲染进程把标注结果写回截图并更新剪贴板，完成后真正关闭
        e.preventDefault()
        G_SHOT_SAVE_PENDING = true
        try {
            const wc = G_MAIN_WINDOW && !G_MAIN_WINDOW.isDestroyed() ? G_MAIN_WINDOW.webContents : null
            // 页面还没加载完时渲染进程收不到请求，直接关闭即可（截图本身已保存）
            if (wc && !wc.isDestroyed() && !wc.isLoading()) await WaitShotDraftFinished()
        } finally {
            G_SHOT_SAVE_PENDING = false
        }
        G_SHOT_ANNOTATE = false
        if (G_MAIN_WINDOW && !G_MAIN_WINDOW.isDestroyed()) G_MAIN_WINDOW.close()
    })
    G_MAIN_WINDOW.loadFile('index.html')

    G_MAIN_WINDOW.webContents.once('did-finish-load', async () => {
        // 无论是否带参数启动，都按图片尺寸贴合窗口（无参数时用默认索引图）。
        // 用 finally 兜底：即便贴合窗口/生成缓存期间出错，也必须把启动图交给渲染进程，
        // 否则直接打开 RAW 时会卡在默认页、渲染端收不到 startup-open-image 而无法加载图片。
        try {
            await FitWindowToImage(startFile)
        } finally {
            if (startFile) {
                G_MAIN_WINDOW.webContents.send('startup-open-image', startFile, startDraw, G_SHOT_ANNOTATE)
            } else if (unsupportedArg) {
                SendToWeb('send-to-web', { type: 'unsupported-file', data: path.basename(unsupportedArg) })
            }
        }
    })

    // 拦截渲染进程外部链接导航，统一用系统浏览器打开
    G_MAIN_WINDOW.webContents.on('will-navigate', (e, url) => {
        if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('mailto:')) {
            e.preventDefault()
            shell.openExternal(url)
        }
    })
    G_MAIN_WINDOW.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('mailto:')) {
            shell.openExternal(url)
        }
        return { action: 'deny' }
    })
}

// 渲染进程发来的请求转发给目标窗口（窗口销毁后忽略）
function SendToWeb(name, data) {
    if (G_MAIN_WINDOW && !G_MAIN_WINDOW.isDestroyed()) {
        G_MAIN_WINDOW.webContents.send(name, data)
    }
}

// 截屏标注窗口关闭前：让渲染进程把标注结果写回截图文件并更新剪贴板，
// 完成后才真正关闭。渲染进程无响应时最多等 15 秒，避免窗口关不掉；
// 失败也继续关闭（未标注的原截图仍在，剪贴板保留截图时的内容）。
function WaitShotDraftFinished() {
    return new Promise((resolve) => {
        let timer = null
        let finished = false
        const done = (ok) => {
            if (finished) return
            finished = true
            if (timer) clearTimeout(timer)
            G_SHOT_SAVE_DONE = null
            resolve(!!ok)
        }
        G_SHOT_SAVE_DONE = done
        SendToWeb('send-to-web', { type: 'finish-shot-draft' })
        timer = setTimeout(() => done(false), 15000)
    })
}

// ===== IPC 处理 =====
function registerIpc() {
    ipcMain.on('send-to-bgsys', (_evt, msg) => {
        HandleWebMsg(msg)
    })
    ipcMain.handle('invoke', async (_evt, msg) => {
        return await HandleInvoke(msg)
    })
}

async function HandleInvoke(msg) {
    try {
        switch (msg.type) {
            case 'scan-folder':
                return await ScanFolder(msg.path)
            case 'delete-file':
                // 删除到系统回收站，回收站不可用时移到同目录的 _del 目录
                return await DeleteFile(msg.path)
            case 'copy-file': {
                if (!IsExist(msg.path)) return { ok: false, err: '文件不存在' }
                const dst = AddChildDirAndMake(msg.path, '_copied')
                const ok = CopyFileTo(msg.path, dst)
                return { ok, dst, err: ok ? '' : '拷贝失败' }
            }
            case 'move-file': {
                if (!IsExist(msg.path)) return { ok: false, err: '文件不存在' }
                const dst = AddChildDirAndMake(msg.path, '_moved')
                try {
                    fs.renameSync(msg.path, dst)
                    return { ok: true, dst, err: '' }
                } catch (e) {
                    return { ok: false, err: '移动失败', dst }
                }
            }
            case 'clipboard-put-files':
                ClipboardPutFiles(msg.files || [])
                return { ok: true }
            case 'clipboard-put-image':
                // 截图用：图片数据 + 文件同时写入剪贴板（Windows 下由 PowerShell 完成）
                return await ClipboardPutImage(msg.path)
            case 'clipboard-put-image-data':
                // 仅图片数据（没有对应文件时的兜底）：用于关闭截屏标注窗口时同步标注结果
                if (!msg.bytes || typeof msg.bytes.length !== 'number') return { ok: false, err: '参数不完整' }
                try {
                    const img = nativeImage.createFromBuffer(Buffer.from(msg.bytes))
                    if (img.isEmpty()) return { ok: false, err: '无法读取图片' }
                    clipboard.writeImage(img)
                    return { ok: true }
                } catch (e) {
                    return { ok: false, err: e.message }
                }
            case 'exist':
                return IsExist(msg.path)
            case 'dir-select':
                return await OpenDirSelect(msg.path)
            case 'open-dir': {
                // shell.openPath 返回 Promise<string>：成功为空串，失败为错误描述，必须 await 才知道结果
                try { return !(await shell.openPath(msg.path)) } catch (e) { return false }
            }
            case 'open-external':
                return await OpenExternal(msg.path)
            case 'open-in-new-instance':
                // 截屏保存后在新窗口打开截图（draw=打开后进入标注，shot=截屏标注窗口）
                return OpenInNewInstance(msg.path, !!msg.draw, !!msg.shot)
            case 'exif-info':
                return Exif.ReadExifInfo(msg.path)
            case 'image-date':
                // 水印日期：EXIF → 文件名 → 文件修改时间，返回 { ok, date, source, guessed }
                return await ImageDate.ReadImageDate(msg.path)
            case 'jpeg-source': {
                // 供渲染进程的内置编码器复用原图参数：量化表(DQT)、霍夫曼表(DHT)、
                // 分量与采样因子、以及 APPn 段（EXIF/ICC 等原样搬过去）
                if (!IsExist(msg.path)) return { ok: false, err: '文件不存在' }
                let buf
                try { buf = fs.readFileSync(msg.path) } catch (e) { return { ok: false, err: e.message } }
                const src = JpegEncode.parseSource(buf)
                if (!src) return { ok: false, err: '不是支持的 JPEG 结构' }
                return { ok: true, src }
            }
            case 'save-format-bin': {
                // 直接写入二进制内容（内容编辑 / 旋转保存用，避免 base64 膨胀）。
                // backupFrom + backupDir（只有内容编辑保存会带）：写盘前把编辑前的原图备份到同目录子文件夹。
                //   - 输出路径与原图相同（同扩展名）：复制备份，已有备份则保留最早的原图
                //   - 输出扩展名不同（RAW -> JPG 等）：把原图移进备份目录，原目录只留结果
                if (!msg.path || !msg.bytes) return { ok: false, err: '参数不完整' }
                const target = String(msg.path)
                let backup = ''
                let movedFrom = ''
                try {
                    if (msg.backupDir && msg.backupFrom && IsExist(msg.backupFrom)) {
                        const src = String(msg.backupFrom)
                        const samePath = path.resolve(src) === path.resolve(target)
                        // 目标位置已有同名文件（例如相机同时导出的 JPG）也先备份，避免覆盖后找不回
                        if (!samePath && IsExist(target)) {
                            if (!BackupCopyToDir(target, msg.backupDir)) {
                                return { ok: false, err: '备份目标文件失败' }
                            }
                        }
                        if (samePath) {
                            backup = BackupCopyToDir(src, msg.backupDir)
                        } else {
                            backup = MoveToBackupDir(src, msg.backupDir)
                            if (backup) movedFrom = src
                        }
                        if (!backup) return { ok: false, err: '备份原图失败' }
                    }
                    fs.mkdirSync(path.dirname(target), { recursive: true })
                    // 先写同目录临时文件再改名覆盖：原地覆盖是唯一的副本，中途出错 / 进程退出
                    // 也不会留下半截文件。目标被其它进程占用导致改名失败时退回直接覆盖。
                    const buf = Buffer.from(msg.bytes)
                    const tmp = target + '.picsee-tmp-' + process.pid + '-' + (++saveBinSeq)
                    let tmpOk = false
                    try {
                        fs.writeFileSync(tmp, buf)
                        tmpOk = true
                        fs.renameSync(tmp, target)
                    } catch (e) {
                        try { fs.unlinkSync(tmp) } catch (e2) { /* 临时文件可能没创建成功 */ }
                        if (!tmpOk) throw e
                        fs.writeFileSync(target, buf)
                    }
                    return { ok: true, backup }
                } catch (e) {
                    // 写失败且原图已被移走时，尽量把它还原到原位置
                    if (movedFrom && backup && !IsExist(target)) {
                        try { fs.renameSync(backup, movedFrom) } catch (e2) { /* 还原失败时原图仍在备份目录里 */ }
                    }
                    return { ok: false, err: e.message }
                }
            }
            case 'inpaint-run': {
                // 内容识别填充：渲染进程只传遮罩外接框附近的 ROI（RGBA + 1 字节遮罩，
                // 涂了参考区域时再带一份 1 字节参考遮罩），
                // 原生插件在 libuv 线程池里计算，主进程事件循环不会被长时间占用。
                // 这里再校验一次尺寸与长度，避免异常输入导致越界或超大内存分配。
                const addonInfo = loadInpaintAddon()
                if (!addonInfo.addon) {
                    return { ok: false, err: '内容填充插件未加载: ' + addonInfo.error }
                }
                const width = Number(msg.width) | 0
                const height = Number(msg.height) | 0
                const rgba = msg.rgba
                const mask = msg.mask
                if (!rgba || !mask || typeof rgba.length !== 'number' || typeof mask.length !== 'number') {
                    return { ok: false, err: '参数不完整' }
                }
                const pixels = width * height
                // 渲染进程正常只发 ROI（通常几 MB）；这里再设 5000 万像素硬上限，
                // 防止异常调用让主进程一次性分配过大的 RGBA 副本
                if (width <= 0 || height <= 0 || pixels > 50000000) {
                    return { ok: false, err: '图片尺寸异常' }
                }
                if (rgba.length < pixels * 4 || mask.length < pixels) {
                    return { ok: false, err: '像素数据长度不足' }
                }
                try {
                    const r = await addonInfo.addon.inpaint(rgba, width, height, mask, msg.options || {})
                    return { ok: true, data: r.data, width: r.width, height: r.height, stats: r.stats }
                } catch (e) {
                    return { ok: false, err: (e && e.message) || String(e) }
                }
            }
            case 'open-bailian-console': {
                // AI 填充设置里的固定入口：打开百炼控制台 / API-KEY 页面，不接收任意 URL。
                // API Key 页面固定到华北2（北京），与千问 / 万相模型的地域要求一致。
                const url = (msg && msg.page === 'api-key')
                    ? 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key'
                    : 'https://bailian.console.aliyun.com/'
                try {
                    await shell.openExternal(url)
                    return { ok: true }
                } catch (e) {
                    return { ok: false, err: (e && e.message) || String(e) }
                }
            }
            case 'ai-inpaint-config-get':
                // AI 填充设置：只返回端点 / 模型 / 提示词和「是否已保存 Key」，不返回完整 Key
                return AiInpaint.GetConfig()
            case 'ai-inpaint-config-save':
                return AiInpaint.SaveConfig(msg)
            case 'inpaint-prefs-get':
                // 内容填充的共享配置（提示词 / 整图上传 / 翻译方式）：
                // 多开实例共用 userData 下的 inpaint-prefs.json，不受 localStorage 按实例隔离影响
                return InpaintPrefs.Get()
            case 'inpaint-prefs-save':
                return InpaintPrefs.Save(msg)
            case 'inpaint-prefs-history-add':
                // 记录实际用于 AI 填充的提示词：同一句只留一条，按最后使用时间倒序
                return InpaintPrefs.HistoryAdd(msg)
            case 'inpaint-prefs-history-del':
                return InpaintPrefs.HistoryDel(msg)
            case 'inpaint-mask-get':
                // 内容填充遮罩的「最近一次」记录：进入填充时按当前图片路径读取，
                // 路径 / 大小 / 修改时间不匹配就不恢复，避免把旧遮罩套到别的画面上
                return await InpaintMask.Get(msg)
            case 'inpaint-mask-save':
                return await InpaintMask.Save(msg)
            case 'inpaint-mask-clear':
                return await InpaintMask.Clear(msg)
            case 'inpaint-ai-view-get':
                // 上次 AI 返回图：进入填充时按当前图片读取，「查看」按钮据此显示
                return await InpaintAiView.Get(msg)
            case 'inpaint-ai-view-save':
                return await InpaintAiView.Save(msg)
            case 'inpaint-ai-view-clear':
                return await InpaintAiView.Clear(msg)
            case 'inpaint-unsaved':
                // 渲染进程同步「内容填充结果尚未保存」，关闭窗口时用（invoke 通道）
                G_INPAINT_UNSAVED = !!(msg && msg.unsaved)
                return { ok: true }
            case 'confirm-discard-inpaint': {
                // 退出内容编辑时，已应用但没保存的结果会丢失：给用户一次返回保存的机会
                const r = await dialog.showMessageBox(G_MAIN_WINDOW, {
                    type: 'warning',
                    title: '内容编辑结果尚未保存',
                    message: '内容编辑结果还没有保存，退出后会丢失。',
                    detail: '可以点「返回保存」，再点内容编辑操作条上的「保存」；结果会写回原图位置，原图自动备份到同目录的 edited.src 子文件夹。',
                    buttons: ['返回保存', '放弃并退出'],
                    defaultId: 0,
                    cancelId: 0,
                    noLink: true,
                })
                return { ok: r.response === 1, response: r.response }
            }
            case 'confirm-special-mask-exit': {
                // 天空 / 皮肤 / 水面模式：效果在进入模式时就已经套在画面上了，
                // 所以不管有没有手动改过选区，切模式或退出前都确认是丢弃还是先应用
                const edited = !!(msg && msg.edited)
                const r = await dialog.showMessageBox(G_MAIN_WINDOW, {
                    type: 'question',
                    title: '离开特殊模式',
                    message: '当前是天空 / 皮肤 / 水面模式，效果已经套在画面上。',
                    detail: (edited
                        ? '选区也被手动补选 / 去除过。'
                        : '（选区没有手动修改，这项效果仍然只存在于预览里。）')
                        + '效果不会自动压进底稿：切到别的模式会丢掉这次调整。可以先「应用并继续」把当前效果压进底稿，或「丢弃效果」直接离开。',
                    buttons: ['取消', '丢弃效果', '应用并继续'],
                    defaultId: 0,
                    cancelId: 0,
                    noLink: true,
                })
                const choice = r.response === 2 ? 'apply' : (r.response === 1 ? 'discard' : 'cancel')
                return { choice: choice, response: r.response }
            }
            case 'confirm-mode-switch': {
                // 普通模式下手动调过滑块：切模式会用新模式的默认配方覆盖这些值
                const r = await dialog.showMessageBox(G_MAIN_WINDOW, {
                    type: 'question',
                    title: '切换通透模式',
                    message: '当前的通透滑块是手动调过的。',
                    detail: '切换模式会用新模式的默认配方覆盖去灰 / 对比 / 饱和 / 色温 / 黑场 / 白场 / 曲线。'
                        + '想保留当前效果，可以先点「应用」把效果压进底稿，再切换模式。',
                    buttons: ['取消', '继续切换'],
                    defaultId: 0,
                    cancelId: 0,
                    noLink: true,
                })
                return { ok: r.response === 1, response: r.response }
            }
            case 'confirm-grade-kind-switch': {
                // 风格和通透是同级二选一：切换前让用户选择取消 / 丢弃并切换 / 先应用当前效果再继续；
                // 选「应用并继续」会把当前效果（通透或风格，连同其它已生效工具）压进底稿再切换，实现叠加
                const fromStyle = !!(msg && msg.from === 'style')
                const name = String((msg && msg.name) || '').slice(0, 24)
                const r = await dialog.showMessageBox(G_MAIN_WINDOW, {
                    type: 'question',
                    title: '切换风格 / 通透',
                    message: '风格和通透是同级二选一，预览里只生效一个。',
                    detail: fromStyle
                        ? ('当前风格' + (name ? '「' + name + '」' : '') + '还没有应用到底稿。想和通透叠加，可以先「应用并继续」把风格压进底稿，再选通透模式；只想要通透可以「丢弃并切换」；或「取消」留在当前。')
                        : '当前的通透调整还没有应用到底稿。想和风格叠加，可以先「应用并继续」把通透压进底稿，再选风格；只想要风格可以「丢弃并切换」；或「取消」留在当前。',
                    buttons: ['取消', '丢弃并切换', '应用并继续'],
                    defaultId: 0,
                    cancelId: 0,
                    noLink: true,
                })
                const choice = r.response === 2 ? 'apply' : (r.response === 1 ? 'discard' : 'cancel')
                return { choice: choice, response: r.response }
            }
            case 'confirm-liquify-reset': {
                // 「全部还原」会清掉所有轮次的液化调整：默认停在「取消」，避免误点一下全没了
                const r = await dialog.showMessageBox(G_MAIN_WINDOW, {
                    type: 'warning',
                    title: '全部还原液化',
                    message: '这会把本次液化做的全部变形和冻结蒙版都清掉（包括前面几轮的调整）。',
                    detail: '只想放弃当前这一轮，可以点操作条上的「丢弃本轮」（框选按钮左边的环形箭头图标）；也可以用 Ctrl+Z 逐步撤销。',
                    buttons: ['取消', '全部还原'],
                    defaultId: 0,
                    cancelId: 0,
                    noLink: true,
                })
                return { ok: r.response === 1, response: r.response }
            }
            case 'ai-translate':
                // 提示词翻译（中文 → 英文）：复用百炼 API Key 调文本模型，只发提示词、不发图片
                return await AiInpaint.Translate(msg)
            case 'ai-inpaint-run': {
                // AI 填充：渲染进程上传遮罩附近的 ROI（base 图 + 黑白遮罩），
                // 主进程调用千问图像编辑（或模型名为 wan* 时的万相接口）并下载结果，
                // Key 不会进入渲染进程。
                // 创建任务 / 排队 / 生成 / 下载的进度通过独立事件回传，渲染端显示阶段和耗时。
                return await AiInpaint.Run(msg, (p) => {
                    if (!G_MAIN_WINDOW || G_MAIN_WINDOW.isDestroyed()) return
                    const wc = G_MAIN_WINDOW.webContents
                    if (wc && !wc.isDestroyed()) wc.send('ai-inpaint-progress', p)
                })
            }
            case 'comfyui-config-get':
                return Comfyui.GetConfig()
            case 'comfyui-config-save':
                return Comfyui.SaveConfig(msg)
            case 'comfyui-status':
                return await Comfyui.Status()
            case 'comfyui-check-ready':
                return await Comfyui.CheckReady(msg)
            case 'comfyui-start':
                return await Comfyui.Start()
            case 'comfyui-stop':
                return await Comfyui.Stop()
            case 'comfyui-restart':
                return await Comfyui.Restart()
            case 'comfyui-models':
                return Comfyui.ListModels(msg && msg.dir)
            case 'comfyui-open-log':
                return await Comfyui.OpenLog()
            case 'comfyui-log':
                return Comfyui.ReadLog(msg && msg.bytes)
            case 'comfyui-open-dir':
                return await Comfyui.OpenDir()
            case 'comfyui-open-model-dir':
                return await Comfyui.OpenModelDir(msg)
            case 'comfyui-pick-dir': {
                const { canceled, filePaths } = await dialog.showOpenDialog(G_MAIN_WINDOW, {
                    title: '选择 ComfyUI 目录（整合包根目录或 ComfyUI 目录）',
                    properties: ['openDirectory'],
                })
                if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true }
                return { ok: true, path: filePaths[0] }
            }
            case 'comfyui-run':
                // 本地 AI 填充：把 ROI 原图 + 黑白遮罩交给本机 ComfyUI 的 Flux Fill。
                // 启动 / 上传 / 排队 / 生成 / 下载阶段通过 ai-inpaint-progress 回传。
                return await Comfyui.Run(msg, (p) => {
                    if (!G_MAIN_WINDOW || G_MAIN_WINDOW.isDestroyed()) return
                    const wc = G_MAIN_WINDOW.webContents
                    if (wc && !wc.isDestroyed()) wc.send('ai-inpaint-progress', p)
                })
            case 'comfyui-upscale-run':
                // 高清 / 放大：整图交给 ComfyUI 的放大模型输出 2 倍尺寸。
                // 高清的低强度重绘在渲染端先走 comfyui-run，再调这里放大。
                // 放大模型只按 comfyui.json 的 upscaleModel 来，缺失时返回 needModel 供渲染端提示安装。
                return await ComfyuiEnhance.Run(msg, (p) => {
                    if (!G_MAIN_WINDOW || G_MAIN_WINDOW.isDestroyed()) return
                    const wc = G_MAIN_WINDOW.webContents
                    if (wc && !wc.isDestroyed()) wc.send('ai-inpaint-progress', p)
                })
            case 'comfyui-upscale-models':
                // 本地 AI 设置的「放大模型」下拉：读取 ComfyUI 实时列表（含额外模型目录）。
                return await ComfyuiEnhance.ListModels()
            case 'comfyui-seedvr-run':
                // 高清修复：SeedVR2 一步扩散修复整图并输出 2 倍尺寸。
                // 模型只按 comfyui.json 的 seedvrModel / seedvrVae 来，缺失时返回 needModel。
                return await ComfyuiSeedvr.Run(msg, (p) => {
                    if (!G_MAIN_WINDOW || G_MAIN_WINDOW.isDestroyed()) return
                    const wc = G_MAIN_WINDOW.webContents
                    if (wc && !wc.isDestroyed()) wc.send('ai-inpaint-progress', p)
                })
            case 'read-file-bytes': {
                try { return new Uint8Array(fs.readFileSync(msg.path)) } catch (e) { return null }
            }
            case 'exif-app1': {
                // 供格式转换：RAW（非 JPEG）生成一个 EXIF APP1 段（含 FFE1 头）嵌回输出 JPG，
                // 从而保留拍摄参数。失败（非 RAW/读不出元数据）返回 null，渲染端忽略。
                try { return await Exif.buildRawExifApp1(msg.path) } catch (e) { return null }
            }
            case 'display-path':
                // RAW 返回 raw.cache 下的缓存 JPG，其余原样返回
                return await EnsureRawCache(msg.path)
            case 'raw-full-path': {
                // 供格式转换获取 RAW 的全尺寸数据（显示缓存是半尺寸预览，直接转换会损失分辨率）：
                // 优先后台线程全尺寸解码（不缩放），失败用内嵌全尺寸预览兜底（不限制边长），
                // 全部失败返回 null，渲染端回退半尺寸显示缓存继续转换。
                const fp = msg.path
                try {
                    if (!IsRawFile(fp) || !IsExist(fp)) return null
                    const full = RawFullCachePath(fp)
                    if (IsExist(full)) return full
                    try {
                        if (await rawPool.decode(fp, full, { full: true })) return full
                        console.log('[raw] 全尺寸解码未成功，改走内嵌预览兜底: ' + fp)
                    } catch (e) { /* 落到内嵌预览兜底 */ }
                    try {
                        if (WriteEmbeddedFallback(fp, full, 0)) return full
                    } catch (e) { /* 兜底失败则回退半尺寸 */ }
                } catch (e) { /* 任何异常都回退半尺寸 */ }
                return null
            }
            case 'fit-window':
                return await FitWindowToImage(msg.path)
            case 'widen-window':
                // 水印操作条较宽：窗口不够宽时加宽到能完整显示一行控件
                return WidenWindow(msg.width)
            case 'pick-save-path': {
                // 只弹保存对话框并返回路径，不编码：渲染端按扩展名决定存 PNG（无损）还是 JPEG，
                // 避免一律 PNG 让照片体积膨胀近十倍。默认格式由 defaultPath 的扩展名决定。
                const png = { name: 'PNG 图片（无损）', extensions: ['png'] }
                const jpg = { name: 'JPEG 图片', extensions: ['jpg', 'jpeg'] }
                const filters = msg.filterExt === 'jpg' ? [jpg, png] : [png, jpg]
                filters.push({ name: '所有图片', extensions: ['png', 'jpg', 'jpeg'] })
                const { canceled, filePath } = await dialog.showSaveDialog(G_MAIN_WINDOW, {
                    title: '保存图片',
                    defaultPath: msg.defaultPath || 'image.png',
                    filters,
                })
                return { canceled, filePath: filePath || '' }
            }
            case 'pick-ref-image': {
                // AI 填充的参考图：只选一张浏览器能解码的普通图片（RAW 交给 <img> 解不开）。
                // 返回路径即可，字节由渲染端用 read-file-bytes 读取并压到合适尺寸。
                const { canceled, filePaths } = await dialog.showOpenDialog(G_MAIN_WINDOW, {
                    title: '选择参考图',
                    filters: [
                        { name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'avif'] },
                        { name: '所有文件', extensions: ['*'] },
                    ],
                    properties: ['openFile'],
                })
                return { canceled, path: (!canceled && filePaths && filePaths[0]) || '' }
            }
            case 'app-dir':
                return __dirname
            case 'app-data-dir': {
                // 应用数据目录（配置、缓存、日志等），不存在时创建，保证能打开
                const dir = app.getPath('userData')
                try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { /* 打不开时由渲染端提示 */ }
                return dir
            }
            case 'screenshot-dir':
                // 默认截图目录，不存在时创建
                return ScreenshotDir()
            case 'file-size': {
                if (!IsExist(msg.path)) return 0
                try { return fs.statSync(msg.path).size } catch (e) { return 0 }
            }
            case 'app-info':
                return {
                    versions: process.versions,
                    isPackaged: app.isPackaged,
                    name: app.getName(),
                    appVersion: app.getVersion(),
                    author: 'xunxun10',
                    license: 'MIT',
                }
            case 'screenshot-caps':
                // excludeCapture：可在不最小化窗口的情况下把自己从屏幕捕获中排除
                return { excludeCapture: CanExcludeFromCapture() }
            case 'enter-fullscreen': {
                // 截屏用：切全屏并等 enter-full-screen 事件真正完成，避免取屏时窗口还没铺满
                const win = G_MAIN_WINDOW
                if (!win || win.isDestroyed()) return false
                const notify = () => SendToWeb('send-to-web', { type: 'fullscreen-state', data: win.isFullScreen() })
                if (win.isFullScreen()) { notify(); return true }
                return await new Promise((resolve) => {
                    let done = false
                    const finish = (ok) => {
                        if (done) return
                        done = true
                        notify()
                        resolve(ok)
                    }
                    win.once('enter-full-screen', () => finish(true))
                    win.setFullScreen(true)
                    // 兜底：某些平台/窗口管理器不派发 enter-full-screen
                    setTimeout(() => finish(win.isFullScreen()), 900)
                })
            }
            case 'license-text':
                try { return fs.readFileSync(path.join(__dirname, 'LICENSE'), 'utf8') } catch (e) { return '' }
            default:
                return null
        }
    } catch (e) {
        return { ok: false, err: e.message }
    }
}

async function HandleWebMsg(msg) {
    if (!msg || !msg.type) return
    switch (msg.type) {
        case 'open-dir': {
            // 用系统文件管理器打开目录。渲染端通过 CallSys 单向发送，
            // 只挂在 HandleInvoke 上会收不到，导致右键菜单点击无反应。
            try {
                const err = await shell.openPath(msg.path)
                if (err) SendToWeb('trace', { level: 'error', msg: '打开目录失败: ' + err })
            } catch (e) {
                SendToWeb('trace', { level: 'error', msg: '打开目录失败: ' + e.message })
            }
            break
        }
        case 'dir-select': {
            // 打开文件所在目录并选中该文件
            try { await OpenDirSelect(msg.path) } catch (e) {
                SendToWeb('trace', { level: 'error', msg: '打开所在文件夹失败: ' + e.message })
            }
            break
        }
        case 'open-image-dialog': {
            const { canceled, filePaths } = await dialog.showOpenDialog(G_MAIN_WINDOW, {
                title: '打开图片',
                filters: [
                    { name: '图片', extensions: PIC_EXT },
                    { name: '所有文件', extensions: ['*'] },
                ],
                properties: ['openFile', 'multiSelections'],
            })
            if (!canceled && filePaths && filePaths.length > 0) {
                // 用户可在对话框切到“所有文件”选到不支持的类型：过滤后把不支持的逐一提醒
                const ok = filePaths.filter((f) => IsImageFile(f))
                const bad = filePaths.filter((f) => !IsImageFile(f))
                if (bad.length > 0) {
                    SendToWeb('send-to-web', { type: 'unsupported-file', data: bad.map((f) => path.basename(f)).join('、') })
                }
                if (ok.length > 0) {
                    FitWindowToImage(ok[0])
                    SendToWeb('open-image-files', ok)
                }
            }
            // 不论是否选择文件都通知渲染进程，用于解除“正在打开”状态，避免重复弹出对话框
            SendToWeb('send-to-web', { type: 'dialog-closed' })
            break
        }
        case 'save-format': {
            // msg: { path, dataUrl } 直接写入指定路径（格式转换/压缩/旋转保存使用，不弹对话框）
            if (!msg.path || !msg.dataUrl) {
                SendToWeb('trace', { level: 'error', msg: '保存失败：参数不完整' })
                break
            }
            try {
                fs.mkdirSync(path.dirname(msg.path), { recursive: true })
                const b64 = String(msg.dataUrl).split(',')[1]
                fs.writeFileSync(msg.path, Buffer.from(b64, 'base64'))
            } catch (e) {
                SendToWeb('trace', { level: 'error', msg: '保存失败: ' + e.message })
            }
            break
        }
        case 'save-image': {
            // msg: { path?, defaultName, filterExt, dataUrl, autoDir } canvas dataURL -> 文件
            // 带 path 时直接写入（配合 pick-save-path 两段式保存），不再弹对话框；
            // autoDir='screenshot' 时写入默认截图目录，也不弹对话框
            let filePath = msg.path || ''
            if (!filePath && msg.autoDir === 'screenshot') {
                try {
                    filePath = ScreenshotSavePath(msg.defaultPath || 'screenshot.jpg')
                } catch (e) {
                    SendToWeb('send-to-web', { type: 'save-failed', data: '无法创建截图目录: ' + e.message })
                    break
                }
            }
            if (!filePath) {
                const r = await dialog.showSaveDialog(G_MAIN_WINDOW, {
                    title: '保存图片',
                    defaultPath: msg.defaultPath || msg.defaultName || 'image.png',
                    filters: [{ name: '图片', extensions: [msg.filterExt || 'png'] }],
                })
                if (r.canceled) break
                filePath = r.filePath || ''
            }
            if (!filePath || !msg.dataUrl) break
            try {
                const b64 = msg.dataUrl.split(',')[1]
                const buf = Buffer.from(b64, 'base64')
                fs.writeFileSync(filePath, buf)
                SendToWeb('image-saved', filePath)
            } catch (e) {
                SendToWeb('trace', { level: 'error', msg: '保存失败: ' + e.message })
                SendToWeb('send-to-web', { type: 'save-failed', data: e.message })
            }
            break
        }
        case 'minimize-window':
            if (G_MAIN_WINDOW) G_MAIN_WINDOW.minimize()
            break
        case 'restore-window':
            if (G_MAIN_WINDOW) G_MAIN_WINDOW.restore()
            break
        case 'restore-fullscreen': {
            // 截屏用：先还原窗口，等还原完成后再切全屏。
            // 在最小化状态下直接 setFullScreen 会被系统忽略，且紧跟 restore 调用也可能被吞掉，
            // 所以以 'restore' 事件为准，事件后稍等再进全屏。
            const win = G_MAIN_WINDOW
            if (!win || win.isDestroyed()) break
            const seq = ++G_CAPTURE_FS_SEQ
            let entered = false
            const enter = () => {
                if (entered || win.isDestroyed() || seq !== G_CAPTURE_FS_SEQ) return
                entered = true
                if (!win.isFullScreen()) win.setFullScreen(true)
                SendToWeb('send-to-web', { type: 'fullscreen-state', data: win.isFullScreen() })
                // 还原动画刚结束时 setFullScreen 偶尔会被系统吞掉，稍后确认并同步一次真实状态
                setTimeout(() => {
                    if (seq !== G_CAPTURE_FS_SEQ || win.isDestroyed()) return
                    if (!win.isFullScreen()) win.setFullScreen(true)
                    SendToWeb('send-to-web', { type: 'fullscreen-state', data: win.isFullScreen() })
                }, 250)
            }
            if (win.isMinimized()) {
                win.once('restore', () => setTimeout(enter, 60))
                // 兜底：个别窗口管理器不派发 restore 事件
                setTimeout(() => { if (!win.isDestroyed() && !win.isMinimized()) enter() }, 600)
                win.restore()
            } else {
                enter()
            }
            break
        }
        case 'maximize-window':
            if (G_MAIN_WINDOW) {
                if (G_MAIN_WINDOW.isMinimized()) G_MAIN_WINDOW.restore() // 先还原再最大化
                G_MAIN_WINDOW.maximize()
            }
            break
        case 'set-window-title':
            if (G_MAIN_WINDOW && msg.title) G_MAIN_WINDOW.setTitle(msg.title)
            break
        case 'inpaint-unsaved':
            // 渲染进程在「应用 / 撤销 / 保存 / 退出」后同步状态，关闭窗口时据此确认
            G_INPAINT_UNSAVED = !!msg.unsaved
            break
        case 'shot-draft-finished': {
            // 渲染进程已把标注写回截图并更新剪贴板（或失败），放行关闭流程
            const done = G_SHOT_SAVE_DONE
            G_SHOT_SAVE_DONE = null
            if (done) done(!!msg.ok)
            break
        }
        case 'content-protection':
            // Windows 10 2004+：把窗口从屏幕捕获里排除（WDA_EXCLUDEFROMCAPTURE），
            // 截屏时就不必最小化窗口，也不会把自身截进去
            if (G_MAIN_WINDOW) G_MAIN_WINDOW.setContentProtection(!!msg.on)
            break
        case 'fullscreen': {
            if (!G_MAIN_WINDOW) return
            G_CAPTURE_FS_SEQ++   // 作废截屏流程里排队的全屏重试
            if (msg.on) G_MAIN_WINDOW.setFullScreen(true)
            else G_MAIN_WINDOW.setFullScreen(false)
            SendToWeb('send-to-web', { type: 'fullscreen-state', data: G_MAIN_WINDOW.isFullScreen() })
            break
        }
        case 'fullscreen-check': {
            if (G_MAIN_WINDOW) {
                SendToWeb('send-to-web', { type: 'fullscreen-state', data: G_MAIN_WINDOW.isFullScreen() })
            }
            break
        }
        case 'devtools': {
            if (G_MAIN_WINDOW) G_MAIN_WINDOW.webContents.openDevTools({ mode: 'detach' })
            break
        }
        default:
            return
    }
}

app.whenReady().then(() => {
    registerIpc()
    RegisterDisplayMedia()
    RegisterAssetProtocol()
    Comfyui.setStatusListener((p) => SendToWeb('comfyui-status', p))
    // 结果图只保留最近 2 天，启动时清一次（不做定时任务）
    Comfyui.CleanupTempOutputs()
    createWindow()
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
        else G_MAIN_WINDOW && G_MAIN_WINDOW.show()
    })
})

app.on('window-all-closed', () => {
    if (!is_mac) app.quit()
})