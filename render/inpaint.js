// 内容填充模块（浏览器端，独立于 renderer.js）
//
// 交互：右键「内容填充」进入，直接用笔刷在画面上涂抹要移除的区域（红色半透明），
// 顶部操作条可切换「移除 / 参考」笔刷：参考区域用蓝色涂抹，涂了以后原生只从蓝色区域找纹理；
// 普通填充下（未开擦除）按住 Alt 涂抹会自动按参考笔刷处理，并先清掉上一次的蓝色参考区域；
// 「擦除」是叠加在两个笔刷上的开关：开启后涂抹会同时擦掉经过的移除（红）与参考（蓝）笔迹；
// 「复制」开启后第一次点击用画笔圆圈选源区域，之后每次点击把这块内容贴到鼠标位置（按住 Alt 重新选源）；
// 勾选「颜色范围」后只涂抹取色范围内（画笔圆圈里出现的颜色）的像素，移除 / 参考都适用；
// 选择笔刷大小后点「应用」调用原生 PatchMatch 插件，结果先预览在画面上；
// 开启「加强」（闪电图标）后插件在普通流程上再加结构优先初始化（Criminisi 优先级）、
// 粗层更大补丁、独立迭代表和更宽羽化，结构和接缝更连贯但更慢；
// 勾选「AI 填充」后，应用改为把遮罩附近的 ROI + 黑白遮罩上传到云端图像编辑
// （默认阿里云百炼千问图像编辑 2.1，主进程负责请求与下载），再把结果按遮罩贴回 ROI；
// 「填充全图」把整张图片涂成移除遮罩，并把整张原图（按长边上限缩放）作为 ROI 上传，再由 AI 整图重绘。
// AI 返回后可以点「改范围」调整贴回遮罩，再点「重贴」用同一张返回图重新贴回（不重新调用模型），
// 「保存返回图」把未贴回、未裁剪的 ROI 原图另存为图片。
// 每次应用的结果都会叠加保留（可继续涂抹其他区域，新结果以已填充的画面为纹理来源），
// 再点「保存」才会按原图分辨率写入原图目录的 inpainted 子文件夹（文件已在 inpainted 里时直接覆盖原文件，
// 覆盖后会立即重新载入并以新图作为后续填充的基线）。退出时原图通常不受影响。
//
// 坐标与几何：
//   - 三种笔迹保存在**原图自然方向**的同一张离屏 canvas（不随视图旋转），尺寸 = 全尺寸图片像素；
//     用纯红 / 纯蓝区分，应用时按颜色拆成孔洞遮罩与参考遮罩，避免大图额外占一份 RGBA 内存；
//     擦除笔迹不写颜色，重建时逐像素下调 alpha（红色和蓝色一起擦）
//   - 复制结果不写遮罩：按当前画笔大小截一块圆形源图，粘贴时作为一块已应用结果存进 resultPatches，
//     与填充结果一起预览 / 保存 / 回退
//     屏幕坐标通过宿主注入的 normFromClient（含 90° 旋转换算）换算成归一化坐标后再乘原图尺寸，
//     因此缩放 / 平移 / 旋转都不会让遮罩错位
//   - 覆盖层 #inpaint-canvas 与视口等大，用与 #img-single 相同的中心 + 旋转把遮罩缩放贴上去
//   - RAW 通过 loadFull 取全尺寸缓存，遮罩与输出都按全尺寸计算，不会因半尺寸预览而降分辨率
//
// 只发送遮罩外接框附近的 ROI 给主进程（涂了参考区域时 ROI 同时包含参考区域）：12MP 图通常只传
// 几 MB，避免整图 RGBA 走 IPC 造成内存峰值与明显延迟；原生插件返回的 ROI 结果直接贴回预览。
//
// 对外只暴露 Inpaint：
//   Inpaint.init({ info, render, invoke, loadFull, currentFile, normFromClient, angle, viewW, viewH, widenWindow })
//   Inpaint.toggle()     开关填充模式
//   Inpaint.isActive()   是否处于填充模式（renderer 用来屏蔽平移等）
//   Inpaint.hasUnsaved() 是否有已应用但还没保存的结果（关闭窗口时确认用）
//   Inpaint.sync()       drawSingle / 平移之后调用：同步覆盖层几何并重绘
//   Inpaint.apply()      执行填充 / 当前选中的高清修复、填充全图或放大（操作条「应用」与 Enter 共用）
//   Inpaint.save()       保存结果（操作条保存按钮）
//   Inpaint.requestExit() 用户主动退出：有未保存结果时先弹确认
//   Inpaint.exit()       强制退出并丢弃结果（翻页 / 无图时的内部调用）
(function (root) {
    'use strict'

    const CFG_KEY = 'picsee.inpaint-cfg'
    // 共享配置存主进程的 <userData>/inpaint-prefs.json：多开时每个实例的 localStorage
    // 是隔离的，只有 userData 下的配置文件才能共用。localStorage 仍作为不可用时的回退。
    const SHARED_PREF_SAVE_DELAY = 350
    let sharedPrefTimer = null
    let sharedPrefPending = null
    let sharedPrefSerialized = ''
    const BRUSH_MIN = 4, BRUSH_MAX = 300, BRUSH_DEF = 40
    // Ctrl+滚轮每档按当前笔刷直径的比例增减（至少 1px），小笔刷微调、大笔刷快速跳档
    const BRUSH_WHEEL_RATIO = 0.1
    // 保存时的重编码质量（共享常量见 util/constants.js，与格式转换 / 旋转保存 / 水印一致）
    const { IMG_QUALITY } = PICSEE_CONST
    // 红色 = 要移除的区域（孔洞），蓝色 = 取样参考区域（仅从这里找纹理）
    // 注意：#ff3b30 的 R > B，拆遮罩时按「红通道 >= 蓝通道」判断，所以这个颜色会稳定被判为移除区域；
    // 真正上传给云端 / ComfyUI 的是黑白二值遮罩 PNG（原图分辨率下外扩 3px 后缩放），
    // 涂抹颜色只影响屏幕显示，不影响模型结果。
    // 放大策略：每个策略固定绑定一个放大模型（名字与 ComfyUI 模型列表一致）。
    // 点策略 = 把 comfyui.json 的 upscaleModel 写成这个模型；设置面板里仍可手动改选（会显示为「自定义」）。
    // 依据本机实测（1024×768 真值，干净降采样 / JPEG q75 / q45 后放大回 2 倍，另加小字线稿）：
    //   通用 RealESRGAN_x2：压缩图最稳（SSIM 0.919 / 0.907）、速度快约 4 倍；
    //   文字线稿 SwinIR_4x：小字 / 细线最干净（线稿 SSIM 0.995），压缩图也稳；
    //   干净原图 ESRGAN_4x：干净图 SSIM 最高（0.953），但 JPEG 压缩图上会放大色块（q45 仅 0.893）；
    //   二次元 RealESRGAN_x4plus_anime_6B：面向动漫线条和色块。
    //   4xplus / 4x_NMKD 会过度强化皮肤纹理、文字有振铃，不再推荐。
    const UPSCALE_STRATEGIES = [
        { id: 'general', name: '通用', model: 'RealESRGAN_x2.pth' },
        { id: 'text', name: '文字线稿', model: 'SwinIR_4x.pth' },
        { id: 'clean', name: '干净原图', model: 'ESRGAN_4x.pth' },
        { id: 'anime', name: '二次元', model: 'RealESRGAN_x4plus_anime_6B.pth' },
    ]
    const MASK_COLOR = '#ff3b30'
    const SOURCE_COLOR = '#2f7bff'
    // 颜色范围：取画笔圆圈内实际出现的颜色作为范围，不再靠固定容差去猜。
    // 逐通道取像素的最小 / 最大值，再各留一点余量容忍 JPEG 噪点与抗锯齿边缘。
    const COLOR_RANGE_PAD = 8
    // 取色时最多读取画笔圆圈内的 512×512 区域（极端放大时画笔在原图上很大）
    const COLOR_RANGE_MAX_RADIUS = 256
    // 笔迹内最近点距（按笔刷直径的比例）：过滤高频重复点，降低大笔刷的绘制开销
    const STROKE_MIN_STEP_RATIO = 0.02
    const STROKE_MIN_STEP_PX = 0.35
    // 「最近一次遮罩」记录的点数上限：极端情况下整张大图涂满会有上千万个点，
    // 序列化成 JSON 会占用大量内存，超过这个数就跳过记录（不影响本次涂抹 / 应用）
    const MAX_RECORD_POINTS = 2000000
    // 画笔圈：深色外圈 + 白色内圈叠画，在明暗背景上都看得清（与编码质量无关）
    const CURSOR_RING_DARK = 'rgba(0, 0, 0, 0.85)'
    const CURSOR_RING_LIGHT = 'rgba(255, 255, 255, 0.95)'
    // 复制：源区域 / 粘贴区域都是画笔圆圈大小；大图缩得很小时按原图像素换算会非常大，
    // 给一个上限，避免一次粘贴就占用上百 MB 的画布内存（超出时复制区域略小于画笔圈）。
    const COPY_MAX_SIZE = 2048
    const COPY_FEATHER = 1
    // 本机填充固定使用原生插件调好的单套参数（补丁 9 / 每层迭代 8 / sigma 11 /
    // 最多 4 层金字塔），不再在界面上暴露档位；加强只切换 enhanced 流程。
    // 与 renderer / exif.js 的 RAW 列表保持一致：RAW 保存时输出 JPG
    const RAW_EXT = ['crw', 'cr2', 'nef', 'orf', 'raf', 'rw2', 'arw', 'dng']
    // AI 填充：云端接口要求宽高在 512~4096 之间；上传前通常把长边压到 2048
    //（极端细长区域为保证短边 512 最多到 4096），结果再缩放回 ROI，控制体积与等待时间
    const AI_MIN_SIDE = 512
    const AI_MAX_SIDE = 2048
    const AI_API_MAX_SIDE = 4096
    // AI 局部重绘比 PatchMatch 更需要周围语义：遮罩外多留约 1 倍边长（96~512px）；
    // 但 ROI 长边最终会压到 2048，留白过大反而会让遮罩在图中过小、细节变糊。
    const AI_MARGIN_RATIO = 1.0
    const AI_MARGIN_MIN = 96
    const AI_MARGIN_MAX = 512
    const AI_DEFAULT_PROMPT = '去掉涂抹区域内的物体、人物、文字和水印，用周围原有的背景纹理自然补全，保持原有光照、亮度、色彩和透视与周围一致，不要留下边缘痕迹，不要出现新的物体。'
    // 常用提示词：按当前模型筛选，点一条直接填入输入框。
    // 编辑模型（云端千问 / 本地 Qwen）可以写动作指令；Flux / SD 是补全模型，
    // 必须写「这里应该是什么」，所以同一项在两类模型上给不同文案。
    const PROMPT_PRESETS = [
        {
            label: '高清补细节',
            models: ['cloud', 'qwen', 'flux', 'sd'],
            text: {
                cloud: 'Enhance the image quality and sharpness, restore fine textures and details, keep the original content, colors, lighting and composition unchanged. Do not add or remove objects.',
                qwen: 'Enhance the image quality and sharpness, restore fine textures and details, keep the original content, colors, lighting and composition unchanged. Do not add or remove objects.',
                flux: 'high quality photo, sharp focus, fine natural texture, detailed',
                sd: 'high quality photo, sharp focus, fine natural texture, detailed',
            },
        },
        {
            label: '清晰去噪',
            models: ['cloud', 'qwen'],
            text: 'Reduce noise and compression artifacts, sharpen fine details, keep the original content, colors and composition unchanged.',
        },
        {
            label: '去水印',
            models: ['cloud', 'qwen'],
            text: 'Remove the watermark and fill the area with the surrounding texture, keep lighting and colors consistent.',
        },
        {
            label: '去文字',
            models: ['cloud', 'qwen'],
            text: 'Remove the text and restore the background texture, keep the original colors and lighting.',
        },
        {
            label: '去路人 / 杂物',
            models: ['cloud', 'qwen'],
            text: 'Remove the people and objects, fill with the surrounding background texture seamlessly.',
        },
        {
            label: '补全背景',
            models: ['cloud', 'qwen'],
            text: 'Complete the background naturally, matching the surrounding texture, lighting and perspective.',
        },
        {
            label: '老照片修复',
            models: ['cloud', 'qwen'],
            text: 'Restore the old photo, remove scratches and stains, keep faces and content unchanged.',
        },
        {
            label: '砖墙 / 石墙',
            models: ['flux', 'sd'],
            text: 'red brick wall with white mortar lines, natural lighting and perspective',
        },
        {
            label: '木纹 / 桌面',
            models: ['flux', 'sd'],
            text: 'wood surface with natural grain and warm lighting',
        },
        {
            label: '草地 / 地面',
            models: ['flux', 'sd'],
            text: 'green grass and ground texture with natural lighting',
        },
        {
            label: '天空 / 远景',
            models: ['flux', 'sd'],
            text: 'blue sky with soft clouds and natural lighting',
        },
        {
            label: '水面 / 倒影',
            models: ['flux', 'sd'],
            text: 'calm water surface with natural reflections',
        },
        {
            label: '布料 / 织物',
            models: ['flux', 'sd'],
            text: 'fabric texture with natural folds and soft lighting',
        },
    ]
    // 推荐步数从「配置方案」里的 stepOptions 读取（Flux 8/12/20、Qwen 8/12/25、SD 15/25/35）；
    // 这里只是配置还没读回时的兜底，不再额外维护一份常用步数列表。
    const LOCAL_AI_STEP_FALLBACK = {
        flux: [8, 12, 20],
        qwen: [8, 12, 25],
        sd: [15, 25, 35],
    }
    // 本地模式的提示词默认留空，由输入框的占位提示引导填写。不同模型的提示词写法（placeholder / title /
    // 检查方式 / 是否补成编辑指令）是主进程的只读配置，随配置一起下发；这里只是还没读回配置时的兜底。
    const LOCAL_PROMPT_FALLBACK = {
        default: '',
        placeholder: '正向提示词：这里应该是什么，例如 red brick wall with mortar lines',
        title: '写这里应该是什么，例如 red brick wall / green grass / blue sky。不要写 remove the ball / 去掉球 这类动作，也不要只写 clean background，否则模型会自由发挥。',
        check: 'content',
        note: '',
    }
    // Qwen 是编辑模型，配置还没读回时也按「允许动作指令、只拦空提示词」处理
    const QWEN_PROMPT_FALLBACK = {
        default: '',
        placeholder: '写要做的修改（remove the watermark / 去掉水印），或这里应该是什么（red brick wall）',
        title: 'Qwen 没有遮罩输入，会把整块 ROI 一起重画：提示词要按整块区域写，例如 remove the watermark and fill the area with the surrounding texture，不能只描述要涂掉的东西；软件最后只贴回遮罩内的像素。',
        check: 'none',
        note: '',
    }
    // 旧版本的本地默认提示词：加载配置时清掉，避免用户继续用“clean background”生成人物或图案
    const LEGACY_LOCAL_PROMPTS = [
        'plain empty background matching the scene with soft even lighting and natural color, no objects, no text, no symbols, no dark shadows',
    ]
    // 明显只写了“干净背景 / 移除物体”而没有具体背景名词的提示词，Flux 会自己编内容。
    // 只拦最常见的笼统说法；写了 brick / grass / sky（或中文的砖墙 / 草地 / 天空）等具体内容就放行。
    const LOCAL_PROMPT_CONTENT = /brick|wall|grass|floor|wood|stone|concrete|sand|snow|sky|water|road|tile|paper|fabric|cloth|metal|marble|forest|field|sea|ocean|river|lake|ground|table|desk|pavement|plaster|dirt|soil|gravel|rock|leaf|leaves|tree|mountain|beach|carpet|rug|asphalt|sidewalk|ceiling|paint|texture|pattern|砖|墙|草|地板|木|石|混凝土|沙|雪|天空|水|路|瓷砖|纸|布|金属|大理石|森林|田野|海|河|湖|地面|桌|水泥|土|砾|岩石|树|山|沙滩|地毯|沥青|人行道|天花|纹理|图案/i
    // 只写“干净背景 / 移除物体”这类笼统要求（中英文）
    const LOCAL_PROMPT_VAGUE = /clean background|empty background|plain background|blank background|remove the (unwanted )?object|fill the area with a clean background|干净背景|空白背景|空的背景|移除物体|去掉物体|移除不需要的物体|去除物体|补成背景|填充背景/i
    // 动作式提示词（“去掉球 / remove the ball”）：没有说明这里应该是什么，Flux 只会自由发挥
    const LOCAL_PROMPT_ACTION = /^\s*(remove|erase|delete|eliminate|get rid of|clean up|replace|fill|inpaint|paint over)\b|^\s*(把|将)?[^，,。.\s]{0,12}(去掉|移除|删除|擦除|抹掉|去除|清除|替换成|换成|填充为|补成)/i

    let hook = null
    let active = false
    // 内容编辑模式下只有切到填充子模式时才接收指针；active 期间结果 / 遮罩继续显示
    let enabled = false
    let busy = false
    let session = 0              // start / exit 竞态保护
    let file = ''
    let fullImage = null         // 全尺寸源图（HTMLImageElement）
    let maskW = 0, maskH = 0
    // 同一张全尺寸画布存三种笔迹：纯红 = 移除，纯蓝 = 参考，擦除不写颜色。
    // 单画布而非两张，避免 4000 万像素图多占一份 RGBA 内存；应用时按颜色拆成两个掩码。
    // 擦除笔迹按落笔顺序在重建时用 destination-out 擦掉遮罩（红蓝一起擦），不写进画布颜色。
    let maskCanvas = null
    let maskBox = null           // 移除笔迹的外接框（原图像素），用于裁剪 ROI
    let sourceBox = null         // 参考笔迹的外接框，ROI 需要把它也包含进来
    let maskStrokes = []         // { points, width, kind: 'mask', seq }，坐标为原图像素
    let sourceStrokes = []       // { points, width, kind: 'source', seq }
    let eraseStrokes = []        // { points, width, kind: 'erase', seq }，同时擦掉红色和蓝色笔迹
    let curStroke = null
    let strokeSeq = 0            // 三种笔迹共用的绘制顺序，撤销时按最后落笔回退
    let strokePointer = null     // 当前笔迹对应的指针 id，多指 / 多笔时不会互相打断
    let brushMode = 'mask'       // 当前笔刷：mask = 移除（红），source = 参考（蓝）
    // 普通填充下按住 Alt 涂抹：本次临时按参考笔刷处理，并替换之前的蓝色参考区域（擦除开关开启时不生效，AI 模式不生效）
    let altDown = false
    // 复制（仿制图章）：开启后第一次点击选择源区域（画笔圆圈范围），之后每次点击都把源内容贴到
    // 鼠标位置；按住 Alt 点击可随时重新选择源区域。复制直接写入已应用结果，和填充一起预览 / 保存 / 回退。
    let copyOn = false
    let copySrc = null           // 源区域中心（原图像素）
    let copySrcCanvas = null     // 按当前笔刷大小截好的源图（圆形透明边）
    let copySrcSize = 0
    let copySrcVersion = -1      // 已应用结果数量；变化后源图需要按新的可见画面重截
    let copyHover = null         // 鼠标所在的原图像素位置（复制预览跟随鼠标）
    let copyNudged = false       // 用方向键微调过位置：预览与下一次粘贴都用微调后的位置，鼠标再移动即复位
    let copyPointer = null       // 最近一次指针位置（覆盖层坐标），用于判断点击是否还在微调时的原处
    let copyAngle = 0            // 粘贴图像的旋转角度（度）；按住右键左右拖动调整，重新选源归零
    let copyRotating = false     // 正按住右键旋转
    let copyRotatePointer = null
    let copyRotateX = 0          // 旋转手势上一次的屏幕 x
    // 擦除是叠加在当前笔刷上的开关（不是第三种笔刷）：开启后涂抹同时擦掉经过的红色和蓝色笔迹
    let eraseOn = false
    // 多次应用：每次松开鼠标就自动应用本次涂抹的移除区域（参考 / 擦除笔迹不触发），
    // 只在普通填充下生效，AI 填充仍要手动点「应用」。状态只放内存，不写入配置。
    // autoApplyLock 在 apply() 真正占用 busy 之前挡住新的落笔，避免两次填充并发。
    let repeatOn = false
    let autoApplyLock = false
    // 加强：开启后把 options.enhanced 传给原生插件，走更慢但纹理 / 结构更连贯的算法。
    // 按实例记忆（localStorage），不随每次进入重置。
    let boostOn = false
    // 颜色范围：复用同一套笔迹结构，只在落笔时按原图颜色逐像素裁剪（移除 / 参考都适用）
    let colorRangeOn = false
    let colorRangeArmed = false  // 已启用但还没取色：下一次点击画面只取色，不涂抹
    let colorRange = null        // { r, g, b, loR..hiB }，每次重新取色生成新对象，旧笔迹保留自己的范围
    let strokeScratch = null     // 颜色范围笔迹的形状临时画布（按需扩容，避免反复创建）
    let sourceScratch = null     // 颜色范围取色 / 比对的可见画面临时画布
    // 已应用的填充结果：{ canvas, x, y, w, h, maskStrokes }，按应用顺序叠加。
    // 应用后笔迹立即清空，继续涂抹时这些结果保持显示，并参与下一轮 ROI 的纹理来源。
    let resultPatches = []
    // 「最近一次遮罩」记录的写盘状态：只保存最近一张图的笔迹（用户选择），
    // 每次落笔 / 撤销 / 清除 / 应用后立即写入 <userData>/inpaint-mask.json.gz
    let unsavedResults = false   // 已应用但还没保存到文件的填充结果
    let savedPatchCount = 0      // 上次保存时已经写进文件的填充结果数量
    let overwroteOriginal = false // 上次保存是直接覆盖原文件（退出提示不再是「原图未修改」）
    // 放大把整张底图换成了新尺寸：它不属于笔迹或 resultPatches，
    // 单独记一个「未保存」标记，并保留一份处理前的基线供回退一次。
    let baselineDirty = false
    let baselineUndo = null      // { fullImage, maskW/H, strokes, patches, ... }
    let maskRecordTooLarge = false // 笔迹点数超过上限，已提示过「不再自动记录」
    let cursor = null            // 画笔圈位置（覆盖层本地坐标）
    // 查看画面：空格 + 左键 / 中键拖动平移（只改主界面平移量，笔迹坐标不变），
    // 普通滚轮以指针为中心缩放；Ctrl+滚轮仍是调笔刷大小。
    let spaceDown = false
    let spaceStatusBefore = ''  // 按住空格前的状态栏文字，松开后恢复
    let panDrag = null           // { x, y, pointer }
    let framePending = false

    let canvas = null
    let bar = null
    let menuItem = null
    let brushEl = null
    let statusEl = null
    let undoEl = null
    let clearEl = null
    let applyEl = null
    let saveEl = null
    let modeMaskEl = null
    let modeSourceEl = null
    let eraseEl = null
    let copyEl = null
    let colorRangeEl = null
    let colorChipEl = null
    let repeatEl = null
    let boostEl = null
    let aiEl = null
    let aiSetEl = null
    let aiDlg = null
    let aiTipEl = null
    let aiTipBtnEl = null
    let aiTranslateDlg = null
    let aiTranslateSrcEl = null
    let aiTranslateDstEl = null
    let aiTranslateNoteEl = null
    let aiTranslateStatusEl = null
    let aiTranslateModeEl = null
    let aiTranslateRetryEl = null
    let aiHelpDlg = null
    let aiEndpointEl = null
    let aiModelEl = null
    let aiModelPresetEl = null
    let aiKeyEl = null
    let aiKeyClearEl = null
    let aiPromptEl = null
    let aiPromptLabelEl = null
    let aiPromptRowEl = null
    let aiPromptResetEl = null
    let aiPromptTranslateEl = null
    let aiTranslateBusy = false
    let aiTranslateMode = 'auto'
    let aiTranslateSeq = 0
    let aiFullEl = null
    let aiCountEl = null
    let aiCountInfoEl = null
    let aiCountResetEl = null
    let aiProgressEl = null
    let aiProgressTextEl = null
    let aiDlgStatusEl = null
    let aiCallStats = { success: 0, failed: 0 }
    let aiCallId = ''
    let aiCallSeq = 0
    let aiProgressStage = ''
    let aiProgressStart = 0
    let aiProgressTimer = null
    // 本地 AI 的采样步数（从 ComfyUI 日志解析，读不到时为 0）
    let aiProgressStep = 0
    let aiProgressSteps = 0
    let aiCfg = null             // 主进程返回的 AI 配置（不含完整 Key）
    let aiCfgLoaded = false      // 是否已读过配置（避免初始默认语句覆盖配置里的提示词）
    let aiPromptStored = { cloud: false, local: false } // 共享配置 / localStorage 里是否已有对应引擎的提示词
    let aiPromptValues = { cloud: '', local: '' }
    let aiPromptEngine = 'cloud' // 提示词输入框当前对应哪个引擎
    // 提示词历史：实际用过的提示词（去重后按最后使用时间倒序），存在共享配置里多实例共用
    let aiPromptHistory = []
    let aiHistoryFilterCurrent = true // 历史弹窗是否只显示当前模型用过的（默认只看当前模型）
    let aiHistoryReturnFocus = null
    let aiPromptHistoryEl = null
    let aiHistoryDlg = null
    let aiHistoryListEl = null
    let aiHistoryPresetsEl = null
    let aiHistoryFilterEl = null
    let aiHistoryMetaEl = null
    let aiHistoryCloseEl = null
    let aiReady = false          // 是否已保存 API Key
    let aiCfgSeq = 0             // 配置读取竞态保护
    // 最近一次 AI 返回的原始 ROI 图与「查看」窗口：云端 / 本地各存一份，
    // 按当前启用的模式显示对应的那一份。只保存压缩后的返回字节和遮罩 PNG，
    // 点开时再解码，避免长期占用几十 MB 的 canvas 内存。
    let aiViews = { cloud: null, local: null }
    // 参考图（可选）：{ name, path, bytes, mime, width, height, thumb }。
    // 只在本次填充里有效，应用成功 / 清除 / 退出时释放；不写配置、不跨软件重启保留。
    // bytes 已按长边压到 1536 以内（白底 JPEG），直接随 AI 请求发给云端或本地 ComfyUI。
    let aiRef = null
    let aiRefEl = null
    let aiRefThumbEl = null
    let aiRefClearEl = null
    let aiViewEl = null
    let aiFullBtnEl = null       // 操作条上的「填充全图」：选中后点「应用」把整张图交给 AI
    let aiSeedvrEl = null        // 本地 AI 工具区的「高清修复」：选中后点「应用」用 SeedVR2 修复
    let aiUpscaleEl = null       // 本地 AI 工具区的「放大」：选中后点「应用」输出 2 倍整图
    // 这三个按钮都只是选中态：点一下选中，点「应用」才真正调用后端；再点一次取消。
    // 同一时间只会选中一个动作（放大额外显示第三行的策略）。
    let fillWholeArmed = false   // 填充全图：整张图涂成遮罩 + 整图上传
    let fillWholeMask = null     // 选中填充全图时临时铺上的整图遮罩 { stroke, backup }
    let seedvrArmed = false      // 高清修复：SeedVR2 原尺寸修复
    let upscaleArmed = false     // 放大：输出长宽各 2 倍
    let aiRangeEl = null         // AI 返回后「改范围」：调整贴回遮罩，用同一张返回图重新贴回
    // 改范围编辑中的状态：{ patch, snapshot: { maskStrokes, sourceStrokes, eraseStrokes } }
    // patch.repasteHidden 为真时暂时不显示这次 AI 结果，露出原图和红色遮罩方便调整。
    let aiRepaste = null
    let aiResultDlg = null
    let aiResultViewEl = null
    let aiResultCanvasEl = null
    let aiResultMetaEl = null
    let aiResultBgEl = null
    let aiResultMaskEl = null
    let aiResultSplitEl = null
    let aiResultBaseTabEl = null
    let aiResultMaskTabEl = null
    let aiResultResultTabEl = null
    let aiResultZoomInEl = null
    let aiResultZoomOutEl = null
    let aiResultZoomFitEl = null
    let aiResultZoomValEl = null
    let aiResultTitleEl = null
    let aiViewMode = 'result'    // 当前查看的是「发送图 / 遮罩 / AI 返回图」
    let aiViewState = null       // { image, mask, base, width, height, overlay }
    let aiViewFor = null         // 当前查看窗口对应哪一份返回图（云端 / 本地，解码中也算）
    let aiViewSeq = 0            // 关闭 / 重开竞态保护
    let aiViewZoom = 0           // 0 = 适应窗口；否则是相对原图的放大倍数（1 = 100%）
    let aiViewPan = null         // 放大后拖动平移的起点
    let aiViewSplit = 0.5        // 「对比原图」分隔线位置（0~1，左半边是原图）
    let aiViewSplitDrag = false  // 正在拖动分隔线
    let aiViewDrawRaf = 0        // 拖动时分隔线重绘合并到下一帧
    // 统一的「应用前」对比：每次真正写入画面之前保存一份当前完整画面（底图 + 已应用结果），
    // 按应用顺序放进列表；撤销一次应用就弹掉对应快照，按住空格始终显示顶部（最近一次应用前）。
    let applyCompareStack = []
    let applyCompareHold = false // 正按住空格显示应用前

    // 本地 AI（ComfyUI：Flux Fill / Qwen-Image 2.1 / SD Inpainting）
    let aiLocalEl = null
    let aiLocalSetEl = null
    let aiLocalStartEl = null
    let aiLocalLogBtnEl = null
    // 操作条上的本地 AI 步数选择（第二行，仅本地模式显示）
    let aiStepFieldEl = null
    let aiStepEl = null
    let aiStepSaving = false
    let aiLocalDlg = null
    let aiLocalHelpDlg = null
    let aiLocalTipEl = null
    let aiLocalTipBtnEl = null
    let aiLocalDirEl = null
    let aiLocalUrlEl = null
    let aiLocalUnetEl = null
    let aiLocalClipEl = null
    let aiLocalT5El = null
    let aiLocalVaeEl = null
    let aiLocalStepsEl = null
    let aiLocalStepListEl = null
    let aiLocalGuidanceEl = null
    let aiLocalMaxSideEl = null
    let aiLocalSeedEl = null
    let aiLocalNegativeEl = null
    let aiLocalAutoStartEl = null
    let aiLocalPresetEl = null
    let aiLocalPresetNoteEl = null
    let aiLocalPresetResetEl = null
    let aiLocalArchEl = null
    let aiLocalCheckpointEl = null
    let aiLocalLoaderEl = null
    let aiLocalTurboEl = null
    let aiLocalTurboRowEl = null
    let aiLocalTextCpuEl = null
    let aiLocalLowvramEl = null
    let aiLocalUpscaleEl = null
    let aiLocalUpscaleNoteEl = null
    // 放大策略行（第三行）与它绑定的模型提示
    let aiStrategyRowEl = null
    let aiStrategyModelEl = null
    let aiStrategyRunEl = null
    const aiStrategyBtnEls = {}
    let aiLocalSeedvrModelEl = null
    let aiLocalSeedvrVaeEl = null
    let aiLocalSeedvrNoteEl = null
    // 最近一次读到的本地模型列表（设置面板给 SeedVR2 字段做“是否已安装”的提示）
    let localModelLists = { unets: [], vaes: [], dirs: {} }
    let aiLocalReadyEl = null
    // 本地模型缺失弹框：同一次缺失只自动弹一次，避免每次检查都打断操作
    let aiMissingDlg = null
    let aiMissingListEl = null
    let aiMissingIntroEl = null
    let aiMissingShownKey = ''
    let missingItems = []
    let aiLocalFluxModelsEl = null
    let aiLocalQwenModelsEl = null
    let aiLocalQwenUnetEl = null
    let aiLocalQwenClipEl = null
    let aiLocalQwenVaeEl = null
    let aiLocalPromptNoteEl = null
    let aiLocalSdModelEl = null
    let aiLocalStatusEl = null
    let aiLocalDlgStatusEl = null
    let aiLocalLogDlg = null
    let aiLocalLogTextEl = null
    let aiLocalLogMetaEl = null
    let aiLocalLogNoteEl = null
    let aiLocalLogAutoEl = null
    let aiLocalLogTimer = 0
    let localCfg = null
    let localCfgLoaded = false
    let localFormReady = false // 设置弹窗的表单是否已按配置回填（没打开过时按已保存配置检查）
    let localCfgSeq = 0
    // 最近一次套用的内置方案：改模型 / 引导 / 最长边后下拉会变成「自定义」，重置仍能找回它
    let lastLocalPresetId = ''
    // 用户主动选了「自定义（手动填写）」：保持自定义，不再自动回弹到匹配的内置方案，
    // 同时解锁「模型类型 / 加载方式 / Turbo」三项（方案选中时它们是锁住的）
    let localCustomPreset = false
    let localStatus = { state: 'stopped', running: false, starting: false, managed: false, pid: 0 }
    let localStartPending = false
    let localWatchTimer = 0

    const el = (id) => document.getElementById(id)
    const info = (msg) => { if (hook && hook.info) hook.info(msg) }

    function clampNum(v, lo, hi, def) {
        const n = Math.round(Number(v))
        return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def
    }
    function brushPx() {
        return clampNum(brushEl && brushEl.value, BRUSH_MIN, BRUSH_MAX, BRUSH_DEF)
    }
    function setStatus(text) {
        if (!statusEl) return
        statusEl.textContent = text
        // 操作条状态固定宽度、超出显示省略号；完整内容放 title，悬停可看全文
        statusEl.title = text || ''
    }

    // ===== 路径与格式（与水印保存保持一致） =====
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
        return splitPath(p).name.replace(/\.[^.]*$/, '') || 'inpaint'
    }
    function extName(p) {
        const n = splitPath(p).name
        const i = n.lastIndexOf('.')
        return i === -1 ? '' : n.slice(i + 1).toLowerCase()
    }
    // 尽量沿用原格式；canvas 不便编码的格式统一输出 PNG，RAW 输出 JPG
    function outputExt(p) {
        const e = extName(p)
        if (e === 'jpg' || e === 'jpeg') return 'jpg'
        if (e === 'png') return 'png'
        if (e === 'webp') return 'webp'
        if (RAW_EXT.includes(e)) return 'jpg'
        return 'png'
    }
    function canvasToBytes(canvas, mime, quality) {
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (!blob) { reject(new Error('图片编码失败')); return }
                blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject)
            }, mime, quality)
        })
    }
    function asBytes(v) {
        if (!v) return null
        if (v instanceof Uint8Array) return v
        if (v instanceof ArrayBuffer) return new Uint8Array(v)
        if (v.type === 'Buffer' && Array.isArray(v.data)) return new Uint8Array(v.data)
        if (Array.isArray(v)) return new Uint8Array(v)
        return null
    }

    // ===== 配置记忆 =====
    function capturePromptInput() {
        if (!aiPromptEl) return
        aiPromptValues[aiPromptEngine] = aiPromptEl.value
        aiPromptStored[aiPromptEngine] = true
    }
    function saveCfg() {
        try {
            capturePromptInput()
            localStorage.setItem(CFG_KEY, JSON.stringify({
                brush: brushPx(),
                boost: boostOn,
                aiPrompt: aiPromptValues.cloud,
                aiPrompts: aiPromptValues,
                aiFull: !!(aiFullEl && aiFullEl.checked),
                translateMode: aiTranslateMode,
            }))
        } catch (e) { /* localStorage 不可用则忽略 */ }
        // AI 提示词 / 整图上传 / 翻译方式同步到共享配置（防抖，避免每敲一个字都写文件）
        queueSharedPrefsSave()
    }
    // 共享配置：只包含需要跨实例一致的 AI 相关项；笔刷大小等仍按实例保存在 localStorage
    function sharedPrefsPayload() {
        capturePromptInput()
        return {
            aiPrompts: { cloud: aiPromptValues.cloud, local: aiPromptValues.local },
            aiFull: !!(aiFullEl && aiFullEl.checked),
            translateMode: aiTranslateMode,
        }
    }
    // 把共享配置应用到当前界面；返回是否有变化
    function applySharedPrefs(p) {
        if (!p) return false
        let changed = false
        const aps = p.aiPrompts && typeof p.aiPrompts === 'object' ? p.aiPrompts : null
        if (aps) {
            for (const key of ['cloud', 'local']) {
                if (typeof aps[key] !== 'string') continue
                let v = aps[key]
                let stored = true
                if (key === 'local' && LEGACY_LOCAL_PROMPTS.includes(v.trim())) {
                    // 与 loadCfg 一致：旧默认提示词会生成人物/图案，清空后引导用户填写背景
                    v = ''
                    stored = false
                }
                if (aiPromptValues[key] !== v) {
                    aiPromptValues[key] = v
                    changed = true
                }
                aiPromptStored[key] = stored
            }
        }
        if (typeof p.aiFull === 'boolean' && aiFullEl && aiFullEl.checked !== p.aiFull) {
            aiFullEl.checked = p.aiFull
            changed = true
        }
        if (['auto', 'offline', 'ai'].includes(p.translateMode) && aiTranslateMode !== p.translateMode) {
            aiTranslateMode = p.translateMode
            changed = true
        }
        // 提示词历史由主进程维护（多开共用）：读到就整体替换，弹窗开着时同步刷新
        if (Array.isArray(p.aiPromptHistory)) {
            aiPromptHistory = p.aiPromptHistory
            if (isHistoryOpen()) renderPromptHistory()
        }
        if (changed) {
            syncTranslateModeSelects()
            updateTranslateButtonHint()
            updatePromptHint()
            updatePromptRow()
            if (aiPromptEl) aiPromptEl.value = aiPromptValues[aiPromptEngine] || defaultAiPrompt(aiPromptEngine)
        }
        return changed
    }
    function saveSharedPrefsNow(data) {
        if (!hook || !hook.invoke) return
        const serialized = JSON.stringify(data)
        if (serialized === sharedPrefSerialized) return
        let p
        try { p = hook.invoke({ type: 'inpaint-prefs-save', prefs: data }) } catch (e) { return }
        if (!p || typeof p.then !== 'function') return
        p.then((r) => {
            if (!r || !r.ok) return
            sharedPrefSerialized = serialized
            // 不回写界面：保存是异步的，回写可能把用户刚输入的新内容覆盖成上一版
        }).catch(() => { /* 主进程不可用：保留 localStorage 回退 */ })
    }
    function queueSharedPrefsSave() {
        if (!hook || !hook.invoke) return
        const data = sharedPrefsPayload()
        if (JSON.stringify(data) === sharedPrefSerialized) return
        sharedPrefPending = data
        if (sharedPrefTimer) clearTimeout(sharedPrefTimer)
        sharedPrefTimer = setTimeout(() => {
            sharedPrefTimer = null
            const pending = sharedPrefPending
            sharedPrefPending = null
            if (pending) saveSharedPrefsNow(pending)
        }, SHARED_PREF_SAVE_DELAY)
    }
    function flushSharedPrefs() {
        if (!sharedPrefTimer) return
        clearTimeout(sharedPrefTimer)
        sharedPrefTimer = null
        const pending = sharedPrefPending
        sharedPrefPending = null
        if (pending) saveSharedPrefsNow(pending)
    }
    // 读共享配置：升级后首次没有文件时，把当前值（localStorage / 主进程旧提示词）迁移过去
    function loadSharedPrefs() {
        if (!hook || !hook.invoke) return Promise.resolve(false)
        // 本实例还有没落盘的修改时以本地为准，避免读回旧文件把刚输入的内容覆盖
        if (sharedPrefTimer) {
            flushSharedPrefs()
            return Promise.resolve(false)
        }
        return hook.invoke({ type: 'inpaint-prefs-get' }).then((r) => {
            if (!r || !r.ok) return false
            if (!r.saved) {
                saveSharedPrefsNow({
                    aiPrompts: { cloud: aiPromptValues.cloud, local: aiPromptValues.local },
                    aiFull: !!(aiFullEl && aiFullEl.checked),
                    translateMode: aiTranslateMode,
                })
                return false
            }
            const changed = applySharedPrefs(r)
            // 以共享文件为准，避免保存回读时把界面上的默认提示词又写回去
            sharedPrefSerialized = JSON.stringify({
                aiPrompts: { cloud: aiPromptValues.cloud, local: aiPromptValues.local },
                aiFull: !!(aiFullEl && aiFullEl.checked),
                translateMode: aiTranslateMode,
            })
            return changed
        }).catch(() => false)
    }
    function loadCfg() {
        try {
            const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null')
            if (!o) return
            if (isFinite(o.brush)) brushEl.value = clampNum(o.brush, BRUSH_MIN, BRUSH_MAX, BRUSH_DEF)
            boostOn = o.boost === true
            const aps = o.aiPrompts && typeof o.aiPrompts === 'object' ? o.aiPrompts : null
            if (aps) {
                for (const key of ['cloud', 'local']) {
                    if (typeof aps[key] === 'string') {
                        const v = aps[key]
                        if (key === 'local' && LEGACY_LOCAL_PROMPTS.includes(v.trim())) {
                            // 旧默认提示词会生成人物/图案，清空后由占位提示引导填写背景
                            aiPromptValues.local = ''
                            aiPromptStored.local = false
                            continue
                        }
                        aiPromptValues[key] = v
                        aiPromptStored[key] = true
                    }
                }
            } else if (typeof o.aiPrompt === 'string') {
                // 兼容旧版本只有一条提示词的配置：作为云端提示词
                aiPromptValues.cloud = o.aiPrompt
                aiPromptStored.cloud = true
            }
            if (o.aiFull === true && aiFullEl) aiFullEl.checked = true
            if (['auto', 'offline', 'ai'].includes(o.translateMode)) aiTranslateMode = o.translateMode
            // AI 调用次数是「本次打开软件后」的统计，只放内存，不写入 localStorage，
            // 避免多实例各自缓存导致次数不一致。
        } catch (e) { /* 配置损坏则用默认值 */ }
    }

    // ===== AI 填充开关 / 设置 =====
    // 开关是图标按钮（图标内写 AI），用 aria-pressed + .on 表示状态，不再使用复选框
    function aiOn() {
        return !!(aiEl && aiEl.getAttribute('aria-pressed') === 'true')
    }
    function setAiButton(on) {
        if (!aiEl) return
        const label = on
            ? '云端 AI 填充（阿里云百炼）：已启用，点击关闭（图片会上传到云端）'
            : '云端 AI 填充（阿里云百炼）：已关闭，点击启用（图片会上传到云端，按张计费；需先在「AI 设置」填写 API Key）'
        aiEl.setAttribute('aria-pressed', on ? 'true' : 'false')
        aiEl.classList.toggle('on', !!on)
        aiEl.title = label
        aiEl.setAttribute('aria-label', label)
    }
    function localAiOn() {
        return !!(aiLocalEl && aiLocalEl.getAttribute('aria-pressed') === 'true')
    }
    function aiAnyOn() {
        return aiOn() || localAiOn()
    }
    function setLocalAiButton(on) {
        if (!aiLocalEl) return
        const label = on
            ? '本地 AI 填充：已启用，点击关闭（ComfyUI + Flux Fill / Qwen-Image 2.1）'
            : '本地 AI 填充（ComfyUI + Flux Fill / Qwen-Image 2.1）：已关闭，点击启用'
        aiLocalEl.setAttribute('aria-pressed', on ? 'true' : 'false')
        aiLocalEl.classList.toggle('on', !!on)
        aiLocalEl.title = label
        aiLocalEl.setAttribute('aria-label', label)
    }
    // 「AI 设置」里的「上传整张图片」是保存下来的默认值：普通「应用」时也把整张原图发给 AI，
    // 但仍然只重绘红色遮罩内的像素。操作条上的「填充全图」不受它影响，始终整图遮罩 + 整图上传。
    function aiFullOn() {
        return !!(aiFullEl && aiFullEl.checked)
    }
    // 本地 AI 在「查看」窗口里显示的名称（跟着当前模型类型）
    function localModelLabel() {
        const id = (localCfg && localCfg.workflow) || 'flux-fill-fp8'
        return localWorkflowName(id) || 'Flux Fill'
    }
    // ===== 本地 AI 步数：推荐值来自「配置方案」的 stepOptions =====
    // 每个模型方案只带 3 个推荐步数（Qwen 8/12/25、Flux 8/12/20、SD 15/25/35），
    // 不再为步数单独建相近方案；配置里是其它值时在下拉里临时补一项「自定义」。
    function stepOptionsFor(workflowId) {
        const id = workflowId || (localCfg && localCfg.workflow) || 'flux-fill-fp8'
        // 每个流程一套推荐步数：Turbo 只有固定的 8 步
        for (const p of localPresets()) {
            if (!p || p.workflow !== id) continue
            if (Array.isArray(p.stepOptions) && p.stepOptions.length) {
                return p.stepOptions
                    .map((v) => Math.round(Number(v)))
                    .filter((v) => Number.isFinite(v) && v > 0)
                    .sort((x, y) => x - y)
            }
        }
        // 兼容旧配置 / 自定义流程：退回到同架构方案的步数
        const meta = localWorkflowList().find((w) => w && w.id === id) || {}
        const a = meta.arch || 'flux'
        const list = []
        for (const p of localPresets()) {
            if (!p || (p.arch || 'flux') !== a) continue
            const v = Math.round(Number(p.steps))
            if (Number.isFinite(v) && v > 0 && !list.includes(v)) list.push(v)
        }
        if (list.length) return list.sort((x, y) => x - y)
        return LOCAL_AI_STEP_FALLBACK[a] || LOCAL_AI_STEP_FALLBACK.flux
    }
    function stepLabel(v) {
        if (v === 8) return '8 · 最快'
        if (v === 12) return '12 · 均衡'
        if (v === 15) return '15 · 快速'
        if (v === 20) return '20 · 精细'
        if (v === 25) return '25 · 质量'
        if (v === 35) return '35 · 高质量'
        return String(v)
    }
    // 操作条下拉：只显示当前模型类型的推荐步数；配置里是其它值时临时补一项
    let aiStepOptionsKey = ''
    function syncLocalStepsUi() {
        if (!aiStepEl) return
        const id = (localCfg && localCfg.workflow) || 'flux-fill-fp8'
        const turbo = !!(localCfg && localCfg.turbo)
        const list = stepOptionsFor(id)
        const key = id + ':' + list.join(',')
        if (key !== aiStepOptionsKey) {
            aiStepOptionsKey = key
            aiStepEl.innerHTML = ''
            for (const v of list) {
                const o = document.createElement('option')
                o.value = String(v)
                o.textContent = stepLabel(v)
                aiStepEl.appendChild(o)
            }
        }
        const steps = Math.max(1, Math.min(100, Math.round(Number(localCfg && localCfg.steps) || 20)))
        // 配置里是自定义步数（如 18）时补一个选项，避免下拉显示成别的值
        const old = aiStepEl.querySelector('option[data-custom="1"]')
        if (old) old.remove()
        if (!list.includes(steps)) {
            const o = document.createElement('option')
            o.value = String(steps)
            o.textContent = String(steps) + ' · 自定义'
            o.dataset.custom = '1'
            aiStepEl.appendChild(o)
        }
        aiStepEl.value = String(steps)
        aiStepEl.disabled = busy || aiStepSaving || turbo
        aiStepEl.title = turbo
            ? 'Turbo 固定 8 步（sigma 表来自 checkpoint），不能修改'
            : '本地 AI 采样步数（' + localModelLabel() + '）：' + list.join(' / ') +
                '，越少越快。修改后立即保存，下次应用生效（不用重启 ComfyUI）'
    }
    // 设置里的步数输入：datalist 跟着模型类型切换，只给推荐值（Turbo 只有 8）
    function updateStepDatalist() {
        if (!aiLocalStepListEl) return
        aiLocalStepListEl.innerHTML = ''
        for (const v of stepOptionsFor(localWorkflowId())) {
            const o = document.createElement('option')
            o.value = String(v)
            o.label = stepLabel(v)
            aiLocalStepListEl.appendChild(o)
        }
    }
    async function saveLocalSteps(value) {
        if (!aiStepEl || aiStepSaving) return
        // Turbo 的 8 步来自 checkpoint 的固定 sigma 表，改步数没有意义
        if (localCfg && localCfg.turbo) { syncLocalStepsUi(); return }
        const steps = Math.max(1, Math.min(100, Math.round(Number(value) || 0)))
        if (!steps) { syncLocalStepsUi(); return }
        if (localCfg && Number(localCfg.steps) === steps) return
        aiStepSaving = true
        aiStepEl.disabled = true
        try {
            // 只把 steps 合并进 comfyui.json，不动目录 / 模型等其它设置
            const r = await hook.invoke({ type: 'comfyui-config-save', steps })
            if (r && r.ok) {
                localCfg = r
                localCfgLoaded = true
                if (aiLocalStepsEl) aiLocalStepsEl.value = steps
                syncLocalStepsUi()
                info('本地 AI 步数已改为 ' + steps + '，下次应用生效')
            } else {
                syncLocalStepsUi()
                info('步数保存失败：' + ((r && r.err) || '未知错误'))
            }
        } catch (e) {
            syncLocalStepsUi()
            info('步数保存失败：' + ((e && e.message) || e))
        } finally {
            aiStepSaving = false
            if (aiStepEl) aiStepEl.disabled = busy || !!(localCfg && localCfg.turbo)
        }
    }
    // 当前模型架构对应的提示词配置（由主进程 comfyui.js 的 PROMPT_SPECS 下发，界面只读展示）
    function localPromptSpec(arch) {
        const a = arch || (localCfg && localCfg.arch) || 'flux'
        const all = localCfg && localCfg.promptSpecs
        const spec = all && all[a]
        if (spec && typeof spec === 'object') return spec
        return a === 'qwen' ? QWEN_PROMPT_FALLBACK : LOCAL_PROMPT_FALLBACK
    }
    function defaultAiPrompt(engine) {
        return engine === 'local' ? String(localPromptSpec().default || '') : AI_DEFAULT_PROMPT
    }
    // 本地提示词检查：空 → 必须填写；Flux / SD 只写 clean background → 会生成人物；
    // 写成“去掉球 / remove the ball”这类动作 → 没有交代内容，模型同样会自由发挥。
    // Qwen-Image 2.1 是编辑模型，check = 'none'：允许动作指令（去掉水印 / remove the watermark），只拦截空提示词。
    // 动作式提示词里的动词和「水印 / 文字 / logo」这类被移除的对象不属于「这里应该是什么」，
    // 检查内容词前先剥掉；否则「去除水印文字」会因为里面的「水」被当成内容词而放行，
    // Flux Fill 会把它当纯补全、生成一块和周围对不上的纹理（实测水印处留下明显补丁）。
    const LOCAL_PROMPT_ACTION_WORDS = /(remove|erase|delete|eliminate|get rid of|clean up|replace|fill|inpaint|paint over|把|将|去掉|移除|删除|擦除|抹掉|去除|清除|替换成|换成|填充为|补成)/gi
    const LOCAL_PROMPT_REMOVED_THINGS = /(water\s*marks?|watermarks?|logos?|texts?|lettering|letters?|captions?|stamps?|emblems?|icons?|水印|文字|字样|标识|标志|图标|印章|污渍|杂物)/gi
    function localPromptProblem(text) {
        const p = String(text || '').trim()
        if (!p) return 'empty'
        if (localPromptSpec().check === 'none') return ''
        // 先去掉「clean background」这类笼统说法再找具体名词，否则 background 里的 ground
        // 会被当成「地面」，让只写了 clean background 的提示词蒙混过关。
        const rest = p
            .replace(new RegExp(LOCAL_PROMPT_VAGUE.source, 'gi'), ' ')
            .replace(LOCAL_PROMPT_ACTION_WORDS, ' ')
            .replace(LOCAL_PROMPT_REMOVED_THINGS, ' ')
        if (LOCAL_PROMPT_CONTENT.test(rest)) return ''
        if (LOCAL_PROMPT_VAGUE.test(p)) return 'vague'
        if (LOCAL_PROMPT_ACTION.test(p)) return 'action'
        return ''
    }
    // 本地模式提示词必须写背景内容，输入框的占位提示和悬停说明跟着模型类型切换
    function updatePromptHint() {
        if (!aiPromptEl) return
        const local = aiPromptEngine === 'local'
        const spec = localPromptSpec()
        aiPromptEl.placeholder = local
            ? (spec.placeholder || LOCAL_PROMPT_FALLBACK.placeholder)
            : '云端 AI（阿里云百炼）：写这块区域应该变成什么样，例如 去掉水印并补成周围的墙面纹理；留空使用默认语句'
        aiPromptEl.title = local
            ? (spec.title || LOCAL_PROMPT_FALLBACK.title)
            : '云端 AI（阿里云百炼）：ROI 和提示词会上传到云端。千问没有遮罩输入，会重画整块 ROI，最后只贴回遮罩内；提示词按整块区域写，留空使用默认语句'
        if (aiPromptLabelEl) {
            aiPromptLabelEl.textContent = local ? 'AI 提示词（本地）' : 'AI 提示词（云端）'
        }
        // 选了参考图后补一句编号说明：多图输入按数组顺序是图1 = ROI、图2 = 参考图
        if (aiRef && aiRef.bytes) {
            aiPromptEl.title += '；已选参考图：图1 = ROI，图2 = 参考图，提示词里用「图2」指代它'
        }
    }
    // ===== 提示词翻译方式（默认词库 + MyMemory，可选离线或百炼 AI）=====
    function translateModeSelects() {
        return Array.prototype.slice.call(document.querySelectorAll('.ai-translate-mode'))
    }
    function syncTranslateModeSelects() {
        for (const sel of translateModeSelects()) {
            if (sel.value !== aiTranslateMode) sel.value = aiTranslateMode
        }
    }
    function updateTranslateButtonHint() {
        if (!aiPromptTranslateEl) return
        aiPromptTranslateEl.title = aiTranslateMode === 'offline'
            ? '把提示词翻译成英文：只用内置词库，完全离线、不联网（只覆盖常见背景词）'
            : aiTranslateMode === 'ai'
                ? '把提示词翻译成英文：使用「AI 设置」里的百炼 API Key，质量最好；只发送提示词文字'
                : '把提示词翻译成英文：优先内置词库，长句用 MyMemory 免费网页翻译（无需 Key，只发送提示词文字、不上传图片）'
    }
    function setTranslateModeFromSelect(sel) {
        const v = sel && ['auto', 'offline', 'ai'].includes(sel.value) ? sel.value : 'auto'
        aiTranslateMode = v
        syncTranslateModeSelects()
        updateTranslateButtonHint()
        saveCfg()
    }
    function translateSourceLabel(source) {
        if (source === 'glossary') return '方式：内置词库（离线）'
        if (source === 'mymemory') return '方式：MyMemory 网页翻译（只发送了提示词文字，未上传图片）'
        if (source === 'glossary-partial') return '方式：内置词库（只翻译了能识别的部分）'
        if (source === 'ai') return '方式：百炼 AI（只发送了提示词文字，未上传图片）'
        return ''
    }
    // 翻译结果先在新窗口里对照确认：左边原文只读，右边英文可改，点「应用」才写回提示词
    function openTranslateDialog(src, dst, source, note) {
        if (!aiTranslateDlg) return
        const first = aiTranslateDlg.classList.contains('hidden')
        if (aiTranslateSrcEl) aiTranslateSrcEl.value = src
        if (aiTranslateDstEl) aiTranslateDstEl.value = dst
        if (aiTranslateModeEl) aiTranslateModeEl.value = aiTranslateMode
        if (aiTranslateNoteEl) {
            const label = translateSourceLabel(source)
            aiTranslateNoteEl.textContent = '请对照确认译文；英文可以直接修改，点「应用」后写回提示词。' + (label ? ' ' + label : '')
        }
        if (aiTranslateStatusEl) aiTranslateStatusEl.textContent = note || ''
        aiTranslateDlg.classList.remove('hidden')
        // 只有第一次打开时抢焦点；在弹窗里重新翻译时不要打断输入
        if (first) {
            setTimeout(() => {
                try {
                    aiTranslateDstEl.focus()
                    aiTranslateDstEl.setSelectionRange(0, 0)
                } catch (e) { /* 忽略 */ }
            }, 0)
        }
    }
    function closeTranslateDialog() {
        // 关闭时让还在路上的翻译结果作废，避免关掉后又被重新弹出
        aiTranslateSeq++
        setTranslateBusy(false)
        if (aiTranslateDlg) aiTranslateDlg.classList.add('hidden')
    }
    function applyTranslatedPrompt() {
        if (!aiPromptEl || !aiTranslateDstEl || aiTranslateBusy) return
        const text = String(aiTranslateDstEl.value || '').trim()
        if (!text) {
            if (aiTranslateStatusEl) aiTranslateStatusEl.textContent = '英文提示词不能为空'
            return
        }
        aiPromptEl.value = text
        saveCfg()
        closeTranslateDialog()
        info('已应用英文提示词，可继续修改')
        setStatus('提示词已替换为英文')
    }
    // 翻译中禁用「EN」、翻译方式和「重新翻译」，避免并发请求互相覆盖
    function setTranslateBusy(on) {
        aiTranslateBusy = !!on
        if (aiPromptTranslateEl) {
            aiPromptTranslateEl.disabled = !!on || busy
            aiPromptTranslateEl.textContent = on ? '…' : 'EN'
        }
        if (aiTranslateRetryEl) aiTranslateRetryEl.disabled = !!on || busy
        if (aiTranslateModeEl) aiTranslateModeEl.disabled = !!on || busy
        const applyBtn = document.getElementById('ai-translate-apply')
        const cancelBtn = document.getElementById('ai-translate-cancel')
        if (applyBtn) applyBtn.disabled = !!on || busy
        if (cancelBtn) cancelBtn.disabled = !!on || busy
    }
    // 「EN」：按当前方式把提示词翻成英文（只发送提示词文字，不上传图片），
    // 结果先弹窗对照确认，点「应用」才写回输入框。默认不依赖 API Key。
    // fromDialog 为 true 时表示在确认框里换方式 / 点「重新翻译」，只更新弹窗内容。
    async function translatePrompt(fromDialog) {
        if (!aiPromptEl || aiTranslateBusy || busy) return
        const text = String((fromDialog && aiTranslateSrcEl ? aiTranslateSrcEl.value : aiPromptEl.value) || '').trim()
        const report = (msg) => {
            if (fromDialog && aiTranslateStatusEl) aiTranslateStatusEl.textContent = msg
            else info(msg)
        }
        if (!text) {
            report('请先填写要翻译的提示词')
            if (!fromDialog) {
                try { aiPromptEl.focus() } catch (e) { /* 忽略 */ }
            }
            return
        }
        if (!/[\u4e00-\u9fff]/.test(text)) {
            report('提示词里没有中文，不需要翻译')
            return
        }
        if (!hook || !hook.invoke) return
        const seq = ++aiTranslateSeq
        setTranslateBusy(true)
        setStatus('正在翻译提示词…')
        if (fromDialog && aiTranslateStatusEl) aiTranslateStatusEl.textContent = '正在重新翻译…'
        try {
            const r = await hook.invoke({ type: 'ai-translate', text, mode: aiTranslateMode })
            if (seq !== aiTranslateSeq) return
            if (r && r.ok && r.text) {
                setStatus('已生成英文译文，请确认')
                openTranslateDialog(text, r.text, r.source, r.note)
            } else {
                const msg = (r && r.err) || '翻译失败，请重试'
                if (fromDialog) {
                    report(msg)
                } else {
                    // 首次翻译失败也打开确认框，方便直接换一种翻译方式再试
                    openTranslateDialog(text, '', '', msg)
                }
                setStatus('翻译失败，可换一种翻译方式或手写英文')
            }
        } catch (e) {
            if (seq !== aiTranslateSeq) return
            const msg = '翻译失败：' + ((e && e.message) || e)
            if (fromDialog) {
                report(msg)
            } else {
                openTranslateDialog(text, '', '', msg)
            }
            setStatus('翻译失败，可换一种翻译方式或手写英文')
        } finally {
            if (seq === aiTranslateSeq) setTranslateBusy(false)
        }
    }
    // 提示词输入框当前显示哪个引擎的语句：切换引擎时把旧内容存起来，再换出另一条
    function switchPromptEngine(engine) {
        const next = engine === 'local' ? 'local' : 'cloud'
        if (aiPromptEl && aiPromptEngine !== next) {
            aiPromptValues[aiPromptEngine] = aiPromptEl.value
            aiPromptStored[aiPromptEngine] = true
            aiPromptEngine = next
            aiPromptEl.value = aiPromptValues[next] || defaultAiPrompt(next)
            saveCfg()
        } else {
            aiPromptEngine = next
        }
        updatePromptHint()
    }
    // 提示词为空时回填内置默认语句；配置里的旧提示词由 refreshAiConfig 做升级兼容。
    // 输入框内容由 saveCfg 持久化到 localStorage，重置按钮也走这里。
    function ensureAiPrompt(engine) {
        const e = engine || aiPromptEngine
        if (!aiPromptEl) return
        if (e !== aiPromptEngine) {
            aiPromptValues[e] = aiPromptValues[e] || defaultAiPrompt(e)
            return
        }
        if (!aiPromptEl.value.trim()) {
            aiPromptEl.value = defaultAiPrompt(e)
        }
    }
    function currentAiPrompt(engine) {
        const e = engine || aiPromptEngine
        if (e === aiPromptEngine) {
            const v = aiPromptEl ? aiPromptEl.value.trim() : ''
            return v || defaultAiPrompt(e)
        }
        return String(aiPromptValues[e] || '').trim() || defaultAiPrompt(e)
    }

    // ===== 提示词历史：实际用过的提示词（去重、按最后使用时间倒序）=====
    // 模型键与共享配置一致：cloud = 云端；flux / qwen / sd = 本地三种模型。
    // 同一句话在不同模型上用过只保留一条，各自记最后使用时间，方便「只看当前模型」筛选。
    function promptModelKey(isLocal) {
        if (!isLocal) return 'cloud'
        const a = (localCfg && localCfg.arch) || 'flux'
        return a === 'qwen' ? 'qwen' : a === 'sd' ? 'sd' : 'flux'
    }
    function currentPromptModel() {
        return promptModelKey(localAiOn())
    }
    function promptModelLabel(key) {
        if (key === 'cloud') return '云端 ' + ((aiCfg && aiCfg.model) || 'qwen-image-2.1-turbo')
        if (key === 'qwen') return '本地 Qwen-Image 2.1'
        if (key === 'sd') return '本地 SD / SDXL Inpainting'
        if (key === 'flux') return '本地 Flux Fill'
        return key || '未知模型'
    }
    function promptModelShort(key) {
        if (key === 'cloud') return '云端'
        if (key === 'qwen') return 'Qwen-Image 2.1'
        if (key === 'sd') return 'SD / SDXL'
        if (key === 'flux') return 'Flux Fill'
        return key || '未知'
    }
    // 与服务端 promptKey 保持一致：忽略首尾 / 连续空白与英文大小写
    function promptHistoryKey(v) {
        return String(v || '').trim().replace(/\s+/g, ' ').toLowerCase()
    }
    function formatHistoryTime(ts) {
        const t = Number(ts)
        if (!Number.isFinite(t) || t <= 0) return ''
        const d = new Date(t)
        if (!Number.isFinite(d.getTime())) return ''
        const now = new Date()
        const pad = (n) => (n < 10 ? '0' : '') + n
        const hm = pad(d.getHours()) + ':' + pad(d.getMinutes())
        if (d.toDateString() === now.toDateString()) return '今天 ' + hm
        const yesterday = new Date(now.getTime() - 86400000)
        if (d.toDateString() === yesterday.toDateString()) return '昨天 ' + hm
        if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + hm
        return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
    }
    function historySubText(e) {
        const used = ['cloud', 'flux', 'qwen', 'sd']
            .filter((m) => e.models && e.models[m])
            .map(promptModelShort)
        const when = formatHistoryTime(e.last)
        const parts = []
        if (when) parts.push('最后使用 ' + when)
        if (used.length) parts.push(used.join(' / '))
        return parts.join(' · ')
    }
    function sortedPromptHistory() {
        return aiPromptHistory.slice().sort((a, b) => (b.last || 0) - (a.last || 0))
    }
    function visiblePromptHistory() {
        const list = sortedPromptHistory()
        if (!aiHistoryFilterCurrent) return list
        const model = currentPromptModel()
        return list.filter((e) => e.models && e.models[model])
    }
    // 常用提示词按当前模型筛选：编辑模型（云端 / Qwen）用动作指令，
    // Flux / SD 用「这里应该是什么」的正向描述，避免点了预设又被提示词检查拦下。
    function presetText(preset, model) {
        if (!preset) return ''
        const t = preset.text
        if (typeof t === 'string') return t
        return (t && (t[model] || t.default)) || ''
    }
    function visiblePromptPresets() {
        const model = currentPromptModel()
        return PROMPT_PRESETS.filter((p) => !p.models || p.models.indexOf(model) >= 0)
    }
    function renderPromptPresets() {
        if (!aiHistoryPresetsEl) return
        const model = currentPromptModel()
        const list = visiblePromptPresets()
        aiHistoryPresetsEl.textContent = ''
        if (!list.length) {
            const empty = document.createElement('div')
            empty.className = 'ai-history-empty'
            empty.textContent = '当前模型没有可用的常用提示词'
            aiHistoryPresetsEl.appendChild(empty)
            return
        }
        for (const p of list) {
            const text = presetText(p, model)
            const row = document.createElement('div')
            row.className = 'ai-history-item ai-preset-item'
            row.setAttribute('role', 'listitem')
            row.tabIndex = 0
            // 只显示名称，完整提示词放到 title，鼠标悬停即可查看，避免整条内容占满弹框
            row.title = '点击填入：' + text
            const label = document.createElement('span')
            label.className = 'ai-preset-label'
            label.textContent = p.label
            row.appendChild(label)
            row.addEventListener('click', () => {
                fillPromptText(text, '已填入常用提示词「' + p.label + '」，可修改后点「应用」')
            })
            row.addEventListener('keydown', (ev) => {
                if (ev.key !== 'Enter' && ev.key !== ' ') return
                ev.preventDefault()
                fillPromptText(text, '已填入常用提示词「' + p.label + '」，可修改后点「应用」')
            })
            aiHistoryPresetsEl.appendChild(row)
        }
    }
    function updateHistoryFilterBtn() {
        if (!aiHistoryFilterEl) return
        const model = currentPromptModel()
        aiHistoryFilterEl.classList.toggle('on', aiHistoryFilterCurrent)
        aiHistoryFilterEl.setAttribute('aria-pressed', aiHistoryFilterCurrent ? 'true' : 'false')
        aiHistoryFilterEl.title = aiHistoryFilterCurrent
            ? '当前只显示「' + promptModelLabel(model) + '」用过的提示词；再点一次显示全部模型'
            : '只显示「' + promptModelLabel(model) + '」用过的提示词'
    }
    function renderPromptHistory() {
        renderPromptPresets()
        if (!aiHistoryListEl) return
        const model = currentPromptModel()
        const all = sortedPromptHistory()
        const list = visiblePromptHistory()
        if (aiHistoryMetaEl) {
            aiHistoryMetaEl.textContent = aiHistoryFilterCurrent
                ? promptModelLabel(model) + ' · ' + list.length + ' / ' + all.length + ' 条'
                : '共 ' + all.length + ' 条 · 当前模型：' + promptModelLabel(model)
        }
        updateHistoryFilterBtn()
        aiHistoryListEl.textContent = ''
        if (!list.length) {
            const empty = document.createElement('div')
            empty.className = 'ai-history-empty'
            empty.textContent = aiHistoryFilterCurrent
                ? '当前模型还没有用过的提示词，点「只看当前模型」可查看全部'
                : '还没有用过的提示词，执行一次 AI 填充后会自动记录在这里'
            aiHistoryListEl.appendChild(empty)
            return
        }
        for (const e of list) {
            const usedByCurrent = !!(e.models && e.models[model])
            const row = document.createElement('div')
            row.className = 'ai-history-item' + (usedByCurrent ? ' cur' : '')
            row.setAttribute('role', 'listitem')
            row.tabIndex = 0
            row.title = '点击填入这条提示词'
            const del = document.createElement('button')
            del.type = 'button'
            del.className = 'btn ai-history-del'
            del.textContent = '删除'
            del.title = '从历史中删除这条提示词（不影响输入框里当前的内容）'
            del.addEventListener('click', (ev) => {
                ev.stopPropagation()
                deletePromptHistory(e.key)
            })
            const text = document.createElement('div')
            text.className = 'ai-history-text'
            text.textContent = e.text
            const sub = document.createElement('div')
            sub.className = 'ai-history-sub'
            sub.textContent = historySubText(e)
            row.appendChild(del)
            row.appendChild(text)
            row.appendChild(sub)
            row.addEventListener('click', () => fillPromptFromHistory(e))
            row.addEventListener('keydown', (ev) => {
                // 删除按钮自己处理 Enter / 空格（并会 stopPropagation 点击），不要把按键当成「填入」
                if (ev.target !== row) return
                if (ev.key !== 'Enter' && ev.key !== ' ') return
                ev.preventDefault()
                fillPromptFromHistory(e)
            })
            aiHistoryListEl.appendChild(row)
        }
    }
    function isHistoryOpen() {
        return !!(aiHistoryDlg && !aiHistoryDlg.classList.contains('hidden'))
    }
    function openPromptHistory() {
        if (!aiHistoryDlg) return
        aiHistoryReturnFocus = document.activeElement
        // 每次打开都默认只看当前模型，避免别的模型的历史混在一起
        aiHistoryFilterCurrent = true
        renderPromptHistory()
        aiHistoryDlg.classList.remove('hidden')
        setTimeout(() => {
            if (!isHistoryOpen() || !aiHistoryCloseEl) return
            try { aiHistoryCloseEl.focus() } catch (e) { /* 忽略 */ }
        }, 0)
    }
    function closePromptHistory() {
        if (!isHistoryOpen()) return
        aiHistoryDlg.classList.add('hidden')
        const back = aiHistoryReturnFocus
        aiHistoryReturnFocus = null
        if (back && typeof back.focus === 'function') {
            try { back.focus() } catch (e) { /* 忽略 */ }
        }
    }
    function fillPromptText(text, msg) {
        if (!aiPromptEl || !text) return
        aiPromptEl.value = text
        // 和手动输入一样同步到 localStorage / 共享配置
        saveCfg()
        updatePromptHint()
        closePromptHistory()
        info(msg || '已填入提示词，可修改后点「应用」')
        try { aiPromptEl.focus() } catch (err) { /* 忽略 */ }
    }
    function fillPromptFromHistory(e) {
        if (!e || !e.text) return
        fillPromptText(e.text, '已填入历史提示词，可修改后点「应用」')
    }
    // 记录本次实际使用的提示词（包括自动回填的默认语句）：先更新内存让弹窗立即可见，
    // 再以主进程返回的完整历史为准（多开时另一实例可能同时写入）
    function recordPromptHistory(text, model) {
        const v = String(text || '').trim()
        if (!v) return
        const key = promptHistoryKey(v)
        const now = Date.now()
        let item = aiPromptHistory.find((e) => e.key === key)
        if (!item) {
            item = { text: v, key, last: now, models: {} }
            aiPromptHistory.push(item)
        }
        item.text = v
        item.last = now
        if (model) item.models[model] = now
        aiPromptHistory = sortedPromptHistory().slice(0, 100)
        if (isHistoryOpen()) renderPromptHistory()
        if (!hook || !hook.invoke) return
        try {
            const p = hook.invoke({ type: 'inpaint-prefs-history-add', text: v, model: model || '' })
            if (!p || typeof p.then !== 'function') return
            p.then((r) => {
                if (!r || !r.ok || !Array.isArray(r.aiPromptHistory)) return
                aiPromptHistory = r.aiPromptHistory
                if (isHistoryOpen()) renderPromptHistory()
            }).catch(() => { /* 记录失败不影响填充 */ })
        } catch (e) { /* 忽略 */ }
    }
    function deletePromptHistory(key) {
        if (!key) return
        aiPromptHistory = aiPromptHistory.filter((e) => e.key !== key)
        if (isHistoryOpen()) renderPromptHistory()
        if (!hook || !hook.invoke) return
        try {
            const p = hook.invoke({ type: 'inpaint-prefs-history-del', key: key })
            if (!p || typeof p.then !== 'function') return
            p.then((r) => {
                if (r && r.ok && Array.isArray(r.aiPromptHistory)) aiPromptHistory = r.aiPromptHistory
                if (isHistoryOpen()) renderPromptHistory()
                if (r && r.ok) info('已删除这条提示词历史')
                else if (r && r.err) info(r.err)
            }).catch(() => { /* 忽略 */ })
        } catch (e) { /* 忽略 */ }
    }

    // 第二行的按钮只在对应模式开启时出现：云端齿轮跟云端 AI，本地齿轮 / 日志 / 步数 / 高清修复 / 放大跟本地 AI
    // （重启本地 AI 放在日志弹框里，不占操作条）
    function updateAiToolsVisibility() {
        if (aiSetEl) aiSetEl.classList.toggle('hidden', !aiOn())
        if (aiLocalSetEl) aiLocalSetEl.classList.toggle('hidden', !localAiOn())
        if (aiLocalLogBtnEl) aiLocalLogBtnEl.classList.toggle('hidden', !localAiOn())
        if (aiStepFieldEl) aiStepFieldEl.classList.toggle('hidden', !localAiOn())
        // 高清修复 保持原尺寸，不依赖放大模型；只有「放大」用这里的模型
        if (aiSeedvrEl) aiSeedvrEl.classList.toggle('hidden', !localAiOn())
        // 关闭本地 AI 时，依赖 ComfyUI 的选中动作一起取消，避免下次打开停在旧状态。
        // 高清修复和填充全图并存时，关掉本地 AI 后「填充全图」会变回 AI 填充整图，
        // 这时补铺整图遮罩，免得界面上没有可见范围。
        if (!localAiOn()) {
            if (seedvrArmed) {
                seedvrArmed = false
                if (fillWholeArmed && !fillWholeMask && aiAnyOn() && active) paintFullMask()
            }
            upscaleArmed = false
        }
        // 云端 / 本地都关掉时，「填充全图」也不再保持选中，并撤掉临时铺的整图遮罩
        if (!aiAnyOn()) {
            if (fillWholeArmed) removeFullMask()
            fillWholeArmed = false
        }
        if (aiUpscaleEl) aiUpscaleEl.classList.toggle('hidden', !localAiOn())
        syncArmedButtons()
        // 第三行「放大策略」只在「放大」选中时出现，平时不占操作条空间
        if (aiStrategyRowEl) aiStrategyRowEl.classList.toggle('hidden', !localAiOn() || !upscaleArmed)
        if (localAiOn()) syncUpscaleStrategy()
        if (localAiOn()) syncLocalStepsUi()
    }
    function updatePromptRow() {
        if (aiPromptRowEl) aiPromptRowEl.classList.toggle('hidden', !aiAnyOn())
        updateAiToolsVisibility()
        updateAiViewBtn()
        updateAiRefUi()
    }
    // ===== 参考图（云端 / 本地 Qwen-Image 共用一张）=====
    // 只在本轮填充有效：应用成功、清除、退出时释放；不写进配置，软件重启后回到没有参考图。
    function aiRefNameOf(p) {
        const s = String(p || '')
        const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
        return i >= 0 ? s.slice(i + 1) : s
    }
    function updateAiRefUi() {
        const has = !!(aiRef && aiRef.bytes && aiRef.bytes.length)
        if (aiRefEl) {
            // 选中后按钮本身换成缩略图（隐藏相框图标），不再在右侧多占一个缩略图
            aiRefEl.classList.toggle('has-ref', has)
            aiRefEl.setAttribute('aria-pressed', has ? 'true' : 'false')
            aiRefEl.title = has
                ? '参考图：' + aiRef.name + '（' + aiRef.width + '×' + aiRef.height + '）。点击可更换；提示词里用「图2」指代它，应用成功后自动清掉'
                : '参考图：选一张图作为人物 / 服装 / 风格参考（例如给人物换衣服时选衣服图）。云端和本地 Qwen-Image 2.1 可用，提示词里用「图2」指代它；应用成功后自动清掉'
        }
        if (aiRefThumbEl) {
            aiRefThumbEl.classList.toggle('hidden', !has)
            if (has) {
                aiRefThumbEl.src = aiRef.thumb
                aiRefThumbEl.title = aiRef.name + '（' + aiRef.width + '×' + aiRef.height + '）'
            } else {
                aiRefThumbEl.removeAttribute('src')
                aiRefThumbEl.title = ''
            }
        }
        if (aiRefClearEl) {
            aiRefClearEl.classList.toggle('hidden', !has)
            aiRefClearEl.disabled = !has || busy
        }
        updatePromptHint()
    }
    function clearAiRef(silent) {
        if (!aiRef) return
        aiRef = null
        updateAiRefUi()
        if (!silent) {
            info('已清除参考图')
            setStatus('参考图已清除')
        }
    }
    async function pickAiRefImage() {
        if (!active || busy || !hook || !hook.invoke) return
        const token = session
        let picked = null
        try { picked = await hook.invoke({ type: 'pick-ref-image' }) } catch (e) { picked = null }
        if (!active || token !== session) return
        if (!picked || picked.canceled || !picked.path) return
        // 参考图最终会压到长边 1536，但解码原文件仍要整块读进内存：过大的图先提示压缩
        let size = 0
        try { size = Number(await hook.invoke({ type: 'file-size', path: picked.path })) || 0 } catch (e) { size = 0 }
        if (!active || token !== session) return
        if (size > 50 * 1024 * 1024) {
            info('参考图文件超过 50MB，请先压缩或缩小后再选')
            return
        }
        let raw = null
        try { raw = asBytes(await hook.invoke({ type: 'read-file-bytes', path: picked.path })) } catch (e) { raw = null }
        if (!active || token !== session) return
        if (!raw || !raw.length) {
            info('参考图读取失败，请换一张图片')
            return
        }
        let bmp = null
        try { bmp = await decodeAiImage(new Blob([raw])) } catch (e) { bmp = null }
        if (!active || token !== session) return
        if (!bmp) {
            info('参考图无法解码，请换一张 JPG / PNG / WebP 图片')
            return
        }
        // 参考图只给模型看，不需要原图分辨率：长边压到 1536、铺白底（透明 PNG 不会变黑），
        // 转成 JPEG 减小上传体积，也避免本地模型把大图整张塞进显存。
        const maxSide = 1536
        const bw = bmp.width || bmp.naturalWidth || 0
        const bh = bmp.height || bmp.naturalHeight || 0
        const scale = Math.min(1, maxSide / Math.max(1, Math.max(bw, bh)))
        const w = Math.max(1, Math.round(bw * scale))
        const h = Math.max(1, Math.round(bh * scale))
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const cctx = c.getContext('2d')
        cctx.fillStyle = '#fff'
        cctx.fillRect(0, 0, w, h)
        cctx.drawImage(bmp, 0, 0, w, h)
        if (bmp.close) { try { bmp.close() } catch (e) { /* 忽略 */ } }
        let bytes = null
        try { bytes = await canvasToBytes(c, 'image/jpeg', 0.92) } catch (e) { bytes = null }
        if (!active || token !== session) return
        if (!bytes || !bytes.length) {
            info('参考图处理失败，请换一张图片')
            return
        }
        // 操作条缩略图：96px 以内的小图，直接转 data URL，避免额外持有原图引用
        const ts = Math.min(1, 96 / Math.max(1, Math.max(bw, bh)))
        const tw = Math.max(1, Math.round(bw * ts))
        const th = Math.max(1, Math.round(bh * ts))
        const tc = document.createElement('canvas')
        tc.width = tw
        tc.height = th
        const tctx = tc.getContext('2d')
        tctx.fillStyle = '#fff'
        tctx.fillRect(0, 0, tw, th)
        tctx.drawImage(c, 0, 0, tw, th)
        aiRef = {
            name: aiRefNameOf(picked.path),
            path: picked.path,
            bytes,
            mime: 'image/jpeg',
            width: w,
            height: h,
            thumb: tc.toDataURL('image/jpeg', 0.72),
        }
        updateAiRefUi()
        info('已添加参考图：' + aiRef.name + '（提示词里用「图2」指代它，应用成功后自动清掉）')
        setStatus('已添加参考图，点「应用」时一起发送')
    }
    function hasAiView() {
        return !!(currentAiView() && currentAiView().bytes && currentAiView().bytes.length)
    }
    // 当前模式对应的返回图：云端 / 本地分开保存，切换模式时显示各自的最近一次结果。
    // 没开 AI 时也能看上次的结果：两份都在就取时间较新的那份，只有一份就直接用。
    function latestAiView() {
        const local = aiViews.local
        const cloud = aiViews.cloud
        if (!local) return cloud
        if (!cloud) return local
        return (Number(cloud.at) || 0) > (Number(local.at) || 0) ? cloud : local
    }
    function currentAiView() {
        if (localAiOn()) return aiViews.local || aiViews.cloud || null
        if (aiOn()) return aiViews.cloud || aiViews.local || null
        return latestAiView()
    }
    // 「查看」只要磁盘里有上次的返回图就显示，不要求本次开启 AI；
    // 切到某个 AI 模式时优先显示该模式的结果（没有就退回另一份）。
    function updateAiViewBtn() {
        if (!aiViewEl) return
        const v = currentAiView()
        const has = !!(v && v.bytes && v.bytes.length)
        // 切换云端 / 本地后，已打开的窗口还停在上一次的模式上：直接关掉，避免看到错位的遮罩
        if (aiResultDlg && !aiResultDlg.classList.contains('hidden') && aiViewFor !== v) {
            closeAiResultView()
        }
        aiViewEl.classList.toggle('hidden', !has)
        aiViewEl.disabled = !has
        // 保存返回图放在「查看」窗口里，这里只同步窗口内按钮的可用状态
        const resultSaveEl = el('ai-result-save')
        if (resultSaveEl) resultSaveEl.disabled = !has || busy
        if (has) {
            aiViewEl.title = v.kind === 'enhance'
                ? '查看本次「' + (v.label || '处理') + '」的' +
                    (v.region ? '区域结果与处理前对比' : '整图结果与处理前对比') +
                    '（' + v.width + '×' + v.height + '；拖动竖线查看差异）'
                : '查看上次' + (v.engine === 'local' ? '本地' : '云端') +
                    ' AI 的发送图、遮罩和返回图（返回 ' + v.width + '×' + v.height +
                    '，不参与合成；可叠加红色遮罩检查阴影 / 接缝）'
        }
    }
    // 上次 AI 返回图：进入填充时从磁盘读回，没执行 AI 也能点「查看」
    async function loadAiViews(token) {
        if (!hook || !hook.invoke || !file) return
        let r = null
        try {
            r = await hook.invoke({ type: 'inpaint-ai-view-get', path: file })
        } catch (e) {
            return
        }
        if (!active || token !== session) return
        const views = r && r.views
        if (!views) return
        for (const engine of ['cloud', 'local']) {
            const v = views[engine]
            if (v && v.bytes && v.bytes.length && !aiViews[engine]) aiViews[engine] = v
        }
        updateAiViewBtn()
    }
    function persistAiView(engine, view) {
        if (!hook || !hook.invoke || !file) return
        try {
            const msg = { type: 'inpaint-ai-view-save', path: file, view: Object.assign({}, view, { engine: engine }) }
            const r = hook.invoke(msg)
            if (r && typeof r.catch === 'function') r.catch(() => { /* 记录失败不影响本次查看 */ })
        } catch (e) { /* 忽略 */ }
    }
    function clearPersistedAiView(engine) {
        if (!hook || !hook.invoke || !file) return
        try {
            const r = hook.invoke({ type: 'inpaint-ai-view-clear', path: file, engine: engine || '' })
            if (r && typeof r.catch === 'function') r.catch(() => { /* 忽略 */ })
        } catch (e) { /* 忽略 */ }
    }
    function updateAiCount() {        const total = aiCallStats.success + aiCallStats.failed
        if (aiCountEl) {
            aiCountEl.textContent = '本次 AI 调用 ' + total + ' 次'
            aiCountEl.title = '本次打开软件后的 AI 调用：成功 ' + aiCallStats.success +
                ' 次，失败 ' + aiCallStats.failed + ' 次；关闭软件后清零。本地 AI 不计费，云端费用以服务商账单为准'
        }
        if (aiCountInfoEl) {
            aiCountInfoEl.textContent = '本次打开后 AI 调用：成功 ' + aiCallStats.success +
                ' 次 / 失败 ' + aiCallStats.failed + ' 次（关闭软件后清零）'
        }
    }
    function recordAiCall(ok) {
        if (ok) aiCallStats.success++
        else aiCallStats.failed++
        updateAiCount()
        saveCfg()
    }
    function aiStageLabel(stage) {
        if (stage === 'starting') return '启动本地 AI'
        if (stage === 'preparing') return '准备中'
        if (stage === 'uploading') return '上传中'
        if (stage === 'queued') return '排队中'
        if (stage === 'running') return '生成中'
        if (stage === 'downloading') return '下载中'
        return '处理中'
    }
    function renderAiProgress(elapsedMs) {
        if (!aiProgressTextEl) return
        const ms = isFinite(elapsedMs) ? elapsedMs : (Date.now() - aiProgressStart)
        const sec = Math.max(0, Math.round(ms / 1000))
        let label = aiStageLabel(aiProgressStage)
        // 有步数时显示「生成中 4/12 步」，让本地 AI 的等待有明确进展；
        // 不加百分比和省略号，避免第二行文字过长把布局挤出去
        if (aiProgressStage === 'running' && aiProgressSteps > 0) {
            label += ' ' + aiProgressStep + '/' + aiProgressSteps + ' 步'
        }
        aiProgressTextEl.textContent = label + '（' + sec + ' 秒）'
    }
    function startAiProgress(callId) {
        aiCallId = callId || ''
        aiProgressStage = 'uploading'
        aiProgressStart = Date.now()
        aiProgressStep = 0
        aiProgressSteps = 0
        if (aiProgressEl) aiProgressEl.classList.remove('hidden')
        renderAiProgress(0)
        if (aiProgressTimer) clearInterval(aiProgressTimer)
        aiProgressTimer = setInterval(() => {
            if (!aiProgressEl || aiProgressEl.classList.contains('hidden')) return
            renderAiProgress()
        }, 500)
    }
    function stopAiProgress() {
        if (aiProgressTimer) {
            clearInterval(aiProgressTimer)
            aiProgressTimer = null
        }
        aiCallId = ''
        aiProgressStep = 0
        aiProgressSteps = 0
        if (aiProgressEl) aiProgressEl.classList.add('hidden')
    }
    // 主进程在创建任务 / 排队 / 生成 / 下载阶段发来的进度；callId 防止旧请求覆盖新状态
    function handleAiProgress(p) {
        if (!p || !p.callId || p.callId !== aiCallId || !busy) return
        if (p.stage === 'done' || p.stage === 'error') return
        if (p.stage) aiProgressStage = p.stage
        if (isFinite(p.step) && isFinite(p.steps) && p.steps > 0) {
            aiProgressStep = Math.max(0, Math.min(p.steps, Math.round(p.step)))
            aiProgressSteps = Math.round(p.steps)
        }
        if (isFinite(p.elapsedMs)) aiProgressStart = Date.now() - p.elapsedMs
        renderAiProgress(p.elapsedMs)
    }
    function setAiDlgStatus(text, kind) {
        if (!aiDlgStatusEl) return
        aiDlgStatusEl.textContent = text || ''
        aiDlgStatusEl.className = 'ai-note' + (kind ? ' ' + kind : '')
    }
    // 读取主进程配置：只拿 hasKey / endpoint / model / prompt，Key 不进入渲染进程
    async function refreshAiConfig() {
        const seq = ++aiCfgSeq
        try {
            const r = await hook.invoke({ type: 'ai-inpaint-config-get' })
            if (seq !== aiCfgSeq) return aiReady
            if (r && r.ok) {
                aiCfg = r
                aiReady = !!r.hasKey
            } else {
                aiCfg = null
                aiReady = false
            }
        } catch (e) {
            if (seq === aiCfgSeq) {
                aiCfg = null
                aiReady = false
            }
        }
        aiCfgLoaded = true
        // 升级兼容：共享配置和 localStorage 里都还没有云端提示词时，用主进程配置里的旧提示词作为初始值
        if (!aiPromptStored.cloud && !aiPromptValues.cloud.trim() && aiCfg && aiCfg.prompt) {
            aiPromptValues.cloud = aiCfg.prompt
            if (aiPromptEngine === 'cloud' && aiPromptEl) aiPromptEl.value = aiCfg.prompt
        }
        aiPromptStored.cloud = true
        ensureAiPrompt('cloud')
        return aiReady
    }
    function updateAiStatus() {
        if (!active || busy) return
        if (aiRepaste) {
            if (altDown) setStatus('改范围：Alt 在 AI 模式下不选参考区域；直接涂抹增删红色遮罩')
            else setStatus('改范围：调整红色遮罩后点「重贴」；再点「改范围」取消')
            return
        }
        if (copyOn) {
            if (copySrc) {
                setStatus(altDown
                    ? '按住 Alt：点击画面重新选择复制区域'
                    : '复制：点击或 Enter 粘贴（方向键微调 1px，右键左右拖动旋转，Alt 重新选源）')
            } else {
                setStatus(altDown ? '按住 Alt：点击画面选择复制区域' : '复制：点击画面选择要复制的区域')
            }
            return
        }
        if (colorRangeOn && colorRangeArmed) {
            setStatus('点击画面取色（颜色范围）')
            return
        }
        if (eraseOn) {
            setStatus('擦除笔迹：参考（蓝）和移除（红）都会被擦掉')
            return
        }
        const armed = armedAction()
        if (armed) {
            setStatus(armed === 'upscale'
                ? '放大：已选中，选好策略后点「应用」或「开始放大」'
                : (armed === 'full'
                    ? '填充全图：已铺满整图遮罩，点「应用」开始（再点按钮可取消）'
                    : (armed === 'seedvr-full'
                        ? '高清修复：将处理整张图，点「应用」开始（再点按钮可取消）'
                        : (armed === 'seedvr'
                            ? (hasMaskInput()
                                ? '高清修复：只修复遮罩区域，点「应用」开始（再点按钮可取消）'
                                : '高清修复：请先涂红要修复的区域，或选中「填充全图」')
                            : armedActionName(armed) + '：已选中，点「应用」开始（再点按钮可取消）'))))
            return
        }
        if (localAiOn()) {
            if (localDirMissing()) setStatus('本地 AI：请先在「本地 AI 设置」选择 ComfyUI 目录')
            else if (localStatus.starting) setStatus('本地 AI：正在启动 ComfyUI…')
            else if (localStatus.running) setStatus('本地 AI 填充：涂抹后点应用')
            else setStatus('本地 AI 未运行，点电源按钮启动')
        } else if (aiOn()) {
            setStatus(aiReady ? '云端 AI 填充：涂抹后点应用（图片会上传到阿里云百炼）' : '云端 AI 填充：请先在「AI 设置」填写 API Key')
        } else if (colorRangeOn) {
            setStatus(brushMode === 'source' || altDown
                ? '涂抹相近颜色（参考，Alt 会替换旧参考）'
                : '涂抹相近颜色（移除）；按住 Alt 涂抹参考区域')
        } else {
            setStatus(brushMode === 'source'
                ? '涂抹参考区域（仅从这里取样）'
                : '涂抹要移除的区域；按住 Alt 涂抹参考区域（替换旧参考）')
        }
    }
    function setAltDown(down) {
        down = !!down
        if (altDown === down) return
        altDown = down
        if (!active) return
        if (!busy) {
            // 按下时给一处提示；松开恢复当前模式的状态文字
            if (down && copyOn) {
                setStatus('按住 Alt：点击画面重新选择复制区域')
            } else if (down && !eraseOn && !aiAnyOn()) {
                setStatus(brushMode === 'source'
                    ? '按住 Alt 涂抹参考区域（会替换之前的参考）'
                    : '按住 Alt：这一笔临时涂抹参考区域（会替换之前的参考）')
            } else {
                updateAiStatus()
            }
        }
        scheduleSync()
    }
    function fitBarSoon() {
        if (!active) return
        scheduleSync()
        // 第二行显示 / 隐藏会改变操作条高度，重新计算窗口留白
        if (window.requestAnimationFrame) requestAnimationFrame(fitBar)
        else setTimeout(fitBar, 0)
    }
    // 切换云端 AI：与本地 AI 互斥，AI 只使用红色移除遮罩，蓝色参考笔刷不参与重绘
    function setAiMode(on, persist) {
        if (!aiEl) return
        const was = aiOn()
        if (on && localAiOn()) setLocalAiButton(false)
        setAiButton(!!on)
        if (on) switchPromptEngine('cloud')
        updatePromptRow()
        if (aiOn() && aiCfgLoaded) ensureAiPrompt('cloud')
        if (aiOn()) {
            if (brushMode === 'source') setBrushMode('mask')
            if (active && !busy) {
                setStatus(aiReady ? '云端 AI 填充：涂抹后点应用（图片会上传到阿里云百炼）' : '云端 AI 填充：检查配置…')
                refreshAiConfig().then((ok) => {
                    if (active && !busy && aiOn()) {
                        setStatus(ok ? '云端 AI 填充：涂抹后点应用（图片会上传到阿里云百炼）' : '云端 AI 填充：请先在「AI 设置」填写 API Key')
                    }
                })
            } else {
                refreshAiConfig()
            }
        } else if (active && !busy && was) {
            updateAiStatus()
        }
        updateButtons()
        if (persist !== false) saveCfg()
        fitBarSoon()
    }
    // 切换本地 AI：自动把提示词切到英文默认语句，并检查 ComfyUI；没运行就直接启动
    function setLocalAiMode(on, persist) {
        if (!aiLocalEl) return
        const was = localAiOn()
        if (on && aiOn()) setAiButton(false)
        setLocalAiButton(!!on)
        if (on) switchPromptEngine('local')
        updatePromptRow()
        if (on) {
            if (brushMode === 'source') setBrushMode('mask')
            if (active && !busy) setStatus('本地 AI：检查服务状态…')
            ensureLocalAiRunning()
        } else if (active && !busy && was) {
            updateAiStatus()
        }
        if (!on) stopLocalWatch()
        updateButtons()
        if (persist !== false) saveCfg()
        fitBarSoon()
    }
    // 启用本地 AI 后自动检查：已运行就直接用，没运行就启动；目录为空则引导去设置
    async function ensureLocalAiRunning() {
        if (!localAiOn()) return false
        if (!localCfg) await refreshLocalConfig()
        if (!localAiOn()) return false
        if (localDirMissing()) {
            promptLocalDir()
            if (active && !busy) updateAiStatus()
            return false
        }
        const st = await refreshLocalStatus()
        if (!localAiOn()) return false
        if (st.running || st.starting || localStartPending) {
            if (active && !busy) updateAiStatus()
            // 已在运行：顺手检查节点和模型，缺模型时弹框列出下载地址和存放路径
            if (st.running) checkLocalReady(true)
            return !!st.running
        }
        return startLocalAi()
    }
    // ===== 本地 AI（ComfyUI）状态与启停 =====
    // ComfyUI 目录默认留空：配置已读取且目录为空时，提示用户先去设置里选择
    function localDirMissing() {
        return !!(localCfg && !String(localCfg.dir || '').trim())
    }
    function promptLocalDir() {
        info('请先在「本地 AI 设置」中填写 ComfyUI 目录')
        setStatus('本地 AI：请先在设置中选择 ComfyUI 目录')
    }
    function localStatusText() {
        if (localStartPending || localStatus.starting) {
            const sec = localStatus.elapsedMs ? Math.round(localStatus.elapsedMs / 1000) : 0
            return '本地 AI 启动中…' + (sec ? '（已等待 ' + sec + ' 秒）' : '')
        }
        if (localStatus.running) {
            const ver = localStatus.version ? 'ComfyUI ' + localStatus.version : 'ComfyUI'
            const who = localStatus.managed
                ? (localStatus.adopted ? '由本软件启动，退出后仍在后台运行' : '由本软件启动')
                : '外部进程'
            return '本地 AI 正在运行（' + ver + '，' + who + '）'
        }
        if (localDirMissing()) return '本地 AI 未运行（请先选择 ComfyUI 目录）'
        return '本地 AI 未运行' + (localStatus.err ? '（' + localStatus.err + '）' : '')
    }
    // 上一轮启动的 ComfyUI 仍在加载时没有主进程状态推送，这里定时探测直到就绪
    function stopLocalWatch() {
        if (localWatchTimer) {
            clearInterval(localWatchTimer)
            localWatchTimer = 0
        }
    }
    function startLocalWatch() {
        if (localWatchTimer) return
        localWatchTimer = setInterval(async () => {
            if (!localAiOn()) { stopLocalWatch(); return }
            const st = await refreshLocalStatus()
            if (!st.starting) {
                stopLocalWatch()
                if (st.running && active && !busy) {
                    setStatus('本地 AI 已就绪，涂抹后点应用')
                    updateAiStatus()
                }
            }
        }, 2000)
    }
    function updateLocalStatusUi() {
        const text = localStatusText()
        if (aiLocalStatusEl) aiLocalStatusEl.textContent = text
        if (localAiOn() && localStatus.starting && localStatus.adopted) startLocalWatch()
        else stopLocalWatch()
        const startBtn = el('ai-local-start')
        const stopBtn = el('ai-local-stop')
        const restartBtn = el('ai-local-restart')
        if (startBtn) {
            startBtn.disabled = !!(localStatus.running || localStartPending || localStatus.starting)
            startBtn.textContent = (localStartPending || localStatus.starting) ? '启动中…' : (localStatus.running ? '已启动' : '启动本地 AI')
        }
        if (restartBtn) {
            // 上一轮留下的进程正在加载时可以重启（点一下就重新拉起），自己刚启动的则等它跑完
            restartBtn.disabled = !!(localStartPending || (localStatus.starting && !localStatus.adopted))
            restartBtn.title = localStatus.running && !localStatus.managed
                ? '本地 AI 由外部进程启动，请用整合包启动器重启'
                : '停止后重新启动本地 AI（重新加载模型可能要几分钟）'
        }
        if (stopBtn) {
            stopBtn.disabled = !(localStatus.starting || localStartPending || (localStatus.running && localStatus.managed))
            stopBtn.title = localStatus.managed
                ? '停止由本软件启动的 ComfyUI' + (localStatus.adopted ? '（上次运行留下的进程）' : '')
                : '只停止由本软件启动的 ComfyUI；外部进程请用启动器关闭'
        }
        if (aiLocalStartEl) {
            // 按钮改成了「重启」：运行中点亮浅绿表示服务在跑；未运行时点它等同启动
            aiLocalStartEl.classList.toggle('running', !!localStatus.running)
            if (localStatus.running && !localStatus.managed) {
                aiLocalStartEl.title = '本地 AI 由外部进程启动（' + (localStatus.version || 'ComfyUI') + '），请用整合包启动器重启'
            } else if (localStatus.running) {
                aiLocalStartEl.title = '重启本地 AI（' + (localStatus.version || 'ComfyUI') + ' 正在运行）；重新加载模型可能要几分钟'
            } else if (localStartPending || (localStatus.starting && !localStatus.adopted)) {
                aiLocalStartEl.title = '本地 AI 正在启动，请稍候…'
            } else if (localStatus.starting) {
                aiLocalStartEl.title = '上次启动的本地 AI 还在加载；点击可重启'
            } else {
                aiLocalStartEl.title = '重启本地 AI（ComfyUI）；未运行时点击启动'
            }
        }
        if (aiLocalEl && !localAiOn()) {
            const extra = localStatus.running ? '（ComfyUI 已运行）' : ''
            aiLocalEl.title = '本地 AI 填充（ComfyUI + Flux Fill / Qwen-Image 2.1）：已关闭，点击启用' + extra
        }
    }
    async function refreshLocalStatus() {
        try {
            const r = await hook.invoke({ type: 'comfyui-status' })
            if (r && r.ok) localStatus = r
        } catch (e) {
            localStatus = { state: 'stopped', running: false, starting: false, managed: false, pid: 0, err: (e && e.message) || String(e) }
        }
        updateLocalStatusUi()
        return localStatus
    }
    async function refreshLocalConfig() {
        const seq = ++localCfgSeq
        try {
            const r = await hook.invoke({ type: 'comfyui-config-get' })
            if (seq === localCfgSeq && r && r.ok) {
                localCfg = r
                localCfgLoaded = true
                // 提示词写法跟着模型类型走：配置加载后刷新占位提示和悬停说明
                updatePromptHint()
                syncLocalStepsUi()
                syncUpscaleStrategy()
            }
        } catch (e) { /* 保持上一次配置 */ }
        return localCfg
    }
    // ===== 就绪检查（节点 + 模型）=====
    // 把当前表单（可能还没保存）交给主进程，用 ComfyUI 的 /object_info 比对：
    // 缺哪个节点、缺哪个模型都直接列出来，不用等提交后看原始报错。
    let localReadySeq = 0
    function setLocalReady(text, kind) {
        if (!aiLocalReadyEl) return
        aiLocalReadyEl.textContent = text || ''
        aiLocalReadyEl.className = 'ai-note' + (kind ? ' ' + kind : '')
    }
    function localFormPayload() {
        // 设置弹窗没打开过时表单还是默认值，按已保存的配置检查，避免用空表单覆盖
        if (!localFormReady) return {}
        return {
            dir: String(aiLocalDirEl ? aiLocalDirEl.value : '').trim(),
            url: String(aiLocalUrlEl ? aiLocalUrlEl.value : '').trim(),
            arch: aiLocalArchEl ? aiLocalArchEl.value : 'flux',
            loader: aiLocalLoaderEl ? aiLocalLoaderEl.value : 'safetensors',
            workflow: localWorkflowId(),
            turbo: !!(aiLocalTurboEl && aiLocalTurboEl.checked),
            textDevice: aiLocalTextCpuEl && aiLocalTextCpuEl.checked ? 'cpu' : 'default',
            lowvram: !!(aiLocalLowvramEl && aiLocalLowvramEl.checked),
            unet: String(aiLocalUnetEl ? aiLocalUnetEl.value : '').trim(),
            clipL: String(aiLocalClipEl ? aiLocalClipEl.value : '').trim(),
            t5: String(aiLocalT5El ? aiLocalT5El.value : '').trim(),
            vae: String(aiLocalVaeEl ? aiLocalVaeEl.value : '').trim(),
            checkpoint: String(aiLocalCheckpointEl ? aiLocalCheckpointEl.value : '').trim(),
            qwenUnet: String(aiLocalQwenUnetEl ? aiLocalQwenUnetEl.value : '').trim(),
            qwenClip: String(aiLocalQwenClipEl ? aiLocalQwenClipEl.value : '').trim(),
            qwenVae: String(aiLocalQwenVaeEl ? aiLocalQwenVaeEl.value : '').trim(),
            // 放大只认这里指定的放大模型；留空时运行会提示先选择
            upscaleModel: String(aiLocalUpscaleEl ? aiLocalUpscaleEl.value
                : ((localCfg && localCfg.upscaleModel) || '')).trim(),
            seedvrModel: String(aiLocalSeedvrModelEl ? aiLocalSeedvrModelEl.value
                : ((localCfg && localCfg.seedvrModel) || '')).trim(),
            seedvrVae: String(aiLocalSeedvrVaeEl ? aiLocalSeedvrVaeEl.value
                : ((localCfg && localCfg.seedvrVae) || '')).trim(),
        }
    }
    // 本地模型缺失弹框：把主进程返回的 missingModels（带 download / folder）逐条画出来。
    // 不用 flex，每条是独立块，内容长了自动换行。
    function formatModelFolder(folder) {
        const p = String(folder || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        return p ? 'ComfyUI\\' + p.replace(/\//g, '\\') : 'ComfyUI\\models'
    }
    function missingModelKey(list) {
        return list.map((m) => (m.field || '') + ':' + (m.name || '')).join('|')
    }
    async function copyText(text, okMessage) {
        if (!text) { info('没有可复制的内容'); return false }
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text)
            } else {
                const ta = document.createElement('textarea')
                ta.value = text
                ta.style.position = 'fixed'
                ta.style.left = '-9999px'
                document.body.appendChild(ta)
                ta.select()
                document.execCommand('copy')
                document.body.removeChild(ta)
            }
            info(okMessage || ('已复制：' + text))
            return true
        } catch (e) {
            info('复制失败，请手动选中文本复制')
            return false
        }
    }
    function missingItemFileName(m) {
        const name = String(m.name || '').trim()
        if (name && name !== '未填写') return name
        return (m.download && m.download.file) || ''
    }
    function missingItemText(m) {
        const lines = [
            (m.label || '模型') + '：' + (missingItemFileName(m) || '未填写'),
            '存放位置：' + formatModelFolder(m.folder),
        ]
        const dl = m.download || null
        if (dl && dl.url) lines.push('下载地址：' + dl.url)
        if (dl && dl.file) lines.push('下载文件：' + dl.file)
        if (dl && dl.note) lines.push('说明：' + dl.note)
        return lines.join('\n')
    }
    function missingAllText(items) {
        return items.map(missingItemText).join('\n\n')
    }
    function openModelDir(folder) {
        hook.invoke({ type: 'comfyui-open-model-dir', dir: folder || 'models' }).then((r) => {
            if (!r || !r.ok) info((r && r.err) || '打开模型目录失败')
        }).catch(() => info('打开模型目录失败'))
    }
    function showMissingModels(list, opts) {
        const items = Array.isArray(list) ? list.filter(Boolean) : []
        if (!items.length || !aiMissingDlg || !aiMissingListEl) return false
        const key = missingModelKey(items)
        // 自动检查（启动 / 应用失败）同一组缺失只弹一次；用户点「检测连接」时强制刷新。
        // 弹框只由用户点「知道了」/ 关闭按钮 / Esc 关闭，模型补齐后也不会自动消失。
        if (!(opts && opts.force) && key === aiMissingShownKey) return false
        aiMissingShownKey = key
        missingItems = items
        while (aiMissingListEl.firstChild) aiMissingListEl.removeChild(aiMissingListEl.firstChild)
        for (const m of items) {
            const item = document.createElement('div')
            item.className = 'ai-missing-item'

            const head = document.createElement('div')
            head.className = 'ai-missing-head'
            const label = document.createElement('b')
            label.textContent = m.label || '模型'
            const name = document.createElement('code')
            name.className = 'ai-missing-name'
            name.textContent = missingItemFileName(m) || '未填写'
            head.appendChild(label)
            head.appendChild(name)
            item.appendChild(head)

            const pathEl = document.createElement('div')
            pathEl.className = 'ai-missing-path'
            pathEl.textContent = '存放位置（相对整合包根目录）：' + formatModelFolder(m.folder)
            item.appendChild(pathEl)

            const dl = m.download || null
            if (dl && dl.url) {
                const row = document.createElement('div')
                row.className = 'ai-missing-actions'
                const link = document.createElement('a')
                link.className = 'btn'
                link.href = dl.url
                link.target = '_blank'
                link.rel = 'noreferrer'
                link.textContent = '打开下载页'
                row.appendChild(link)
                const copyUrlBtn = document.createElement('button')
                copyUrlBtn.type = 'button'
                copyUrlBtn.className = 'btn'
                copyUrlBtn.textContent = '复制下载地址'
                copyUrlBtn.addEventListener('click', () => copyText(dl.url, '下载地址已复制'))
                row.appendChild(copyUrlBtn)

                const nameText = missingItemFileName(m)
                if (nameText) {
                    const copyNameBtn = document.createElement('button')
                    copyNameBtn.type = 'button'
                    copyNameBtn.className = 'btn'
                    copyNameBtn.textContent = '复制文件名'
                    copyNameBtn.addEventListener('click', () => copyText(nameText, '文件名已复制'))
                    row.appendChild(copyNameBtn)
                }

                const pathText = formatModelFolder(m.folder)
                const copyPathBtn = document.createElement('button')
                copyPathBtn.type = 'button'
                copyPathBtn.className = 'btn'
                copyPathBtn.textContent = '复制存放路径'
                copyPathBtn.addEventListener('click', () => copyText(pathText, '存放路径已复制'))
                row.appendChild(copyPathBtn)

                const dirBtn = document.createElement('button')
                dirBtn.type = 'button'
                dirBtn.className = 'btn'
                dirBtn.textContent = '打开模型目录'
                dirBtn.addEventListener('click', () => openModelDir(m.folder || 'models'))
                row.appendChild(dirBtn)
                item.appendChild(row)
                if (dl.file) {
                    const fileEl = document.createElement('div')
                    fileEl.className = 'ai-missing-file'
                    fileEl.textContent = '下载文件：' + dl.file
                    item.appendChild(fileEl)
                }
                if (dl.note) {
                    const note = document.createElement('p')
                    note.className = 'ai-missing-note'
                    note.textContent = dl.note
                    item.appendChild(note)
                }
            } else {
                const row = document.createElement('div')
                row.className = 'ai-missing-actions'
                const nameText = missingItemFileName(m)
                if (nameText) {
                    const copyNameBtn = document.createElement('button')
                    copyNameBtn.type = 'button'
                    copyNameBtn.className = 'btn'
                    copyNameBtn.textContent = '复制文件名'
                    copyNameBtn.addEventListener('click', () => copyText(nameText, '文件名已复制'))
                    row.appendChild(copyNameBtn)
                }
                const pathText = formatModelFolder(m.folder)
                const copyPathBtn = document.createElement('button')
                copyPathBtn.type = 'button'
                copyPathBtn.className = 'btn'
                copyPathBtn.textContent = '复制存放路径'
                copyPathBtn.addEventListener('click', () => copyText(pathText, '存放路径已复制'))
                row.appendChild(copyPathBtn)
                const dirBtn = document.createElement('button')
                dirBtn.type = 'button'
                dirBtn.className = 'btn'
                dirBtn.textContent = '打开模型目录'
                dirBtn.addEventListener('click', () => openModelDir(m.folder || 'models'))
                row.appendChild(dirBtn)
                item.appendChild(row)
                const note = document.createElement('p')
                note.className = 'ai-missing-note'
                note.textContent = '没有内置下载地址：请把文件放到上面的目录，并在「本地 AI 设置」里填写实际文件名，再点「检测连接」。'
                item.appendChild(note)
            }
            aiMissingListEl.appendChild(item)
        }
        if (aiMissingIntroEl) {
            aiMissingIntroEl.textContent = '当前方案有 ' + items.length + ' 个模型文件没有在 ComfyUI 里找到。下载后放到下面的相对路径，再点「检测连接」；也可以点「打开模型目录」直接把文件放进去。弹框会一直保留，方便复制下载信息。'
        }
        aiMissingDlg.style.zIndex = ''
        aiMissingDlg.classList.remove('hidden')
        return true
    }
    function closeMissingModels() {
        if (aiMissingDlg) {
            aiMissingDlg.classList.add('hidden')
            aiMissingDlg.style.zIndex = ''
        }
    }
    async function checkLocalReady(quiet, opts) {
        if (!localStatus.running) {
            setLocalReady('')
            return null
        }
        const seq = ++localReadySeq
        if (!quiet) setLocalReady('正在检查节点和模型…')
        try {
            const r = await hook.invoke(Object.assign({ type: 'comfyui-check-ready' }, localFormPayload()))
            if (seq !== localReadySeq) return null
            if (!r) {
                setLocalReady('就绪检查没有返回结果，请点「重启」后再试', 'err')
                return null
            }
            if (r.ok) {
                setLocalReady('已就绪：' + (r.version ? 'ComfyUI ' + r.version + '，' : '') + '节点和模型都齐全', 'ok')
                // 模型补齐后清掉去重记录，下次再缺文件时仍会自动提示。
                // 已经打开的弹框不自动关闭：用户可能正在复制下载地址，只由用户自己关。
                aiMissingShownKey = ''
            } else {
                setLocalReady(r.err || '节点或模型没有准备好', 'err')
                if (r.missingModels && r.missingModels.length) {
                    showMissingModels(r.missingModels, { force: !!(opts && opts.force) })
                }
            }
            return r
        } catch (e) {
            setLocalReady('就绪检查失败：' + ((e && e.message) || e), 'err')
            return null
        }
    }

    // 启动中的共享 Promise：切换本地 AI 自动启动和点「应用」同时触发时只启动一次
    let localStartTask = null
    function startLocalAi() {
        if (localStartTask) {
            info('本地 AI 正在启动，请稍候…')
            return localStartTask
        }
        const task = doStartLocalAi()
        localStartTask = task.finally(() => { localStartTask = null })
        return localStartTask
    }
    async function doStartLocalAi() {
        if (localStatus.running) {
            info('本地 AI 已运行')
            updateLocalStatusUi()
            return true
        }
        if (!localCfg) await refreshLocalConfig()
        if (localDirMissing()) {
            promptLocalDir()
            await openLocalSettings()
            return false
        }
        localStartPending = true
        localStatus.starting = true
        localStatus.state = 'starting'
        updateLocalStatusUi()
        updateButtons()
        if (aiLocalDlg && !aiLocalDlg.classList.contains('hidden')) setLocalDlgStatus('正在启动本地 AI，首次可能要几分钟…')
        setStatus('正在启动本地 AI（首次可能需要 1~5 分钟）…')
        try {
            const r = await hook.invoke({ type: 'comfyui-start' })
            if (!r || !r.ok) {
                const msg = (r && r.err) || '启动失败'
                info('启动本地 AI 失败：' + msg)
                setStatus('本地 AI 启动失败')
                if (aiLocalDlg && !aiLocalDlg.classList.contains('hidden')) {
                    setLocalDlgStatus('启动失败：' + msg, 'err')
                }
                await refreshLocalStatus()
                return false
            }
            if (r.status) localStatus = r.status
            else await refreshLocalStatus()
            info(r.already ? '本地 AI 已在运行' : '本地 AI 已启动，可以开始填充')
            if (aiLocalDlg && !aiLocalDlg.classList.contains('hidden')) {
                setLocalDlgStatus(r.already ? '本地 AI 已在运行' : '本地 AI 已启动', 'ok')
            }
            // 启动完成顺手检查节点和模型：缺模型时自动弹框列出下载地址和存放路径
            const ready = await checkLocalReady(true)
            if (ready && !ready.ok && active && !busy) {
                setStatus(ready.missingModels && ready.missingModels.length
                    ? '本地 AI 已启动，但缺少模型文件（已弹框列出下载地址）'
                    : '本地 AI 已启动，但节点或模型不全，请到「本地 AI 设置」查看')
            }
            if (active && !busy) updateAiStatus()
            return true
        } catch (e) {
            info('启动本地 AI 失败：' + ((e && e.message) || e))
            setStatus('本地 AI 启动失败')
            await refreshLocalStatus()
            return false
        } finally {
            localStartPending = false
            updateLocalStatusUi()
            updateButtons()
            if (active && !busy) updateAiStatus()
        }
    }
    async function stopLocalAi() {
        if (!localStatus.managed && !localStatus.starting) {
            info('本地 AI 不是由本软件启动的，请用整合包启动器关闭')
            return
        }
        setStatus('正在停止本地 AI…')
        try {
            const r = await hook.invoke({ type: 'comfyui-stop' })
            if (!r || !r.ok) {
                info('停止本地 AI 失败：' + ((r && r.err) || '未知错误'))
                return
            }
            if (r.status) localStatus = r.status
            else await refreshLocalStatus()
            info('本地 AI 已停止')
        } catch (e) {
            info('停止本地 AI 失败：' + ((e && e.message) || e))
        } finally {
            updateLocalStatusUi()
            updateButtons()
            if (active && !busy) updateAiStatus()
        }
    }
    // 重启：停止后重新启动，用于换了模型 / 服务卡住 / 显存没释放的情况
    async function restartLocalAi() {
        if (localStartPending || (localStatus.starting && !localStatus.adopted)) {
            info('本地 AI 正在启动，请稍候…')
            setLocalLogNote('本地 AI 正在启动，请稍候…')
            return false
        }
        if (localStatus.running && !localStatus.managed) {
            info('本地 AI 由外部进程启动，请用整合包启动器重启')
            setLocalDlgStatus('本地 AI 由外部进程启动，请用整合包启动器重启', 'err')
            setLocalLogNote('本地 AI 由外部进程启动，请用整合包启动器重启', 'err')
            return false
        }
        if (!localCfg) await refreshLocalConfig()
        if (localDirMissing()) {
            // 设置弹框在日志弹框下面，先关掉日志再打开设置，避免看起来没反应
            closeLocalLog()
            promptLocalDir()
            await openLocalSettings()
            return false
        }
        localStartPending = true
        localStatus.starting = true
        localStatus.state = 'starting'
        updateLocalStatusUi()
        updateButtons()
        setLocalDlgStatus('正在重启本地 AI（重新加载模型可能要几分钟）…')
        setLocalLogNote('正在重启本地 AI（重新加载模型可能要几分钟）…')
        if (aiLocalStartEl) aiLocalStartEl.textContent = '重启中…'
        setStatus('正在重启本地 AI…')
        try {
            const r = await hook.invoke({ type: 'comfyui-restart' })
            if (!r || !r.ok) {
                const msg = (r && r.err) || '重启失败'
                info('重启本地 AI 失败：' + msg)
                setStatus('本地 AI 重启失败')
                setLocalDlgStatus('重启失败：' + msg, 'err')
                setLocalLogNote('重启失败：' + msg, 'err')
                await refreshLocalStatus()
                return false
            }
            if (r.status) localStatus = r.status
            else await refreshLocalStatus()
            info('本地 AI 已重启，可以继续填充')
            setLocalDlgStatus(r.already ? '本地 AI 已在运行' : '本地 AI 已重启', 'ok')
            setLocalLogNote(r.already ? '本地 AI 已在运行，可以继续填充' : '本地 AI 已重启，可以继续填充', 'ok')
            return true
        } catch (e) {
            info('重启本地 AI 失败：' + ((e && e.message) || e))
            setStatus('本地 AI 重启失败')
            setLocalLogNote('重启失败：' + ((e && e.message) || e), 'err')
            await refreshLocalStatus()
            return false
        } finally {
            localStartPending = false
            if (aiLocalStartEl) aiLocalStartEl.textContent = '重启本地 AI'
            updateLocalStatusUi()
            updateButtons()
            if (active && !busy) updateAiStatus()
        }
    }
    // 主进程在启动 / 停止 / 就绪时主动推送状态，设置面板和操作条同步更新
    function handleComfyuiStatus(p) {
        if (!p) return
        localStatus = Object.assign({}, localStatus, p)
        updateLocalStatusUi()
        if (!active || busy || !localAiOn()) return
        if (p.state === 'starting') setStatus('本地 AI 正在启动 ComfyUI…')
        else if (p.state === 'running') setStatus('本地 AI 已就绪，涂抹后点应用')
        else if (p.state === 'stopped') setStatus('本地 AI 已停止')
    }
    function setLocalDlgStatus(text, kind) {
        if (!aiLocalDlgStatusEl) return
        aiLocalDlgStatusEl.textContent = text || ''
        aiLocalDlgStatusEl.className = 'ai-note' + (kind ? ' ' + kind : '')
    }
    // 日志弹框里的重启反馈：设置面板没打开时也能看到重启结果
    function setLocalLogNote(text, kind) {
        if (!aiLocalLogNoteEl) return
        aiLocalLogNoteEl.textContent = text || ''
        aiLocalLogNoteEl.className = 'ai-note' + (kind ? ' ' + kind : '')
    }
    async function fillLocalModels(dir) {
        try {
            const r = await hook.invoke({ type: 'comfyui-models', dir: dir || (aiLocalDirEl ? aiLocalDirEl.value : '') })
            if (!r || !r.ok) return
            const fill = (id, list) => {
                const dl = el(id)
                if (!dl) return
                dl.innerHTML = ''
                for (const name of list || []) {
                    const opt = document.createElement('option')
                    opt.value = name
                    dl.appendChild(opt)
                }
            }
            fill('ai-local-unets', r.unets)
            fill('ai-local-clips', r.clips)
            fill('ai-local-vaes', r.vaes)
            fill('ai-local-checkpoints', r.checkpoints)
            localModelLists = {
                unets: Array.isArray(r.unets) ? r.unets : [],
                vaes: Array.isArray(r.vaes) ? r.vaes : [],
                dirs: r.dirs || {},
            }
        } catch (e) { /* 模型列表只是输入提示，失败不影响手动填写 */ }
    }
    // ===== 放大模型与放大策略（只服务「放大」）=====
    // 说明：高清修复 保持原尺寸，不使用这里的放大模型；只有「放大」会用到它。
    // 只读取 ComfyUI 当前的模型列表做下拉提示；是否可用、是否要提示安装由主进程在运行时判断。
    function modelBaseName(name) {
        return String(name || '').split('/').pop().split('\\').pop().toLowerCase()
    }
    function currentUpscaleModel() {
        // 策略高亮以「已保存的配置」为准：设置里改了但没保存时，策略不会跟着跳
        if (localCfg) return String(localCfg.upscaleModel || '').trim()
        const fromForm = aiLocalUpscaleEl && aiLocalUpscaleEl.value ? String(aiLocalUpscaleEl.value) : ''
        return String(fromForm || '').trim()
    }
    // 按当前配置高亮策略按钮；配置里是别的模型时显示「自定义」，不强行改回策略。
    function syncUpscaleStrategy() {
        const cur = currentUpscaleModel()
        const base = modelBaseName(cur)
        let hit = null
        for (const s of UPSCALE_STRATEGIES) {
            const on = !!base && modelBaseName(s.model) === base
            if (on) hit = s
            const btn = aiStrategyBtnEls[s.id]
            if (btn) {
                btn.classList.toggle('on', on)
                btn.setAttribute('aria-pressed', on ? 'true' : 'false')
            }
        }
        if (aiStrategyModelEl) {
            aiStrategyModelEl.textContent = !cur
                ? '未选择模型'
                : (hit ? '当前：' + cur : '当前：' + cur + '（自定义）')
            aiStrategyModelEl.className = 'inpaint-ai-strategy-model'
        }
    }
    function hasMaskInput() {
        return !!(maskStrokes.length && maskBox)
    }
    // 当前选中的动作：'' / 'full' / 'seedvr' / 'seedvr-full' / 'upscale'
    // 高清修复和填充全图可以同时选中：此时「填充全图」表示修复整张图，
    // 只选中高清修复时表示只修复红色遮罩区域；填充全图单独选中仍是 AI 填充整图。
    function armedAction() {
        if (upscaleArmed) return 'upscale'
        if (seedvrArmed) return fillWholeArmed ? 'seedvr-full' : 'seedvr'
        if (fillWholeArmed) return 'full'
        return ''
    }
    function armedActionName(kind) {
        return kind === 'full' ? '填充全图'
            : (kind === 'seedvr' ? '高清修复（区域）'
                : (kind === 'seedvr-full' ? '高清修复（全图）'
                    : (kind === 'upscale' ? '放大' : '')))
    }
    // 同步三个动作按钮的选中态和提示：选中时说明「点应用才开始」，未选中时恢复原说明
    function syncArmedButtons() {
        const sync = (btn, on, armedTitle) => {
            if (!btn) return
            if (!btn.dataset.titleIdle) btn.dataset.titleIdle = btn.title || ''
            btn.classList.toggle('on', !!on)
            btn.setAttribute('aria-pressed', on ? 'true' : 'false')
            btn.title = on ? armedTitle : (btn.dataset.titleIdle || '')
        }
        const wholeScope = seedvrArmed && fillWholeArmed
        sync(aiFullBtnEl, fillWholeArmed,
            seedvrArmed
                ? (wholeScope
                    ? '填充全图：已选中，表示高清修复处理整张图；再点一次改为只修复红色遮罩区域'
                    : '填充全图：已选中，表示高清修复处理整张图')
                : '填充全图：已选中，画面上已铺满整图遮罩；点「应用」才把整张原图交给 AI 重绘；再点一次取消')
        sync(aiSeedvrEl, seedvrArmed,
            wholeScope
                ? '高清修复：已选中，将修复整张图，点「应用」开始；再点一次取消'
                : (hasMaskInput()
                    ? '高清修复：已选中，只修复红色遮罩区域，点「应用」开始；想修复整张图请再点「填充全图」'
                    : '高清修复：已选中，请先涂红要修复的区域，或再点「填充全图」修复整张图'))
        sync(aiUpscaleEl, upscaleArmed,
            '放大：已选中，选好第三行的放大策略后点「应用」（或「开始放大」）；再点一次取消')
    }
    function seedvrRegionHint() {
        return hasMaskInput()
            ? '高清修复：只修复红色遮罩区域，点「应用」开始；想修复整张图请再点「填充全图」'
            : '高清修复：请先涂红要修复的区域，或再点「填充全图」修复整张图'
    }
    // 「填充全图」选中时立刻把整张图铺成红色遮罩，让用户看到范围；此时只改遮罩，
    // 不调用后端。取消 / 切换动作 / 开始涂抹时恢复选中前的笔迹。
    function paintFullMask() {
        if (fillWholeMask || !maskCanvas || !maskW || !maskH) return false
        const backup = {
            maskStrokes: maskStrokes.slice(),
            sourceStrokes: sourceStrokes.slice(),
            eraseStrokes: eraseStrokes.slice(),
        }
        const dot = wholeMaskStroke()
        maskStrokes.push(dot)
        fillWholeMask = { stroke: dot, backup }
        curStroke = null
        rebuildMask()
        refreshUnsaved()
        scheduleSync()
        return true
    }
    function removeFullMask() {
        const st = fillWholeMask
        if (!st) return false
        fillWholeMask = null
        maskStrokes = st.backup.maskStrokes
        sourceStrokes = st.backup.sourceStrokes
        eraseStrokes = st.backup.eraseStrokes
        curStroke = null
        rebuildMask()
        refreshUnsaved()
        scheduleSync()
        return true
    }
    // 三个动作按钮统一走这里：点一下只切换选中态，不调用后端。
    // 「填充全图」和「高清修复」可以并存：前者表示高清修复处理整张图；
    // 「放大」仍是独占动作，选中它会清掉另外两个。
    function setArmedAction(kind) {
        if (!active || busy || aiRepaste) return
        if (kind === 'full') {
            if (upscaleArmed) setUpscaleArmed(false, true)
            if (fillWholeArmed) {
                fillWholeArmed = false
                // 高清修复还在选中：只取消「整图」范围，保留修复动作
                if (seedvrArmed) {
                    removeFullMask()
                    updateAiToolsVisibility()
                    updateButtons()
                    info(seedvrRegionHint())
                    setStatus(hasMaskInput()
                        ? '高清修复：只修复遮罩区域，点「应用」开始'
                        : '高清修复：请先选择区域，或选中「填充全图」')
                    return
                }
                removeFullMask()
                updateAiToolsVisibility()
                updateButtons()
                info('已取消填充全图，恢复原来的遮罩')
                updateAiStatus()
                return
            }
            if (!aiAnyOn()) {
                info('填充全图用的是 AI 填充：请先点「云端 AI」或「本地 AI」启用一种')
                setStatus('填充全图：请先启用 AI 填充')
                return
            }
            fillWholeArmed = true
            if (seedvrArmed) {
                // 只作为「整图范围」标记，不铺整图遮罩；高清修复本来就不消费遮罩
                info('高清修复：已选中「填充全图」，将修复整张图；再点「填充全图」只修复红色遮罩区域')
                setStatus('高清修复：将处理整张图，点「应用」开始')
            } else {
                // 选中填充全图时立刻铺满遮罩，但只改画面、不调用后端
                paintFullMask()
                info('填充全图：已选中并在画面上铺满整图遮罩，点「应用」才开始调用 AI；再点一次可以取消')
                setStatus('填充全图：已铺满整图遮罩，点「应用」开始')
            }
            updateAiToolsVisibility()
            updateButtons()
            return
        }
        if (kind === 'seedvr') {
            if (upscaleArmed) setUpscaleArmed(false, true)
            if (seedvrArmed) {
                seedvrArmed = false
                // 关掉高清修复后，如果「填充全图」还亮着，它变回 AI 填充整图，需要把遮罩铺上
                if (fillWholeArmed && !fillWholeMask && aiAnyOn()) paintFullMask()
                updateAiToolsVisibility()
                updateButtons()
                info('已取消高清修复' + (fillWholeArmed ? '，仍选中「填充全图」' : ''))
                updateAiStatus()
                return
            }
            if (!localAiOn()) {
                info('高清修复用的是本地 ComfyUI：请先点「本地 AI」启用')
                setStatus('请先启用本地 AI')
                return
            }
            seedvrArmed = true
            // 之前为 AI 填充全图铺过遮罩时先撤掉，范围交给高清修复自己的选中态决定
            if (fillWholeArmed && fillWholeMask) removeFullMask()
            updateAiToolsVisibility()
            updateButtons()
            if (fillWholeArmed) {
                info('高清修复：已选中「填充全图」，将修复整张图；点「应用」开始')
                setStatus('高清修复：将处理整张图，点「应用」开始')
            } else {
                info(seedvrRegionHint())
                setStatus(hasMaskInput()
                    ? '高清修复：只修复遮罩区域，点「应用」开始'
                    : '高清修复：请先选择区域，或选中「填充全图」')
            }
            return
        }
        if (kind === 'upscale') {
            const next = !upscaleArmed
            if (next) {
                // 放大是整图动作：清掉其它动作和临时铺的整图遮罩
                seedvrArmed = false
                if (fillWholeArmed) {
                    removeFullMask()
                    fillWholeArmed = false
                }
            }
            setUpscaleArmed(next, true)
            updateAiToolsVisibility()
            updateButtons()
            if (!next) {
                info('已取消放大')
                updateAiStatus()
            }
            return
        }
    }
    // 由「应用」或退出 / 清除调用：只清选中态，不提示。
    // keepFullMask=true 时保留已经铺好的整图遮罩（由 fillWholeImage 自己负责后续恢复）。
    function clearArmedAction(keepFullMask) {
        if (!keepFullMask) removeFullMask()
        fillWholeArmed = false
        seedvrArmed = false
        upscaleArmed = false
        updateAiToolsVisibility()
        updateButtons()
    }
    // 「放大」的选中态：选中后第三行出现策略，点「应用」或「开始放大」才真正执行。
    function setUpscaleArmed(on, silent) {
        const next = !!on
        if (next && (!localAiOn() || busy || aiRepaste)) return
        const changed = upscaleArmed !== next
        upscaleArmed = next
        updateAiToolsVisibility()
        if (upscaleArmed) {
            syncUpscaleStrategy()
            if (changed) {
                info('放大：已选中，先在下方第三行选择策略（通用 / 文字线稿 / 干净原图 / 二次元），再点「应用」或「开始放大」；再点一次放大按钮可以取消')
                setStatus('放大：选择策略后点「应用」或「开始放大」')
            }
        } else if (changed && !silent) {
            setStatus('已取消放大')
        }
    }
    // 选策略 = 校验模型是否安装 + 写入 comfyui.json；缺模型时提示安装并打开设置定位到该字段。
    async function chooseUpscaleStrategy(s) {
        if (!s) return
        if (active && busy) return
        if (!localAiOn()) { info('放大策略需要本地 AI：请先点「本地 AI」启用'); return }
        let r = null
        try {
            r = await hook.invoke({ type: 'comfyui-upscale-models' })
        } catch (e) { r = null }
        const list = (r && Array.isArray(r.models)) ? r.models : []
        const hit = list.find((n) => modelBaseName(n) === modelBaseName(s.model))
        if (!hit) {
            info('放大策略「' + s.name + '」需要 ' + s.model + '：请放到 ' +
                ((r && r.dir) || 'ComfyUI/models/upscale_models') +
                ' 后点「刷新」，或在设置里改选一个已安装的模型')
            setStatus('缺少放大模型：' + s.model)
            openLocalSettings('upscale')
            return
        }
        const res = await hook.invoke({ type: 'comfyui-config-save', upscaleModel: hit })
        if (!res || !res.ok) {
            info('切换放大策略失败：' + ((res && res.err) || '保存配置失败'))
            setStatus('放大策略切换失败')
            return
        }
        localCfg = res
        if (aiLocalUpscaleEl) aiLocalUpscaleEl.value = res.upscaleModel || hit
        syncUpscaleStrategy()
        info('放大策略已切换为「' + s.name + '」：' + hit + '。点「放大」输出 2 倍，保存后写入文件')
        setStatus('放大策略：' + s.name)
    }
    async function fillUpscaleModels() {
        const dl = el('ai-local-upscale-models')
        if (!dl) return
        let r = null
        try {
            r = await hook.invoke({ type: 'comfyui-upscale-models' })
        } catch (e) { r = null }
        const models = (r && Array.isArray(r.models)) ? r.models.slice() : []
        dl.innerHTML = ''
        for (const name of models) {
            const opt = document.createElement('option')
            opt.value = name
            dl.appendChild(opt)
        }
        updateUpscaleNote(models, r)
        syncUpscaleStrategy()
    }
    function updateUpscaleNote(models, r) {
        const note = aiLocalUpscaleNoteEl
        if (!note) return
        const wanted = String((aiLocalUpscaleEl && aiLocalUpscaleEl.value) ||
            (localCfg && localCfg.upscaleModel) || '').trim()
        const list = Array.isArray(models) ? models : []
        const dir = (r && r.dir) || 'ComfyUI/models/upscale_models'
        if (!list.length) {
            note.textContent = '还没有读取到放大模型：请把模型放到 ' + dir +
                '，再点「刷新」或重启本地 AI。没有放大模型时「放大」无法使用。'
            note.className = 'ai-note err'
            return
        }
        if (!wanted) {
            note.textContent = '必选：当前可用 ' + list.join('、') +
                '。2 倍输出建议选原生 2x 模型（如 RealESRGAN_x2.pth）。'
            note.className = 'ai-note err'
            return
        }
        const hit = list.find((n) => n === wanted) || list.find((n) => n.toLowerCase() === wanted.toLowerCase())
        if (!hit) {
            note.textContent = '没有找到「' + wanted + '」：请把它放到 ' + dir +
                ' 后点「刷新」或重启本地 AI，也可以改选已安装的模型。'
            note.className = 'ai-note err'
            return
        }
        const others = list.filter((n) => n !== hit)
        note.textContent = '已选 ' + hit + '（「放大」使用它）' +
            (others.length ? '；其他可用：' + others.join('、') : '') + '。'
        note.className = 'ai-note ok'
    }

    // SeedVR2 字段的提示：只影响「高清修复」，不填 / 没装都不挡「放大」。
    function updateSeedvrNote() {
        const note = aiLocalSeedvrNoteEl
        if (!note) return
        const model = String(aiLocalSeedvrModelEl ? aiLocalSeedvrModelEl.value : '').trim()
        const vae = String(aiLocalSeedvrVaeEl ? aiLocalSeedvrVaeEl.value : '').trim()
        const unets = localModelLists.unets || []
        const vaes = localModelLists.vaes || []
        const dirs = localModelLists.dirs || {}
        const modelDir = dirs.unets || 'ComfyUI/models/diffusion_models'
        const vaeDir = dirs.vaes || 'ComfyUI/models/vae'
        const has = (list, name) => !!name && (list.includes(name) ||
            list.some((n) => n.toLowerCase() === name.toLowerCase()))
        if (!model && !vae) {
            note.textContent = '「高清修复」需要 SeedVR2 扩散模型 + 配套 VAE；不填只影响这个按钮，' +
                '「放大」照常可用。模型放到 ' + modelDir + '、VAE 放到 ' + vaeDir + ' 后点「刷新模型列表」。'
            note.className = 'ai-note'
            return
        }
        const bad = []
        if (model && unets.length && !has(unets, model)) bad.push('扩散模型「' + model + '」')
        if (vae && vaes.length && !has(vaes, vae)) bad.push('VAE「' + vae + '」')
        if (!model || !vae) {
            note.textContent = '高清修复还缺' + (!model ? '扩散模型（放到 ' + modelDir + '）' : 'VAE（放到 ' + vaeDir + '）') +
                '；两个都填好才能使用，其余功能不受影响。'
            note.className = 'ai-note err'
            return
        }
        if (bad.length) {
            note.textContent = '没有找到' + bad.join('、') + '：请把文件放到 ' +
                (bad.some((b) => b.startsWith('扩散')) ? modelDir : vaeDir) +
                '，点「刷新模型列表」或重启本地 AI；也可以换一个已安装的模型。'
            note.className = 'ai-note err'
            return
        }
        note.textContent = '高清修复：' + model + ' + ' + vae + '。运行时会检查，缺失会提示安装。'
        note.className = 'ai-note ok'
    }
    // ===== 配置方案（模型 + 参数打包，由主进程提供内置列表） =====
    function localPresets() {
        return (localCfg && Array.isArray(localCfg.presets)) ? localCfg.presets : []
    }
    function findLocalPreset(id) {
        return localPresets().find((p) => p && p.id === id) || null
    }
    // 主进程下发的流程清单：每个模型方案一套 workflow，界面只按 id 精确匹配
    function localWorkflowList() {
        return (localCfg && Array.isArray(localCfg.workflows)) ? localCfg.workflows : []
    }
    function localWorkflowName(id) {
        const hit = localWorkflowList().find((w) => w && w.id === id)
        return hit ? (hit.name || hit.id) : ''
    }
    // 当前表单（模型类型 + 加载方式 + Turbo）对应的流程 id；配置里也会保存这个值，
    // 主进程不再自己用 arch 猜流程。
    function localWorkflowId(arch, loader, turbo) {
        const a = arch || (aiLocalArchEl ? aiLocalArchEl.value : 'flux')
        const l = loader || (aiLocalLoaderEl ? aiLocalLoaderEl.value : 'safetensors')
        const t = turbo == null ? !!(aiLocalTurboEl && aiLocalTurboEl.checked) : !!turbo
        const hit = localWorkflowList().find((w) => w && w.arch === a && w.loader === l && !!w.turbo === t)
        return hit ? hit.id : ''
    }
    // 当前表单和哪个内置方案一致（步数不参与匹配，改步数仍算同一方案）；不一致就是自定义
    function matchLocalPreset() {
        const workflow = localWorkflowId()
        const arch = aiLocalArchEl ? aiLocalArchEl.value : 'flux'
        const checkpoint = aiLocalCheckpointEl ? aiLocalCheckpointEl.value.trim() : ''
        const unet = aiLocalUnetEl ? aiLocalUnetEl.value.trim() : ''
        const clipL = aiLocalClipEl ? aiLocalClipEl.value.trim() : ''
        const t5 = aiLocalT5El ? aiLocalT5El.value.trim() : ''
        const vae = aiLocalVaeEl ? aiLocalVaeEl.value.trim() : ''
        const qwenUnet = aiLocalQwenUnetEl ? aiLocalQwenUnetEl.value.trim() : ''
        const qwenClip = aiLocalQwenClipEl ? aiLocalQwenClipEl.value.trim() : ''
        const qwenVae = aiLocalQwenVaeEl ? aiLocalQwenVaeEl.value.trim() : ''
        const guidance = aiLocalGuidanceEl ? Number(aiLocalGuidanceEl.value) : NaN
        const maxSide = aiLocalMaxSideEl ? Number(aiLocalMaxSideEl.value) : NaN
        // 省显存选项也算方案的一部分：12G 的 Turbo 方案（编码器留显卡、不加 --lowvram）
        // 和 8G 方案（编码器放 CPU、加 --lowvram）模型与分辨率可能相同，靠这两项区分。
        const textCpu = !!(aiLocalTextCpuEl && aiLocalTextCpuEl.checked)
        const lowvram = !!(aiLocalLowvramEl && aiLocalLowvramEl.checked)
        for (const p of localPresets()) {
            if (!p || !p.workflow || p.workflow !== workflow) continue
            // 步数不再参与方案匹配：前台随时改步数（如 Qwen 25 → 12）仍然属于同一个方案，
            // 避免改个步数就掉到「自定义」；点「重置」仍会恢复方案推荐的步数。
            if (Number(p.guidance) !== guidance || Number(p.maxSide) !== maxSide) continue
            if ((p.textDevice === 'cpu') !== textCpu || (!!p.lowvram) !== lowvram) continue
            if (arch === 'sd') {
                if ((p.checkpoint || '') !== checkpoint) continue
            } else if (arch === 'qwen') {
                if (p.qwenUnet !== qwenUnet || p.qwenClip !== qwenClip || p.qwenVae !== qwenVae) continue
            } else if (p.unet !== unet || p.clipL !== clipL || p.t5 !== t5 || p.vae !== vae) {
                continue
            }
            return p
        }
        return null
    }
    // 模型类型切换：Flux 显示四个模型名，Qwen 显示扩散模型 + 文本编码器 + VAE，SD / SDXL 只显示一个 checkpoint
    function updateArchFields() {
        const arch = aiLocalArchEl ? aiLocalArchEl.value : 'flux'
        if (aiLocalFluxModelsEl) aiLocalFluxModelsEl.classList.toggle('hidden', arch !== 'flux')
        if (aiLocalQwenModelsEl) aiLocalQwenModelsEl.classList.toggle('hidden', arch !== 'qwen')
        if (aiLocalSdModelEl) aiLocalSdModelEl.classList.toggle('hidden', arch !== 'sd')
        // Turbo 只对 Qwen-Image 2.1 有意义：其它架构隐藏勾选框并取消勾选
        if (aiLocalTurboRowEl) aiLocalTurboRowEl.classList.toggle('hidden', arch !== 'qwen')
        if (arch !== 'qwen' && aiLocalTurboEl) aiLocalTurboEl.checked = false
        syncTurboFields()
        updateLocalPromptNote()
        updateStepDatalist()
    }
    // Turbo 用 checkpoint 自带的固定 8 步 sigma 表、CFG 必须为 1：
    // 勾选后把这两个输入锁住，避免用户改了却没生效，或用 CFG > 1 跑出过曝 / 伪影。
    function syncTurboFields() {
        const on = !!(aiLocalTurboEl && aiLocalTurboEl.checked)
        if (on) {
            if (aiLocalStepsEl) aiLocalStepsEl.value = 8
            if (aiLocalGuidanceEl) aiLocalGuidanceEl.value = 1
        }
        if (aiLocalStepsEl) {
            aiLocalStepsEl.disabled = on
            aiLocalStepsEl.title = on ? 'Turbo 固定 8 步（sigma 表来自 checkpoint），不能修改' : ''
        }
        if (aiLocalGuidanceEl) {
            aiLocalGuidanceEl.disabled = on
            aiLocalGuidanceEl.title = on ? 'Turbo 必须用 CFG 1（官方要求），不能修改' : ''
        }
        if (aiLocalNegativeEl) {
            aiLocalNegativeEl.title = on ? 'Turbo 使用 CFG 1，负面提示词不参与计算' : ''
        }
        updateStepDatalist()
    }
    // 内置方案已经决定了流程（模型类型 + 加载方式 + Turbo 三者的组合）：选中方案时把这三项锁住，
    // 避免让人以为能在方案上「叠加」修改；要手动组合先切到「自定义（手动填写）」。
    function setFlowLocked(locked) {
        for (const node of [aiLocalArchEl, aiLocalLoaderEl, aiLocalTurboEl]) {
            if (!node) continue
            if (node.dataset.flowTip == null) node.dataset.flowTip = node.title || ''
            node.disabled = !!locked
            node.title = locked
                ? '由「配置方案」决定；要手动选择模型类型 / 加载方式 / Turbo，请先把方案切到「自定义（手动填写）」'
                : node.dataset.flowTip
        }
    }
    // 设置里只读显示当前模型对提示词的要求（提示词写法来自主进程的模型配置）
    function updateLocalPromptNote() {
        if (!aiLocalPromptNoteEl) return
        const spec = localPromptSpec(aiLocalArchEl ? aiLocalArchEl.value : 'flux')
        aiLocalPromptNoteEl.textContent = spec.note || ''
        aiLocalPromptNoteEl.title = spec.title || ''
        aiLocalPromptNoteEl.classList.toggle('hidden', !spec.note)
    }
    // 手动切换模型类型时给一套该架构的常用参数（用户还可以再改）
    function applyArchDefaults(arch) {
        if (arch === 'sd') {
            if (aiLocalStepsEl) aiLocalStepsEl.value = 25
            if (aiLocalGuidanceEl) aiLocalGuidanceEl.value = 7
            if (aiLocalMaxSideEl) aiLocalMaxSideEl.value = 768
        } else if (arch === 'qwen') {
            if (aiLocalStepsEl) aiLocalStepsEl.value = 25
            if (aiLocalGuidanceEl) aiLocalGuidanceEl.value = 4
            if (aiLocalMaxSideEl) aiLocalMaxSideEl.value = 1024
        } else {
            if (aiLocalStepsEl) aiLocalStepsEl.value = 20
            if (aiLocalGuidanceEl) aiLocalGuidanceEl.value = 30
            if (aiLocalMaxSideEl) aiLocalMaxSideEl.value = 1024
        }
    }
    function setPresetNote(text, kind) {
        if (!aiLocalPresetNoteEl) return
        aiLocalPresetNoteEl.textContent = text || ''
        aiLocalPresetNoteEl.className = 'ai-note' + (kind ? ' ' + kind : '')
    }
    function fillPresetOptions() {
        if (!aiLocalPresetEl) return
        const keep = aiLocalPresetEl.value || 'custom'
        aiLocalPresetEl.innerHTML = ''
        const custom = document.createElement('option')
        custom.value = 'custom'
        custom.textContent = '自定义（手动填写）'
        aiLocalPresetEl.appendChild(custom)
        for (const p of localPresets()) {
            if (!p || !p.id) continue
            const opt = document.createElement('option')
            opt.value = p.id
            opt.textContent = p.name || p.id
            aiLocalPresetEl.appendChild(opt)
        }
        aiLocalPresetEl.value = keep
    }
    // 重置按钮：把当前方案（手动改过则为上次套用的方案）恢复成内置推荐值
    function presetForReset() {
        const sel = aiLocalPresetEl ? aiLocalPresetEl.value : 'custom'
        return findLocalPreset(sel !== 'custom' ? sel : lastLocalPresetId)
    }
    function updatePresetResetState() {
        if (!aiLocalPresetResetEl) return
        const p = presetForReset()
        aiLocalPresetResetEl.disabled = !p
        aiLocalPresetResetEl.title = p
            ? '把模型名和参数恢复为「' + p.name + '」的推荐值'
            : '先在「配置方案」里选一个方案'
    }
    function resetLocalPreset() {
        const p = presetForReset()
        if (!p) {
            setPresetNote('还没有可重置的方案：请先在「配置方案」里选一个。')
            return
        }
        applyLocalPreset(p.id)
        setLocalDlgStatus('已恢复「' + (p.name || p.id) + '」的推荐值，点「保存」后生效', 'ok')
    }
    // 手动改了模型名 / 引导 / 最长边后同步下拉：匹配到内置方案就显示方案名，否则显示自定义
    function syncPresetFromFields() {
        if (!aiLocalPresetEl) return
        // 用户主动选了「自定义」：保持自定义，不再因为字段刚好匹配就回弹到某个内置方案
        if (localCustomPreset) {
            aiLocalPresetEl.value = 'custom'
            setFlowLocked(false)
            setPresetNote('当前为自定义配置（流程：' + (localWorkflowName(localWorkflowId()) || '未识别') + '）：可以手动选择模型类型 / 加载方式 / Turbo，并填写模型名和参数。')
            updatePresetResetState()
            return
        }
        const p = matchLocalPreset()
        aiLocalPresetEl.value = p ? p.id : 'custom'
        // 匹配到方案说明流程由方案决定，锁住三项；变成自定义就解锁
        setFlowLocked(!!p)
        if (p) {
            lastLocalPresetId = p.id
            setPresetNote('当前：' + p.name + '（流程：' + (p.workflowName || p.workflow || '未命名') + '；' + (p.note || '') + '）', 'ok')
        } else {
            setPresetNote('当前为自定义配置（流程：' + (localWorkflowName(localWorkflowId()) || '未识别') + '）：可以手动调参，或从上面的方案里选一个推荐值。')
        }
        updatePresetResetState()
    }
    function applyLocalPreset(id) {
        const p = findLocalPreset(id)
        if (!p) {
            // 「自定义（手动填写）」：保留当前字段，解锁流程三项，之后不再自动回弹到内置方案
            localCustomPreset = true
            if (aiLocalPresetEl) aiLocalPresetEl.value = 'custom'
            setFlowLocked(false)
            setPresetNote('自定义配置（流程：' + (localWorkflowName(localWorkflowId()) || '未识别') + '）：手动选择模型类型 / 加载方式 / Turbo，并填写模型名和参数。')
            updatePresetResetState()
            return
        }
        localCustomPreset = false
        if (aiLocalPresetEl) aiLocalPresetEl.value = p.id
        lastLocalPresetId = p.id
        if (aiLocalArchEl) aiLocalArchEl.value = p.arch === 'sd' || p.arch === 'qwen' ? p.arch : 'flux'
        if (aiLocalLoaderEl) aiLocalLoaderEl.value = p.loader === 'gguf' ? 'gguf' : 'safetensors'
        if (aiLocalTurboEl) aiLocalTurboEl.checked = !!p.turbo
        if (aiLocalTextCpuEl) aiLocalTextCpuEl.checked = p.textDevice === 'cpu'
        if (aiLocalLowvramEl) aiLocalLowvramEl.checked = !!p.lowvram
        updateArchFields()
        if (aiLocalUnetEl) aiLocalUnetEl.value = p.unet || ''
        if (aiLocalClipEl) aiLocalClipEl.value = p.clipL || ''
        if (aiLocalT5El) aiLocalT5El.value = p.t5 || ''
        if (aiLocalVaeEl) aiLocalVaeEl.value = p.vae || ''
        if (aiLocalQwenUnetEl) aiLocalQwenUnetEl.value = p.qwenUnet || ''
        if (aiLocalQwenClipEl) aiLocalQwenClipEl.value = p.qwenClip || ''
        if (aiLocalQwenVaeEl) aiLocalQwenVaeEl.value = p.qwenVae || ''
        if (aiLocalCheckpointEl) aiLocalCheckpointEl.value = p.checkpoint || ''
        if (aiLocalStepsEl) aiLocalStepsEl.value = p.steps
        if (aiLocalGuidanceEl) aiLocalGuidanceEl.value = p.guidance
        if (aiLocalMaxSideEl) aiLocalMaxSideEl.value = p.maxSide
        syncTurboFields()
        // 套用方案后锁住流程三项：它们已经由方案决定
        setFlowLocked(true)
        setPresetNote('已套用「' + (p.name || p.id) + '」：' + (p.note || '') + '。模型类型 / 加载方式 / Turbo 已由方案锁定，点「保存」后生效。', 'ok')
        setLocalDlgStatus('已套用配置方案，点「保存」后生效', 'ok')
        updatePresetResetState()
    }
    async function openLocalSettings(focusField) {
        if (!active || !aiLocalDlg) return
        setTipOpen(aiLocalTipEl, aiLocalTipBtnEl, false)
        if (aiDlg) aiDlg.classList.add('hidden')
        if (aiHelpDlg) aiHelpDlg.classList.add('hidden')
        if (aiLocalHelpDlg) aiLocalHelpDlg.classList.add('hidden')
        if (aiTranslateDlg) aiTranslateDlg.classList.add('hidden')
        closeLocalLog()
        // 缺失模型弹框不关闭：设置面板打开时把它压到下面，关掉设置后还能继续复制下载信息
        if (aiMissingDlg && !aiMissingDlg.classList.contains('hidden')) aiMissingDlg.style.zIndex = '79'
        await Promise.all([refreshLocalConfig(), refreshLocalStatus(), fillLocalModels()])
        const c = localCfg || {}
        aiLocalDirEl.value = c.dir || ''
        aiLocalUrlEl.value = c.url || 'http://127.0.0.1:8188'
        if (aiLocalArchEl) aiLocalArchEl.value = c.arch === 'sd' || c.arch === 'qwen' ? c.arch : 'flux'
        if (aiLocalLoaderEl) aiLocalLoaderEl.value = c.loader === 'gguf' ? 'gguf' : 'safetensors'
        if (aiLocalTurboEl) aiLocalTurboEl.checked = c.turbo === true
        if (aiLocalTextCpuEl) aiLocalTextCpuEl.checked = c.textDevice === 'cpu'
        if (aiLocalLowvramEl) aiLocalLowvramEl.checked = c.lowvram === true
        if (aiLocalCheckpointEl) aiLocalCheckpointEl.value = c.checkpoint || ''
        updateArchFields()
        aiLocalUnetEl.value = c.unet || ''
        aiLocalClipEl.value = c.clipL || ''
        aiLocalT5El.value = c.t5 || ''
        aiLocalVaeEl.value = c.vae || ''
        if (aiLocalQwenUnetEl) aiLocalQwenUnetEl.value = c.qwenUnet || ''
        if (aiLocalQwenClipEl) aiLocalQwenClipEl.value = c.qwenClip || ''
        if (aiLocalQwenVaeEl) aiLocalQwenVaeEl.value = c.qwenVae || ''
        aiLocalStepsEl.value = c.steps || 20
        aiLocalGuidanceEl.value = c.guidance == null ? 30 : c.guidance
        aiLocalMaxSideEl.value = c.maxSide || 1024
        syncTurboFields()
        if (aiLocalSeedEl) aiLocalSeedEl.value = c.seed == null ? -1 : c.seed
        if (aiLocalNegativeEl) aiLocalNegativeEl.value = c.negative || ''
        aiLocalAutoStartEl.checked = c.autoStart !== false
        if (aiLocalUpscaleEl) aiLocalUpscaleEl.value = c.upscaleModel || ''
        if (aiLocalSeedvrModelEl) aiLocalSeedvrModelEl.value = c.seedvrModel || ''
        if (aiLocalSeedvrVaeEl) aiLocalSeedvrVaeEl.value = c.seedvrVae || ''
        // 每次打开都按已保存的配置重新判断：能对上内置方案就锁流程三项，自定义则解锁
        localCustomPreset = false
        fillPresetOptions()
        syncPresetFromFields()
        setLocalDlgStatus(c.dir ? '' : '请先选择 ComfyUI 目录，再点「启动本地 AI」')
        updateLocalStatusUi()
        syncTranslateModeSelects()
        localFormReady = true
        aiLocalDlg.classList.remove('hidden')
        // 放大模型列表要等弹窗打开后再读，读不到也不挡着用户改别的设置
        fillUpscaleModels()
        updateSeedvrNote()
        if (focusField === 'seedvr' && aiLocalSeedvrModelEl) {
            setTimeout(() => {
                try {
                    aiLocalSeedvrModelEl.focus()
                    aiLocalSeedvrModelEl.select()
                } catch (e) { /* 忽略 */ }
            }, 30)
        }
        if (focusField === 'upscale' && aiLocalUpscaleEl) {
            setTimeout(() => {
                try {
                    aiLocalUpscaleEl.focus()
                    aiLocalUpscaleEl.select()
                } catch (e) { /* 忽略 */ }
            }, 30)
        }
        // 打开设置不自动检查：这里没有重新探测，上一次的结果可能已经过期，统一由「检测连接」触发
        setLocalReady('')
    }
    async function saveLocalSettings(keepOpen) {
        if (!aiLocalDirEl) return false
        const payload = {
            type: 'comfyui-config-save',
            dir: String(aiLocalDirEl.value || '').trim(),
            url: String(aiLocalUrlEl.value || '').trim(),
            arch: aiLocalArchEl ? aiLocalArchEl.value : 'flux',
            loader: aiLocalLoaderEl ? aiLocalLoaderEl.value : 'safetensors',
            workflow: localWorkflowId(),
            turbo: !!(aiLocalTurboEl && aiLocalTurboEl.checked),
            textDevice: aiLocalTextCpuEl && aiLocalTextCpuEl.checked ? 'cpu' : 'default',
            lowvram: !!(aiLocalLowvramEl && aiLocalLowvramEl.checked),
            unet: String(aiLocalUnetEl.value || '').trim(),
            clipL: String(aiLocalClipEl.value || '').trim(),
            t5: String(aiLocalT5El.value || '').trim(),
            vae: String(aiLocalVaeEl.value || '').trim(),
            checkpoint: String(aiLocalCheckpointEl ? aiLocalCheckpointEl.value : '').trim(),
            qwenUnet: String(aiLocalQwenUnetEl ? aiLocalQwenUnetEl.value : '').trim(),
            qwenClip: String(aiLocalQwenClipEl ? aiLocalQwenClipEl.value : '').trim(),
            qwenVae: String(aiLocalQwenVaeEl ? aiLocalQwenVaeEl.value : '').trim(),
            upscaleModel: String(aiLocalUpscaleEl ? aiLocalUpscaleEl.value
                : ((localCfg && localCfg.upscaleModel) || '')).trim(),
            seedvrModel: String(aiLocalSeedvrModelEl ? aiLocalSeedvrModelEl.value
                : ((localCfg && localCfg.seedvrModel) || '')).trim(),
            seedvrVae: String(aiLocalSeedvrVaeEl ? aiLocalSeedvrVaeEl.value
                : ((localCfg && localCfg.seedvrVae) || '')).trim(),
            steps: Number(aiLocalStepsEl.value),
            guidance: Number(aiLocalGuidanceEl.value),
            maxSide: Number(aiLocalMaxSideEl.value),
            seed: Number(aiLocalSeedEl && String(aiLocalSeedEl.value).trim() !== '' ? aiLocalSeedEl.value : -1),
            negative: String(aiLocalNegativeEl ? aiLocalNegativeEl.value : '').trim(),
            sampler: (aiLocalArchEl && aiLocalArchEl.value === 'sd') ? 'dpmpp_2m' : 'euler',
            // 与官方示例一致：Flux Fill 用 normal，Qwen 编辑用 simple，SD 用 karras
            scheduler: (aiLocalArchEl && aiLocalArchEl.value === 'sd')
                ? 'karras'
                : (aiLocalArchEl && aiLocalArchEl.value === 'qwen' ? 'simple' : 'normal'),
            autoStart: !!(aiLocalAutoStartEl && aiLocalAutoStartEl.checked),
        }
        if (!/^https?:\/\/\S+$/i.test(payload.url)) {
            setLocalDlgStatus('服务地址必须以 http:// 或 https:// 开头', 'err')
            return false
        }
        setLocalDlgStatus('正在保存…')
        try {
            const r = await hook.invoke(payload)
            if (!r || !r.ok) {
                setLocalDlgStatus((r && r.err) || '保存失败', 'err')
                return false
            }
            localCfg = r
            localCfgLoaded = true
            // 模型类型 / 提示词配置可能变了：同步输入框的占位提示、悬停说明和设置里的只读提示
            updatePromptHint()
            updateLocalPromptNote()
            syncLocalStepsUi()
            syncUpscaleStrategy()
            if (keepOpen) setLocalDlgStatus('设置已保存', 'ok')
            else closeLocalSettings()
            info(keepOpen ? '本地 AI 设置已保存，继续启动' : '本地 AI 设置已保存')
            await refreshLocalStatus()
            updateAiStatus()
            updateButtons()
            return true
        } catch (e) {
            setLocalDlgStatus('保存失败：' + ((e && e.message) || e), 'err')
            return false
        }
    }
    function closeLocalSettings() {
        closeLocalLog()
        if (aiLocalDlg) aiLocalDlg.classList.add('hidden')
        if (aiLocalHelpDlg) aiLocalHelpDlg.classList.add('hidden')
        // 设置关闭后恢复缺失模型弹框的层级，让它重新显示在最上面（弹框本身没有关闭）
        if (aiMissingDlg) aiMissingDlg.style.zIndex = ''
    }
    function openLocalHelp() {
        if (!aiLocalHelpDlg) return
        closeLocalLog()
        aiLocalHelpDlg.classList.remove('hidden')
        setTimeout(() => {
            const btn = el('ai-local-help-close')
            if (btn) { try { btn.focus() } catch (e) { /* 忽略 */ } }
        }, 0)
    }
    function closeLocalHelp() {
        if (aiLocalHelpDlg) aiLocalHelpDlg.classList.add('hidden')
        if (aiLocalDlg && !aiLocalDlg.classList.contains('hidden')) {
            const btn = el('ai-local-help')
            if (btn) { try { btn.focus() } catch (e) { /* 忽略 */ } }
        }
    }
    async function pickLocalDir() {
        try {
            const r = await hook.invoke({ type: 'comfyui-pick-dir' })
            if (r && r.ok && r.path) {
                aiLocalDirEl.value = r.path
                await fillLocalModels(r.path)
                setLocalDlgStatus('已选择 ComfyUI 目录，记得点「保存」', 'ok')
            }
        } catch (e) { /* 忽略 */ }
    }
    // ===== ComfyUI 日志查看（软件内，异常时排查） =====
    // ComfyUI / tqdm 的输出带 ANSI 转义（颜色、清行、回车刷新进度），直接塞进 <pre> 会露出乱码方块，
    // 这里转成带颜色的 HTML；复制时用 stripAnsi 还原为纯文本。
    const ANSI_FG = ['#4e4e4e', '#f14c4c', '#23d18b', '#e5e510', '#3b8eea', '#d670d6', '#29b8db', '#e5e5e5']
    const ANSI_FG_BRIGHT = ['#8a8a8a', '#ff6b6b', '#5af78e', '#f3f99d', '#57c7ff', '#ff6ac1', '#9aedfe', '#ffffff']
    let localLogRaw = ''
    function ansi256Color(n) {
        const v = Number(n)
        if (!Number.isFinite(v) || v < 0) return null
        if (v < 8) return ANSI_FG[v]
        if (v < 16) return ANSI_FG_BRIGHT[v - 8]
        if (v < 232) {
            const i = v - 16
            const step = (x) => (x === 0 ? 0 : 55 + x * 40)
            return 'rgb(' + step(Math.floor(i / 36)) + ',' + step(Math.floor((i % 36) / 6)) + ',' + step(i % 6) + ')'
        }
        if (v < 256) {
            const g = 8 + (v - 232) * 10
            return 'rgb(' + g + ',' + g + ',' + g + ')'
        }
        return null
    }
    // 终端里的 \r 把光标移回行首覆盖旧内容（tqdm 进度、加载条），逐行只保留最后一次覆盖后的内容
    function normalizeAnsiText(text) {
        return String(text == null ? '' : text)
            .replace(/\r\n/g, '\n')
            .split('\n')
            .map((line) => {
                if (line.indexOf('\r') < 0) return line
                const parts = line.split('\r').filter((s) => s.length > 0)
                return parts.length ? parts[parts.length - 1] : ''
            })
            .join('\n')
    }
    function escapeHtmlText(s) {
        return String(s).replace(/[&<>"']/g, (c) => (
            c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
        ))
    }
    // CSI：颜色 / 清行 / 光标；OSC：标题等；其余单字符转义。非 SGR 的一律丢掉，只保留文字和颜色。
    const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
    const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
    function stripAnsi(text) {
        return normalizeAnsiText(text)
            .replace(ANSI_OSC_RE, '')
            .replace(ANSI_CSI_RE, '')
            .replace(/\x1b[@-_]/g, '')
            .replace(/[\x00\x07]/g, '')
    }
    function ansiToHtml(text) {
        const src = normalizeAnsiText(text)
        const st = {
            fg: null, bg: null,
            bold: false, dim: false, italic: false, underline: false, strike: false, reverse: false,
        }
        const styleText = (s) => {
            const clean = String(s).replace(/[\x00\x07]/g, '')
            if (!clean) return ''
            let fg = st.fg
            let bg = st.bg
            if (st.reverse) {
                const t = fg
                fg = bg || '#d8d8d8'
                bg = t || '#1e1e1e'
            }
            const cls = []
            if (st.bold) cls.push('ansi-bold')
            if (st.dim) cls.push('ansi-dim')
            if (st.italic) cls.push('ansi-italic')
            if (st.underline) cls.push('ansi-underline')
            if (st.strike) cls.push('ansi-strike')
            let css = ''
            if (fg) css += 'color:' + fg + ';'
            if (bg) css += 'background-color:' + bg + ';'
            const body = escapeHtmlText(clean)
            if (!cls.length && !css) return body
            return '<span' + (cls.length ? ' class="' + cls.join(' ') + '"' : '') +
                (css ? ' style="' + css + '"' : '') + '>' + body + '</span>'
        }
        const applySgr = (raw) => {
            const params = String(raw || '').replace(/:/g, ';').split(';')
                .map((s) => (s === '' ? 0 : Number(s) || 0))
            if (!params.length) params.push(0)
            for (let k = 0; k < params.length; k++) {
                const p = params[k]
                if (p === 0) {
                    st.fg = st.bg = null
                    st.bold = st.dim = st.italic = st.underline = st.strike = st.reverse = false
                } else if (p === 1) st.bold = true
                else if (p === 2) st.dim = true
                else if (p === 3) st.italic = true
                else if (p === 4) st.underline = true
                else if (p === 7) st.reverse = true
                else if (p === 9) st.strike = true
                else if (p === 21 || p === 22) { st.bold = false; st.dim = false }
                else if (p === 23) st.italic = false
                else if (p === 24) st.underline = false
                else if (p === 27) st.reverse = false
                else if (p === 29) st.strike = false
                else if (p >= 30 && p <= 37) st.fg = ANSI_FG[p - 30]
                else if (p >= 90 && p <= 97) st.fg = ANSI_FG_BRIGHT[p - 90]
                else if (p === 39) st.fg = null
                else if (p >= 40 && p <= 47) st.bg = ANSI_FG[p - 40]
                else if (p >= 100 && p <= 107) st.bg = ANSI_FG_BRIGHT[p - 100]
                else if (p === 49) st.bg = null
                else if (p === 38 || p === 48) {
                    // 扩展色：38;5;n（256 色）或 38;2;r;g;b（真彩色）
                    const mode = params[k + 1]
                    if (mode === 5) {
                        const c = ansi256Color(params[k + 2])
                        if (c) { if (p === 38) st.fg = c; else st.bg = c }
                        k += 2
                    } else if (mode === 2) {
                        const r = Number(params[k + 2])
                        const g = Number(params[k + 3])
                        const b = Number(params[k + 4])
                        if ([r, g, b].every((n) => Number.isFinite(n))) {
                            const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)))
                            const c = 'rgb(' + clamp(r) + ',' + clamp(g) + ',' + clamp(b) + ')'
                            if (p === 38) st.fg = c; else st.bg = c
                        }
                        k += 4
                    }
                }
            }
        }
        let out = ''
        let last = 0
        const re = /\x1b\[([0-?]*)([ -/]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g
        let m
        while ((m = re.exec(src))) {
            if (m.index > last) out += styleText(src.slice(last, m.index))
            // 只处理纯数字参数的 SGR（m）；光标 / 清行等控制序列直接忽略
            if (m[3] === 'm' && /^[0-9;:]*$/.test(m[1] || '')) applySgr(m[1])
            last = re.lastIndex
        }
        if (last < src.length) out += styleText(src.slice(last))
        return out.replace(/\x07/g, '')
    }
    function formatLogMeta(r) {
        if (!r || !r.ok) return '日志读取失败：' + ((r && r.err) || '未知错误')
        if (r.missing) return '还没有日志：启动本地 AI 后，启动过程和报错会写进 comfyui.log'
        const size = r.size >= 1024 * 1024
            ? (r.size / 1024 / 1024).toFixed(1) + ' MB'
            : Math.max(1, Math.round(r.size / 1024)) + ' KB'
        let time = ''
        if (r.mtime) {
            try { time = new Date(r.mtime).toLocaleString() } catch (e) { time = '' }
        }
        return (r.truncated ? '仅显示最后 200KB · ' : '') + '共 ' + size +
            (time ? ' · 更新于 ' + time : '') + ' · ' + r.path
    }
    async function refreshLocalLog(force) {
        if (!aiLocalLogDlg || aiLocalLogDlg.classList.contains('hidden') || !aiLocalLogTextEl) return
        try {
            const r = await hook.invoke({ type: 'comfyui-log', bytes: 200 * 1024 })
            if (!aiLocalLogTextEl || (aiLocalLogDlg && aiLocalLogDlg.classList.contains('hidden'))) return
            const view = aiLocalLogTextEl
            // 用户往上翻看旧内容时不要强行拉回底部
            const atBottom = view.scrollTop + view.clientHeight >= view.scrollHeight - 24
            const next = (r && r.text) || (r && r.missing
                ? '（还没有日志：启动本地 AI 后，启动过程和报错会写在这里）'
                : '（日志为空）')
            if (localLogRaw !== next) {
                localLogRaw = next
                view.innerHTML = ansiToHtml(next)
                if (force || atBottom) view.scrollTop = view.scrollHeight
            }
            if (aiLocalLogMetaEl) aiLocalLogMetaEl.textContent = formatLogMeta(r)
        } catch (e) {
            if (aiLocalLogMetaEl) aiLocalLogMetaEl.textContent = '日志读取失败：' + ((e && e.message) || e)
        }
    }
    function stopLocalLogTimer() {
        if (aiLocalLogTimer) {
            clearInterval(aiLocalLogTimer)
            aiLocalLogTimer = 0
        }
    }
    function scheduleLocalLog() {
        stopLocalLogTimer()
        if (!aiLocalLogAutoEl || !aiLocalLogAutoEl.checked) return
        aiLocalLogTimer = setInterval(() => refreshLocalLog(false), 2000)
    }
    function openLocalLog() {
        if (!aiLocalLogDlg) return
        aiLocalLogDlg.classList.remove('hidden')
        localLogRaw = ''
        setLocalLogNote('')
        if (aiLocalLogTextEl) aiLocalLogTextEl.textContent = '正在读取…'
        refreshLocalLog(true)
        scheduleLocalLog()
    }
    function closeLocalLog() {
        stopLocalLogTimer()
        if (aiLocalLogDlg) aiLocalLogDlg.classList.add('hidden')
    }
    function openLocalLogFile() {
        hook.invoke({ type: 'comfyui-open-log' }).then((r) => {
            if (!r || !r.ok) info((r && r.err) || '打开 ComfyUI 日志失败')
        }).catch(() => info('打开 ComfyUI 日志失败'))
    }
    async function copyLocalLog() {
        // 复制去 ANSI 的纯文本，粘到聊天 / 记事本里不会带颜色控制符
        const text = localLogRaw ? stripAnsi(localLogRaw) : (aiLocalLogTextEl ? aiLocalLogTextEl.textContent : '')
        if (!text || text === '正在读取…') { info('日志还是空的，稍后再试'); return }
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text)
            } else {
                const ta = document.createElement('textarea')
                ta.value = text
                ta.style.position = 'fixed'
                ta.style.left = '-9999px'
                document.body.appendChild(ta)
                ta.select()
                document.execCommand('copy')
                document.body.removeChild(ta)
            }
            info('日志已复制到剪贴板')
        } catch (e) {
            info('复制失败，可点「用编辑器打开」查看完整日志')
        }
    }
    function openLocalDir() {
        hook.invoke({ type: 'comfyui-open-dir' }).then((r) => {
            if (!r || !r.ok) info((r && r.err) || '打开 ComfyUI 目录失败')
        }).catch(() => info('打开 ComfyUI 目录失败'))
    }
    // 设置弹窗顶部的说明默认收起，点标题旁的问号才展开
    function setTipOpen(box, btn, open) {
        if (box) box.classList.toggle('hidden', !open)
        if (btn) {
            const label = open ? '隐藏说明' : '显示说明'
            btn.setAttribute('aria-expanded', open ? 'true' : 'false')
            btn.title = label
            btn.setAttribute('aria-label', label)
        }
    }
    // 模型名和上面的预设下拉保持一致：手填了列表外的模型（例如其他万相模型）就切到「自定义」
    function syncAiModelPreset() {
        if (!aiModelEl || !aiModelPresetEl) return
        const v = String(aiModelEl.value || '').trim()
        let hit = ''
        const opts = Array.prototype.slice.call(aiModelPresetEl.options)
        for (const o of opts) {
            if (o.value && o.value === v) { hit = o.value; break }
        }
        aiModelPresetEl.value = hit
    }
    async function openAiSettings() {
        if (!active || !aiDlg) return
        setTipOpen(aiTipEl, aiTipBtnEl, false)
        if (aiHelpDlg) aiHelpDlg.classList.add('hidden')
        if (aiLocalDlg) aiLocalDlg.classList.add('hidden')
        if (aiLocalHelpDlg) aiLocalHelpDlg.classList.add('hidden')
        if (aiTranslateDlg) aiTranslateDlg.classList.add('hidden')
        closeMissingModels()
        await refreshAiConfig()
        updateAiCount()
        const c = aiCfg || {}
        aiEndpointEl.value = c.endpoint || 'https://dashscope.aliyuncs.com/api/v1'
        aiModelEl.value = c.model || 'qwen-image-2.1-turbo'
        syncAiModelPreset()
        ensureAiPrompt('cloud')
        aiKeyEl.value = ''
        aiKeyClearEl.checked = false
        aiKeyClearEl.disabled = !c.hasKey
        aiKeyEl.placeholder = c.hasKey
            ? '已保存（' + (c.keyHint || '****') + '），留空保持不变'
            : 'sk-...'
        setAiDlgStatus(c.hasKey
            ? '已保存 API Key（' + (c.keyHint || '****') + '）'
            : '尚未保存 API Key，请填写后保存', c.hasKey ? 'ok' : '')
        syncTranslateModeSelects()
        aiDlg.classList.remove('hidden')
        if (!c.hasKey) {
            setTimeout(() => { try { aiKeyEl.focus() } catch (e) { /* 忽略 */ } }, 0)
        }
    }
    async function saveAiSettings() {
        if (!aiEndpointEl) return
        const endpoint = String(aiEndpointEl.value || '').trim()
        const model = String(aiModelEl.value || '').trim()
        const prompt = currentAiPrompt('cloud')
        const apiKey = String(aiKeyEl.value || '').trim()
        const clearKey = !!(aiKeyClearEl && aiKeyClearEl.checked)
        const compatEndpoint = /\/compatible-mode\/v1(?:\/|$)/i.test(endpoint)
        if (!/^https:\/\/\S+$/i.test(endpoint)) {
            setAiDlgStatus('服务地址必须以 https:// 开头', 'err')
            return
        }
        if (!model) {
            setAiDlgStatus('请填写模型名称', 'err')
            return
        }
        if (!apiKey && !clearKey && !(aiCfg && aiCfg.hasKey)) {
            setAiDlgStatus('请填写 API Key', 'err')
            return
        }
        setAiDlgStatus('正在保存…')
        try {
            const r = await hook.invoke({
                type: 'ai-inpaint-config-save',
                endpoint, model, prompt, apiKey, clearKey,
            })
            if (!r || !r.ok) {
                setAiDlgStatus((r && r.err) || '保存失败', 'err')
                return
            }
            aiCfg = r
            aiCfgLoaded = true
            aiReady = !!r.hasKey
            ensureAiPrompt('cloud')
            saveCfg()
            closeAiSettings()
            info(aiReady
                ? ('AI 填充设置已保存' + (compatEndpoint ? '（服务地址已自动转为 /api/v1）' : ''))
                : '已清除 AI 填充 API Key')
            updateAiStatus()
            updateButtons()
        } catch (e) {
            setAiDlgStatus('保存失败：' + ((e && e.message) || e), 'err')
        }
    }
    function closeAiSettings() {
        if (aiDlg) aiDlg.classList.add('hidden')
        if (aiHelpDlg) aiHelpDlg.classList.add('hidden')
    }
    function openAiHelp() {
        if (!aiHelpDlg) return
        aiHelpDlg.classList.remove('hidden')
        // 把焦点移到帮助层，Esc 才能由帮助层自己的 keydown 处理
        setTimeout(() => {
            const btn = document.getElementById('ai-help-close')
            if (btn) { try { btn.focus() } catch (e) { /* 忽略 */ } }
        }, 0)
    }
    function closeAiHelp() {
        if (aiHelpDlg) aiHelpDlg.classList.add('hidden')
        // 关闭帮助后把焦点还给设置里的「帮助」按钮，键盘操作不会停留在隐藏元素上
        if (aiDlg && !aiDlg.classList.contains('hidden')) {
            const btn = document.getElementById('ai-help')
            if (btn) { try { btn.focus() } catch (e) { /* 忽略 */ } }
        }
    }
    function openBailianConsole(page) {
        hook.invoke({
            type: 'open-bailian-console',
            page: page === 'api-key' ? 'api-key' : '',
        }).then((r) => {
            if (!r || !r.ok) info('打开百炼页面失败')
        }).catch(() => info('打开百炼页面失败'))
    }

    // ===== 几何 =====
    function imageEl() {
        return document.getElementById('img-single')
    }
    // 屏幕坐标 -> 原图像素（自然方向）；指针不在图片上返回 null
    function toImage(e) {
        if (!hook || !hook.normFromClient || !maskW || !maskH) return null
        const n = hook.normFromClient(e.clientX, e.clientY)
        if (!n) return null
        return {
            x: Math.min(maskW - 0.001, Math.max(0, n.nu * maskW)),
            y: Math.min(maskH - 0.001, Math.max(0, n.nv * maskH)),
        }
    }
    // 屏幕笔刷直径 -> 原图像素直径：按图片当前显示宽度换算（offsetWidth 不受 transform 影响）
    function brushFullPx() {
        const img = imageEl()
        const dw = img ? img.offsetWidth : 0
        const screen = brushPx()
        if (!dw || !maskW) return screen
        return Math.max(1, screen * maskW / dw)
    }
    function canvasPoint(e) {
        const r = canvas.getBoundingClientRect()
        return { x: e.clientX - r.left, y: e.clientY - r.top }
    }

    // ===== 遮罩绘制 =====
    function maskCtx() {
        // 颜色范围需要对遮罩按小块 getImageData / putImageData，声明 willReadFrequently
        // 让 Chromium 保留 CPU 副本，避免每段笔迹都触发一次 GPU 回读
        return maskCanvas ? maskCanvas.getContext('2d', { willReadFrequently: true }) : null
    }
    function resetMaskCanvas() {
        if (!maskCanvas) return
        maskCanvas.width = maskW
        maskCanvas.height = maskH
    }
    // 记录涂抹范围，应用时只读取这块 ROI 的遮罩，避免对整张 12MP 遮罩做 getImageData
    function expandBox(box, p, width) {
        const r = width / 2 + 2
        const x0 = Math.max(0, Math.floor(p.x - r))
        const y0 = Math.max(0, Math.floor(p.y - r))
        const x1 = Math.min(maskW - 1, Math.ceil(p.x + r))
        const y1 = Math.min(maskH - 1, Math.ceil(p.y + r))
        if (!box) return { x0, y0, x1, y1 }
        if (x0 < box.x0) box.x0 = x0
        if (y0 < box.y0) box.y0 = y0
        if (x1 > box.x1) box.x1 = x1
        if (y1 > box.y1) box.y1 = y1
        return box
    }
    function strokeComposite(kind) {
        return kind === 'source' ? 'destination-over' : 'source-over'
    }
    function paintDot(ctx, p, width, kind) {
        // 参考笔迹画在已有内容“下面”：红色移除区域永远优先，重叠处不会被蓝色覆盖
        ctx.globalCompositeOperation = strokeComposite(kind)
        ctx.fillStyle = strokeColor(kind)
        ctx.beginPath()
        ctx.arc(p.x, p.y, Math.max(width / 2, 0.5), 0, Math.PI * 2)
        ctx.fill()
        ctx.globalCompositeOperation = 'source-over'
    }
    function paintSegment(ctx, a, b, width, kind) {
        ctx.globalCompositeOperation = strokeComposite(kind)
        ctx.strokeStyle = strokeColor(kind)
        ctx.lineWidth = width
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b.x, b.y)
        ctx.stroke()
        ctx.globalCompositeOperation = 'source-over'
    }
    function strokeColor(kind) {
        return kind === 'source' ? SOURCE_COLOR : MASK_COLOR
    }
    // 可见画面 = 原图 + 已应用的填充结果。取色与颜色比对都用它，
    // 与应用时交给原生 / AI 的取样来源保持一致（看到什么颜色就按什么颜色算）。
    function drawVisibleRegion(ctx, x0, y0, w, h) {
        if (!fullImage) return
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(fullImage, x0, y0, w, h, 0, 0, w, h)
        for (const p of resultPatches) {
            const ix0 = Math.max(x0, p.x), iy0 = Math.max(y0, p.y)
            const ix1 = Math.min(x0 + w, p.x + p.w), iy1 = Math.min(y0 + h, p.y + p.h)
            if (ix1 <= ix0 || iy1 <= iy0) continue
            ctx.drawImage(p.canvas,
                ix0 - p.x, iy0 - p.y, ix1 - ix0, iy1 - iy0,
                ix0 - x0, iy0 - y0, ix1 - ix0, iy1 - iy0)
        }
    }
    function scratchCanvas(which, w, h) {
        let c = which === 'stroke' ? strokeScratch : sourceScratch
        if (!c) {
            c = document.createElement('canvas')
            if (which === 'stroke') strokeScratch = c
            else sourceScratch = c
        }
        // 改尺寸会顺带清空；尺寸没变时由调用方 clearRect
        if (c.width !== w || c.height !== h) {
            c.width = w
            c.height = h
        }
        return c
    }
    function colorMatches(data, i, range) {
        const r = data[i], g = data[i + 1], b = data[i + 2]
        return r >= range.loR && r <= range.hiR &&
            g >= range.loG && g <= range.hiG &&
            b >= range.loB && b <= range.hiB
    }
    // 颜色范围落笔：先在临时画布上画出笔迹形状，再按原图颜色逐像素裁剪后写回遮罩。
    // a === b 时画圆点，否则画一段圆头线段；kind 仍遵守「红色优先」的合成规则。
    function paintRanged(a, b, width, kind, range) {
        if (!fullImage || !maskCanvas || !range) return
        const ctx = maskCtx()
        if (!ctx) return
        const r = width / 2 + 1
        const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - r))
        const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - r))
        const x1 = Math.min(maskW, Math.ceil(Math.max(a.x, b.x) + r))
        const y1 = Math.min(maskH, Math.ceil(Math.max(a.y, b.y) + r))
        const w = x1 - x0, h = y1 - y0
        if (w <= 0 || h <= 0) return

        // 1) 笔迹形状（只关心 alpha）
        const shape = scratchCanvas('stroke', w, h)
        const sctx = shape.getContext('2d', { willReadFrequently: true })
        sctx.setTransform(1, 0, 0, 1, 0, 0)
        sctx.clearRect(0, 0, w, h)
        sctx.translate(-x0, -y0)
        if (a === b) paintDot(sctx, a, width, kind)
        else paintSegment(sctx, a, b, width, kind)
        sctx.setTransform(1, 0, 0, 1, 0, 0)
        const shapeData = sctx.getImageData(0, 0, w, h).data

        // 2) 这块区域当前显示的颜色
        const src = scratchCanvas('source', w, h)
        const srcCtx = src.getContext('2d', { willReadFrequently: true })
        srcCtx.setTransform(1, 0, 0, 1, 0, 0)
        drawVisibleRegion(srcCtx, x0, y0, w, h)
        const srcData = srcCtx.getImageData(0, 0, w, h).data

        // 3) 与遮罩现有内容合成：移除（红）覆盖参考（蓝），参考不覆盖任何已有笔迹
        const out = ctx.getImageData(x0, y0, w, h)
        const data = out.data
        const sr = kind === 'source' ? 47 : 255
        const sg = kind === 'source' ? 123 : 59
        const sb = kind === 'source' ? 255 : 48
        for (let i = 0; i < data.length; i += 4) {
            if (shapeData[i + 3] === 0) continue
            if (srcData[i + 3] < 8) continue          // 透明像素不涂
            if (!colorMatches(srcData, i, range)) continue
            if (kind === 'source' && data[i + 3] !== 0) continue
            data[i] = sr
            data[i + 1] = sg
            data[i + 2] = sb
            data[i + 3] = kind === 'source'
                ? shapeData[i + 3]
                : Math.max(data[i + 3], shapeData[i + 3])
        }
        ctx.putImageData(out, x0, y0)
    }
    // 擦除：同时擦掉红色移除笔迹和蓝色参考笔迹。
    // 用笔迹形状的 alpha 逐像素下调不透明度，经过的地方两种颜色一起变淡（略过透明像素）。
    function eraseRanged(a, b, width) {
        if (!maskCanvas) return
        const ctx = maskCtx()
        if (!ctx) return
        const r = width / 2 + 1
        const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - r))
        const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - r))
        const x1 = Math.min(maskW, Math.ceil(Math.max(a.x, b.x) + r))
        const y1 = Math.min(maskH, Math.ceil(Math.max(a.y, b.y) + r))
        const w = x1 - x0, h = y1 - y0
        if (w <= 0 || h <= 0) return

        // 1) 笔迹形状（只关心 alpha）
        const shape = scratchCanvas('stroke', w, h)
        const sctx = shape.getContext('2d', { willReadFrequently: true })
        sctx.setTransform(1, 0, 0, 1, 0, 0)
        sctx.globalCompositeOperation = 'source-over'
        sctx.clearRect(0, 0, w, h)
        sctx.fillStyle = '#fff'
        sctx.strokeStyle = '#fff'
        sctx.lineWidth = width
        sctx.lineCap = 'round'
        sctx.lineJoin = 'round'
        sctx.beginPath()
        if (a === b) {
            sctx.arc(a.x - x0, a.y - y0, Math.max(width / 2, 0.5), 0, Math.PI * 2)
            sctx.fill()
        } else {
            sctx.moveTo(a.x - x0, a.y - y0)
            sctx.lineTo(b.x - x0, b.y - y0)
            sctx.stroke()
        }
        const shapeData = sctx.getImageData(0, 0, w, h).data

        // 2) 红色和蓝色笔迹一起下调 alpha
        const out = ctx.getImageData(x0, y0, w, h)
        const data = out.data
        for (let i = 0; i < data.length; i += 4) {
            const sa = shapeData[i + 3]
            if (!sa || data[i + 3] === 0) continue
            data[i + 3] = Math.round(data[i + 3] * (1 - sa / 255))
        }
        ctx.putImageData(out, x0, y0)
    }
    function paintStrokeDot(st, p) {
        if (st.kind === 'erase') eraseRanged(p, p, st.width)
        else if (st.range) paintRanged(p, p, st.width, st.kind, st.range)
        else paintDot(maskCtx(), p, st.width, st.kind)
    }
    function paintStrokeSegment(st, a, b) {
        if (st.kind === 'erase') eraseRanged(a, b, st.width)
        else if (st.range) paintRanged(a, b, st.width, st.kind, st.range)
        else paintSegment(maskCtx(), a, b, st.width, st.kind)
    }
    // 重画顺序：严格按落笔顺序重放三种笔迹。参考（蓝）用 destination-over 画在红色下面，
    // 因此红色始终优先；擦除按落笔顺序、红色和蓝色一起擦掉。
    // ===== 遮罩记录（只保留最近一次） =====
    // 笔迹存原图像素整数，点距本来就被过滤过；g 记录哪些点是“断笔”后的起点，
    // 恢复时才能保持多段笔迹不连成直线。格式与 main/inpaint-mask.js 对应。
    function encodeStroke(st, kind) {
        const p = []
        const g = []
        for (let i = 0; i < st.points.length; i++) {
            const pt = st.points[i]
            p.push(Math.round(pt.x), Math.round(pt.y))
            if (pt.gap) g.push(i)
        }
        return { k: kind, w: st.width, p: p, g: g, q: st.seq }
    }
    function maskRecordStrokes() {
        const out = []
        for (const st of maskStrokes) out.push(encodeStroke(st, 'm'))
        for (const st of sourceStrokes) out.push(encodeStroke(st, 's'))
        // 新旧记录都用 'em'：擦除现在不区分颜色，'es' 只作为旧记录的兼容读入
        for (const st of eraseStrokes) out.push(encodeStroke(st, 'em'))
        return out
    }
    function decodeStroke(raw) {
        const kind = raw.k === 's' ? 'source' : (raw.k === 'em' || raw.k === 'es' ? 'erase' : 'mask')
        const gaps = {}
        if (Array.isArray(raw.g)) for (const i of raw.g) gaps[i] = true
        const points = []
        for (let i = 0; i + 1 < raw.p.length; i += 2) {
            points.push({ x: raw.p[i], y: raw.p[i + 1], gap: !!gaps[i / 2] })
        }
        return { points: points, width: raw.w, kind: kind, seq: Number(raw.q) || 0 }
    }
    // 写入 / 清除最近一次遮罩；没有笔迹时删除记录，避免下次恢复出一张空遮罩
    function saveMaskNow() {
        if (!active || !file || !maskW || !maskH) return
        if (!hook || !hook.invoke) return
        // 落盘前顺手清掉已经没用的擦除笔迹：以前这类笔迹会被写进记录，
        // 下次进入恢复出一份「有笔迹但画面空白」的遮罩
        pruneDeadErases()
        let points = 0
        for (const st of maskStrokes) points += st.points.length
        for (const st of sourceStrokes) points += st.points.length
        for (const st of eraseStrokes) points += st.points.length
        if (points > MAX_RECORD_POINTS) {
            // 不留下更早的半份遮罩（恢复出来会缺笔迹），直接清掉记录并提示一次
            if (!maskRecordTooLarge) {
                maskRecordTooLarge = true
                try {
                    const r = hook.invoke({ type: 'inpaint-mask-clear', path: file })
                    if (r && typeof r.catch === 'function') r.catch(() => { /* 忽略 */ })
                } catch (e) { /* 忽略 */ }
                info('遮罩笔迹过多，本次不记录到磁盘（退出后不会自动恢复），不影响涂抹和应用')
            }
            return
        }
        maskRecordTooLarge = false
        const strokes = maskRecordStrokes()
        const msg = { type: strokes.length ? 'inpaint-mask-save' : 'inpaint-mask-clear', path: file, w: maskW, h: maskH, strokes: strokes }
        try {
            const r = hook.invoke(msg)
            if (r && typeof r.catch === 'function') r.catch(() => { /* 记录失败不影响继续涂抹 */ })
        } catch (e) { /* 忽略 */ }
    }
    async function restoreMask(token) {
        if (!hook || !hook.invoke) return 0
        let r = null
        try {
            r = await hook.invoke({ type: 'inpaint-mask-get', path: file })
        } catch (e) {
            return 0
        }
        if (!active || token !== session) return 0
        const rec = r && r.mask
        if (!rec || !Array.isArray(rec.strokes) || !rec.strokes.length) return 0
        if (Number(rec.w) !== maskW || Number(rec.h) !== maskH) return 0
        let maxSeq = 0
        for (const raw of rec.strokes) {
            if (!raw || !Array.isArray(raw.p) || raw.p.length < 2) continue
            const st = decodeStroke(raw)
            if (!st.points.length) continue
            if (st.kind === 'source') sourceStrokes.push(st)
            else if (st.kind === 'erase') eraseStrokes.push(st)
            else maskStrokes.push(st)
            if (st.seq > maxSeq) maxSeq = st.seq
        }
        strokeSeq = Math.max(strokeSeq, maxSeq)
        // 旧记录里可能只剩「擦除」笔迹（先涂红、再擦掉、然后应用）：它们已经擦不到任何东西，
        // 恢复出来画面上什么都没有，却会提示一句「已恢复上次的遮罩」。直接丢掉并清掉这份记录
        pruneDeadErases()
        if (!maskStrokes.length && !sourceStrokes.length && !eraseStrokes.length) {
            try {
                const c = hook.invoke({ type: 'inpaint-mask-clear', path: file })
                if (c && typeof c.catch === 'function') c.catch(() => { /* 忽略 */ })
            } catch (e) { /* 忽略 */ }
            return 0
        }
        rebuildMask()
        updateButtons()
        return maskStrokes.length + sourceStrokes.length + eraseStrokes.length
    }
    // 已应用的结果还没写进文件时，关闭软件 / 退出填充前提醒一次
    function notifyUnsaved() {
        if (!hook || !hook.invoke) return
        try {
            const r = hook.invoke({ type: 'inpaint-unsaved', unsaved: !!(active && unsavedResults) })
            if (r && typeof r.catch === 'function') r.catch(() => { /* 忽略 */ })
        } catch (e) { /* 忽略 */ }
    }
    function setUnsavedResults(v) {
        const next = !!v
        if (unsavedResults === next) return
        unsavedResults = next
        notifyUnsaved()
    }
    function refreshUnsaved() {
        setUnsavedResults(resultPatches.length > savedPatchCount || baselineDirty)
    }
    async function confirmDiscard() {
        if (!hook || !hook.invoke) return true
        try {
            const r = await hook.invoke({ type: 'confirm-discard-inpaint' })
            return !!(r && r.ok)
        } catch (e) {
            return true
        }
    }
    // 用户主动退出填充：有未保存结果时先确认；silent=true 时退出后由调用方负责重绘
    async function requestExit(opts) {
        if (!active) return true
        // 改范围编辑中退出：先恢复原来的 AI 结果，再按正常流程提示保存 / 放弃，
        // 避免把已经应用的返回图当成未确认的临时状态一起丢掉。
        if (aiRepaste) cancelAiRepaste(true)
        if (unsavedResults && !(await confirmDiscard())) return false
        exit(!!(opts && opts.silent))
        return true
    }

    function allStrokes() {
        const bySeq = (a, b) => a.seq - b.seq
        return maskStrokes.concat(sourceStrokes, eraseStrokes).sort(bySeq)
    }
    // 擦除笔迹只会擦掉「比它更早画出来」的红色 / 蓝色笔迹：应用之后红色移除笔迹会清空，
    // 之前用来擦它的擦除笔迹就再没有作用了。留着不但白占一份回退，退出时还会被写进
    // 「最近一次遮罩」，下次进入只恢复回一道看不见的擦除笔迹（提示已恢复，画面上什么都没有）。
    function pruneDeadErases() {
        if (!eraseStrokes.length) return
        let first = Infinity
        for (const st of maskStrokes) if (st.seq < first) first = st.seq
        for (const st of sourceStrokes) if (st.seq < first) first = st.seq
        if (!isFinite(first)) {
            eraseStrokes = []
            return
        }
        eraseStrokes = eraseStrokes.filter((st) => st.seq > first)
    }
    // 撤销 / 清除后按笔迹全量重建，避免依赖增量绘制的中间状态
    function rebuildMask() {
        const ctx = maskCtx()
        if (!ctx) return
        ctx.clearRect(0, 0, maskW, maskH)
        maskBox = null
        sourceBox = null
        for (const st of allStrokes()) {
            if (!st.points.length) continue
            if (st.kind !== 'erase') {
                // 擦除笔迹不扩大 ROI：它只会让遮罩变小
                let box = st.kind === 'source' ? sourceBox : maskBox
                for (const p of st.points) box = expandBox(box, p, st.width)
                if (st.kind === 'source') sourceBox = box
                else maskBox = box
            }
            if (st.points.length === 1) {
                paintStrokeDot(st, st.points[0])
                continue
            }
            for (let i = 1; i < st.points.length; i++) {
                const a = st.points[i - 1], b = st.points[i]
                // 中途离开过图片：这里是一段新笔迹的起点，不能和上一个点连成直线
                if (b.gap) paintStrokeDot(st, b)
                else paintStrokeSegment(st, a, b)
            }
        }
    }

    // ===== 覆盖层重绘 =====
    function sync() {
        if (!active || !canvas) return
        const vw = hook.viewW ? hook.viewW() : 0
        const vh = hook.viewH ? hook.viewH() : 0
        if (vw > 0 && vh > 0 && (canvas.width !== vw || canvas.height !== vh)) {
            canvas.width = vw
            canvas.height = vh
        }
        const ctx = canvas.getContext('2d')
        ctx.clearRect(0, 0, canvas.width, canvas.height)

        const img = imageEl()
        if (!img || !maskW || !maskH) return
        const r = img.getBoundingClientRect()
        if (!r.width || !r.height) return
        const dw = img.offsetWidth
        const dh = img.offsetHeight
        if (!dw || !dh) return
        const cr = canvas.getBoundingClientRect()
        const cx = r.left + r.width / 2 - cr.left
        const cy = r.top + r.height / 2 - cr.top
        const angle = hook.angle ? hook.angle() : 0

        ctx.save()
        ctx.translate(cx, cy)
        ctx.rotate(angle * Math.PI / 2)
        ctx.imageSmoothingEnabled = true

        if (resultPatches.length && !applyCompareHold) {
            // 只贴各次应用的 ROI：其余像素与原图相同，不必复制整张结果图
            const s = dw / maskW
            for (const p of resultPatches) {
                // 改范围期间暂时隐藏这次 AI 结果，露出原图方便看清贴回范围
                if (p.repasteHidden) continue
                ctx.drawImage(p.canvas, -dw / 2 + p.x * s, -dh / 2 + p.y * s, p.w * s, p.h * s)
            }
        }
        // 新涂抹的笔迹（红 = 移除，蓝 = 参考）叠在已填充结果之上；应用后移除笔迹会清空
        if (maskCanvas && (maskStrokes.length || sourceStrokes.length || eraseStrokes.length)) {
            ctx.globalAlpha = 0.42
            ctx.drawImage(maskCanvas, -dw / 2, -dh / 2, dw, dh)
            ctx.globalAlpha = 1
        }
        // 复制：源区域虚线圈 + 跟随鼠标的粘贴预览
        drawCopyOverlay(ctx, dw / maskW, dw, dh)
        ctx.restore()

        // 画笔圈：处理中和平移（空格 / 中键）时不显示
        if (cursor && !busy && !spaceDown && !panDrag) {
            const radius = Math.max(2, brushPx() / 2)
            ctx.save()
            ctx.beginPath()
            ctx.arc(cursor.x, cursor.y, radius, 0, Math.PI * 2)
            ctx.strokeStyle = CURSOR_RING_DARK
            ctx.lineWidth = 3
            ctx.stroke()
            // 启用颜色范围后内圈用取到的颜色，随时能看出当前按什么颜色涂抹；
            // 擦除模式下红蓝都会擦掉，内圈改用默认亮色，不再提示单一颜色；
            // 普通模式下按住 Alt 时内圈变蓝，提示这一笔会作为参考区域；复制模式下按住 Alt 表示重新选源。
            const ringSource = copyOn
                ? altDown
                : (!eraseOn && !aiAnyOn() && (altDown || brushMode === 'source'))
            ctx.strokeStyle = eraseOn
                ? CURSOR_RING_LIGHT
                : (colorRangeOn && colorRange && !colorRangeArmed
                    ? 'rgb(' + colorRange.r + ', ' + colorRange.g + ', ' + colorRange.b + ')'
                    : (ringSource ? SOURCE_COLOR : CURSOR_RING_LIGHT))
            ctx.lineWidth = 1
            ctx.stroke()
            ctx.restore()
        }
    }
    function scheduleSync() {
        if (framePending) return
        framePending = true
        requestAnimationFrame(() => {
            framePending = false
            sync()
        })
    }

    // ===== 按钮状态 =====
    // 「改范围」只对最近一次 AI 填充生效：只保留最近一个 patch 的返回图数据，
    // 后续再做本机填充 / 复制时这个入口会隐藏，避免改动已被覆盖的旧结果。
    function lastAiPatch() {
        const p = resultPatches[resultPatches.length - 1]
        return p && p.aiRaw ? p : null
    }
    function updateAiRangeBtn(locked) {
        if (!aiRangeEl) return
        const p = aiRepaste ? aiRepaste.patch : lastAiPatch()
        const can = !!p
        aiRangeEl.classList.toggle('hidden', !can)
        aiRangeEl.disabled = !can || !!locked
        aiRangeEl.classList.toggle('on', !!aiRepaste)
        aiRangeEl.setAttribute('aria-pressed', aiRepaste ? 'true' : 'false')
        aiRangeEl.title = aiRepaste
            ? '改范围已开启：调整红色遮罩后点「重贴」用同一张返回图重新贴回（不重新调用 AI）；再点一次取消并恢复原结果'
            : '改范围：AI 返回后调整贴回用的红色遮罩，再点「重贴」用同一张返回图重新贴回（不重新调用 AI）'
    }
    function updateButtons() {
        const hasWork = !!(resultPatches.length || maskStrokes.length || sourceStrokes.length ||
            eraseStrokes.length || baselineUndo || baselineDirty)
        // autoApplyLock：自动应用刚触发、apply() 还没走到 busy = true 的间隙，同样不能再次落笔 / 应用
        const locked = busy || autoApplyLock
        if (undoEl) undoEl.disabled = locked || !hasWork
        if (clearEl) clearEl.disabled = locked || !hasWork
        if (applyEl) {
            applyEl.disabled = locked
            // 改范围时「应用」变成「重贴」：直接用上次 AI 返回图按新遮罩贴回，不再调用模型
            applyEl.textContent = locked ? '处理中…' : (aiRepaste ? '重贴' : '应用')
            const armed = armedAction()
            applyEl.title = aiRepaste
                ? '用上次 AI 返回图按当前红色遮罩重新贴回（不重新调用模型）'
                : (armed
                    ? '应用（当前：' + armedActionName(armed) + '）—— 点这里才开始调用后端'
                    : '应用内容填充（Enter）')
        }
        updateAiRangeBtn(locked)
        if (aiFullBtnEl) aiFullBtnEl.disabled = busy || !!aiRepaste
        if (aiSeedvrEl) aiSeedvrEl.disabled = busy || !!aiRepaste
        if (aiUpscaleEl) aiUpscaleEl.disabled = busy || !!aiRepaste
        if (aiStrategyRunEl) aiStrategyRunEl.disabled = busy || !!aiRepaste
        if (saveEl) saveEl.disabled = locked || (!resultPatches.length && !baselineDirty)
        if (brushEl) brushEl.disabled = locked
        if (repeatEl) {
            // 多次应用只在普通填充下生效：AI 模式要手动点「应用」，避免连续调用模型；
            // 复制模式只做像素粘贴，不产生移除区域，同样不参与
            repeatEl.disabled = locked || aiAnyOn() || copyOn
            repeatEl.title = repeatTitle()
        }
        // 加强只作用于本机 PatchMatch；AI 模式下由模型处理，置灰避免误解
        if (boostEl) {
            boostEl.disabled = locked || aiAnyOn()
            boostEl.title = boostTitle()
        }
        if (modeMaskEl) modeMaskEl.disabled = busy || aiAnyOn() || copyOn
        if (modeSourceEl) {
            modeSourceEl.disabled = busy || aiAnyOn() || copyOn
            modeSourceEl.title = copyOn
                ? '复制模式下先取消复制，才能切换移除 / 参考笔刷'
                : (aiAnyOn()
                    ? (localAiOn()
                        ? '本地 AI 填充只使用红色移除区域，不支持蓝色参考笔刷'
                        : 'AI 填充只使用红色移除区域，不支持蓝色参考笔刷')
                    : '涂抹取样参考区域（蓝色），只从这里找纹理；不涂则自动从周围取样。普通填充下按住 Alt 涂抹也会按参考笔刷处理，并直接替换之前的参考区域（擦除开关开启时不生效；多次应用下同样有效）')
        }
        if (copyEl) {
            copyEl.disabled = locked
            copyEl.title = copyTitle()
        }
        // 改范围期间不允许切换云端 / 本地 AI，避免编辑中的遮罩被切模式重置
        if (aiEl) aiEl.disabled = busy || !!aiRepaste
        if (aiSetEl) aiSetEl.disabled = busy
        if (aiLocalEl) aiLocalEl.disabled = busy || !!aiRepaste
        if (aiLocalSetEl) aiLocalSetEl.disabled = busy
        if (aiLocalStartEl) aiLocalStartEl.disabled = busy || localStartPending || (localStatus.starting && !localStatus.adopted)
        if (aiPromptEl) aiPromptEl.disabled = busy
        if (aiRefEl) aiRefEl.disabled = busy
        if (aiRefClearEl) aiRefClearEl.disabled = busy || !aiRef
        if (aiStepEl) aiStepEl.disabled = busy || aiStepSaving || !!(localCfg && localCfg.turbo)
        if (aiPromptResetEl) aiPromptResetEl.disabled = busy
        if (aiPromptTranslateEl) aiPromptTranslateEl.disabled = busy || aiTranslateBusy
        // 擦除开关在 AI 模式下也能用（红色遮罩同样可能需要修边，开启后红蓝笔迹都会擦）；
        // 复制模式下点击画面是选源 / 粘贴，不画笔迹，擦除和颜色范围先置灰
        if (eraseEl) eraseEl.disabled = busy || copyOn
        // 颜色范围对移除 / 参考（以及 AI 模式的红色遮罩）都生效，处理中只置灰
        if (colorRangeEl) colorRangeEl.disabled = busy || copyOn
        if (colorChipEl) colorChipEl.disabled = busy || copyOn
    }

    // ===== 颜色范围 =====
    // 画布光标：平移时抓手，复制 / 取色时 copy，其余十字
    function canvasCursorStyle() {
        if (panDrag) return 'grabbing'
        if (spaceDown) return 'grab'
        return (copyOn || (colorRangeOn && colorRangeArmed)) ? 'copy' : 'crosshair'
    }
    function syncCanvasCursor() {
        if (!canvas) return
        canvas.style.cursor = (active && enabled) ? canvasCursorStyle() : ''
    }
    function updateColorRangeUi() {
        if (colorRangeEl) {
            colorRangeEl.classList.toggle('on', colorRangeOn)
            colorRangeEl.setAttribute('aria-pressed', colorRangeOn ? 'true' : 'false')
            colorRangeEl.title = colorRangeOn
                ? '颜色范围已启用：只涂抹取色范围内（画笔圆圈里出现的颜色）的像素，再点一次关闭'
                : '颜色范围：启用后在画面上点一下取色，取画笔圆圈内的实际颜色作为范围，之后只有落在这个范围内的像素才会被涂上；移除 / 参考笔刷都适用'
        }
        if (colorChipEl) {
            colorChipEl.classList.toggle('hidden', !colorRangeOn)
            colorChipEl.classList.toggle('armed', colorRangeOn && colorRangeArmed)
            if (colorRange) {
                colorChipEl.style.backgroundColor = 'rgb(' + colorRange.r + ', ' + colorRange.g + ', ' + colorRange.b + ')'
                colorChipEl.title = (colorRangeArmed ? '点击画面重新取色；' : '颜色范围 ') + rangeText(colorRange) +
                    (colorRangeArmed ? '' : '，点击可重新取色')
            } else {
                colorChipEl.style.backgroundColor = ''
                colorChipEl.title = '尚未取色：点击画面取色'
            }
        }
        if (active && canvas) {
            canvas.style.cursor = canvasCursorStyle()
        }
    }
    function setColorRange(on) {
        colorRangeOn = !!on
        colorRangeArmed = colorRangeOn
        if (!colorRangeOn) colorRange = null
        updateColorRangeUi()
        if (active && !busy) {
            updateAiStatus()
            if (colorRangeArmed) info('颜色范围：请在画面上点击，取画笔圆圈内的颜色作为范围')
        }
    }
    function toggleColorRange() {
        if (!active || busy) return
        // 启用时先进入取色状态；已取色后再点按钮则关闭（重新取色点右侧色块）
        if (colorRangeOn) setColorRange(false)
        else setColorRange(true)
    }
    function rearmColorRange() {
        if (!active || busy || !colorRangeOn) return
        colorRangeArmed = true
        updateColorRangeUi()
        setStatus('点击画面取色（颜色范围）')
        info('请点击画面上要作为颜色范围的颜色（取画笔圆圈内的颜色）')
    }
    // 取色：读取画笔圆圈覆盖到的全部像素，把实际出现的颜色范围（逐通道最小 / 最大值）
    // 作为后续涂抹的依据；不再用「平均色 + 固定容差」去猜。极端放大时最多读 512px 半径。
    function sampleVisibleColor(p) {
        if (!fullImage || !maskW || !maskH) return null
        const radius = Math.max(1, Math.min(brushFullPx() / 2, COLOR_RANGE_MAX_RADIUS))
        const x0 = Math.max(0, Math.floor(p.x - radius))
        const y0 = Math.max(0, Math.floor(p.y - radius))
        const x1 = Math.min(maskW, Math.ceil(p.x + radius) + 1)
        const y1 = Math.min(maskH, Math.ceil(p.y + radius) + 1)
        const w = x1 - x0, h = y1 - y0
        if (w <= 0 || h <= 0) return null
        const c = scratchCanvas('source', w, h)
        const ctx = c.getContext('2d', { willReadFrequently: true })
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        drawVisibleRegion(ctx, x0, y0, w, h)
        const d = ctx.getImageData(0, 0, w, h).data
        const cx = p.x - x0, cy = p.y - y0
        const r2 = radius * radius
        let loR = 255, loG = 255, loB = 255
        let hiR = 0, hiG = 0, hiB = 0
        let sumR = 0, sumG = 0, sumB = 0, cnt = 0
        for (let y = 0; y < h; y++) {
            const dy = y + 0.5 - cy
            for (let x = 0; x < w; x++) {
                const dx = x + 0.5 - cx
                if (dx * dx + dy * dy > r2) continue
                const i = (y * w + x) * 4
                if (d[i + 3] < 8) continue
                const r = d[i], g = d[i + 1], b = d[i + 2]
                if (r < loR) loR = r
                if (r > hiR) hiR = r
                if (g < loG) loG = g
                if (g > hiG) hiG = g
                if (b < loB) loB = b
                if (b > hiB) hiB = b
                sumR += r; sumG += g; sumB += b; cnt++
            }
        }
        if (!cnt) return null
        const pad = COLOR_RANGE_PAD
        return {
            r: Math.round(sumR / cnt),
            g: Math.round(sumG / cnt),
            b: Math.round(sumB / cnt),
            loR: Math.max(0, loR - pad), hiR: Math.min(255, hiR + pad),
            loG: Math.max(0, loG - pad), hiG: Math.min(255, hiG + pad),
            loB: Math.max(0, loB - pad), hiB: Math.min(255, hiB + pad),
        }
    }
    function rangeText(range) {
        return 'RGB ' + range.r + ', ' + range.g + ', ' + range.b +
            '（R' + range.loR + '~' + range.hiR +
            ' G' + range.loG + '~' + range.hiG +
            ' B' + range.loB + '~' + range.hiB + '）'
    }
    function pickColorRange(p) {
        const c = sampleVisibleColor(p)
        if (!c) {
            info('这里没有可用的颜色，请点在图片内容上')
            return
        }
        colorRange = c
        colorRangeArmed = false
        updateColorRangeUi()
        setStatus(eraseOn
            ? '已取色（关闭擦除后生效）'
            : (brushMode === 'source' ? '已取色：涂抹相近颜色（参考）' : '已取色：涂抹相近颜色（移除）'))
        info('颜色范围已取色：' + rangeText(c) + '，之后只涂抹这个范围内的颜色')
        scheduleSync()
    }

    // Alt 涂抹参考：每次重新指定取样范围。先清掉旧的蓝色参考笔迹，红色移除笔迹原样保留；
    // 擦除笔迹会同时擦掉两种颜色，不再按参考 / 移除区分，因此保留它们即可（重建后仍会擦掉红蓝）。
    // 返回是否真的清掉了内容，用于决定要不要刷新状态。
    function clearReferenceStrokes() {
        if (!sourceStrokes.length) return false
        sourceStrokes = []
        sourceBox = null
        rebuildMask()
        return true
    }

    // ===== 复制（仿制图章） =====
    // 复制区域 = 当前画笔圆圈：第一次点击选源区域，之后把源内容贴到鼠标位置（每次点击粘贴一次）。
    // 源图只多存一块画笔大小的画布；粘贴结果写进已应用结果（resultPatches），与填充结果一起
    // 预览、保存、回退，不参与红色 / 蓝色笔迹，也不写入遮罩记录。
    function copySizePx() {
        const size = Math.max(4, Math.round(brushFullPx()))
        return Math.min(size, COPY_MAX_SIZE, Math.max(4, maskW), Math.max(4, maskH))
    }
    function copyRect(center) {
        const size = copySizePx()
        // 越界时整体往里挪：预览和粘贴使用同一套位置，边缘处不会只贴出一半
        const x0 = Math.max(0, Math.min(Math.max(0, maskW - size), Math.round(center.x - size / 2)))
        const y0 = Math.max(0, Math.min(Math.max(0, maskH - size), Math.round(center.y - size / 2)))
        return { x0: x0, y0: y0, size: size }
    }
    // 把“可见画面”（原图 + 已应用结果）的一块画进目标画布；区域越界时超出部分保持透明
    function drawVisibleInto(ctx, x0, y0, w, h) {
        if (!fullImage) return
        const ix0 = Math.max(0, x0)
        const iy0 = Math.max(0, y0)
        const ix1 = Math.min(maskW, x0 + w)
        const iy1 = Math.min(maskH, y0 + h)
        if (ix1 <= ix0 || iy1 <= iy0) return
        ctx.drawImage(fullImage, ix0, iy0, ix1 - ix0, iy1 - iy0,
            ix0 - x0, iy0 - y0, ix1 - ix0, iy1 - iy0)
        for (const p of resultPatches) {
            const px0 = Math.max(ix0, p.x), py0 = Math.max(iy0, p.y)
            const px1 = Math.min(ix1, p.x + p.w), py1 = Math.min(iy1, p.y + p.h)
            if (px1 <= px0 || py1 <= py0) continue
            ctx.drawImage(p.canvas, px0 - p.x, py0 - p.y, px1 - px0, py1 - py0,
                px0 - x0, py0 - y0, px1 - px0, py1 - py0)
        }
    }
    // 按当前画笔大小截取源图：圆形裁剪 + 1px 羽化，粘贴后边缘不会出现方块接缝。
    // 结果数量变化（粘贴 / 填充 / 回退）或笔刷大小变化时重截，复制出来的内容跟着可见画面走。
    function copySourceCanvas() {
        if (!copyOn || !copySrc || !fullImage) return null
        const rect = copyRect(copySrc)
        const version = resultPatches.length
        if (copySrcCanvas && copySrcSize === rect.size && copySrcVersion === version) return copySrcCanvas
        const c = document.createElement('canvas')
        c.width = rect.size
        c.height = rect.size
        const ctx = c.getContext('2d')
        drawVisibleInto(ctx, rect.x0, rect.y0, rect.size, rect.size)
        ctx.globalCompositeOperation = 'destination-in'
        try { ctx.filter = 'blur(' + COPY_FEATHER + 'px)' } catch (e) { /* 旧内核忽略 */ }
        ctx.beginPath()
        ctx.arc(rect.size / 2, rect.size / 2, rect.size / 2, 0, Math.PI * 2)
        ctx.fillStyle = '#fff'
        ctx.fill()
        ctx.filter = 'none'
        ctx.globalCompositeOperation = 'source-over'
        copySrcCanvas = c
        copySrcSize = rect.size
        copySrcVersion = version
        return c
    }
    function selectCopySource(p) {
        copySrc = { x: p.x, y: p.y }
        copySrcCanvas = null
        copySrcSize = 0
        copySrcVersion = -1
        // 重新选源（首次选源 / Alt 改选）都从 0° 开始，避免沿用上一块内容的旋转
        copyAngle = 0
        copySourceCanvas()
        setStatus('已选择复制区域：移动鼠标预览，点击放置（方向键可 1px 微调）；按住右键左右拖动旋转；按住 Alt 重新选择')
        info('已选择复制区域（画笔圆圈范围）：之后每次点击都会把这块内容贴到点击位置；按住右键左右拖动可旋转，按住 Alt 点击可重新选择')
        updateButtons()
        scheduleSync()
    }
    function copyAngleText() {
        return String(Math.round(((copyAngle % 360) + 360) % 360))
    }
    // 方向键微调：按原图像素 1px 移动复制预览。预览、画笔圈和之后的点击粘贴都用微调后的位置
    //（点击时不会跳回物理指针），鼠标再移动一次就回到指针位置。
    function nudgeCopy(dx, dy) {
        if (!active || !copyOn || !copySrc || !copyHover || busy) return false
        const x = clampNum(copyHover.x + dx, 0, maskW - 0.001)
        const y = clampNum(copyHover.y + dy, 0, maskH - 0.001)
        const moved = x !== copyHover.x || y !== copyHover.y
        if (moved) {
            copyHover = { x: x, y: y }
            copyNudged = true
            // 画笔圈跟着预览走：原图像素位移换算成屏幕位移（含 90° 旋转），高倍缩放时也能对准
            const img = imageEl()
            const dw = img ? img.offsetWidth : 0
            if (cursor && dw) {
                const s = dw / maskW
                const ang = ((hook.angle ? hook.angle() : 0) % 4 + 4) % 4
                let sx = dx, sy = dy
                if (ang === 1) { sx = -dy; sy = dx }
                else if (ang === 2) { sx = -dx; sy = -dy }
                else if (ang === 3) { sx = dy; sy = -dx }
                cursor = { x: cursor.x + sx * s, y: cursor.y + sy * s }
            }
            scheduleSync()
        }
        return true
    }
    function stampCopy(p) {
        const srcC = copySourceCanvas()
        if (!srcC) {
            selectCopySource(p)
            return
        }
        const rect = copyRect(p)
        const c = document.createElement('canvas')
        c.width = rect.size
        c.height = rect.size
        const g = c.getContext('2d')
        if (copyAngle) {
            // 绕画布中心旋转后贴入；圆形源图旋转后仍落在同一块方形画布内
            g.translate(rect.size / 2, rect.size / 2)
            g.rotate(copyAngle * Math.PI / 180)
            g.drawImage(srcC, -rect.size / 2, -rect.size / 2)
        } else {
            g.drawImage(srcC, 0, 0)
        }
        const before = composeVisible()
        const patchEntry = {
            canvas: c, x: rect.x0, y: rect.y0, w: rect.size, h: rect.size,
            maskStrokes, sourceStrokes, eraseStrokes, seq: ++strokeSeq, copy: true,
        }
        resultPatches.push(patchEntry)
        // 粘贴一块真的写进了画面：压入这次粘贴前的快照
        pushApplyCompare(before, '粘贴', patchEntry)
        refreshUnsaved()
        updateButtons()
        scheduleSync()
        setStatus('已复制一块（' + copyAngleText() + '°）；继续点击或按 Enter 可再次粘贴，按住 Alt 可重新选择源区域；按住空格可查看粘贴前')
    }
    // 覆盖层：源区域用虚线圈标出，粘贴内容跟随鼠标显示（点击才真正写入结果）
    function drawCopyOverlay(ctx, s, dw, dh) {
        if (!copyOn || !copySrc || busy || !fullImage) return
        const srcRect = copyRect(copySrc)
        ctx.save()
        ctx.strokeStyle = SOURCE_COLOR
        ctx.lineWidth = 1.5
        ctx.setLineDash([5, 4])
        ctx.beginPath()
        ctx.arc(-dw / 2 + (srcRect.x0 + srcRect.size / 2) * s,
            -dh / 2 + (srcRect.y0 + srcRect.size / 2) * s,
            Math.max(1, srcRect.size / 2 * s), 0, Math.PI * 2)
        ctx.stroke()
        ctx.restore()
        const srcC = copySourceCanvas()
        if (!srcC || !copyHover) return
        const rect = copyRect(copyHover)
        const half = rect.size * s / 2
        ctx.save()
        ctx.translate(-dw / 2 + (rect.x0 + rect.size / 2) * s,
            -dh / 2 + (rect.y0 + rect.size / 2) * s)
        if (copyAngle) ctx.rotate(copyAngle * Math.PI / 180)
        ctx.drawImage(srcC, -half, -half, rect.size * s, rect.size * s)
        ctx.restore()
    }

    // ===== 指针交互 =====
    function onPointerDown(e) {
        if (!active || !enabled) return
        // 查看画面：空格 + 左键 / 中键拖动平移（处理中也可以看，不落笔、不改结果）
        if (!curStroke && (e.button === 1 || (e.button === 0 && spaceDown))) {
            e.preventDefault()
            // 空格先显示的是应用前；一旦真的拖动，就回到当前结果并进入平移
            if (applyCompareHold) {
                setApplyCompareHold(false)
                setStatus('按住空格拖动可平移画面（也可用中键）；滚轮以指针为中心缩放')
            }
            panDrag = { x: e.clientX, y: e.clientY, pointer: e.pointerId }
            try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            syncCanvasCursor()
            return
        }
        if (busy || autoApplyLock || !maskCanvas) return
        // 开始新涂抹：填充全图单独选中时取消全图并恢复原遮罩；
        // 高清修复 + 填充全图并存时，涂抹代表「改为只修复这块区域」，保留高清修复选中。
        if (fillWholeArmed) {
            if (seedvrArmed) {
                fillWholeArmed = false
                removeFullMask()
                updateAiToolsVisibility()
                updateButtons()
                setStatus('高清修复：已改为只修复红色遮罩区域，涂好后点「应用」')
            } else {
                clearArmedAction()
            }
        }
        // 已应用操作的快照先留着：涂抹、选复制源等编辑本身不会改变已经应用的底图，
        // 按住空格仍然应该能看到最近一次应用前的画面；只有再应用一次（压入新快照）、
        // 撤销对应应用（弹掉那一份）、回退到处理前的底图、清除或退出编辑时才更新或清掉。
        // 已有笔迹在画：多指 / 第二支笔不打断当前笔迹
        if (curStroke) return
        // 复制：按住右键左右拖动旋转要粘贴的图像（不改粘贴位置，也不落笔）
        if (copyOn && e.button === 2) {
            if (!copySrc) { info('复制：请先点击画面选择要复制的区域'); return }
            copyRotating = true
            copyRotatePointer = e.pointerId
            copyRotateX = e.clientX
            try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            setStatus('旋转复制图像：左右拖动调整角度（当前 ' + copyAngleText() + '°）')
            e.preventDefault()
            return
        }
        if (e.button !== 0) return
        const p = toImage(e)
        if (!p) return
        // 复制：第一次点击（或按住 Alt）选择源区域，之后每次点击都把源内容贴到点击位置。
        // 方向键微调过位置时按微调后的预览位置落点，不会跳回物理指针；换了位置点击（触摸直接点别处）
        // 则以新位置为准。
        if (copyOn) {
            const cp = canvasPoint(e)
            const sameSpot = !!copyPointer &&
                Math.abs(cp.x - copyPointer.x) <= 2 && Math.abs(cp.y - copyPointer.y) <= 2
            if (!copyNudged || !sameSpot) {
                copyHover = p
                copyNudged = false
            }
            const at = copyHover || p
            if (!copySrc || e.altKey || altDown) selectCopySource(at)
            else stampCopy(at)
            if (!copyNudged) cursor = cp
            copyPointer = cp
            e.preventDefault()
            return
        }
        // 颜色范围待取色：这一次点击只取色，不落笔
        if (colorRangeOn && colorRangeArmed) {
            pickColorRange(p)
            cursor = canvasPoint(e)
            e.preventDefault()
            return
        }
        // 普通填充下按住 Alt：临时改用参考笔刷，并清掉旧参考（多次应用下同样生效）。
        // 擦除 / AI 模式保持原行为，避免把擦除动作或 AI 调用误当成重新选参考。
        const isErase = eraseOn
        const altSource = !isErase && !aiAnyOn() && !!(e.altKey || altDown)
        if (altSource) altDown = true
        const replaced = altSource ? clearReferenceStrokes() : false
        // 已有填充结果时继续涂抹：结果保持显示，笔迹从空白开始，只叠新笔迹
        const isSource = !isErase && (altSource || brushMode === 'source')
        const width = brushFullPx()
        // 颜色范围只作用于移除 / 参考；擦除直接擦掉经过的笔迹
        const range = colorRangeOn && !isErase ? colorRange : null
        const start = { x: p.x, y: p.y, gap: false }
        curStroke = {
            points: [start], width, gap: false,
            kind: isErase ? 'erase' : (isSource ? 'source' : 'mask'),
            altRef: altSource,
            seq: ++strokeSeq,
            range: range ? Object.assign({}, range) : null,
        }
        strokePointer = e.pointerId
        const list = isErase ? eraseStrokes : (isSource ? sourceStrokes : maskStrokes)
        list.push(curStroke)
        paintStrokeDot(curStroke, start)
        if (!isErase) {
            if (isSource) sourceBox = expandBox(sourceBox, start, width)
            else maskBox = expandBox(maskBox, start, width)
        }
        if (altSource) {
            setStatus(replaced ? 'Alt：正在重新选择参考区域（已清除旧参考）' : 'Alt：正在选择参考区域')
        }
        try { canvas.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        cursor = canvasPoint(e)
        updateButtons()
        scheduleSync()
        e.preventDefault()
    }
    function addPoint(p) {
        if (!curStroke || !maskCanvas) return
        const pts = curStroke.points
        const last = pts[pts.length - 1]
        const wasGap = !!curStroke.gap
        // 点距过滤：过近的重复点不落笔（高刷新率鼠标 + 高倍缩放时能省下大量重复绘制），
        // 但每段都从最后一个点连过来，笔迹仍然连续
        if (!wasGap) {
            const minStep = Math.max(STROKE_MIN_STEP_PX, curStroke.width * STROKE_MIN_STEP_RATIO)
            const dx = p.x - last.x, dy = p.y - last.y
            if (dx * dx + dy * dy < minStep * minStep) return
        }
        const pt = { x: p.x, y: p.y, gap: wasGap }
        if (wasGap) paintStrokeDot(curStroke, pt)
        else paintStrokeSegment(curStroke, last, pt)
        curStroke.gap = false
        if (curStroke.kind !== 'erase') {
            if (curStroke.kind === 'source') sourceBox = expandBox(sourceBox, pt, curStroke.width)
            else maskBox = expandBox(maskBox, pt, curStroke.width)
        }
        pts.push(pt)
    }
    function onPointerMove(e) {
        if (!active || !enabled) return
        // 平移：只改主界面平移量，画布 / 底图 / 覆盖层一起跟着走；不产生笔迹
        if (panDrag) {
            if (panDrag.pointer !== undefined && e.pointerId !== undefined &&
                e.pointerId !== panDrag.pointer) return
            const dx = e.clientX - panDrag.x
            const dy = e.clientY - panDrag.y
            panDrag.x = e.clientX
            panDrag.y = e.clientY
            if ((dx || dy) && hook && hook.panBy) {
                try { hook.panBy(dx, dy) } catch (err) { /* 忽略 */ }
            }
            e.preventDefault()
            return
        }
        // 复制：按住右键左右拖动旋转，预览保持在原粘贴位置，不跟随指针
        if (copyRotating) {
            const dx = e.clientX - copyRotateX
            copyRotateX = e.clientX
            if (dx) {
                copyAngle = ((copyAngle + dx) % 360 + 360) % 360
                setStatus('旋转复制图像：当前 ' + copyAngleText() + '°（松开右键完成）')
                scheduleSync()
            }
            e.preventDefault()
            return
        }
        // 有些环境在按住 Alt 移动时不一定先给 keydown，以指针事件的 altKey 为准同步一次
        if (!!e.altKey !== altDown) setAltDown(!!e.altKey)
        cursor = canvasPoint(e)
        // 复制预览跟着鼠标走：记下指针在原图上的位置，同步时按同一位置算出粘贴框
        if (copyOn) {
            copyHover = toImage(e)
            copyNudged = false
            copyPointer = cursor
        }
        if (!curStroke) {
            scheduleSync()
            return
        }
        if (strokePointer !== null && e.pointerId !== strokePointer) return
        let events = [e]
        if (typeof e.getCoalescedEvents === 'function') {
            const list = e.getCoalescedEvents()
            if (list && list.length) events = list
        }
        for (const ce of events) {
            const p = toImage(ce)
            if (!p) {
                curStroke.gap = true
                continue
            }
            addPoint(p)
        }
        scheduleSync()
        e.preventDefault()
    }
    function endStroke(e) {
        // 平移：松开（或指针被取消 / 失去捕获）就结束，不触发粘贴和自动应用
        if (panDrag) {
            if (!e || e.pointerId === undefined || e.pointerId === panDrag.pointer) {
                panDrag = null
                if (e && e.pointerId !== undefined) {
                    try { canvas.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
                }
                syncCanvasCursor()
            }
            return
        }
        // 右键旋转：松开（或指针被系统取消 / 失去捕获）就结束，不触发粘贴和自动应用
        if (copyRotating) {
            if (!e || e.pointerId === undefined || e.pointerId === copyRotatePointer) {
                copyRotating = false
                copyRotatePointer = null
                if (e && e.pointerId !== undefined) {
                    try { canvas.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
                }
                setStatus('复制：已旋转 ' + copyAngleText() + '°；点击或 Enter 粘贴，方向键微调 1px')
                scheduleSync()
            }
            if (!curStroke) return
        }
        if (!curStroke) return
        if (e && e.pointerId !== undefined && strokePointer !== null && e.pointerId !== strokePointer) return
        const ended = curStroke
        curStroke = null
        strokePointer = null
        if (e && e.pointerId !== undefined) {
            try { canvas.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        }
        updateButtons()
        saveMaskNow()
        scheduleSync()
        // 高清修复选中时，涂完 / 擦完区域后刷新提示：没区域时提醒先选，有区域时说明只修复遮罩
        if (seedvrArmed && !fillWholeArmed && ended.kind === 'mask') {
            setStatus(hasMaskInput()
                ? '高清修复：只修复遮罩区域，点「应用」开始（再点按钮可取消）'
                : '高清修复：请先涂红要修复的区域，或选中「填充全图」')
        }
        if (ended.kind === 'source' && ended.altRef) {
            setStatus('参考区域已更新（Alt 涂抹）；涂红色区域后再应用，松开时不会自动应用')
        }
        // 多次应用：松开鼠标就应用本次新增的移除区域。参考 / 擦除笔迹、指针被系统取消都不触发
        if (repeatOn && ended.kind === 'mask' && !(e && e.type === 'pointercancel')) {
            autoApplyAfterStroke()
        }
    }
    // 多次应用：在松开鼠标后自动跑一次 apply()。先置 autoApplyLock 再调用，
    // apply() 还没真正占用 busy 的间隙里不能继续落笔，否则可能并发跑两次填充。
    function autoApplyAfterStroke() {
        // 只在普通填充（本机 PatchMatch）下自动应用：AI 填充按次调用，必须手动确认
        if (!repeatOn || aiAnyOn() || aiRepaste || autoApplyLock || busy) return
        if (!maskStrokes.length || !maskBox) return
        autoApplyLock = true
        updateButtons()
        Promise.resolve()
            .then(() => apply())
            .catch(() => { /* 失败提示由 apply 内部给出 */ })
            .finally(() => {
                autoApplyLock = false
                if (active) updateButtons()
            })
    }
    function onPointerLeave() {
        // 平移 / 右键旋转时指针可能划出画布，捕获还在，保留状态
        if (panDrag || copyRotating) return
        cursor = null
        copyHover = null
        copyNudged = false
        copyPointer = null
        scheduleSync()
    }

    // Ctrl+滚轮调笔刷大小，普通滚轮以指针为中心缩放画面；都拦截冒泡，避免 renderer 翻页
    function onWheel(e) {
        if (!active || !enabled || !e.deltaY) return
        if (e.ctrlKey || e.metaKey) {
            if (busy) return
            e.preventDefault()
            e.stopPropagation()
            const cur = brushPx()
            const step = Math.max(1, Math.round(cur * BRUSH_WHEEL_RATIO))
            const next = clampNum(cur + (e.deltaY < 0 ? step : -step), BRUSH_MIN, BRUSH_MAX, cur)
            if (next !== cur) {
                brushEl.value = next
                saveCfg()
            }
            // 滚轮事件同样带指针坐标，顺手把画笔圈移到指针处再重绘
            cursor = canvasPoint(e)
            scheduleSync()
            return
        }
        // 普通滚轮缩放画面（空格 / 中键拖动平移）；处理中也可以缩放查看
        e.preventDefault()
        e.stopPropagation()
        if (hook && hook.zoomAt) {
            try { hook.zoomAt(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX, e.clientY) } catch (err) { /* 忽略 */ }
        }
        cursor = canvasPoint(e)
        scheduleSync()
    }

    // ===== 应用 =====
    // 复制模式下 Enter 表示「粘贴」而不是应用填充：贴到当前预览位置（含方向键微调）；
    // 还没选源 / 没有预览位置时只提示，不落笔，也不误触发填充。
    function enterKey() {
        if (!active || !enabled || busy) return
        if (copyOn) {
            if (!copySrc) { info('复制：请先点击画面选择要复制的区域'); return }
            if (!copyHover) { info('复制：请先把鼠标移到要粘贴的位置'); return }
            stampCopy(copyHover)
            return
        }
        apply()
    }
    async function apply() {
        if (!active || busy || !maskCanvas || !fullImage) return
        // 改范围：这次「应用」改为用上次 AI 返回图按新遮罩重新贴回，不调用模型
        if (aiRepaste) { await applyAiRepaste(); return }
        // 高清修复 / 填充全图 / 放大：按钮只负责选中，真正开始统一走「应用」。
        // 填充全图单独选中时已经铺好遮罩，交给 fillWholeImage 复用并在失败时恢复；
        // 高清修复可以和填充全图并存：并存 = 修复整张图，单独选中 = 只修复红色遮罩区域。
        if (upscaleArmed) {
            clearArmedAction()
            if (root.InpaintEnhance) return await InpaintEnhance.upscale()
            return false
        }
        if (seedvrArmed) {
            const whole = fillWholeArmed
            if (!whole && !hasMaskInput()) {
                info('高清修复：请先涂红要修复的区域，或选中「填充全图」修复整张图')
                setStatus('高清修复：请先选择区域，或选中「填充全图」')
                return false
            }
            clearArmedAction()
            if (!root.InpaintEnhance) return false
            return await InpaintEnhance.seedvr({ whole })
        }
        if (fillWholeArmed) return await fillWholeImage()
        if (localAiOn()) { await applyLocalAi(); return }
        if (aiOn()) { await applyAi(); return }
        if (!maskStrokes.length || !maskBox) { info('请先涂抹要移除的区域'); return }
        const token = session
        const box = maskBox

        // ROI 外扩：给 PatchMatch 留出纹理来源；插件内部还会再按补丁尺寸补一圈。
        // 用户涂了参考区域（蓝）时，ROI 必须把参考区域也整个包进来，原生只在蓝色区域内取样。
        const margin = Math.min(320, Math.max(48, Math.round(Math.max(box.x1 - box.x0 + 1, box.y1 - box.y0 + 1) * 0.7)))
        let x0 = Math.max(0, box.x0 - margin)
        let y0 = Math.max(0, box.y0 - margin)
        let x1 = Math.min(maskW - 1, box.x1 + margin)
        let y1 = Math.min(maskH - 1, box.y1 + margin)
        const useSource = sourceStrokes.length > 0 && !!sourceBox
        if (useSource) {
            x0 = Math.min(x0, sourceBox.x0)
            y0 = Math.min(y0, sourceBox.y0)
            x1 = Math.max(x1, sourceBox.x1)
            y1 = Math.max(y1, sourceBox.y1)
        }
        const rw = x1 - x0 + 1
        const rh = y1 - y0 + 1

        busy = true
        updateButtons()
        setStatus('正在填充…')

        try {
            // 源图 ROI（全尺寸，自然方向）：原图 + 本次之前已应用的填充结果，重叠区域以新结果为准
            const src = document.createElement('canvas')
            src.width = rw
            src.height = rh
            const sctx = src.getContext('2d', { willReadFrequently: true })
            sctx.drawImage(fullImage, x0, y0, rw, rh, 0, 0, rw, rh)
            for (const p of resultPatches) {
                const ix0 = Math.max(x0, p.x), iy0 = Math.max(y0, p.y)
                const ix1 = Math.min(x0 + rw, p.x + p.w), iy1 = Math.min(y0 + rh, p.y + p.h)
                if (ix1 <= ix0 || iy1 <= iy0) continue
                sctx.drawImage(p.canvas,
                    ix0 - p.x, iy0 - p.y, ix1 - ix0, iy1 - iy0,
                    ix0 - x0, iy0 - y0, ix1 - ix0, iy1 - iy0)
            }
            const srcData = sctx.getImageData(0, 0, rw, rh).data
            const rgba = new Uint8Array(srcData.buffer, srcData.byteOffset, srcData.byteLength)

            // 一次读取 ROI，按颜色拆成两张 1 字节掩码：红 = 孔洞，蓝 = 参考区域。
            // 画布透明处 RGB 不会被背景污染，所以直接比较红蓝通道即可（AA 边缘也适用）。
            const roiData = maskCanvas.getContext('2d').getImageData(x0, y0, rw, rh).data
            const mask = new Uint8Array(rw * rh)
            const source = useSource ? new Uint8Array(rw * rh) : null
            for (let i = 0; i < mask.length; i++) {
                const r = roiData[i * 4]
                const b = roiData[i * 4 + 2]
                // 半擦除的笔迹只剩很低的 alpha，不该继续整块参与填充（与 AI 路径同一阈值）
                if (roiData[i * 4 + 3] < 64) continue
                if (r >= b) mask[i] = 1
                else if (source) source[i] = 1
            }

            // 参数全部使用原生插件的默认值，界面不再提供质量档位
            const options = {}
            // 加强：交给原生插件走增强流程（结构初始化 / 补丁尺寸 / 迭代 / 羽化都不同）
            if (boostOn) options.enhanced = true
            if (source) options.source = source
            const res = await hook.invoke({
                type: 'inpaint-run',
                width: rw,
                height: rh,
                rgba,
                mask,
                options,
            })
            if (!active || token !== session) return
            if (!res || !res.ok) {
                info('填充失败：' + ((res && res.err) || '未知错误'))
                setStatus('填充失败')
                return
            }
            const bytes = asBytes(res.data)
            if (!bytes || bytes.length < rw * rh * 4) {
                info('填充失败：返回数据不完整')
                setStatus('填充失败')
                return
            }

            const patch = document.createElement('canvas')
            patch.width = rw
            patch.height = rh
            const pctx = patch.getContext('2d')
            const imageData = new ImageData(
                new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, rw * rh * 4), rw, rh)
            pctx.putImageData(imageData, 0, 0)
            // 结果立即固化到已应用列表。应用只消费红色移除笔迹：蓝色参考区保留下来，
            // 下一次涂抹仍从同一区域取样，不用反复重涂（之前每次应用都会清掉）。
            // 撤销这次填充时再按快照恢复红色遮罩 / 参考区 / 擦除笔迹。
            // seq 记录“应用”这个动作的先后，回退时才能先撤销填充、再撤销更早画的笔迹。
            // 应用前的完整画面（底图 + 之前已应用结果），保存下来供按住空格对比
            const before = composeVisible()
            const patchEntry = {
                canvas: patch, x: x0, y: y0, w: rw, h: rh,
                maskStrokes, sourceStrokes, eraseStrokes, seq: ++strokeSeq,
            }
            resultPatches.push(patchEntry)
            // 这次填充真的写进了画面：压入本次填充前的快照
            pushApplyCompare(before, '普通填充', patchEntry)
            const hadSource = sourceStrokes.length > 0
            maskStrokes = []
            // 用副本接续显示：上面这次填充记录里的数组要留作回退快照，不能再被后续涂抹改动
            sourceStrokes = sourceStrokes.slice()
            eraseStrokes = eraseStrokes.slice()
            curStroke = null
            // 红色笔迹已经消费掉，之前用来擦它的擦除笔迹也不再有用
            pruneDeadErases()
            rebuildMask()
            refreshUnsaved()
            saveMaskNow()
            const ms = res.stats && isFinite(res.stats.elapsedMs) ? Math.round(res.stats.elapsedMs) : 0
            // 加强会跑多轮并按接缝择优，把轮数带出来，方便确认加强确实生效
            const passes = boostOn && res.stats && res.stats.passes > 1 ? res.stats.passes : 0
            const boostNote = boostOn ? (passes ? '，加强 ' + passes + ' 轮' : '，加强') : ''
            setStatus('已完成' + (ms ? '（' + ms + ' ms）' : '') + boostNote +
                (hadSource ? '，参考区域保留（按住 Alt 可重选）' : '，可保存或继续涂抹其他区域') +
                '；按住空格可查看填充前')
            info('内容填充完成' + (boostOn ? '（加强' + (passes ? ' ' + passes + ' 轮' : '') + '）' : '') +
                (ms ? '，用时 ' + ms + ' ms' : '') + (hadSource ? '；参考区域已保留，按住 Alt 涂抹可替换' : ''))
        } catch (e) {
            info('填充失败：' + ((e && e.message) || e))
            setStatus('填充失败')
        } finally {
            if (active && token === session) {
                busy = false
                updateButtons()
                scheduleSync()
            }
        }
    }

    // 把 ROI 外接框补到至少 minSide（受原图边界限制），保证云端要求的 512 最小边
    function expandBoxToMin(box, minSide) {
        const growAxis = (lo, hi, max) => {
            let need = minSide - (hi - lo + 1)
            if (need <= 0) return [lo, hi]
            const before = Math.min(Math.floor(need / 2), lo)
            lo -= before
            need -= before
            const after = Math.min(need, max - hi)
            hi += after
            need -= after
            if (need > 0) lo -= Math.min(need, lo)
            return [lo, hi]
        }
        const gx = growAxis(box.x0, box.x1, maskW - 1)
        const gy = growAxis(box.y0, box.y1, maskH - 1)
        return { x0: gx[0], y0: gy[0], x1: gx[1], y1: gy[1] }
    }
    function decodeAiImage(blob) {
        if (typeof createImageBitmap === 'function') return createImageBitmap(blob)
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(blob)
            const img = new Image()
            img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('AI 返回图片无法解码')) }
            img.src = url
        })
    }

    // ===== 查看 AI 返回原图（云端 / 本地） =====
    // 只读诊断窗口：显示最近一次 AI 返回的 ROI 原图，保留透明通道并可叠加红色遮罩，
    // 用来判断阴影 / 涂抹痕迹是返回图本身带的、还是遮罩没覆盖到物体投影。返回字节在应用成功时保存，
    // 打开窗口时才解码；关闭时释放 ImageBitmap 与叠加画布。云端和本地各保存一份。
    function aiViewMetaText(v) {
        // 高清修复 / 放大返回的是整图或 ROI，不是 AI 填充的局部返回：只说明处理类型和尺寸
        if (v.kind === 'enhance') {
            const parts = ['本地 AI（ComfyUI · ' + (v.model || v.label || '处理') + '）',
                '结果 ' + v.width + '×' + v.height]
            if (v.region) parts.push('区域修复')
            if (v.note) parts.push(v.note)
            return parts.join(' · ')
        }
        const engine = v.engine === 'local'
            ? '本地 AI（ComfyUI · ' + (v.model || '本地模型') + '）'
            : '云端 AI（' + (v.model || 'qwen-image-2.1-turbo') + '）'
        const parts = [engine,
            '返回 ' + v.width + '×' + v.height, 'ROI ' + v.roiW + '×' + v.roiH]
        if (v.persisted) parts.push('上次结果')
        if (v.width !== v.roiW || v.height !== v.roiH) parts.push('贴回时缩放')
        if (v.useFull) parts.push('整图上传')
        if (v.repasted) parts.push('改范围重贴')
        if (v.elapsedMs) parts.push('用时 ' + Math.round(v.elapsedMs / 1000) + ' 秒')
        return parts.join(' · ')
    }
    // 遮罩 PNG 是黑白不透明的：按亮度转成红色半透明，红色处就是实际贴回范围
    function buildAiMaskOverlay(mask, w, h) {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d', { willReadFrequently: true })
        try {
            ctx.drawImage(mask, 0, 0, w, h)
            const img = ctx.getImageData(0, 0, w, h)
            const d = img.data
            for (let i = 0; i < w * h; i++) {
                const on = d[i * 4] > 127
                d[i * 4] = 255
                d[i * 4 + 1] = 59
                d[i * 4 + 2] = 48
                d[i * 4 + 3] = on ? 105 : 0
            }
            ctx.putImageData(img, 0, 0)
            return c
        } catch (e) {
            return null
        }
    }
    // AI 结果影调对齐：模型返回的 ROI 和原图之间常有一层差异，只贴回遮罩内时，天空、水面这类
    // 平滑渐变上就会显出一块比周围暗（或亮）的补丁。
    // 实测（回放保存的返回图）：
    //   · Flux Fill 的返回图几乎是原图的线性变换 out ≈ 0.923 × in + 9（逐通道），也就是对比度压了
    //     约 7.5%：暗部整体抬高、亮部整体压低、中间调基本不变。只减一个常数色偏只能对上中间调，
    //     暗部会过修、亮部欠修，所以不能只做「整体加一个数」。
    //   · Qwen-Image 2.1 是编辑模型，整块 ROI 会重画，变化按区域走（水面 ≈0，山体 −10~−20，
    //     天空略暗且更饱和），没有一条全局曲线能同时对上，必须按位置估计。
    // 做法：在遮罩外的像素上按粗网格取逐通道「差值中位数」，双线性插值到遮罩内逐像素减掉。
    //   · 中位数：模型常把遮罩外的水印 / 杂物也清掉，差值能到几十级，均值会被带偏；中位数只要
    //     背景还占多数就不受影响。
    //   · 粗网格 + 3×3 中值滤波：只保留随区域缓变的影调差。细网格或大半径模糊会把水印残影摊成
    //     一圈圈同心椭圆（水面、天空最明显），这也是之前那版圆环痕迹的来源。
    //   · 逐通道而不是整体亮度：同时修正明暗、饱和度和轻微色偏；实测不需要再单独做 HSL 饱和度。
    //   · 限幅 ±32：真实影调差在几十级以内，再大说明那块内容被模型改掉了，不能拿来对色。
    // 遮罩外像素太少、或差值发散（模型改得面目全非）时不动，避免把颜色改坏。
    function matchAiTone(aiCanvas, baseCanvas, maskData, w, h) {
        if (!aiCanvas || !baseCanvas || !maskData || !w || !h) return
        const actx = aiCanvas.getContext('2d', { willReadFrequently: true })
        const bctx = baseCanvas.getContext('2d', { willReadFrequently: true })
        let ai
        let base
        try {
            ai = actx.getImageData(0, 0, w, h)
            base = bctx.getImageData(0, 0, w, h)
        } catch (e) {
            return
        }
        const d = ai.data
        const s = base.data
        const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)]
        let n = 0
        for (let i = 0; i < w * h; i++) {
            if (maskData[i * 4] >= 128) continue     // 只看遮罩外：遮罩内是被移除的内容
            if (!d[i * 4 + 3]) continue              // 返回图透明处没有可贴的内容
            for (let c = 0; c < 3; c++) {
                const v = d[i * 4 + c] - s[i * 4 + c] + 128
                hist[c][v < 0 ? 0 : (v > 255 ? 255 : v)]++
            }
            n++
        }
        // 遮罩几乎盖满 ROI 时没有可靠参照，直接跳过（这时补丁也不挨着原图，看不出接缝）
        if (n < Math.max(512, w * h * 0.02)) return
        const off = [0, 0, 0]
        for (let c = 0; c < 3; c++) {
            let acc = 0
            let med = 0
            for (let v = 0; v < 256; v++) {
                acc += hist[c][v]
                if (acc * 2 >= n) { med = v; break }
            }
            // 差值集中在 ±8 以内才说明「大部分像素只是背景偏色」；发散就放弃修正
            let near = 0
            for (let v = Math.max(0, med - 8); v <= Math.min(255, med + 8); v++) near += hist[c][v]
            if (near * 10 < n * 3) return
            const val = med - 128
            if (Math.abs(val) > 24) return
            off[c] = val
        }
        // 注意：这里不能因为「整体中位数是 0」就跳过——Qwen 这类编辑模型可能整体没偏色，
        // 但不同区域各自偏一点（水面 0、山体 −15），必须继续按网格估计。

        // 色偏 / 影调场：按粗网格取每个格子里「遮罩外像素的逐通道差值中位数」，再双线性插值回原尺寸。
        // 用中位数：模型经常把遮罩外的水印 / 杂物也一起清掉，这些差值能到几十级，均值会被带偏，
        // 中位数只要背景还占多数就不受影响。格子边长取长边 1/24 左右：够粗能跟上天空 / 山体 / 水面
        // 之间的影调差，又不至于细到把水印残影当成纹理；再叠一层 3×3 中值滤波，去掉整格被水印
        // 污染的孤格。全图统一加减（或大半径模糊）会在明暗跨度大的图上暗部过修、亮部欠修，细网格
        // 则会把这些残影摊成同心圆环，所以这里只用「中位数 + 粗网格 + 中值滤波」。
        const cell = Math.max(24, Math.round(Math.max(w, h) / 24))
        const GX = Math.ceil(w / cell)
        const GY = Math.ceil(h / cell)
        const counts = new Uint32Array(GX * GY)
        for (let y = 0; y < h; y++) {
            const gy = Math.min(GY - 1, Math.floor(y / cell))
            for (let x = 0; x < w; x++) {
                const i = y * w + x
                if (maskData[i * 4] >= 128 || !d[i * 4 + 3]) continue
                counts[gy * GX + Math.min(GX - 1, Math.floor(x / cell))]++
            }
        }
        // 每格最多取 200 个样本，按固定步长取，避免只取到格子一角
        const SMAX = 200
        const samp = [new Float32Array(SMAX), new Float32Array(SMAX), new Float32Array(SMAX)]
        const field = new Float32Array(GX * GY * 3)
        const known = new Uint8Array(GX * GY)
        for (let gy = 0; gy < GY; gy++) {
            for (let gx = 0; gx < GX; gx++) {
                const g = gy * GX + gx
                const total = counts[g]
                if (total < 24) continue
                const stride = Math.max(1, Math.floor(total / SMAX))
                const y1 = Math.min(h, (gy + 1) * cell)
                const x1 = Math.min(w, (gx + 1) * cell)
                let n = 0
                let seen = 0
                for (let y = gy * cell; y < y1 && n < SMAX; y++) {
                    for (let x = gx * cell; x < x1; x++) {
                        const i = y * w + x
                        if (maskData[i * 4] >= 128 || !d[i * 4 + 3]) continue
                        if (seen++ % stride) continue
                        for (let c = 0; c < 3; c++) samp[c][n] = d[i * 4 + c] - s[i * 4 + c]
                        if (++n >= SMAX) break
                    }
                }
                if (!n) continue
                for (let c = 0; c < 3; c++) {
                    const part = samp[c].subarray(0, n)
                    part.sort()
                    field[g * 3 + c] = n & 1 ? part[(n - 1) >> 1] : (part[n / 2 - 1] + part[n / 2]) / 2
                }
                known[g] = 1
            }
        }
        // 空格子（样本太少 / 整格都在遮罩里）先用相邻有效格的平均值补，补几轮还空就用整体中位数
        for (let pass = 0; pass < 6; pass++) {
            let filled = 0
            for (let gy = 0; gy < GY; gy++) {
                for (let gx = 0; gx < GX; gx++) {
                    const g = gy * GX + gx
                    if (known[g]) continue
                    let sum0 = 0
                    let sum1 = 0
                    let sum2 = 0
                    let cnt = 0
                    for (let ny = Math.max(0, gy - 1); ny <= Math.min(GY - 1, gy + 1); ny++) {
                        for (let nx = Math.max(0, gx - 1); nx <= Math.min(GX - 1, gx + 1); nx++) {
                            const ng = ny * GX + nx
                            if (!known[ng]) continue
                            sum0 += field[ng * 3]
                            sum1 += field[ng * 3 + 1]
                            sum2 += field[ng * 3 + 2]
                            cnt++
                        }
                    }
                    if (!cnt) continue
                    field[g * 3] = sum0 / cnt
                    field[g * 3 + 1] = sum1 / cnt
                    field[g * 3 + 2] = sum2 / cnt
                    known[g] = 1
                    filled++
                }
            }
            if (!filled) break
        }
        let cells = 0
        for (let g = 0; g < GX * GY; g++) {
            if (known[g]) { cells++; continue }
            field[g * 3] = off[0]
            field[g * 3 + 1] = off[1]
            field[g * 3 + 2] = off[2]
        }
        if (!cells) return
        // 3×3 中值滤波：去掉被一段被清掉的水印污染的孤立格子
        const filt = field.slice()
        const nb = new Float32Array(9)
        for (let gy = 0; gy < GY; gy++) {
            for (let gx = 0; gx < GX; gx++) {
                for (let c = 0; c < 3; c++) {
                    let n = 0
                    for (let ny = Math.max(0, gy - 1); ny <= Math.min(GY - 1, gy + 1); ny++) {
                        for (let nx = Math.max(0, gx - 1); nx <= Math.min(GX - 1, gx + 1); nx++) {
                            nb[n++] = field[(ny * GX + nx) * 3 + c]
                        }
                    }
                    const part = nb.subarray(0, n)
                    part.sort()
                    filt[(gy * GX + gx) * 3 + c] = n & 1 ? part[(n - 1) >> 1] : (part[n / 2 - 1] + part[n / 2]) / 2
                }
            }
        }
        // 双线性插值 + 限幅（模型把整块内容改色时也就几十级，再大说明估计不可信）
        for (let y = 0; y < h; y++) {
            const fy = Math.min(GY - 1.001, Math.max(0, (y + 0.5) * GY / h - 0.5))
            const y0 = Math.floor(fy)
            const y1 = Math.min(GY - 1, y0 + 1)
            const ty = fy - y0
            for (let x = 0; x < w; x++) {
                const i = y * w + x
                if (maskData[i * 4] < 128 || !d[i * 4 + 3]) continue
                const fx = Math.min(GX - 1.001, Math.max(0, (x + 0.5) * GX / w - 0.5))
                const x0 = Math.floor(fx)
                const x1 = Math.min(GX - 1, x0 + 1)
                const tx = fx - x0
                const g00 = (y0 * GX + x0) * 3
                const g01 = (y0 * GX + x1) * 3
                const g10 = (y1 * GX + x0) * 3
                const g11 = (y1 * GX + x1) * 3
                for (let c = 0; c < 3; c++) {
                    const a = filt[g00 + c] * (1 - tx) + filt[g01 + c] * tx
                    const b = filt[g10 + c] * (1 - tx) + filt[g11 + c] * tx
                    let dv = a * (1 - ty) + b * ty
                    if (dv > 32) dv = 32
                    else if (dv < -32) dv = -32
                    const v = d[i * 4 + c] - dv
                    d[i * 4 + c] = v < 0 ? 0 : (v > 255 ? 255 : v)
                }
            }
        }
        actx.putImageData(ai, 0, 0)
    }
    // ===== 贴回前的几何对齐 =====
    // Qwen-Image 这类编辑模型重绘整块 ROI 时，返回图的内容偶尔会比输入整体大 / 小 1% 左右
    // （实测 1024×704 的砖墙 ROI 大约大 0.9%），直接按比例贴回，砖缝、窗框、瓷砖这类
    // 直线会和原图错开几个像素。这里只用遮罩外的像素（模型应保留原内容）估一个很小的
    // 「横向缩放 + 纵向缩放 + 平移」，贴回前把返回图反向变换回来；
    // 估不出来、得分太低或偏移过大时按原样贴回。
    function aiAlignGray(src, ww, wh, sx, sy) {
        const c = document.createElement('canvas')
        c.width = ww
        c.height = wh
        const g = c.getContext('2d', { willReadFrequently: true })
        g.imageSmoothingEnabled = true
        if (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6) {
            // 工作坐标 x 对应返回图坐标 sx * x：放大时内容在画布上缩小，采样坐标变大
            const kx = ww / src.width
            const ky = wh / src.height
            g.setTransform(kx / sx, 0, 0, ky / sy, 0, 0)
            g.drawImage(src, 0, 0)
        } else {
            g.drawImage(src, 0, 0, ww, wh)
        }
        const d = g.getImageData(0, 0, ww, wh).data
        const out = new Float32Array(ww * wh)
        for (let i = 0; i < ww * wh; i++) {
            // 透明处没有可对的内容，标记成 -1 跳过
            if (d[i * 4 + 3] < 8) { out[i] = -1; continue }
            out[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114
        }
        return out
    }
    // 遮罩外的采样点：缩到工作尺寸后，把紧贴遮罩的一圈排除（模型常会改到边缘）
    function aiAlignPoints(mask, ww, wh, sub) {
        const c = document.createElement('canvas')
        c.width = ww
        c.height = wh
        const g = c.getContext('2d', { willReadFrequently: true })
        g.imageSmoothingEnabled = true
        g.drawImage(mask, 0, 0, ww, wh)
        const d = g.getImageData(0, 0, ww, wh).data
        const bad = new Uint8Array(ww * wh)
        for (let i = 0; i < ww * wh; i++) bad[i] = d[i * 4] > 8 ? 1 : 0
        const xs = []
        const ys = []
        for (let y = 1; y < wh - 1; y++) {
            for (let x = 1; x < ww - 1; x++) {
                const i = y * ww + x
                if (bad[i] || bad[i - 1] || bad[i + 1] || bad[i - ww] || bad[i + ww]) continue
                if ((x + y) % sub) continue
                xs.push(x)
                ys.push(y)
            }
        }
        return { xs: Int32Array.from(xs), ys: Int32Array.from(ys) }
    }
    // 归一化互相关：只比结构，不受整体明暗 / 偏色影响
    function aiAlignScore(bg, ag, ww, wh, pts, tx, ty) {
        const xs = pts.xs
        const ys = pts.ys
        let sa = 0
        let sb = 0
        let saa = 0
        let sbb = 0
        let sab = 0
        let n = 0
        for (let i = 0; i < xs.length; i++) {
            const y = ys[i] + ty
            const x = xs[i] + tx
            if (x < 0 || x >= ww || y < 0 || y >= wh) continue
            const b = ag[y * ww + x]
            if (b < 0) continue
            const a = bg[ys[i] * ww + xs[i]]
            sa += a
            sb += b
            saa += a * a
            sbb += b * b
            sab += a * b
            n++
        }
        if (n < 64) return -1
        const cov = sab - sa * sb / n
        const va = saa - sa * sa / n
        const vb = sbb - sb * sb / n
        if (va <= 1e-6 || vb <= 1e-6) return -1
        return cov / Math.sqrt(va * vb)
    }
    // 返回 { sx, sy, tx, ty }：base(x) ≈ ai(sx * x + tx, sy * y + ty)；估不出可信结果时返回 null
    function estimateAiAlign(aiCanvas, baseCanvas, mask, w, h) {
        if (!aiCanvas || !baseCanvas || !mask || !w || !h) return null
        const MIN_SCORE = 0.35
        // 某一档工作尺寸：背景灰度图和遮罩外采样点只算一次，后面多次扫描共用
        function stage(longSide, sub) {
            const f = Math.max(1, Math.ceil(Math.max(w, h) / longSide))
            const ww = Math.max(8, Math.round(w / f))
            const wh = Math.max(8, Math.round(h / f))
            const bg = aiAlignGray(baseCanvas, ww, wh, 1, 1)
            const pts = aiAlignPoints(mask, ww, wh, sub)
            return { ww, wh, bg, pts, ok: pts.xs.length >= 200 }
        }
        // 遍历若干组 (sx, sy) 和位移，返回得分最高的
        function scan(st, pairs, tRange) {
            if (!st.ok) return null
            let best = null
            for (let i = 0; i < pairs.length; i++) {
                const sx = pairs[i][0]
                const sy = pairs[i][1]
                const ag = aiAlignGray(aiCanvas, st.ww, st.wh, sx, sy)
                for (let ty = -tRange; ty <= tRange; ty++) {
                    for (let tx = -tRange; tx <= tRange; tx++) {
                        const sc = aiAlignScore(st.bg, ag, st.ww, st.wh, st.pts, tx, ty)
                        if (!best || sc > best.score) {
                            best = {
                                score: sc,
                                sx,
                                sy,
                                tx: tx * (w / st.ww) * sx,
                                ty: ty * (h / st.wh) * sy,
                            }
                        }
                    }
                }
            }
            return best
        }
        // 在某个值附近按 step 生成 7 档
        function near(v, step) {
            const out = []
            for (let d = -step * 3; d <= step * 3 + 1e-9; d += step) {
                out.push(Math.round((v + d) * 1e6) / 1e6)
            }
            return out
        }
        // 1) 粗搜：横竖用同一个缩放（±3%）
        const scales1 = []
        for (let s = 0.97; s <= 1.0301; s += 0.005) scales1.push(Math.round(s * 1e6) / 1e6)
        const st1 = stage(256, 2)
        const c1 = scan(st1, scales1.map((s) => [s, s]), 1)
        if (!c1) return null
        // 2) 细搜：横、竖分别按 ±0.6% 各扫一遍（先横后竖，位移同步重估）
        const st2 = stage(512, 2)
        let c2 = scan(st2, near(c1.sx, 0.002).map((s) => [s, c1.sy]), 2)
        if (!c2) return null
        c2 = scan(st2, near(c2.sy, 0.002).map((s) => [c2.sx, s]), 2) || c2
        // 和「完全不动」比，提升几乎为零就当成没偏移，避免把噪声当缩放去修
        const idScore = aiAlignScore(st2.bg, aiAlignGray(aiCanvas, st2.ww, st2.wh, 1, 1),
            st2.ww, st2.wh, st2.pts, 0, 0)
        if (c2.score < idScore + 0.002) return null
        // 3) 全分辨率整数平移微调（缩放保持不变；超大 ROI 仍按长边 2048 工作）
        const f3 = Math.max(1, Math.ceil(Math.max(w, h) / 2048))
        const ww3 = Math.max(8, Math.round(w / f3))
        const wh3 = Math.max(8, Math.round(h / f3))
        const step = Math.max(2, Math.round(Math.max(w, h) / 512))
        const d = mask.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data
        const xs = []
        const ys = []
        const rad = 2 * step
        const lo = Math.max(f3 * 2, rad)
        for (let y = lo; y < h - lo; y += step) {
            for (let x = lo; x < w - lo; x += step) {
                const i = (y * w + x) * 4
                let bad = d[i] >= 128
                if (!bad) {
                    for (let k = -1; k <= 1 && !bad; k++) {
                        for (let j = -1; j <= 1; j++) {
                            if (d[((y + k * rad) * w + x + j * rad) * 4] >= 128) { bad = true; break }
                        }
                    }
                }
                if (bad) continue
                xs.push(Math.round(x / f3))
                ys.push(Math.round(y / f3))
            }
        }
        if (xs.length >= 200) {
            const pts = { xs: Int32Array.from(xs), ys: Int32Array.from(ys) }
            const bg = aiAlignGray(baseCanvas, ww3, wh3, 1, 1)
            const ag = aiAlignGray(aiCanvas, ww3, wh3, c2.sx, c2.sy)
            const fx = Math.round(c2.tx / f3)
            const fy = Math.round(c2.ty / f3)
            let best = null
            for (let ty = fy - 3; ty <= fy + 3; ty++) {
                for (let tx = fx - 3; tx <= fx + 3; tx++) {
                    const sc = aiAlignScore(bg, ag, ww3, wh3, pts, tx, ty)
                    if (!best || sc > best.score) best = { score: sc, tx: tx * f3, ty: ty * f3 }
                }
            }
            if (best) {
                c2.score = best.score
                c2.tx = best.tx
                c2.ty = best.ty
            }
        }
        if (c2.score < MIN_SCORE) return null
        if (Math.abs(c2.sx - 1) > 0.03 || Math.abs(c2.sy - 1) > 0.03) return null
        if (Math.abs(c2.tx) > 8 * f3 || Math.abs(c2.ty) > 8 * f3) return null
        return { sx: c2.sx, sy: c2.sy, tx: c2.tx, ty: c2.ty }
    }
    // aligned(x) = ai(sx * x + tx, sy * y + ty)：用 fillCanvas（基准 ROI）垫底，缩放后边缘缺的几像素不会变成透明
    function warpAiAlign(aiCanvas, align, w, h, fillCanvas) {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const g = c.getContext('2d')
        if (fillCanvas) g.drawImage(fillCanvas, 0, 0)
        g.imageSmoothingEnabled = true
        g.setTransform(1 / align.sx, 0, 0, 1 / align.sy,
            -align.tx / align.sx, -align.ty / align.sy)
        g.drawImage(aiCanvas, 0, 0)
        return c
    }
    function applyAiResultBg() {
        if (!aiResultViewEl) return
        const bg = (aiResultBgEl && aiResultBgEl.value) || 'checker'
        aiResultViewEl.className = 'ai-result-view bg-' + bg
    }
    function syncAiViewTabs() {
        const enhance = !!(aiViewFor && aiViewFor.kind === 'enhance')
        if (aiResultBaseTabEl) aiResultBaseTabEl.textContent = enhance ? '处理前' : '发送图'
        if (aiResultResultTabEl) aiResultResultTabEl.textContent = enhance ? '处理后' : 'AI 返回图'
        const tabs = [
            ['base', aiResultBaseTabEl],
            ['mask', aiResultMaskTabEl],
            ['result', aiResultResultTabEl],
        ]
        for (const [mode, btn] of tabs) {
            if (!btn) continue
            const on = aiViewMode === mode
            btn.classList.toggle('on', on)
            btn.setAttribute('aria-pressed', on ? 'true' : 'false')
            if (mode === 'base' && aiViewFor) btn.disabled = !aiViewFor.baseBytes
            if (mode === 'mask' && aiViewFor) btn.disabled = !aiViewFor.maskBytes
        }
        // 红色遮罩叠加只对返回图有意义：发送图本身没有遮罩，遮罩视图已经是遮罩本身
        if (aiResultMaskEl) aiResultMaskEl.disabled = aiViewMode !== 'result' || !(aiViewState && aiViewState.mask)
        // 「对比原图」只在返回图视图、且确实有发送图时可用；切到发送图 / 遮罩时先停用，
        // 勾选状态保留，切回返回图就恢复
        if (aiResultSplitEl) {
            const hasBase = !!(aiViewState && aiViewState.base)
            aiResultSplitEl.disabled = aiViewMode !== 'result' || !hasBase
            if (!hasBase) aiResultSplitEl.checked = false
        }
    }
    function setAiViewMode(mode) {
        aiViewMode = mode
        aiViewZoom = 0          // 换视图后尺寸可能不同，回到适应窗口
        aiViewPan = null
        syncAiViewTabs()
        drawAiView()
    }
    // 当前视图的画布尺寸（原图像素）：发送图 / 遮罩 / 返回图可能各不相同
    function aiViewImageSize() {
        const st = aiViewState
        if (!st) return null
        const img = aiViewMode === 'mask' ? st.mask : (aiViewMode === 'base' ? st.base : st.image)
        if (!img) return null
        const w = img.width || img.naturalWidth || st.width
        const h = img.height || img.naturalHeight || st.height
        return w && h ? { w, h } : null
    }
    // 「适应窗口」时画布的实际显示比例：这样从适应放大到 100% 时步进才连贯
    function aiViewFitScale() {
        const size = aiViewImageSize()
        if (!size || !aiResultCanvasEl) return 1
        const disp = aiResultCanvasEl.getBoundingClientRect()
        return disp.width ? disp.width / size.w : 1
    }
    function applyAiViewZoom() {
        const size = aiViewImageSize()
        if (!size || !aiResultCanvasEl || !aiResultViewEl) return
        if (aiViewZoom) {
            aiResultCanvasEl.style.width = Math.round(size.w * aiViewZoom) + 'px'
            aiResultCanvasEl.style.height = Math.round(size.h * aiViewZoom) + 'px'
            aiResultViewEl.classList.add('zoomed')
        } else {
            aiResultCanvasEl.style.width = ''
            aiResultCanvasEl.style.height = ''
            aiResultViewEl.classList.remove('zoomed')
        }
        if (aiResultZoomValEl) {
            // 适应时显示实际显示比例（例如 62%），放大后显示缩放倍数，避免和「适应」按钮的文字重复
            const pct = aiViewZoom ? Math.round(aiViewZoom * 100) : Math.round(aiViewFitScale() * 100)
            aiResultZoomValEl.textContent = pct + '%'
        }
    }
    // z = 0 表示适应窗口；给了锚点就把指针下的像素固定在原位，放大时不会跑偏
    function setAiViewZoom(z, clientX, clientY) {
        const size = aiViewImageSize()
        if (!size || !aiResultCanvasEl || !aiResultViewEl) return
        const anchored = clientX != null && clientY != null
        let fx = 0.5
        let fy = 0.5
        if (anchored) {
            const cr = aiResultCanvasEl.getBoundingClientRect()
            if (cr.width && cr.height) {
                fx = Math.min(1, Math.max(0, (clientX - cr.left) / cr.width))
                fy = Math.min(1, Math.max(0, (clientY - cr.top) / cr.height))
            }
        }
        aiViewZoom = z ? Math.min(8, Math.max(0.05, z)) : 0
        applyAiViewZoom()
        if (!aiViewZoom || !anchored) return
        const cr = aiResultCanvasEl.getBoundingClientRect()
        aiResultViewEl.scrollLeft += cr.left + fx * cr.width - clientX
        aiResultViewEl.scrollTop += cr.top + fy * cr.height - clientY
    }
    // 以窗口中心为锚点按倍数缩放（按钮 / 双击用）
    function stepAiViewZoom(f) {
        const size = aiViewImageSize()
        if (!size || !aiResultViewEl) return
        const cur = aiViewZoom || aiViewFitScale()
        const vr = aiResultViewEl.getBoundingClientRect()
        setAiViewZoom(cur * f, vr.left + vr.width / 2, vr.top + vr.height / 2)
    }
    // ===== 对比原图：左半边显示发送给 AI 的 ROI 原图，右半边是返回图，中间竖线可拖动 =====
    function aiViewCompareOn() {
        return aiViewMode === 'result' && !!(aiResultSplitEl && aiResultSplitEl.checked && aiViewState && aiViewState.base)
    }
    // 指针在画布内的横向比例（0~1）
    function aiViewFracX(clientX) {
        if (!aiResultCanvasEl) return 0.5
        const cr = aiResultCanvasEl.getBoundingClientRect()
        if (!cr.width) return 0.5
        return (clientX - cr.left) / cr.width
    }
    // 指针是否落在分隔线附近：按屏幕像素判断，放大 / 缩小时都容易抓到
    function aiViewNearSplit(clientX) {
        if (!aiViewCompareOn() || !aiResultCanvasEl) return false
        const cr = aiResultCanvasEl.getBoundingClientRect()
        if (!cr.width) return false
        const dx = Math.abs(clientX - (cr.left + cr.width * aiViewSplit))
        return dx <= Math.max(10, Math.min(18, cr.width * 0.02))
    }
    // 拖动分隔线时每个指针事件都重绘大图会很卡，合并到下一帧
    function scheduleAiViewDraw() {
        if (aiViewDrawRaf) return
        aiViewDrawRaf = requestAnimationFrame(() => {
            aiViewDrawRaf = 0
            drawAiView()
        })
    }
    // 分隔线 + 两侧标签 + 中间把手：白底深边，深浅画面上都看得清
    function drawCompareSplit(ctx, x, w, h, left, right) {
        const lineW = Math.max(1, Math.round(w / 900))
        ctx.fillStyle = 'rgba(0, 0, 0, 0.45)'
        ctx.fillRect(x - lineW * 2, 0, lineW * 5, h)
        ctx.fillStyle = 'rgba(255, 255, 255, 0.95)'
        ctx.fillRect(x - lineW, 0, lineW * 2, h)
        const fs = Math.max(12, Math.round(w * 0.018))
        const pad = Math.round(fs * 0.4)
        const gap = Math.round(fs * 0.7)
        ctx.font = '600 ' + fs + 'px sans-serif'
        ctx.textAlign = 'left'
        ctx.textBaseline = 'top'
        const lw = ctx.measureText(left).width
        const rw = ctx.measureText(right).width
        ctx.fillStyle = 'rgba(0, 0, 0, 0.45)'
        ctx.fillRect(gap, gap, lw + pad * 2, fs + pad * 2)
        ctx.fillRect(w - gap - rw - pad * 2, gap, rw + pad * 2, fs + pad * 2)
        ctx.fillStyle = '#fff'
        ctx.fillText(left, gap + pad, gap + pad)
        ctx.fillText(right, w - gap - rw - pad, gap + pad)
        // 中间圆形把手 + 三条竖纹，提示这里可以拖动
        const r = Math.max(12, Math.round(w * 0.018))
        const cy = Math.round(h / 2)
        ctx.beginPath()
        ctx.arc(x, cy, r, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(255, 255, 255, 0.95)'
        ctx.fill()
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
        ctx.lineWidth = Math.max(1, Math.round(r / 6))
        ctx.stroke()
        const step = Math.max(3, Math.round(r * 0.34))
        ctx.beginPath()
        for (let i = -1; i <= 1; i++) {
            ctx.moveTo(x + i * step, cy - r * 0.42)
            ctx.lineTo(x + i * step, cy + r * 0.42)
        }
        ctx.lineWidth = Math.max(1, Math.round(r / 7))
        ctx.stroke()
    }
    function drawAiViewSplit(ctx, x, w, h) {
        const enhance = !!(aiViewFor && aiViewFor.kind === 'enhance')
        drawCompareSplit(ctx, x, w, h, enhance ? '处理前' : '原图', enhance ? '处理后' : 'AI 返回图')
    }
    function drawAiView() {
        const st = aiViewState
        if (!st || !aiResultCanvasEl) return
        const img = aiViewMode === 'mask' ? st.mask : (aiViewMode === 'base' ? st.base : st.image)
        if (!img) return
        const w = img.width || img.naturalWidth || st.width
        const h = img.height || img.naturalHeight || st.height
        if (!w || !h) return
        if (aiResultCanvasEl.width !== w) aiResultCanvasEl.width = w
        if (aiResultCanvasEl.height !== h) aiResultCanvasEl.height = h
        const ctx = aiResultCanvasEl.getContext('2d')
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(img, 0, 0, w, h)
        // 对比原图：左半边换成发送给 AI 的 ROI 原图。两者尺寸偶尔差 1~2px，
        // 统一铺到画布尺寸，分界线才对得齐
        const compare = aiViewCompareOn()
        const splitX = Math.round(w * Math.min(0.98, Math.max(0.02, aiViewSplit)))
        if (compare) {
            ctx.save()
            ctx.beginPath()
            ctx.rect(0, 0, splitX, h)
            ctx.clip()
            ctx.drawImage(st.base, 0, 0, w, h)
            ctx.restore()
        }
        if (aiViewMode === 'result' && aiResultMaskEl && aiResultMaskEl.checked && st.mask) {
            if (!st.overlay || st.overlay.width !== w || st.overlay.height !== h) {
                st.overlay = buildAiMaskOverlay(st.mask, w, h)
            }
            if (st.overlay) ctx.drawImage(st.overlay, 0, 0)
        }
        // 分界线最后画：红色遮罩叠上来也能看清
        if (compare) drawAiViewSplit(ctx, splitX, w, h)
        applyAiViewZoom()
    }

    // ===== 统一的「应用前」对比 =====
    // 普通填充 / AI 填充 / 重贴 / 粘贴 / 高清修复 / 放大都在真正写入画面之前，
    // 用 composeVisible() 保存一份当前完整画面（底图 + 已应用结果），按操作顺序放进列表。
    // 按住空格显示列表顶部（最近一次应用前），松开回到当前结果；
    // 撤销一次应用就弹掉对应快照，再按住空格会退回上一次应用前。
    // 列表只保留有限数量，避免大图按多层全尺寸画布把内存吃满。
    const APPLY_COMPARE_MAX = 8
    const APPLY_COMPARE_MAX_PIXELS = 80 * 1000 * 1000 // 约 320MB RGBA，至少保留最新一份
    function applyCompareTop() {
        return applyCompareStack.length ? applyCompareStack[applyCompareStack.length - 1] : null
    }
    function applyComparePixels(entry) {
        return entry && entry.before && entry.before.width
            ? entry.before.width * entry.before.height
            : 0
    }
    // 数量上限 + 总像素上限：超过时从最旧的开始丢，最新的永远保留
    function trimApplyCompareStack() {
        let total = 0
        for (const e of applyCompareStack) total += applyComparePixels(e)
        while (applyCompareStack.length > APPLY_COMPARE_MAX ||
            (applyCompareStack.length > 1 && total > APPLY_COMPARE_MAX_PIXELS)) {
            total -= applyComparePixels(applyCompareStack.shift())
        }
    }
    function hasApplyCompare() {
        const top = applyCompareTop()
        return !!(top && top.before && top.before.width)
    }
    // 空格按下 / 松开时切换主画面：临时把内容编辑底图换成应用前，
    // sync() 在对比期间不贴回结果补丁，看到的就是真正的应用前画面。
    function setApplyCompareHold(on) {
        const want = !!on
        if (want === applyCompareHold) return true
        const top = applyCompareTop()
        // 按下时必须有快照；松开时即使列表已被清空也要把按住状态复位
        if (want && (!active || !top)) return false
        applyCompareHold = want
        if (!top) {
            sync()
            scheduleSync()
            return true
        }
        if (hook && hook.replaceBase) {
            if (want) {
                // 按住前先记下当前底图。fullImage 可能就是宿主底图本身，
                // replaceBase 会先 clear 再 draw，直接回填会把自己擦掉。
                const hostBase = hook.getBaseCanvas ? hook.getBaseCanvas() : null
                top.restore = (hostBase && fullImage === hostBase)
                    ? copyCanvas(fullImage, maskW, maskH)
                    : fullImage
                try { hook.replaceBase(top.before) } catch (e) { /* 忽略 */ }
            } else {
                const restore = top.restore || fullImage
                top.restore = null
                try { hook.replaceBase(restore) } catch (e) { /* 忽略 */ }
            }
        }
        sync()
        scheduleSync()
        return true
    }
    // 复制一张画布（按住空格对比时用来备份宿主底图，避免 replaceBase 自己擦自己）
    function copyCanvas(src, w, h) {
        if (!src || !w || !h) return null
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        c.getContext('2d').drawImage(src, 0, 0, w, h)
        return c
    }
    function clearApplyCompare() {
        if (applyCompareHold) setApplyCompareHold(false)
        applyCompareStack = []
    }
    // 新的应用结果会让「查看」里上一次高清修复 / 放大的结果过期
    function clearEnhanceViewResult() {
        if (aiViews.local && aiViews.local.kind === 'enhance') {
            aiViews.local = null
            closeAiResultView()
            updateAiViewBtn()
            return true
        }
        return false
    }
    // 操作成功后压入「应用前」快照。before 由各操作在写入画面之前用 composeVisible() 取得；
    // patch 用于撤销时对应地弹掉这一条（改范围重贴会更新同一个 patch 的快照，不再新增）。
    function pushApplyCompare(before, label, patch) {
        if (!active || !before || !before.width) return null
        if (applyCompareHold) setApplyCompareHold(false)
        clearEnhanceViewResult()
        if (patch) {
            for (let i = applyCompareStack.length - 1; i >= 0; i--) {
                const e = applyCompareStack[i]
                if (e.patch !== patch) continue
                e.before = before
                e.after = null
                e.label = label || '处理'
                e.note = ''
                return e
            }
        }
        const entry = {
            before,
            after: null,
            label: label || '处理',
            note: '',
            patch: patch || null,
        }
        applyCompareStack.push(entry)
        trimApplyCompareStack()
        return entry
    }
    // 撤销一次已应用结果：弹掉它对应的应用前快照，露出上一次应用前的快照
    function dropApplyCompareForPatch(patch) {
        if (!patch) return false
        for (let i = applyCompareStack.length - 1; i >= 0; i--) {
            if (applyCompareStack[i].patch !== patch) continue
            if (applyCompareHold && i === applyCompareStack.length - 1) setApplyCompareHold(false)
            applyCompareStack.splice(i, 1)
            return true
        }
        return false
    }
    // 高清修复 / 放大成功后调用：登记应用前快照，并把结果登记到「查看」，
    // 打开后左半边是处理前、右半边是返回结果，和 AI 填充的「查看」习惯一致。
    // 区域高清修复传入 viewWidth / viewHeight：空格对比用整图，但「查看」只看 ROI。
    function showEnhanceResult(before, after, label, opts) {
        if (!active || !before || !after || !before.width || !after.width) return false
        const o = opts || {}
        const entry = pushApplyCompare(before, label, o.patch || null)
        if (!entry) return false
        entry.after = after
        entry.note = o.note || ''
        const beforeBytes = asBytes(o.beforeBytes)
        const afterBytes = asBytes(o.afterBytes)
        const viewW = Math.max(1, Math.round(o.viewWidth || after.width))
        const viewH = Math.max(1, Math.round(o.viewHeight || after.height))
        if (beforeBytes && afterBytes && viewW && viewH) {
            aiViews.local = {
                engine: 'local',
                kind: 'enhance',
                label: label || '处理',
                model: label || '处理',
                bytes: afterBytes,
                mime: o.afterMime || 'image/png',
                baseBytes: beforeBytes,
                baseMime: o.beforeMime || 'image/png',
                width: viewW,
                height: viewH,
                roiW: viewW,
                roiH: viewH,
                note: o.note || '',
                region: !!o.region,
                at: Date.now(),
            }
            updateAiViewBtn()
        }
        return true
    }
    function closeAiResultView() {
        aiViewSeq++
        if (aiViewState) {
            for (const b of [aiViewState.image, aiViewState.mask, aiViewState.base]) {
                if (b && typeof b.close === 'function') {
                    try { b.close() } catch (e) { /* 忽略 */ }
                }
            }
            aiViewState = null
        }
        if (aiResultCanvasEl) {
            const ctx = aiResultCanvasEl.getContext('2d')
            ctx.clearRect(0, 0, aiResultCanvasEl.width, aiResultCanvasEl.height)
            aiResultCanvasEl.width = 0
            aiResultCanvasEl.height = 0
            aiResultCanvasEl.style.width = ''
            aiResultCanvasEl.style.height = ''
        }
        if (aiResultViewEl) aiResultViewEl.classList.remove('zoomed')
        if (aiResultZoomValEl) aiResultZoomValEl.textContent = ''
        if (aiViewDrawRaf) {
            cancelAnimationFrame(aiViewDrawRaf)
            aiViewDrawRaf = 0
        }
        aiViewSplitDrag = false
        aiViewZoom = 0
        aiViewPan = null
        if (aiResultDlg) aiResultDlg.classList.add('hidden')
        aiViewFor = null
    }
    // 弹窗默认用 translate(-50%, -50%) 居中：窗口高度和弹窗高度差是奇数时，弹窗会停在
    // 半像素上，12px 小字和 1px 描边就会被拉伸成两份，看起来发虚。打开后按实际尺寸
    // 取整成 left / top（窗口尺寸变化时再校正一次），关闭时不用还原，下次打开重新计算。
    function snapAiResultDlg() {
        if (!aiResultDlg || aiResultDlg.classList.contains('hidden')) return
        const box = aiResultDlg.querySelector('.modal-box')
        if (!box) return
        box.style.transform = 'none'
        box.style.left = '0px'
        box.style.top = '0px'
        const w = box.offsetWidth
        const h = box.offsetHeight
        box.style.left = Math.round((window.innerWidth - w) / 2) + 'px'
        box.style.top = Math.round((window.innerHeight - h) / 2) + 'px'
    }
    async function openAiResultView() {
        if (!active || !aiResultDlg || !hasAiView()) return
        const v = currentAiView()
        closeAiResultView()
        aiViewFor = v
        const seq = aiViewSeq
        if (aiResultTitleEl) {
            aiResultTitleEl.textContent = v.kind === 'enhance'
                ? ((v.label || '处理') + '结果与处理前对比')
                : 'AI 填充详情'
        }
        const saveBtn = el('ai-result-save')
        if (saveBtn) {
            saveBtn.textContent = v.kind === 'enhance' ? '保存处理结果' : '保存返回图'
            saveBtn.title = v.kind === 'enhance'
                ? (v.region
                    ? '把修复后的区域结果另存为 PNG / JPEG（未替换当前编辑底图，保存文件仍需用内容编辑的保存）'
                    : '把处理后的整图另存为 PNG / JPEG（未替换当前编辑底图，保存文件仍需用内容编辑的保存）')
                : '把 AI 返回的 ROI 原图保存到指定位置（未贴回、未裁剪；带透明通道的图建议存 PNG）'
        }
        aiResultDlg.classList.remove('hidden')
        snapAiResultDlg()
        if (aiResultMetaEl) aiResultMetaEl.textContent = aiViewMetaText(v) + ' · 正在解码…'
        if (aiResultMaskEl) {
            aiResultMaskEl.checked = false
            aiResultMaskEl.disabled = !v.maskBytes
        }
        // 每次打开都从 50% 开始；默认勾选对比（左原图 / 右返回图），没有发送图时禁用并取消
        aiViewSplit = 0.5
        aiViewSplitDrag = false
        if (aiResultSplitEl) {
            aiResultSplitEl.disabled = !v.baseBytes
            aiResultSplitEl.checked = !!v.baseBytes
        }
        if (aiResultBgEl) aiResultBgEl.value = 'checker'
        applyAiResultBg()
        try {
            const [image, mask, base] = await Promise.all([
                decodeAiImage(new Blob([v.bytes], { type: v.mime || 'image/png' })),
                v.maskBytes
                    ? decodeAiImage(new Blob([v.maskBytes], { type: 'image/png' }))
                    : Promise.resolve(null),
                v.baseBytes
                    ? decodeAiImage(new Blob([v.baseBytes], { type: v.baseMime || 'image/jpeg' }))
                    : Promise.resolve(null),
            ])
            if (seq !== aiViewSeq || !active) {
                for (const b of [image, mask, base]) {
                    if (b && typeof b.close === 'function') {
                        try { b.close() } catch (e) { /* 忽略 */ }
                    }
                }
                return
            }
            aiViewState = {
                image,
                mask,
                base,
                width: image.width || image.naturalWidth || v.width,
                height: image.height || image.naturalHeight || v.height,
                overlay: null,
            }
            if (aiResultMetaEl) aiResultMetaEl.textContent = aiViewMetaText(v)
            // 每次打开都从返回图开始，再按需切到发送图 / 遮罩
            setAiViewMode('result')
            // 图片解码后画布才有尺寸，弹窗高度这时才定下来：下一帧再对齐到整数像素
            requestAnimationFrame(snapAiResultDlg)
        } catch (e) {
            if (seq !== aiViewSeq) return
            if (aiResultMetaEl) {
                aiResultMetaEl.textContent = aiViewMetaText(v) + ' · 解码失败：' + ((e && e.message) || e)
            }
            requestAnimationFrame(snapAiResultDlg)
        }
        setTimeout(() => {
            const btn = el('ai-result-close')
            if (btn && aiResultDlg && !aiResultDlg.classList.contains('hidden')) {
                try { btn.focus() } catch (e) { /* 忽略 */ }
            }
        }, 0)
    }

    // ===== 保存 AI 返回图 =====
    // 把 AI 返回的 ROI 原图（未贴回、未裁剪）另存到用户选择的位置。
    // 默认放在原图同目录、文件名后加 -ai；扩展名和返回图编码一致时直接写原始字节，
    // 用户改成另一种格式时再解码重编码（存 JPEG 会先铺白底，避免透明处变黑）。
    async function saveAiView() {
        if (!active || busy) return
        const v = aiViewFor || currentAiView()
        const rawBytes = asBytes(v && v.bytes)
        if (!rawBytes || !rawBytes.length) {
            info('还没有 AI 返回图可保存：请先完成一次 AI 填充')
            return
        }
        const mime = v.mime || 'image/png'
        const defExt = /jpe?g/i.test(mime) ? 'jpg' : 'png'
        const f = file || (hook && hook.currentFile ? hook.currentFile() : '')
        const defPath = f
            ? splitPath(f).dir + splitPath(f).sep + baseName(f) + '-ai.' + defExt
            : 'ai-result.' + defExt
        const resultSaveEl = el('ai-result-save')
        if (resultSaveEl) resultSaveEl.disabled = true
        try {
            const picked = await hook.invoke({ type: 'pick-save-path', defaultPath: defPath, filterExt: defExt })
            if (!picked || picked.canceled || !picked.filePath) return
            let outPath = picked.filePath
            let ext = extName(outPath)
            // 用户没写扩展名时按返回图本身的格式补上
            if (!['png', 'jpg', 'jpeg'].includes(ext)) {
                outPath += '.' + defExt
                ext = defExt
            }
            const jpg = ext === 'jpg' || ext === 'jpeg'
            let out = null
            if ((jpg && defExt === 'jpg') || (!jpg && defExt === 'png')) {
                // 格式一致：直接写 AI 返回的原始字节，不重新压缩
                out = rawBytes
            } else {
                const img = await decodeAiImage(new Blob([rawBytes], { type: mime }))
                const w = img.width || img.naturalWidth || v.width
                const h = img.height || img.naturalHeight || v.height
                const c = document.createElement('canvas')
                c.width = w
                c.height = h
                const ctx = c.getContext('2d')
                if (jpg) {
                    ctx.fillStyle = '#fff'
                    ctx.fillRect(0, 0, w, h)
                }
                ctx.drawImage(img, 0, 0, w, h)
                if (img && typeof img.close === 'function') img.close()
                out = await canvasToBytes(c, jpg ? 'image/jpeg' : 'image/png',
                    jpg ? IMG_QUALITY.ULTRA : undefined)
            }
            const r = await hook.invoke({ type: 'save-format-bin', path: outPath, bytes: out })
            if (!r || !r.ok) {
                info('保存 AI 返回图失败：' + ((r && r.err) || '写入文件出错'))
                return
            }
            const label = splitPath(outPath).name
            setStatus('AI 返回图已保存：' + label)
            info('AI 返回图已保存：' + outPath)
        } catch (e) {
            info('保存 AI 返回图失败：' + ((e && e.message) || e))
        } finally {
            if (resultSaveEl) resultSaveEl.disabled = !hasAiView()
        }
    }

    // 由当前红色移除笔迹生成两份遮罩：
    //   maskFull   = 原图分辨率 ROI 内的二值遮罩（贴回裁剪用，外扩约 3px）
    //   maskUpload = 缩放到上传尺寸的二值遮罩（上传 / 对齐 / 影调估计用）
    // 「改范围重贴」也复用同一份逻辑：改完红色笔迹后重新生成遮罩，再按它裁剪同一张返回图。
    function buildAiMaskInfo(box, rw, rh, aw, ah) {
        if (!maskCanvas || !maskBox) throw new Error('没有可用的移除区域，请重新涂抹红色遮罩')
        const GROW_FULL = 3   // 原图像素：盖住抗锯齿、暗边和 1~2px 投影
        const mbx0 = Math.max(0, maskBox.x0 - GROW_FULL - 2 - box.x0)
        const mby0 = Math.max(0, maskBox.y0 - GROW_FULL - 2 - box.y0)
        const mbx1 = Math.min(rw - 1, maskBox.x1 + GROW_FULL + 2 - box.x0)
        const mby1 = Math.min(rh - 1, maskBox.y1 + GROW_FULL + 2 - box.y0)
        const mbw = mbx1 - mbx0 + 1
        const mbh = mby1 - mby0 + 1

        // 只裁遮罩附近的一块，避免整张 ROI 再占一份 RGBA
        const maskRaw = document.createElement('canvas')
        maskRaw.width = mbw
        maskRaw.height = mbh
        const mrctx = maskRaw.getContext('2d', { willReadFrequently: true })
        mrctx.drawImage(maskCanvas, box.x0 + mbx0, box.y0 + mby0, mbw, mbh, 0, 0, mbw, mbh)
        let maskCount = 0
        const md = mrctx.getImageData(0, 0, mbw, mbh)
        for (let i = 0; i < mbw * mbh; i++) {
            // 只把「确实还在」的红色算作遮罩：擦掉一半的笔迹（alpha 很低）不再整块生效
            const on = md.data[i * 4 + 3] >= 64 && md.data[i * 4] >= md.data[i * 4 + 2]
            const v = on ? 255 : 0
            md.data[i * 4] = v
            md.data[i * 4 + 1] = v
            md.data[i * 4 + 2] = v
            md.data[i * 4 + 3] = v
            if (on) maskCount++
        }
        if (!maskCount) throw new Error('没有可用的移除区域，请重新涂抹红色遮罩')
        mrctx.putImageData(md, 0, 0)

        // 外扩：模糊出灰边后按低阈值二值化，等效于向外膨胀约 1.1 倍模糊半径。
        // 结果仍是纯黑白：上传给模型的遮罩不做灰度过渡，避免边界出现半原图 / 半噪声。
        const maskFull = document.createElement('canvas')
        maskFull.width = mbw
        maskFull.height = mbh
        const mgctx = maskFull.getContext('2d', { willReadFrequently: true })
        try { mgctx.filter = 'blur(' + GROW_FULL + 'px)' } catch (e) { /* 旧内核忽略：保持原遮罩 */ }
        mgctx.drawImage(maskRaw, 0, 0)
        const mgd = mgctx.getImageData(0, 0, mbw, mbh)
        for (let i = 0; i < mbw * mbh; i++) {
            const v = mgd.data[i * 4] >= 32 ? 255 : 0
            mgd.data[i * 4] = v
            mgd.data[i * 4 + 1] = v
            mgd.data[i * 4 + 2] = v
            // 透明处必须回到 0：贴回时按 alpha 叠加，黑色像素若保留 alpha 会变成整块遮罩
            mgd.data[i * 4 + 3] = v
        }
        mgctx.putImageData(mgd, 0, 0)
        maskRaw.width = 0
        maskRaw.height = 0

        // 上传遮罩：把同一份全分辨率遮罩缩到上传尺寸，再压回纯黑白。
        // 云端要求黑白图；ComfyUI 的 LoadImageMask 取红通道，结果相同。
        const maskUpload = document.createElement('canvas')
        maskUpload.width = aw
        maskUpload.height = ah
        const muctx = maskUpload.getContext('2d', { willReadFrequently: true })
        muctx.fillStyle = '#000'
        muctx.fillRect(0, 0, aw, ah)
        muctx.imageSmoothingEnabled = true
        muctx.drawImage(maskFull, 0, 0, mbw, mbh,
            mbx0 * aw / rw, mby0 * ah / rh, mbw * aw / rw, mbh * ah / rh)
        const mud = muctx.getImageData(0, 0, aw, ah)
        let uploadCount = 0
        for (let i = 0; i < aw * ah; i++) {
            const v = mud.data[i * 4] >= 64 ? 255 : 0
            mud.data[i * 4] = v
            mud.data[i * 4 + 1] = v
            mud.data[i * 4 + 2] = v
            mud.data[i * 4 + 3] = 255
            if (v) uploadCount++
        }
        if (!uploadCount) throw new Error('涂抹区域太小，缩放到上传尺寸后消失了；请把区域涂大一些')
        muctx.putImageData(mud, 0, 0)
        return { mbx0, mby0, mbw, mbh, maskFull, maskUpload, maskData: mud.data }
    }

    // 把 AI 返回图贴回 ROI：解码 -> 对齐位置 -> 对齐影调 -> 按遮罩裁边 -> 合成到 src 上。
    // src 是「原图 + 这次之前已应用的填充结果」的 ROI（原图分辨率），返回新的 patch canvas。
    async function composeAiPatch(opts) {
        const { bytes, mime, rw, rh, aw, ah, src, aiBase, maskInfo } = opts
        const bmp = await decodeAiImage(new Blob([bytes], { type: mime || 'image/png' }))
        // 远端可能返回和上传 ROI 不同的宽高（例如补成正方形）；记下原始尺寸，
        // 「查看」里会标明贴回时是否发生缩放，方便判断接缝 / 变形。
        const remoteW = bmp.width || bmp.naturalWidth || aw
        const remoteH = bmp.height || bmp.naturalHeight || ah
        // 有些返回图带半透明像素：直接叠到原图上会让下面的水印透出来，看起来像残影。
        // 这里把「有内容」的像素统一改成不透明（alpha>0 -> 255），透明像素仍保留原图。
        const aiResult = document.createElement('canvas')
        aiResult.width = aw
        aiResult.height = ah
        const arctx = aiResult.getContext('2d', { willReadFrequently: true })
        arctx.drawImage(bmp, 0, 0, aw, ah)
        try {
            const aid = arctx.getImageData(0, 0, aw, ah)
            for (let i = 0; i < aw * ah; i++) {
                if (aid.data[i * 4 + 3] > 0) aid.data[i * 4 + 3] = 255
            }
            arctx.putImageData(aid, 0, 0)
        } catch (e) { /* 读像素失败时保留原透明通道 */ }
        // 贴回前先对齐返回图和原图的影调：云端只改遮罩内，通常估出来就是 0；
        // 本地模型（Flux 的 VAE 往返约 −7.5% 对比度、Qwen 按区域重绘）不修正会在平滑区域留下补丁状色块。
        // 几何也先对齐：返回图偶尔整体大 / 小 1% 左右，直接按比例贴回会让砖缝等直线错开几像素。
        let pasteAi = aiResult
        try {
            const align = estimateAiAlign(aiResult, aiBase, maskInfo.maskUpload, aw, ah)
            if (align) pasteAi = warpAiAlign(aiResult, align, aw, ah, aiBase)
        } catch (e) { /* 估计失败就按原样贴回 */ }
        try { matchAiTone(pasteAi, aiBase, maskInfo.maskData, aw, ah) } catch (e) { /* 失败就按原样贴回 */ }

        const patch = document.createElement('canvas')
        patch.width = rw
        patch.height = rh
        const pctx = patch.getContext('2d')
        pctx.drawImage(src, 0, 0)

        // 原分辨率裁剪块：AI 结果 -> 按遮罩裁边 -> 贴回 patch 的对应位置
        const crop = document.createElement('canvas')
        crop.width = maskInfo.mbw
        crop.height = maskInfo.mbh
        const cctx = crop.getContext('2d')
        cctx.imageSmoothingEnabled = true
        cctx.drawImage(pasteAi,
            maskInfo.mbx0 * aw / rw, maskInfo.mby0 * ah / rh,
            maskInfo.mbw * aw / rw, maskInfo.mbh * ah / rh,
            0, 0, maskInfo.mbw, maskInfo.mbh)
        cctx.globalCompositeOperation = 'destination-in'
        // 全分辨率 1px 羽化：只柔化接缝；遮罩已外扩 3px，不会把水印边缘混回来
        try { cctx.filter = 'blur(1px)' } catch (e) { /* 旧内核忽略 */ }
        cctx.drawImage(maskInfo.maskFull, 0, 0)
        cctx.globalCompositeOperation = 'source-over'
        pctx.drawImage(crop, maskInfo.mbx0, maskInfo.mby0)
        if (bmp && typeof bmp.close === 'function') bmp.close()
        return { canvas: patch, remoteW, remoteH }
    }

    // ===== AI 返回后改范围（用同一张返回图重新贴回，不重新调用模型） =====
    // 进入：隐藏这次 AI 结果、把它当时用的红色笔迹还原到画布上，用户可继续涂抹 / 擦除。
    // 应用：按新遮罩重新裁剪同一张返回图；取消：恢复原结果和进入前的笔迹。
    function enterAiRepaste() {
        if (!active || busy) return
        if (aiRepaste) { cancelAiRepaste(); return }
        // 有动作处于选中态（填充全图会临时铺遮罩）时先取消，避免把临时遮罩当成编辑起点
        if (armedAction()) clearArmedAction()
        const p = lastAiPatch()
        if (!p) {
            info('改范围只对最近一次 AI 填充生效：请先完成一次 AI 填充，或回退到这次结果后再试')
            return
        }
        aiRepaste = {
            patch: p,
            snapshot: {
                maskStrokes: maskStrokes,
                sourceStrokes: sourceStrokes,
                eraseStrokes: eraseStrokes,
            },
        }
        // 暂时不显示这次 AI 结果，露出原图 + 红色遮罩，方便看清贴回范围
        p.repasteHidden = true
        // 还原这次 AI 实际用过的红色笔迹；seq 接到最新，回退优先撤销这些笔迹而不是整次填充。
        // 填充全图的返回图没有局部遮罩，从整张红图开始，让用户擦掉不想重贴的部分。
        maskStrokes = p.aiWhole ? [wholeMaskStroke()] : (p.maskStrokes || []).slice()
        for (const st of maskStrokes) st.seq = ++strokeSeq
        curStroke = null
        rebuildMask()
        refreshUnsaved()
        saveMaskNow()
        updateButtons()
        scheduleSync()
        setStatus('改范围：调整红色遮罩后点「重贴」（不会重新调用 AI）')
        info('已进入改范围：隐藏这次 AI 结果并还原它的红色遮罩；调整后点「重贴」，再点「改范围」取消')
    }
    function cancelAiRepaste(quiet) {
        if (!aiRepaste) return
        const r = aiRepaste
        aiRepaste = null
        r.patch.repasteHidden = false
        maskStrokes = r.snapshot.maskStrokes
        sourceStrokes = r.snapshot.sourceStrokes
        eraseStrokes = r.snapshot.eraseStrokes
        curStroke = null
        rebuildMask()
        refreshUnsaved()
        saveMaskNow()
        updateButtons()
        scheduleSync()
        updateAiStatus()
        if (!quiet) info('已取消改范围：这次 AI 贴回结果保持不变')
    }
    async function applyAiRepaste() {
        if (!active || busy || !aiRepaste) return
        const r = aiRepaste
        const p = r.patch
        const raw = p.aiRaw
        if (!raw || !raw.bytes || !raw.bytes.length) {
            info('上次 AI 返回图已不可用，请取消改范围后重新应用')
            return
        }
        if (!maskStrokes.length || !maskBox) { info('请先涂抹要移除的区域'); return }
        // 返回图只覆盖上次的 ROI：新范围超出这块区域的部分没有像素可用，直接提示而不是悄悄漏掉
        const box = raw.box
        const bx1 = box.x0 + box.rw - 1
        const by1 = box.y0 + box.rh - 1
        if (maskBox.x0 < box.x0 - 2 || maskBox.y0 < box.y0 - 2 ||
            maskBox.x1 > bx1 + 2 || maskBox.y1 > by1 + 2) {
            info('新涂抹范围超出了上次 AI 返回图覆盖的区域：请缩小到上次范围内，或取消改范围后重新点「应用」调用 AI')
            setStatus('改范围：新范围超出上次返回图，请缩小')
            return
        }
        busy = true
        updateButtons()
        setStatus('正在按新范围重贴（不重新调用 AI）…')
        const token = session
        try {
            // 1) 这次 AI 结果下面的底图：原图 + 它之前已应用的填充结果
            const src = document.createElement('canvas')
            src.width = box.rw
            src.height = box.rh
            const sctx = src.getContext('2d')
            sctx.drawImage(fullImage, box.x0, box.y0, box.rw, box.rh, 0, 0, box.rw, box.rh)
            const idx = resultPatches.indexOf(p)
            for (let i = 0; i < idx; i++) {
                const q = resultPatches[i]
                const ix0 = Math.max(box.x0, q.x)
                const iy0 = Math.max(box.y0, q.y)
                const ix1 = Math.min(box.x0 + box.rw, q.x + q.w)
                const iy1 = Math.min(box.y0 + box.rh, q.y + q.h)
                if (ix1 <= ix0 || iy1 <= iy0) continue
                sctx.drawImage(q.canvas,
                    ix0 - q.x, iy0 - q.y, ix1 - ix0, iy1 - iy0,
                    ix0 - box.x0, iy0 - box.y0, ix1 - ix0, iy1 - iy0)
            }

            // 2) 发送给 AI 的 ROI 原图（用于对齐 / 影调估计）：重新解码当时保存的 JPEG
            const baseBmp = await decodeAiImage(new Blob([raw.baseBytes], { type: raw.baseMime || 'image/jpeg' }))
            const aiBase = document.createElement('canvas')
            aiBase.width = raw.aw
            aiBase.height = raw.ah
            const bctx = aiBase.getContext('2d', { willReadFrequently: true })
            bctx.fillStyle = '#fff'
            bctx.fillRect(0, 0, raw.aw, raw.ah)
            bctx.imageSmoothingEnabled = true
            bctx.drawImage(baseBmp, 0, 0, raw.aw, raw.ah)
            if (baseBmp && typeof baseBmp.close === 'function') baseBmp.close()

            // 3) 按当前红色遮罩重新生成贴回遮罩，重新裁剪同一张返回图
            const maskInfo = buildAiMaskInfo(box, box.rw, box.rh, raw.aw, raw.ah)
            const out = await composeAiPatch({
                bytes: raw.bytes,
                mime: raw.mime,
                rw: box.rw,
                rh: box.rh,
                aw: raw.aw,
                ah: raw.ah,
                src,
                aiBase,
                maskInfo,
            })
            src.width = 0
            src.height = 0
            if (!active || token !== session) return

            // 重贴前用户看到的画面（这次 AI 结果仍隐藏着），供按住空格对比
            const before = composeVisible()
            p.canvas = out.canvas
            p.maskStrokes = maskStrokes.filter((st) => !st.full)
            p.aiWhole = maskStrokes.some((st) => st.full)
            p.sourceStrokes = sourceStrokes.slice()
            p.eraseStrokes = eraseStrokes.slice()
            p.repasteHidden = false
            aiRepaste = null
            // 重贴会改动已应用结果的像素：更新这个补丁对应的应用前快照
            pushApplyCompare(before, '重贴', p)
            // 与普通应用一致：只清红色移除笔迹，蓝色参考区保留
            maskStrokes = []
            sourceStrokes = sourceStrokes.slice()
            eraseStrokes = eraseStrokes.slice()
            curStroke = null
            pruneDeadErases()
            // 重贴改的是已应用结果的像素，数量不变；已经保存过时也要重新标记为「未保存」
            if (savedPatchCount >= resultPatches.length) savedPatchCount = resultPatches.length - 1
            rebuildMask()
            refreshUnsaved()
            saveMaskNow()
            // 「查看」里的遮罩同步成实际贴回范围，并标明这是返回后改过范围的
            const engine = p.aiEngine
            const v = aiViews[engine]
            try {
                if (v) {
                    const maskBytes = await canvasToBytes(maskInfo.maskUpload, 'image/png', 1)
                    if (active && token === session && aiViews[engine] === v) {
                        v.maskBytes = maskBytes
                        v.repasted = true
                        persistAiView(engine, v)
                        updateAiViewBtn()
                        if (aiResultDlg && !aiResultDlg.classList.contains('hidden')) closeAiResultView()
                    }
                }
            } catch (e) { /* 遮罩记录失败不影响重贴结果 */ }
            setStatus('已按新范围重贴（未重新调用 AI），可保存或继续涂抹')
            info('已按新范围重贴：没有重新调用 AI，返回图与原来相同，只改了实际贴回的范围')
        } catch (e) {
            info('重贴失败：' + ((e && e.message) || e))
            setStatus('重贴失败')
        } finally {
            if (active && token === session) {
                busy = false
                updateButtons()
                scheduleSync()
            }
        }
    }

    // AI 填充：把 ROI 做成「原图 + 遮罩（黑白 / 灰度）」交给云端图像编辑（千问 2.1）或本机 ComfyUI，
    // 结果按遮罩贴回 ROI。只取遮罩内的像素，遮罩外保持原图（模型即使改了背景也不会写到画面里）。
    async function applyAi() { return applyAiEngine(false) }
    async function applyLocalAi() { return applyAiEngine(true) }
    // 「填充全图」：一次完成三件事——把整张图片涂成红色遮罩、把整张原图发给 AI、按遮罩整图贴回。
    // 遮罩用一个覆盖全图的大圆点笔迹表示，这样回退、「改范围」、写盘都和普通涂抹走同一套逻辑。
    function wholeMaskStroke() {
        const r = Math.max(1, Math.sqrt(maskW * maskW + maskH * maskH) / 2)
        return {
            points: [{ x: maskW / 2, y: maskH / 2, gap: false }],
            width: Math.ceil(r * 2) + 8,
            kind: 'mask',
            seq: ++strokeSeq,
            // 标记成一次性整图遮罩：回退 / 改范围时按整图处理，不混进用户自己画的笔迹
            full: true,
        }
    }
    async function fillWholeImage() {
        if (!active || busy || !maskCanvas || !fullImage) return false
        if (aiRepaste) {
            info('改范围编辑中：请先点「重贴」，或再点「改范围」取消后再用「填充全图」')
            return false
        }
        // 选中「填充全图」时已经铺好了整图遮罩：直接复用，不再重复加一笔
        const painted = !!(fillWholeMask && maskStrokes.indexOf(fillWholeMask.stroke) >= 0)
        const isLocal = localAiOn()
        if (!isLocal && !aiOn()) {
            if (painted) clearArmedAction()
            info('填充全图用的是 AI 填充：请先点「AI」或「本地 AI」启用一种，再点「填充全图」')
            setStatus('填充全图：请先启用 AI 填充')
            return false
        }
        // 先记下用户原来的遮罩：调用失败时恢复，不让整张红图留在画面上
        // （必须复制数组：下面会把整图笔迹 push 进 maskStrokes，直接存引用会把它一起带进来）
        const before = painted ? fillWholeMask.backup : {
            maskStrokes: maskStrokes.slice(),
            sourceStrokes: sourceStrokes.slice(),
            eraseStrokes: eraseStrokes.slice(),
        }
        const dot = painted ? fillWholeMask.stroke : wholeMaskStroke()
        if (painted) {
            // 遮罩保留，只把按钮的选中态收起来
            fillWholeMask = null
            clearArmedAction(true)
        } else {
            if (fillWholeArmed) clearArmedAction()
            maskStrokes.push(dot)
            curStroke = null
            rebuildMask()
            refreshUnsaved()
            updateButtons()
            scheduleSync()
        }
        setStatus('填充全图：正在把整张原图发给 AI…')
        info('填充全图：整张图片都会作为移除区域，整张原图（按长边上限缩放）发给 AI；耗时和费用 / 显存占用都比局部填充更高')
        let ok = false
        try {
            ok = await applyAiEngine(isLocal, true)
        } catch (e) {
            // apply 内部已经提示过失败原因，这里只负责把临时遮罩恢复回去
            ok = false
        } finally {
            // 失败 / 被拦截时 apply 不会清空笔迹：撤掉临时加上的整图笔迹，恢复用户原来的遮罩
            if (active && maskStrokes.indexOf(dot) >= 0) {
                maskStrokes = before.maskStrokes
                sourceStrokes = before.sourceStrokes
                eraseStrokes = before.eraseStrokes
                fillWholeMask = null
                rebuildMask()
                refreshUnsaved()
                saveMaskNow()
                updateButtons()
                scheduleSync()
                ok = false
            }
        }
        return ok
    }
    // ===== 放大的基线替换 =====
    // 把当前底图 + 已应用结果合成为一张完整画布，交给 ComfyUI 放大。
    function composeVisible() {
        if (!fullImage || !maskW || !maskH) return null
        const c = document.createElement('canvas')
        c.width = maskW
        c.height = maskH
        const ctx = c.getContext('2d')
        ctx.drawImage(fullImage, 0, 0)
        for (const p of resultPatches) {
            if (p.repasteHidden) continue
            ctx.drawImage(p.canvas, p.x, p.y)
        }
        return c
    }

    // ===== 高清修复的区域模式 =====
    // 只把红色遮罩外接框扩一圈后的 ROI 交给 SeedVR2；返回后走和 AI 填充相同的贴回流程：
    // 对齐尺寸、按遮罩外扩 / 1px 羽化裁边、再按遮罩内像素做影调匹配（色差修正），
    // 避免扩散修复后的亮度 / 色温和周围不一致，在接缝处留下补丁。
    function seedvrRegionSource() {
        if (!active || !maskCanvas || !fullImage) return null
        if (!maskStrokes.length || !maskBox) return null
        const box0 = maskBox
        const bw = box0.x1 - box0.x0 + 1
        const bh = box0.y1 - box0.y0 + 1
        // 外扩给 SeedVR2 留出上下文；比普通填充小一些，区域很小时不会把整张大图都上传。
        const margin = Math.min(256, Math.max(48, Math.round(Math.max(bw, bh) * 0.75)))
        const x0 = Math.max(0, box0.x0 - margin)
        const y0 = Math.max(0, box0.y0 - margin)
        const x1 = Math.min(maskW - 1, box0.x1 + margin)
        const y1 = Math.min(maskH - 1, box0.y1 + margin)
        const rw = x1 - x0 + 1
        const rh = y1 - y0 + 1
        if (rw < 2 || rh < 2) return null
        const composed = composeVisible()
        if (!composed) return null
        const src = document.createElement('canvas')
        src.width = rw
        src.height = rh
        const sctx = src.getContext('2d')
        sctx.drawImage(composed, x0, y0, rw, rh, 0, 0, rw, rh)
        return {
            canvas: src,
            // 顺带把处理前的整图带回去，空格对比直接用，避免再合成一张大画布
            composed,
            box: { x0, y0, x1, y1 },
            x: x0,
            y: y0,
            rw,
            rh,
        }
    }
    // 区域高清修复结果贴回：和 AI 填充共用 composeAiPatch（对齐 + 影调匹配 + 遮罩羽化），
    // 成功后在遮罩外接框位置叠一个 patch，撤销 / 保存 / 查看都沿用现有逻辑。
    async function applySeedvrRegion(outCanvas, outBytes, outMime, roi, uploadW, uploadH) {
        if (!active || !outCanvas || !roi) return { ok: false }
        const token = session
        const aw = Math.max(1, Math.round(uploadW || roi.rw))
        const ah = Math.max(1, Math.round(uploadH || roi.rh))
        let aiBase = roi.canvas
        if (aw !== roi.rw || ah !== roi.rh) {
            aiBase = document.createElement('canvas')
            aiBase.width = aw
            aiBase.height = ah
            const bctx = aiBase.getContext('2d')
            bctx.imageSmoothingEnabled = true
            bctx.drawImage(roi.canvas, 0, 0, aw, ah)
        }
        let maskInfo = null
        try {
            maskInfo = buildAiMaskInfo(roi.box, roi.rw, roi.rh, aw, ah)
        } catch (e) {
            info('高清修复失败：' + ((e && e.message) || '无法读取红色遮罩'))
            return { ok: false }
        }
        let out = null
        try {
            out = await composeAiPatch({
                bytes: outBytes,
                mime: outMime || 'image/png',
                rw: roi.rw,
                rh: roi.rh,
                aw,
                ah,
                src: roi.canvas,
                aiBase,
                maskInfo,
            })
        } catch (e) {
            info('高清修复失败：' + ((e && e.message) || '贴回结果出错'))
            return { ok: false }
        }
        if (!out || !out.canvas) return { ok: false }
        // 贴回过程中切换了图片 / 退出了填充：不要把旧结果叠到新画面上
        if (!active || token !== session) return { ok: false }
        // 只保留最近一次 AI 结果的原始数据供「改范围」重贴；区域高清修复不参与改范围
        for (const old of resultPatches) {
            if (old.aiRaw) old.aiRaw = null
        }
        const patchEntry = {
            canvas: out.canvas, x: roi.x, y: roi.y, w: roi.rw, h: roi.rh,
            maskStrokes: maskStrokes.slice(),
            sourceStrokes: sourceStrokes.slice(),
            eraseStrokes: eraseStrokes.slice(),
            seq: ++strokeSeq,
            // 撤销这次修复时同步清掉「查看」里的结果
            aiEngine: 'local',
            enhance: true,
        }
        resultPatches.push(patchEntry)
        // 和 AI 填充一致：结果贴回后清掉红色移除笔迹，蓝色参考区保留
        maskStrokes = []
        sourceStrokes = sourceStrokes.slice()
        eraseStrokes = eraseStrokes.slice()
        curStroke = null
        pruneDeadErases()
        rebuildMask()
        refreshUnsaved()
        saveMaskNow()
        updateButtons()
        scheduleSync()
        return { ok: true, roiAfter: out.canvas, patch: patchEntry }
    }

    // 用新尺寸的画面替换当前底图：清空笔迹 / 已应用结果，重新适配。
    // 由 render/inpaint-enhance.js 在放大 / 高清修复（整图）成功后调用，返回是否替换成功。
    // opts.session：调用开始时的会话号，切换图片 / 退出后旧请求返回时不再动新会话的画面。
    function replaceBaseline(canvas, opts) {
        if (!active || !canvas || !canvas.width || !canvas.height) return false
        if (opts && opts.session != null && opts.session !== session) return false
        // 保存一份处理前的完整状态，供 Ctrl+Z 撤销这一次放大 / 高清修复
        let oldFull = null
        if (fullImage && maskW && maskH) {
            oldFull = document.createElement('canvas')
            oldFull.width = maskW
            oldFull.height = maskH
            oldFull.getContext('2d').drawImage(fullImage, 0, 0)
        }
        if (oldFull) {
            baselineUndo = {
                fullImage: oldFull,
                maskW, maskH,
                maskStrokes, sourceStrokes, eraseStrokes,
                strokeSeq,
                resultPatches,
                maskBox, sourceBox,
                aiRepaste,
                aiViews: { cloud: aiViews.cloud, local: aiViews.local },
                applyCompareStack: applyCompareStack.slice(),
                savedPatchCount,
                overwroteOriginal,
                baselineDirty,
                maskRecordTooLarge,
            }
        } else {
            baselineUndo = null
        }

        fullImage = canvas
        maskW = canvas.width
        maskH = canvas.height
        maskCanvas = document.createElement('canvas')
        resetMaskCanvas()
        // 放大都换了一整张底图，旧尺寸下的笔迹坐标已经失效，统一清空。
        // 「放大」只处理整图，不消费遮罩；如果用户涂了红色遮罩，调用方会先提示会清空。
        maskStrokes = []
        sourceStrokes = []
        eraseStrokes = []
        strokeSeq = 0
        curStroke = null
        resultPatches = []
        maskBox = null
        sourceBox = null
        aiRepaste = null
        // 旧尺寸下的复制源 / 粘贴缓存也失效了，重新选源
        copySrc = null
        copySrcCanvas = null
        copySrcSize = 0
        copySrcVersion = -1
        savedPatchCount = 0
        overwroteOriginal = false
        maskRecordTooLarge = false
        // 换过底图就一定还没保存（除非调用方明确说这是已落盘的结果）
        baselineDirty = !(opts && opts.dirty === false)
        // 内容编辑的底图也要一起换，否则屏幕上还是旧画面
        if (hook && hook.replaceBase) {
            try { hook.replaceBase(canvas) } catch (e) { /* 宿主未实现时忽略 */ }
        }
        rebuildMask()
        refreshUnsaved()
        saveMaskNow()
        updateButtons()
        updateAiStatus()
        scheduleSync()
        return true
    }

    // 撤销最近一次放大 / 高清修复：只有在之后没有新的笔迹或结果时才生效
    function undoBaseline() {
        const s = baselineUndo
        if (!s) return false
        // 正在按住空格对比时先恢复当前底图，再换回处理前的整张画面
        if (applyCompareHold) setApplyCompareHold(false)
        baselineUndo = null
        fullImage = s.fullImage
        maskW = s.maskW
        maskH = s.maskH
        maskCanvas = document.createElement('canvas')
        resetMaskCanvas()
        maskStrokes = s.maskStrokes || []
        sourceStrokes = s.sourceStrokes || []
        eraseStrokes = s.eraseStrokes || []
        strokeSeq = s.strokeSeq || 0
        resultPatches = s.resultPatches || []
        maskBox = s.maskBox || null
        sourceBox = s.sourceBox || null
        aiRepaste = s.aiRepaste || null
        aiViews = s.aiViews || { cloud: null, local: null }
        // 恢复这次放大 / 高清修复之前的应用前对比列表
        applyCompareStack = (s.applyCompareStack || []).slice()
        savedPatchCount = s.savedPatchCount || 0
        overwroteOriginal = !!s.overwroteOriginal
        baselineDirty = !!s.baselineDirty
        maskRecordTooLarge = !!s.maskRecordTooLarge
        // 复制源属于旧画面，撤销后重新选源
        copySrc = null
        copySrcCanvas = null
        copySrcSize = 0
        copySrcVersion = -1
        if (hook && hook.replaceBase) {
            try { hook.replaceBase(fullImage) } catch (e) { /* 忽略 */ }
        }
        rebuildMask()
        refreshUnsaved()
        saveMaskNow()
        updateButtons()
        updateAiViewBtn()
        updateAiStatus()
        scheduleSync()
        setStatus('已撤销放大 / 高清修复，恢复到处理前的画面')
        info('已撤销放大 / 高清修复：画面和遮罩都恢复到处理前，可继续编辑')
        return true
    }

    // 高清修复 / 放大调用期间占住 busy，禁止同时涂抹 / 应用
    function setEnhanceBusy(on) {
        busy = !!on
        updateButtons()
        if (!on) {
            scheduleSync()
            // 不在这里调 updateAiStatus：它会覆盖「放大完成 / 放大失败」等结果提示，
            // 由调用方在结束时自己写状态。
        }
    }

    async function applyAiEngine(isLocal, forceFull) {
        if (!active || busy || !maskCanvas || !fullImage) return false
        if (!maskStrokes.length || !maskBox) { info('请先涂抹要移除的区域'); return false }
        // 本地模型提示词检查放在读取配置之后：Qwen 允许动作指令，Flux / SD 仍要求正向内容，
        // 检查规则跟着当前模型类型走，避免配置还没读回时用 Flux 的规则误拦 Qwen。
        if (isLocal) {
            if (!localCfg) await refreshLocalConfig()
            const problem = localPromptProblem(currentAiPrompt('local'))
            if (problem) {
                if (problem === 'empty') {
                    const qwen = localCfg && localCfg.arch === 'qwen'
                    info(qwen
                        ? '本地 AI 需要一句编辑指令：Qwen 看不到遮罩，会重画整块 ROI，请说明整块区域应该变成什么样，例如 remove the watermark and fill with the surrounding texture'
                        : '本地 AI 需要正向提示词：请描述这里应该是什么，例如 red brick wall / green grass / blue sky')
                    setStatus(qwen ? '本地 AI：请先填写编辑指令' : '本地 AI：请先填写要生成的内容')
                } else if (problem === 'action') {
                    info('这是动作指令：Flux / SD 要写「这里应该是什么」。例如把「去掉红球」写成 red brick wall with white mortar lines，修改后再点应用')
                    setStatus('本地 AI：请改成正向提示词')
                } else {
                    info('提示词没有说明内容：只写 clean background 会让 Flux / SD 生成人物或图案。请描述这里应该是什么，例如 red brick wall / green grass，修改后再点应用')
                    setStatus('本地 AI：请描述要生成的内容')
                }
                try { aiPromptEl.focus() } catch (e) { /* 忽略 */ }
                return false
            }
            if (localDirMissing()) {
                promptLocalDir()
                await openLocalSettings()
                return false
            }
            const st = await refreshLocalStatus()
            if (!st.running) {
                if (!active) return false
                // 已经在启动中（切换本地 AI 时自动拉起）就直接等它启动完成
                const startingNow = !!(st.starting || localStartPending)
                if (!startingNow && localCfg && localCfg.autoStart === false) {
                    setStatus('本地 AI 未运行，请先启动本地 AI')
                    info('本地 AI 未运行：请先点电源按钮或到「本地 AI 设置」启动')
                    await openLocalSettings()
                    return false
                }
                // 自动启动时先占用 busy，避免用户重复点应用；启动完成后继续本次填充
                busy = true
                updateButtons()
                const startedOk = await startLocalAi()
                if (!active) { busy = false; return false }
                if (!startedOk) {
                    busy = false
                    updateButtons()
                    setStatus('本地 AI 启动失败')
                    await openLocalSettings()
                    return false
                }
                busy = false
                updateButtons()
            }
        } else if (!aiReady) {
            const ok = await refreshAiConfig()
            if (!ok) {
                setStatus('云端 AI 填充：请先设置 API Key')
                await openAiSettings()
                return false
            }
        }
        // 参考图只在 Qwen-Image 编辑模型下有效：Flux Fill 和万相系没有多图输入，
        // 带参考图应用时直接提示换模型，避免上传后被静默忽略。
        if (aiRef && aiRef.bytes && aiRef.bytes.length) {
            if (isLocal) {
                if (!localCfg) await refreshLocalConfig()
                const arch = (localCfg && localCfg.arch) || 'flux'
                if (arch !== 'qwen') {
                    info('当前本地模型不支持参考图：Flux Fill 只能按遮罩重绘，请在「本地 AI 设置」切换到 Qwen-Image 2.1 方案')
                    setStatus('本地 AI：当前模型不支持参考图')
                    return false
                }
            } else if (!/^qwen-image/i.test(String((aiCfg && aiCfg.model) || ''))) {
                info('当前云端模型不支持参考图：请在「AI 设置」里切换到 qwen-image 模型')
                setStatus('云端 AI：当前模型不支持参考图')
                return false
            }
        }
        const refBytes = aiRef && aiRef.bytes && aiRef.bytes.length ? aiRef.bytes : null

        // 参考区应用后会保留，不能每次应用都提示一遍；只在还没有应用结果时提醒一次
        if (sourceStrokes.length && !resultPatches.length) {
            info(isLocal
                ? '本地 AI 填充只使用红色移除区域，蓝色参考区域未参与（切回普通填充仍可用）'
                : 'AI 填充只使用红色移除区域，蓝色参考区域未参与（切回普通填充仍可用）')
        }

        const token = session
        // 全量上传：forceFull（填充全图）优先；普通「应用」沿用「AI 设置」里保存的默认值
        const useFull = !!forceFull || aiFullOn()
        const baseBox = maskBox
        let box
        if (useFull) {
            // 整图模式：给模型完整上下文；大图仍会按长边上限缩放，遮罩细节可能下降
            box = { x0: 0, y0: 0, x1: maskW - 1, y1: maskH - 1 }
        } else {
            // ROI 外扩：AI 比普通 PatchMatch 多留一圈（约 1 倍遮罩边长），
            // 至少 512 像素以满足模型最小尺寸要求
            const margin = Math.min(AI_MARGIN_MAX, Math.max(AI_MARGIN_MIN, Math.round(Math.max(
                baseBox.x1 - baseBox.x0 + 1, baseBox.y1 - baseBox.y0 + 1) * AI_MARGIN_RATIO)))
            box = {
                x0: Math.max(0, baseBox.x0 - margin),
                y0: Math.max(0, baseBox.y0 - margin),
                x1: Math.min(maskW - 1, baseBox.x1 + margin),
                y1: Math.min(maskH - 1, baseBox.y1 + margin),
            }
            box = expandBoxToMin(box, AI_MIN_SIDE)
        }
        const rw = box.x1 - box.x0 + 1
        const rh = box.y1 - box.y0 + 1

        // 上传尺寸：云端长边不超过 2048，本地默认 1024（可在本地 AI 设置里改）；
        // 小图 / 细长 ROI 放大到短边至少 512。本地再按模型对齐（Flux 8 / Qwen 32），减少贴回时的缩放。
        const maxSide = isLocal
            ? Math.max(AI_MIN_SIDE, Math.min(AI_API_MAX_SIDE, (localCfg && localCfg.maxSide) || 1024))
            : AI_MAX_SIDE
        let scale = Math.min(1, maxSide / Math.max(rw, rh))
        if (Math.min(rw, rh) * scale < AI_MIN_SIDE) {
            scale = AI_MIN_SIDE / Math.min(rw, rh)
            if (Math.max(rw, rh) * scale > AI_API_MAX_SIDE) {
                scale = AI_API_MAX_SIDE / Math.max(rw, rh)
            }
        }
        let aw = Math.max(AI_MIN_SIDE, Math.min(AI_API_MAX_SIDE, Math.round(rw * scale)))
        let ah = Math.max(AI_MIN_SIDE, Math.min(AI_API_MAX_SIDE, Math.round(rh * scale)))
        if (isLocal) {
            // 本地再对齐：Qwen-Image 2.1 的参考图按 32 对齐，先对齐可减少贴回时缩放；Flux 对齐到 8
            const align = localCfg && localCfg.arch === 'qwen' ? 32 : 8
            aw = Math.max(AI_MIN_SIDE, Math.min(AI_API_MAX_SIDE, Math.round(aw / align) * align))
            ah = Math.max(AI_MIN_SIDE, Math.min(AI_API_MAX_SIDE, Math.round(ah / align) * align))
        }

        // 极端细长的 ROI 无法同时满足「短边 >= 512」和「长边 <= 4096」：
        // 硬把短边拉到 512 会改变长宽比，贴回后内容明显变形；提示分段处理更可靠。
        if (Math.max(rw, rh) > Math.min(rw, rh) * (AI_API_MAX_SIDE / AI_MIN_SIDE)) {
            if (forceFull) {
                info('整张图片过于细长（长宽比超过 8:1），AI 填充无法在保持比例的同时满足最小 512 像素；请先裁剪成接近常规比例的图片')
                setStatus('填充全图：图片过于细长')
            } else {
                info('涂抹区域过于细长（长宽比超过 8:1），AI 填充会把短边放大到 512 像素，贴回后内容会变形；请分成两段涂抹，或缩小涂抹范围')
                setStatus('AI 填充：区域过于细长，请分段处理')
            }
            return false
        }

        busy = true
        updateButtons()
        // 「填充全图」和普通整图上传的耗时提示分开写，避免用户以为只是上传整图
        const scopeText = forceFull
            ? '（整图填充）'
            : (useFull ? '（整图上传）' : (isLocal ? '（首次可能 1~5 分钟）' : '（通常 10~30 秒）'))
        setStatus((isLocal ? '本地 AI 正在填充' : 'AI 正在填充') + scopeText + '…')
        let aiCallStarted = false
        let aiCallCounted = false

        try {
            // 1) 原始 ROI：原图 + 之前已应用的填充结果（新结果优先）
            const src = document.createElement('canvas')
            src.width = rw
            src.height = rh
            const sctx = src.getContext('2d')
            sctx.drawImage(fullImage, box.x0, box.y0, rw, rh, 0, 0, rw, rh)
            for (const p of resultPatches) {
                const ix0 = Math.max(box.x0, p.x), iy0 = Math.max(box.y0, p.y)
                const ix1 = Math.min(box.x0 + rw, p.x + p.w), iy1 = Math.min(box.y0 + rh, p.y + p.h)
                if (ix1 <= ix0 || iy1 <= iy0) continue
                sctx.drawImage(p.canvas,
                    ix0 - p.x, iy0 - p.y, ix1 - ix0, iy1 - iy0,
                    ix0 - box.x0, iy0 - box.y0, ix1 - ix0, iy1 - iy0)
            }

            // 2) 遮罩：只按原图分辨率生成一次（外扩 + 二值化），同时得到上传尺寸的遮罩。
            //    上传遮罩（Flux / SD）和贴回遮罩都由这一份几何按比例缩放得到，行为一致；
            //    外扩量也固定按原图像素计算，不随上传分辨率放大或缩小。
            const maskInfo = buildAiMaskInfo(box, rw, rh, aw, ah)

            // 3) 源图缩放到上传尺寸：原图用 JPEG 控制体积，遮罩用 PNG 保持纯黑白
            const aiBase = document.createElement('canvas')
            aiBase.width = aw
            aiBase.height = ah
            const actx = aiBase.getContext('2d', { willReadFrequently: true })
            actx.imageSmoothingEnabled = true
            // 透明 PNG 的透明像素直接编码成 JPEG 会变黑，先铺白底避免模型看到黑背景
            actx.fillStyle = '#fff'
            actx.fillRect(0, 0, aw, ah)
            actx.drawImage(src, 0, 0, rw, rh, 0, 0, aw, ah)

            // 不再在发送前用本机 PatchMatch 预填遮罩：云端千问 2.1 和本地 Qwen 一样只上传
            // ROI + 提示词（模型重画整块区域），最后只贴回遮罩内；本地 Flux Fill / SD 用遮罩做
            // 条件。两种方式都直接上传原图即可。预填会把 PatchMatch 的纹理 / 结构错误一起喂给
            // 模型，大块水印下反而更乱。
            setStatus((isLocal ? '本地 AI 正在填充' : 'AI 正在填充') + scopeText + '…')
            const [imgBytes, maskBytes] = await Promise.all([
                canvasToBytes(aiBase, 'image/jpeg', 0.92),
                canvasToBytes(maskInfo.maskUpload, 'image/png', 1),
            ])
            ensureAiPrompt(isLocal ? 'local' : 'cloud')
            saveCfg()
            const prompt = currentAiPrompt(isLocal ? 'local' : 'cloud')
            recordPromptHistory(prompt, promptModelKey(isLocal))
            const callId = 'ai-' + Date.now() + '-' + (++aiCallSeq)
            startAiProgress(callId)
            aiCallStarted = true
            const res = await hook.invoke(isLocal ? {
                type: 'comfyui-run',
                callId,
                image: imgBytes,
                mask: maskBytes,
                // 参考图（可选）：本地 Qwen 工作流把它作为「图2」编码进提示词
                ref: refBytes || undefined,
                width: aw,
                height: ah,
                prompt,
            } : {
                type: 'ai-inpaint-run',
                callId,
                image: imgBytes,
                mask: maskBytes,
                // 参考图（可选）：千问多图输入的第二张，提示词里用「图2」指代
                ref: refBytes || undefined,
                width: aw,
                height: ah,
                prompt,
            })
            stopAiProgress()
            const apiOk = !!(res && res.ok)
            // 调用次数按「是否实际发起请求」统计；本地调用不计费，金额仍以云端账单为准
            recordAiCall(apiOk)
            aiCallCounted = true
            if (!active || token !== session) return false
            if (!apiOk) {
                info((isLocal ? '本地 AI 填充失败：' : '云端 AI 填充失败：') + ((res && res.err) || '未知错误'))
                setStatus(isLocal ? '本地 AI 填充失败' : '云端 AI 填充失败')
                // 本地运行失败常见原因是模型文件没放对：顺手做一次就绪检查，
                // 真正缺模型时弹框列出下载地址；其它错误（显存不足等）不会弹。
                if (isLocal) checkLocalReady(true, { force: true })
                return false
            }
            const bytes = asBytes(res.image)
            if (!bytes || !bytes.length) {
                info('云端 AI 填充失败：返回图片为空')
                setStatus('云端 AI 填充失败')
                return false
            }

            // 4) 贴回：AI 结果只铺进遮罩（原分辨率裁剪块），遮罩外保留原 ROI。
            //    合成在全分辨率上做，羽化也只有 1px，不会再随上传缩放被放大成几像素宽。
            const out = await composeAiPatch({
                bytes,
                mime: res.mime || 'image/png',
                rw,
                rh,
                aw,
                ah,
                src,
                aiBase,
                maskInfo,
            })
            const patch = out.canvas
            const remoteW = out.remoteW
            const remoteH = out.remoteH
            // src 只用于给 patch 打底，后面不再需要，及时释放以降低大图的峰值内存
            src.width = 0
            src.height = 0

            // 只保留最近一次 AI 结果的原始数据供「改范围」重贴；更早的返回图不再需要，
            // 清掉引用避免多次 AI 填充后一直占着内存。
            for (const old of resultPatches) {
                if (old.aiRaw) old.aiRaw = null
            }
            // 应用前的完整画面（底图 + 之前已应用结果），供按住空格对比
            const before = composeVisible()
            const patchEntry = {
                canvas: patch, x: box.x0, y: box.y0, w: rw, h: rh,
                // 填充全图的整图遮罩只是一次性动作：回退时恢复用户原本的笔迹，而不是整张红图
                maskStrokes: maskStrokes.filter((st) => !st.full),
                sourceStrokes, eraseStrokes, seq: ++strokeSeq,
                // 「改范围」时从整张红图开始，让用户擦掉不想重贴的部分
                aiWhole: maskStrokes.some((st) => st.full),
                // 撤销这次填充时同步清掉「查看」里对应的返回图
                aiEngine: isLocal ? 'local' : 'cloud',
                // 改范围重贴需要：返回图原始字节、ROI 几何、上传尺寸、发送图（对齐 / 影调用）
                aiRaw: {
                    bytes,
                    mime: res.mime || 'image/png',
                    box: { x0: box.x0, y0: box.y0, rw, rh },
                    aw,
                    ah,
                    baseBytes: imgBytes,
                    baseMime: 'image/jpeg',
                },
            }
            resultPatches.push(patchEntry)
            // 这次 AI 填充改写了画面：压入本次填充前的完整画面
            pushApplyCompare(before, isLocal ? '本地 AI 填充' : 'AI 填充', patchEntry)
            // 和普通填充一致：只清红色移除笔迹，蓝色参考区保留（AI 不使用参考区，
            // 但切回普通填充时还能接着用）；用副本接续，避免改动这次填充的回退快照
            maskStrokes = []
            sourceStrokes = sourceStrokes.slice()
            eraseStrokes = eraseStrokes.slice()
            curStroke = null
            pruneDeadErases()
            rebuildMask()
            refreshUnsaved()
            saveMaskNow()
            const ms = res.stats && isFinite(res.stats.elapsedMs) ? Math.round(res.stats.elapsedMs) : 0
            // 云端 / 本地各保留一份返回图供「查看」使用，互不覆盖；
            // 切换模式时 updateAiViewBtn 会显示各自最近一次的结果。
            aiViews[isLocal ? 'local' : 'cloud'] = {
                bytes,
                mime: res.mime || 'image/png',
                width: remoteW,
                height: remoteH,
                roiW: aw,
                roiH: ah,
                engine: isLocal ? 'local' : 'cloud',
                model: isLocal ? localModelLabel() : ((aiCfg && aiCfg.model) || 'qwen-image-2.1-turbo'),
                useFull: !!useFull,
                elapsedMs: ms,
                at: Date.now(),
                // 「查看」里对照用：实际发出的 ROI 图、随图上传的遮罩、返回图各一份
                maskBytes,
                baseBytes: imgBytes,
                baseMime: 'image/jpeg',
            }
            // 写一份到磁盘：退出填充 / 关闭软件后，下次进入仍能通过「查看」看到这张返回图
            persistAiView(isLocal ? 'local' : 'cloud', aiViews[isLocal ? 'local' : 'cloud'])
            updateAiViewBtn()
            // 参考图只服务这一次应用：成功写入画面后立刻清掉，避免下一块遮罩继续沿用旧参考
            clearAiRef(true)
            const doneText = forceFull ? '整图填充完成' : (isLocal ? '本地 AI 填充完成' : '云端 AI 填充完成')
            setStatus(doneText +
                (ms ? '（' + Math.round(ms / 1000) + ' 秒）' : '') +
                '，可保存或继续涂抹；按住空格可查看填充前')
            info(doneText +
                (ms ? '，用时 ' + Math.round(ms / 1000) + ' 秒' : ''))
            return true
        } catch (e) {
            if (aiCallStarted && !aiCallCounted) recordAiCall(false)
            info((isLocal ? '本地 AI 填充失败：' : '云端 AI 填充失败：') + ((e && e.message) || e))
            setStatus(isLocal ? '本地 AI 填充失败' : '云端 AI 填充失败')
            return false
        } finally {
            stopAiProgress()
            if (active && token === session) {
                busy = false
                updateButtons()
                scheduleSync()
            }
        }
    }

    // ===== 保存 =====
    async function save() {
        if (!active || busy || (!resultPatches.length && !baselineDirty)) return
        const f = file || (hook && hook.currentFile ? hook.currentFile() : '')
        if (!f) { info('请先打开一张图片'); return }
        // 改范围期间这次 AI 结果暂时隐藏，不能直接保存；先重贴或取消
        if (aiRepaste) { info('改范围编辑中：请先点「重贴」，或再点「改范围」取消后再保存'); return }
        // 有还没应用的移除笔迹时先提示：保存只写入已应用的结果，避免用户以为新笔迹也被处理了
        if (maskStrokes.length) { info('还有未应用的遮罩，请先点「应用」或回退撤销'); return }
        busy = true
        updateButtons()
        setStatus('正在保存…')
        try {
            // 按原图分辨率合成：整图 + 各次应用的 ROI 结果（自然方向，用户手动旋转属于查看状态，不写进文件）
            const out = document.createElement('canvas')
            out.width = maskW
            out.height = maskH
            const ctx = out.getContext('2d')
            ctx.drawImage(fullImage, 0, 0)
            for (const p of resultPatches) {
                if (p.repasteHidden) continue
                ctx.drawImage(p.canvas, p.x, p.y)
            }

            const ext = outputExt(f)
            const mime = ext === 'jpg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png')
            const bytes = await canvasToBytes(out, mime, IMG_QUALITY.ULTRA)

            const p = splitPath(f)
            // 已经在 inpainted 里的结果图再保存时直接覆盖原文件，避免套娃出 inpainted/inpainted；
            // 原文件是 RAW 等需要转码的格式时，仍写同目录下的 JPG / PNG（不破坏原文件）。
            const inInpainted = splitPath(p.dir).name.toLowerCase() === 'inpainted'
            const keepExt = ['jpg', 'jpeg', 'png', 'webp'].includes(extName(f))
            // 真的写回当前文件才算覆盖（inpainted 里的 RAW 转码后写的是同目录新 JPG）
            const overwrote = inInpainted && keepExt
            const outPath = inInpainted
                ? (keepExt ? f : p.dir + p.sep + baseName(f) + '.' + ext)
                : p.dir + p.sep + 'inpainted' + p.sep + baseName(f) + '.' + ext
            const r = await hook.invoke({ type: 'save-format-bin', path: outPath, bytes })
            if (!r || !r.ok) {
                info('保存失败：' + ((r && r.err) || '写入文件出错'))
                setStatus('保存失败')
                return
            }
            const outLabel = inInpainted
                ? splitPath(outPath).name
                : 'inpainted' + p.sep + splitPath(outPath).name
            if (overwrote) {
                // 覆盖保存后必须重新读盘：浏览器按 URL 缓存 file:// 图片，继续用内存里的旧图
                // 会让之后再填充 / 再保存时拿旧像素当底，多次填充的最终图会丢掉这次的结果。
                // 重载成功后把新图作为基线并清空已贴结果（它们已经写进新图里），
                // 后续再保存就是「新图 + 新结果」，不会重复叠加。
                overwroteOriginal = true
                const img = hook.reloadFile ? await hook.reloadFile(f) : null
                const iw = img ? (img.naturalWidth || img.width) : 0
                const ih = img ? (img.naturalHeight || img.height) : 0
                if (img && iw === maskW && ih === maskH) {
                    fullImage = img
                    resultPatches = []
                    copySrcCanvas = null
                    copySrcSize = 0
                    copySrcVersion = -1
                }
            }
            savedPatchCount = resultPatches.length
            baselineDirty = false
            baselineUndo = null
            refreshUnsaved()
            scheduleSync()
            setStatus('已保存：' + outLabel + (overwrote ? '（已覆盖并重新载入）' : ''))
            info('内容填充结果已保存：' + outLabel + (overwrote ? '（已覆盖原文件）' : ''))
        } finally {
            busy = false
            updateButtons()
        }
    }

    // ===== 撤销 / 清除 =====
    function undo() {
        if (!active || busy) return
        // 填充全图只是选中、还没开始：回退 = 取消选中并恢复原来的遮罩
        if (fillWholeArmed) {
            if (seedvrArmed) {
                // 高清修复和填充全图并存时，回退只取消「整图」范围，保留修复动作
                fillWholeArmed = false
                removeFullMask()
                updateAiToolsVisibility()
                updateButtons()
                updateAiStatus()
                setStatus('已取消高清修复的整图范围，改为只修复红色遮罩区域')
                info('已取消「填充全图」：高清修复改为只修复红色遮罩区域')
                return
            }
            clearArmedAction()
            updateAiStatus()
            setStatus('已取消填充全图，恢复原来的遮罩')
            info('已取消填充全图：画面上临时铺的整图遮罩已撤掉')
            return
        }
        // 撤销普通笔迹不会改变已经应用的底图，应用前对比列表保持不动；
        // 撤销一次已应用结果时才弹掉它对应的快照，露出上一次应用前。
        // 改范围编辑中回退 = 取消这次编辑，保留原来的 AI 结果，避免把整次填充撤掉
        if (aiRepaste) { cancelAiRepaste(); return }
        // 放大 / 高清修复之后还没做别的：回退这一步 = 恢复到处理前的整张画面。
        // 对比列表会在 undoBaseline 里换回这次处理之前的列表。
        if (baselineUndo && !maskStrokes.length && !sourceStrokes.length &&
            !eraseStrokes.length && !resultPatches.length) {
            undoBaseline()
            return
        }
        const lastMask = maskStrokes[maskStrokes.length - 1]
        const lastSource = sourceStrokes[sourceStrokes.length - 1]
        const lastErase = eraseStrokes[eraseStrokes.length - 1]
        const patch = resultPatches[resultPatches.length - 1]
        const lastStrokeSeq = Math.max(
            lastMask ? lastMask.seq : -1,
            lastSource ? lastSource.seq : -1,
            lastErase ? lastErase.seq : -1)
        // 「应用」也是动作，按 seq 和笔迹一起排序，回退时严格按操作先后执行
        const lastActionSeq = Math.max(lastStrokeSeq, patch ? patch.seq : -1)
        if (patch && patch.seq === lastActionSeq) {
            resultPatches.pop()
            // 撤销这次应用：弹掉它对应的应用前快照，露出上一次应用前
            dropApplyCompareForPatch(patch)
            // 撤销 AI 填充后，「查看」里那份返回图已经不对应当前画面，一并清掉
            if (patch.aiEngine) {
                aiViews[patch.aiEngine] = null
                clearPersistedAiView(patch.aiEngine)
                closeAiResultView()
                updateAiViewBtn()
            }
            maskStrokes = patch.maskStrokes || []
            sourceStrokes = patch.sourceStrokes || []
            eraseStrokes = patch.eraseStrokes || []
            // 还原出来的笔迹现在是最新可见状态：按原来的落笔顺序重排 seq，
            // 下一次回退先逐笔撤销它们，而不是越过它们去撤销更早的填充
            const restored = maskStrokes.concat(sourceStrokes, eraseStrokes).sort((a, b) => a.seq - b.seq)
            for (const st of restored) st.seq = ++strokeSeq
            pruneDeadErases()
            rebuildMask()
            savedPatchCount = Math.min(savedPatchCount, resultPatches.length)
            refreshUnsaved()
            saveMaskNow()
            if (patch.copy) {
                setStatus('已撤销上一次复制')
            } else {
                setStatus(maskStrokes.length || sourceStrokes.length || eraseStrokes.length
                    ? '已撤销上一次填充，可调整遮罩 / 参考区域后重新应用'
                    : '涂抹要移除的区域')
            }
            updateButtons()
            scheduleSync()
            return
        }
        if (!lastMask && !lastSource && !lastErase) return
        // 再按落笔先后撤销还没应用的笔迹（红 / 蓝 / 擦除混在一起）
        const last = Math.max(
            lastMask ? lastMask.seq : -1,
            lastSource ? lastSource.seq : -1,
            lastErase ? lastErase.seq : -1)
        if (lastErase && lastErase.seq === last) eraseStrokes.pop()
        else if (lastSource && lastSource.seq === last) sourceStrokes.pop()
        else maskStrokes.pop()
        // 撤销掉最后一条红色 / 蓝色笔迹后，之前擦它的擦除笔迹也就没用了
        pruneDeadErases()
        if (!maskStrokes.length && !sourceStrokes.length && !eraseStrokes.length && !resultPatches.length) {
            updateAiStatus()
        }
        rebuildMask()
        refreshUnsaved()
        saveMaskNow()
        updateButtons()
        scheduleSync()
    }
    function clear() {
        if (!active || busy) return
        aiRepaste = null
        baselineUndo = null
        clearArmedAction()
        clearApplyCompare()
        clearAiRef(true)
        maskStrokes = []
        sourceStrokes = []
        eraseStrokes = []
        curStroke = null
        resultPatches = []
        savedPatchCount = 0
        // 换过底图（放大 / 高清修复）时仍算未保存，不能因为清掉笔迹就丢掉提醒
        refreshUnsaved()
        aiViews = { cloud: null, local: null }
        clearPersistedAiView('')
        closeAiResultView()
        updateAiViewBtn()
        maskBox = null
        sourceBox = null
        if (maskCanvas) maskCtx().clearRect(0, 0, maskW, maskH)
        saveMaskNow()
        updateAiStatus()
        updateButtons()
        scheduleSync()
    }

    // ===== 模式开关 =====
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

    // 切换笔刷：mask = 移除（红），source = 参考（蓝）；AI 模式下只禁止参考笔刷。
    // 擦除是独立开关，切换笔刷不会关掉它；擦除时红色和蓝色笔迹都会擦掉，与当前笔刷无关。
    function setBrushMode(mode) {
        brushMode = (mode === 'source' && !aiAnyOn()) ? 'source' : 'mask'
        if (modeMaskEl) {
            modeMaskEl.classList.toggle('active', brushMode === 'mask')
            modeMaskEl.setAttribute('aria-pressed', brushMode === 'mask' ? 'true' : 'false')
        }
        if (modeSourceEl) {
            modeSourceEl.classList.toggle('active', brushMode === 'source')
            modeSourceEl.setAttribute('aria-pressed', brushMode === 'source' ? 'true' : 'false')
        }
        updateColorRangeUi()
        if (active && !busy) updateAiStatus()
        scheduleSync()
    }
    // 多次应用开关：开启后每次松开鼠标自动应用本次涂的移除区域（参考 / 擦除笔迹不触发）。
    // 只在普通填充下生效（AI 填充需要手动确认、按次调用），状态只放内存不写 localStorage。
    function repeatTitle() {
        if (aiAnyOn()) {
            return '多次应用只在普通填充下生效；AI 填充会按次调用模型，请手动点「应用」确认'
        }
        return repeatOn
            ? '多次应用已开启：每次松开鼠标就自动应用本次涂抹的移除区域，可逐个修补多个位置；参考 / 擦除笔迹不触发（按住 Alt 涂抹可随时替换参考区域）。再点一次关闭'
            : '多次应用（开关）：开启后每次松开鼠标就自动应用本次涂抹的移除区域，可逐个修补多个位置；参考 / 擦除笔迹不会触发（按住 Alt 涂抹可随时替换参考区域）'
    }
    function setRepeatOn(on) {
        repeatOn = !!on
        if (repeatEl) {
            repeatEl.classList.toggle('on', repeatOn)
            repeatEl.setAttribute('aria-pressed', repeatOn ? 'true' : 'false')
            repeatEl.title = repeatTitle()
        }
        if (active && !busy) {
            setStatus(repeatOn ? '多次应用已开启：松开鼠标即应用移除区域' : '多次应用已关闭')
        }
    }
    // 加强开关：把填充交给原生插件的增强流程（默认关闭，按实例记住）。
    // AI 模式下由模型处理，按钮会置灰，这里的开关不影响 AI。
    function boostTitle() {
        if (aiAnyOn()) {
            return '加强只作用于本机填充；AI 填充由模型处理，不需要也无法使用加强'
        }
        return boostOn
            ? '加强已开启：结构优先初始化 + 粗层更大补丁 + 更多迭代 + 两个随机种子各跑一遍、按边界接缝评分取更连贯的一轮，结构和接缝更稳，弯曲边界更顺、凸起 / 凹陷更少，耗时约为普通的 3~4 倍；再点一次关闭'
            : '加强（开关）：开启后在普通流程上增加结构优先初始化（强边缘 / 长直线先从边界接上）、粗层更大补丁、更多迭代，并用两个随机种子各跑一遍、按边界接缝评分取更连贯的一轮，结构和接缝更稳，弯曲边界更顺、凸起 / 凹陷更少，耗时约为普通的 3~4 倍；只在普通填充下生效'
    }
    function setBoostOn(on, quiet) {
        boostOn = !!on
        if (boostEl) {
            boostEl.classList.toggle('on', boostOn)
            boostEl.setAttribute('aria-pressed', boostOn ? 'true' : 'false')
            boostEl.title = boostTitle()
        }
        if (!quiet && active && !busy) {
            setStatus(boostOn ? '加强已开启：结构 / 接缝更稳，耗时约为普通的 3~4 倍' : '加强已关闭：使用标准算法')
            info(boostOn
                ? '已开启加强：结构优先初始化 + 粗层大补丁 + 更多迭代 + 两轮择优，结构和接缝更稳，但明显更慢'
                : '已关闭加强：使用普通本机算法')
        }
    }
    // 擦除开关：与「移除 / 参考」可任意组合，开启后涂抹同时擦掉红色和蓝色笔迹
    function setEraseOn(on) {
        eraseOn = !!on
        if (eraseEl) {
            eraseEl.classList.toggle('on', eraseOn)
            eraseEl.setAttribute('aria-pressed', eraseOn ? 'true' : 'false')
        }
        if (active && !busy) updateAiStatus()
        scheduleSync()
    }

    // 复制开关：开启后画面点击改为「选源 / 粘贴」，与擦除、颜色范围、多次应用互斥
    //（那三项都只对笔迹生效；复制直接写像素，不产生红蓝笔迹）。
    function copyTitle() {
        return copyOn
            ? '复制已开启：点击画面选择复制区域，之后每次点击或按 Enter 都把这块内容贴到鼠标位置；方向键可按原图 1px 微调粘贴位置，按住右键左右拖动旋转；按住 Alt 点击可重新选择源区域；再点一次关闭'
            : '复制（开关）：开启后第一次点击选择复制区域（画笔圆圈范围），之后每次点击或按 Enter 都把这块内容贴到鼠标位置，粘贴内容随鼠标预览；方向键可 1px 微调粘贴位置，按住右键左右拖动旋转；按住 Alt 点击可重新选择源区域；结果与填充结果一起预览 / 保存 / 回退'
    }
    function setCopyOn(on) {
        const next = !!on
        const was = copyOn
        copyOn = next
        if (copyOn && !was) {
            if (eraseOn) setEraseOn(false)
            if (colorRangeOn) setColorRange(false)
            if (repeatOn) setRepeatOn(false)
        }
        if (!copyOn || !was) {
            copySrc = null
            copySrcCanvas = null
            copySrcSize = 0
            copySrcVersion = -1
            copyAngle = 0
        }
        copyRotating = false
        copyRotatePointer = null
        copyHover = null
        copyNudged = false
        copyPointer = null
        if (copyEl) {
            copyEl.classList.toggle('on', copyOn)
            copyEl.setAttribute('aria-pressed', copyOn ? 'true' : 'false')
            copyEl.title = copyTitle()
        }
        updateColorRangeUi()
        updateButtons()
        if (active && !busy) {
            updateAiStatus()
            if (copyOn) info('复制已开启：点击画面选择复制区域（画笔圆圈范围），之后每次点击把这块内容贴到鼠标位置')
        }
        scheduleSync()
    }

    async function start() {
        if (active) return
        const f = hook && hook.currentFile ? hook.currentFile() : ''
        if (!f) { info('请先打开一张图片'); return }
        active = true
        enabled = true
        busy = false
        file = f
        const token = ++session
        maskStrokes = []
        sourceStrokes = []
        eraseStrokes = []
        strokeSeq = 0
        // AI 填充每次进入都默认关闭，避免沿用上次的启用状态误用；
        // 提示词、API Key、模型、整图选项等设置仍然保留。
        setAiButton(false)
        setLocalAiButton(false)
        fillWholeArmed = false
        fillWholeMask = null
        seedvrArmed = false
        upscaleArmed = false
        updatePromptRow()
        setBrushMode('mask')
        altDown = false
        spaceDown = false
        spaceStatusBefore = ''
        panDrag = null
        // 颜色范围也每次进入重置：启用后必须先重新取色，避免沿用上一张图的颜色
        colorRangeOn = false
        colorRangeArmed = false
        colorRange = null
        updateColorRangeUi()
        setEraseOn(false)
        // 复制也是每次进入重新开始：不沿用上一张图的源区域
        setCopyOn(false)
        // 多次应用不持久化：每次进入内容填充都默认关闭，避免下一次误触发自动应用
        setRepeatOn(false)
        // 多开时另一个实例可能刚改过提示词 / AI 选项，进入填充前再读一次共享配置
        loadSharedPrefs()
        curStroke = null
        resultPatches = []
        aiRepaste = null
        baselineUndo = null
        clearApplyCompare()
        baselineDirty = false
        unsavedResults = false
        savedPatchCount = 0
        overwroteOriginal = false
        maskRecordTooLarge = false
        notifyUnsaved()
        aiViews = { cloud: null, local: null }
        closeAiResultView()
        updateAiViewBtn()
        cursor = null
        maskBox = null
        sourceBox = null
        fullImage = null
        maskCanvas = null
        maskW = 0
        maskH = 0

        // 进入时顺便探测一次本地 AI 是否已在运行，操作条上的电源按钮会显示状态
        refreshLocalStatus()

        bar.classList.remove('hidden')
        canvas.style.pointerEvents = 'auto'
        syncCanvasCursor()
        setStatus('正在加载原图…')
        updateButtons()
        if (window.requestAnimationFrame) requestAnimationFrame(fitBar)
        else setTimeout(fitBar, 0)

        try {
            const img = await hook.loadFull(f)
            if (!active || token !== session) return
            const w = img.naturalWidth || img.width
            const h = img.naturalHeight || img.height
            if (!w || !h) throw new Error('图片无法解码')
            if (w * h > 40000000) throw new Error('图片超过 4000 万像素，暂不支持内容填充')
            fullImage = img
            maskW = w
            maskH = h
            maskCanvas = document.createElement('canvas')
            resetMaskCanvas()
            sync()
            const restored = await restoreMask(token)
            if (!active || token !== session) return
            if (restored) {
                sync()
                setStatus('已恢复上次的遮罩（' + restored + ' 笔），可继续涂抹或点「应用」')
                info('已恢复上次的遮罩（' + restored + ' 笔），可继续涂抹或点「应用」')
            } else {
                setStatus('涂抹要移除的区域')
            }
            // 上次 AI 返回图可能在磁盘上（本次不一定执行 AI），读回后显示「查看」按钮
            loadAiViews(token)
        } catch (e) {
            if (token === session) {
                info('内容填充：' + ((e && e.message) || '原图加载失败'))
                exit()
            }
        }
    }

    // silent=true：由调用方（翻页 / 打开新图）负责后续重绘，不弹提示也不主动 render
    function exit(silent) {
        if (!active) return
        // 填充全图只是选中：退出前先撤掉临时铺的整图遮罩，别写进「最近一次遮罩」
        if (fillWholeMask) removeFullMask()
        // 退出前把当前笔迹记录到「最近一次遮罩」，下次对同一张图进入时自动恢复
        saveMaskNow()
        // 先恢复空格对比临时换上的底图，再退出（退出后底层画面由宿主重新渲染）
        clearApplyCompare()
        active = false
        enabled = false
        busy = false
        session++
        unsavedResults = false
        savedPatchCount = 0
        baselineUndo = null
        baselineDirty = false
        maskRecordTooLarge = false
        notifyUnsaved()
        fullImage = null
        maskCanvas = null
        maskStrokes = []
        sourceStrokes = []
        eraseStrokes = []
        strokeSeq = 0
        setBrushMode('mask')
        altDown = false
        spaceDown = false
        spaceStatusBefore = ''
        panDrag = null
        setEraseOn(false)
        setCopyOn(false)
        colorRangeOn = false
        colorRangeArmed = false
        colorRange = null
        strokeScratch = null
        sourceScratch = null
        curStroke = null
        strokePointer = null
        resultPatches = []
        aiRepaste = null
        aiViews = { cloud: null, local: null }
        clearAiRef(true)
        closeAiResultView()
        closePromptHistory()
        cursor = null
        maskBox = null
        sourceBox = null
        maskW = 0
        maskH = 0
        if (canvas) {
            canvas.style.pointerEvents = 'none'
            canvas.style.cursor = ''
            const ctx = canvas.getContext('2d')
            ctx.clearRect(0, 0, canvas.width, canvas.height)
        }
        stopAiProgress()
        closeLocalLog()
        stopLocalWatch()
        setAiButton(false)
        setLocalAiButton(false)
        fillWholeArmed = false
        fillWholeMask = null
        seedvrArmed = false
        upscaleArmed = false
        updatePromptRow()
        updateColorRangeUi()
        if (bar) bar.classList.add('hidden')
        if (aiDlg) aiDlg.classList.add('hidden')
        if (aiHelpDlg) aiHelpDlg.classList.add('hidden')
        if (aiLocalDlg) aiLocalDlg.classList.add('hidden')
        if (aiLocalHelpDlg) aiLocalHelpDlg.classList.add('hidden')
        if (aiTranslateDlg) aiTranslateDlg.classList.add('hidden')
        closeMissingModels()
        if (!silent) {
            if (hook && hook.render) hook.render()
            info(overwroteOriginal ? '已退出内容填充，原图已更新为已保存的结果' : '已退出内容填充，原图未修改')
        }
    }

    function toggle() {
        if (active) requestExit()
        else start()
    }
    function isActive() { return active }
    function isBusy() { return !!busy }
    // 切换子模式时只开关指针事件，已应用结果与遮罩继续显示
    function setEnabled(on) {
        const next = !!on
        if (enabled === next) return
        if (!next) {
            // 用 pointercancel 语义结束当前笔迹，避免切换子模式时触发「多次应用」的自动填充
            if (curStroke) endStroke({ type: 'pointercancel' })
            if (copyRotating) {
                copyRotating = false
                copyRotatePointer = null
            }
            cursor = null
            copyHover = null
            spaceDown = false
            panDrag = null
        }
        enabled = next
        if (canvas) {
            canvas.style.pointerEvents = (active && enabled) ? 'auto' : 'none'
            syncCanvasCursor()
        }
        scheduleSync()
    }
    function showBar(on) {
        if (!bar) return
        bar.classList.toggle('hidden', !on)
    }
    // 把已应用的填充结果贴到原图分辨率的 2D 上下文（内容编辑切换 / 保存时合成底图）
    function paintResults(ctx) {
        if (!ctx || !ctx.canvas || !resultPatches.length || !maskW || !maskH) return false
        if (ctx.canvas.width !== maskW || ctx.canvas.height !== maskH) return false
        // 改范围编辑中的 patch 也一起贴上：切换子模式压平 / 统一保存时保留原来的 AI 结果，
        // 不会因为暂时隐藏而丢掉（改范围只影响屏幕预览和保存前的提示）。
        for (const p of resultPatches) ctx.drawImage(p.canvas, p.x, p.y)
        return true
    }
    // 还有没点「应用」的移除笔迹（保存前提示，避免用户以为新笔迹也被处理）；
    // 改范围编辑中也算：这次 AI 结果暂时隐藏，保存会漏掉它，必须先重贴或取消。
    function hasPendingMask() { return !!(active && (maskStrokes.length || aiRepaste)) }
    // 内容编辑统一保存成功后调用：结果已写回原文件、原图备份到 edited.src，清除「未保存」提醒
    function markSaved() {
        if (!active) return
        savedPatchCount = resultPatches.length
        baselineDirty = false
        // 已经写进文件，不再保留「撤销放大 / 高清修复」的快照：否则内存会回到旧尺寸，
        // 而磁盘上是新尺寸，两边对不上。
        baselineUndo = null
        refreshUnsaved()
        updateButtons()
    }
    // 是否有已应用但还没写入文件的结果（renderer / 主进程关闭窗口时用来确认）
    function hasUnsaved() { return !!(active && unsavedResults) }

    // Ctrl+Z 撤销上一次填充 / 笔迹。数字参数框里的 Ctrl+Z 同样撤销动作；
    // 文本输入框（AI 提示词）保留浏览器自己的文字撤销。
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
        undo()
    }

    // ===== 初始化 =====
    function init(h) {
        hook = h || {}
        canvas = el('inpaint-canvas')
        bar = el('inpaint-bar')
        menuItem = document.querySelector('#ctxmenu .cm-item[data-cmd="inpaint"]')
        brushEl = el('inpaint-brush')
        statusEl = el('inpaint-status')
        undoEl = el('inpaint-undo')
        clearEl = el('inpaint-clear')
        applyEl = el('inpaint-apply')
        saveEl = el('inpaint-save')
        modeMaskEl = el('inpaint-mode-mask')
        modeSourceEl = el('inpaint-mode-source')
        eraseEl = el('inpaint-erase')
        copyEl = el('inpaint-copy')
        colorRangeEl = el('inpaint-color-range')
        colorChipEl = el('inpaint-color-chip')
        repeatEl = el('inpaint-repeat')
        boostEl = el('inpaint-boost')
        aiEl = el('inpaint-ai')
        aiSetEl = el('inpaint-ai-set')
        aiDlg = el('dlg-ai')
        aiTipEl = el('ai-tip')
        aiTipBtnEl = el('ai-tip-toggle')
        aiTranslateDlg = el('dlg-ai-translate')
        aiTranslateSrcEl = el('ai-translate-src')
        aiTranslateDstEl = el('ai-translate-dst')
        aiTranslateNoteEl = el('ai-translate-note')
        aiTranslateStatusEl = el('ai-translate-status')
        aiTranslateModeEl = el('ai-translate-mode')
        aiTranslateRetryEl = el('ai-translate-retry')
        aiHelpDlg = el('dlg-ai-help')
        aiEndpointEl = el('ai-endpoint')
        aiModelEl = el('ai-model')
        aiModelPresetEl = el('ai-model-preset')
        aiKeyEl = el('ai-key')
        aiKeyClearEl = el('ai-key-clear')
        aiPromptEl = el('inpaint-ai-prompt')
        aiPromptLabelEl = document.querySelector('label[for="inpaint-ai-prompt"]')
        aiPromptRowEl = el('inpaint-ai-row')
        aiPromptResetEl = el('inpaint-ai-reset')
        aiPromptTranslateEl = el('inpaint-ai-translate')
        aiPromptHistoryEl = el('inpaint-ai-history')
        aiRefEl = el('inpaint-ai-ref')
        aiRefThumbEl = el('inpaint-ai-ref-thumb')
        aiRefClearEl = el('inpaint-ai-ref-clear')
        aiHistoryDlg = el('dlg-ai-history')
        aiHistoryListEl = el('ai-history-list')
        aiHistoryPresetsEl = el('ai-history-presets')
        aiHistoryFilterEl = el('ai-history-filter')
        aiHistoryMetaEl = el('ai-history-meta')
        aiHistoryCloseEl = el('ai-history-close')
        aiFullEl = el('ai-full')
        aiCountEl = el('inpaint-ai-count')
        aiCountInfoEl = el('ai-count-info')
        aiCountResetEl = el('ai-count-reset')
        aiProgressEl = el('inpaint-ai-progress')
        aiProgressTextEl = el('inpaint-ai-progress-text')
        aiDlgStatusEl = el('ai-dlg-status')
        aiFullBtnEl = el('inpaint-ai-full')
        aiSeedvrEl = el('inpaint-ai-seedvr')
        aiUpscaleEl = el('inpaint-ai-upscale')
        aiRangeEl = el('inpaint-ai-range')
        aiViewEl = el('inpaint-ai-view')
        aiResultDlg = el('dlg-ai-result')
        aiResultViewEl = el('ai-result-view')
        aiResultCanvasEl = el('ai-result-canvas')
        aiResultMetaEl = el('ai-result-meta')
        aiResultBgEl = el('ai-result-bg')
        aiResultMaskEl = el('ai-result-mask')
        aiResultSplitEl = el('ai-result-split')
        aiResultBaseTabEl = el('ai-result-tab-base')
        aiResultMaskTabEl = el('ai-result-tab-mask')
        aiResultResultTabEl = el('ai-result-tab-result')
        aiResultZoomInEl = el('ai-result-zoom-in')
        aiResultZoomOutEl = el('ai-result-zoom-out')
        aiResultZoomFitEl = el('ai-result-zoom-fit')
        aiResultZoomValEl = el('ai-result-zoom-val')
        aiResultTitleEl = el('ai-result-title')

        aiLocalEl = el('inpaint-ai-local')
        aiLocalSetEl = el('inpaint-ai-local-set')
        aiLocalStartEl = el('inpaint-ai-local-start')
        aiLocalLogBtnEl = el('inpaint-ai-local-log')
        aiStepFieldEl = el('inpaint-ai-step-field')
        aiStepEl = el('inpaint-ai-step')
        aiLocalDlg = el('dlg-ai-local')
        aiLocalTipEl = el('ai-local-tip')
        aiLocalTipBtnEl = el('ai-local-tip-toggle')
        aiLocalHelpDlg = el('dlg-ai-local-help')
        aiLocalLogDlg = el('dlg-ai-local-log')
        aiLocalLogTextEl = el('ai-local-log-text')
        aiLocalLogMetaEl = el('ai-local-log-meta')
        aiLocalLogNoteEl = el('ai-local-log-note')
        aiLocalLogAutoEl = el('ai-local-log-auto')
        aiLocalDirEl = el('ai-local-dir')
        aiLocalUrlEl = el('ai-local-url')
        aiLocalUnetEl = el('ai-local-unet')
        aiLocalClipEl = el('ai-local-clip')
        aiLocalT5El = el('ai-local-t5')
        aiLocalVaeEl = el('ai-local-vae')
        aiLocalStepsEl = el('ai-local-steps')
        aiLocalStepListEl = el('ai-local-step-options')
        aiLocalGuidanceEl = el('ai-local-guidance')
        aiLocalMaxSideEl = el('ai-local-max-side')
        aiLocalSeedEl = el('ai-local-seed')
        aiLocalNegativeEl = el('ai-local-negative')
        aiLocalAutoStartEl = el('ai-local-auto-start')
        aiLocalPresetEl = el('ai-local-preset')
        aiLocalPresetNoteEl = el('ai-local-preset-note')
        aiLocalPresetResetEl = el('ai-local-preset-reset')
        aiLocalArchEl = el('ai-local-arch')
        aiLocalCheckpointEl = el('ai-local-checkpoint')
        aiLocalLoaderEl = el('ai-local-loader')
        aiLocalTurboEl = el('ai-local-turbo')
        aiLocalTurboRowEl = el('ai-local-turbo-row')
        aiLocalTextCpuEl = el('ai-local-text-cpu')
        aiLocalLowvramEl = el('ai-local-lowvram')
        aiLocalUpscaleEl = el('ai-local-upscale-model')
        aiLocalUpscaleNoteEl = el('ai-local-upscale-note')
        aiStrategyRowEl = el('inpaint-ai-strategy-row')
        aiStrategyModelEl = el('inpaint-ai-strategy-model')
        aiStrategyRunEl = el('inpaint-ai-strategy-run')
        for (const s of UPSCALE_STRATEGIES) {
            const btn = el('inpaint-ai-strategy-' + s.id)
            aiStrategyBtnEls[s.id] = btn
            if (btn) btn.addEventListener('click', () => { chooseUpscaleStrategy(s) })
        }
        aiLocalSeedvrModelEl = el('ai-local-seedvr-model')
        aiLocalSeedvrVaeEl = el('ai-local-seedvr-vae')
        aiLocalSeedvrNoteEl = el('ai-local-seedvr-note')
        aiLocalReadyEl = el('ai-local-ready')
        aiMissingDlg = el('dlg-ai-missing')
        aiMissingListEl = el('ai-missing-list')
        aiMissingIntroEl = el('ai-missing-intro')
        aiLocalFluxModelsEl = el('ai-local-flux-models')
        aiLocalQwenModelsEl = el('ai-local-qwen-models')
        aiLocalQwenUnetEl = el('ai-local-qwen-unet')
        aiLocalQwenClipEl = el('ai-local-qwen-clip')
        aiLocalQwenVaeEl = el('ai-local-qwen-vae')
        aiLocalPromptNoteEl = el('ai-local-prompt-note')
        aiLocalSdModelEl = el('ai-local-sd-model')
        aiLocalStatusEl = el('ai-local-status')
        aiLocalDlgStatusEl = el('ai-local-dlg-status')

        loadCfg()
        setBoostOn(boostOn, true)
        syncTranslateModeSelects()
        updateTranslateButtonHint()
        if (aiPromptEl) aiPromptEl.value = aiPromptValues.cloud || AI_DEFAULT_PROMPT
        updateAiCount()
        setAiMode(aiOn(), false)
        setLocalAiButton(false)
        updatePromptHint()
        updatePromptRow()
        updateColorRangeUi()
        // 共享配置要在主进程旧提示词迁移之后再读，否则会把旧提示词覆盖成默认值
        const aiCfgReady = refreshAiConfig()
        refreshLocalConfig()
        refreshLocalStatus()
        aiCfgReady.then(() => loadSharedPrefs()).catch(() => { /* 忽略 */ })
        brushEl.addEventListener('change', () => {
            brushEl.value = brushPx()
            saveCfg()
            scheduleSync()
        })
        brushEl.addEventListener('input', scheduleSync)
        undoEl.addEventListener('click', undo)
        clearEl.addEventListener('click', clear)
        applyEl.addEventListener('click', apply)
        // 保存按钮已移到内容编辑统一操作条（render/edit.js）
        modeMaskEl.addEventListener('click', () => setBrushMode('mask'))
        modeSourceEl.addEventListener('click', () => setBrushMode('source'))
        if (eraseEl) eraseEl.addEventListener('click', () => setEraseOn(!eraseOn))
        if (copyEl) copyEl.addEventListener('click', () => setCopyOn(!copyOn))
        if (repeatEl) repeatEl.addEventListener('click', () => setRepeatOn(!repeatOn))
        if (boostEl) boostEl.addEventListener('click', () => {
            if (!active || busy) return
            setBoostOn(!boostOn)
            saveCfg()
        })
        if (colorRangeEl) colorRangeEl.addEventListener('click', toggleColorRange)
        if (colorChipEl) colorChipEl.addEventListener('click', rearmColorRange)
        if (aiEl) aiEl.addEventListener('click', () => setAiMode(!aiOn()))
        if (aiSetEl) aiSetEl.addEventListener('click', openAiSettings)
        if (aiFullBtnEl) aiFullBtnEl.addEventListener('click', () => setArmedAction('full'))
        if (aiSeedvrEl) aiSeedvrEl.addEventListener('click', () => setArmedAction('seedvr'))
        if (aiUpscaleEl) aiUpscaleEl.addEventListener('click', () => setArmedAction('upscale'))
        if (aiStrategyRunEl) aiStrategyRunEl.addEventListener('click', () => {
            if (!upscaleArmed || busy) return
            setUpscaleArmed(false, true)
            if (root.InpaintEnhance) InpaintEnhance.upscale()
        })
        if (aiRangeEl) aiRangeEl.addEventListener('click', enterAiRepaste)
        if (aiViewEl) aiViewEl.addEventListener('click', openAiResultView)
        if (aiResultDlg) {
            el('ai-result-close').addEventListener('click', closeAiResultView)
            // 窗口大小变化后重新对齐整数像素（画布尺寸变了，弹窗高度也会变）
            window.addEventListener('resize', snapAiResultDlg)
            const aiResultSaveEl = el('ai-result-save')
            if (aiResultSaveEl) aiResultSaveEl.addEventListener('click', saveAiView)
            if (aiResultBgEl) aiResultBgEl.addEventListener('change', applyAiResultBg)
            if (aiResultMaskEl) aiResultMaskEl.addEventListener('change', drawAiView)
            if (aiResultSplitEl) aiResultSplitEl.addEventListener('change', drawAiView)
            if (aiResultBaseTabEl) aiResultBaseTabEl.addEventListener('click', () => setAiViewMode('base'))
            if (aiResultMaskTabEl) aiResultMaskTabEl.addEventListener('click', () => setAiViewMode('mask'))
            if (aiResultResultTabEl) aiResultResultTabEl.addEventListener('click', () => setAiViewMode('result'))
            // 缩放：按钮 + Ctrl/⌘ + 滚轮（以指针为锚点）+ 双击在 100% / 适应之间切换
            if (aiResultZoomInEl) aiResultZoomInEl.addEventListener('click', () => stepAiViewZoom(1.25))
            if (aiResultZoomOutEl) aiResultZoomOutEl.addEventListener('click', () => stepAiViewZoom(1 / 1.25))
            if (aiResultZoomFitEl) aiResultZoomFitEl.addEventListener('click', () => setAiViewZoom(0))
            if (aiResultViewEl) {
                aiResultViewEl.addEventListener('wheel', (e) => {
                    if (!aiViewState) return
                    if (!e.ctrlKey && !e.metaKey) return   // 普通滚轮留给容器滚动 / 平移
                    e.preventDefault()
                    const cur = aiViewZoom || aiViewFitScale()
                    setAiViewZoom(cur * (e.deltaY < 0 ? 1.25 : 1 / 1.25), e.clientX, e.clientY)
                }, { passive: false })
                aiResultViewEl.addEventListener('dblclick', (e) => {
                    if (aiViewNearSplit(e.clientX)) return   // 分隔线上的双击留给拖动，不触发缩放
                    const size = aiViewImageSize()
                    if (!size) return
                    if (aiViewZoom) {
                        setAiViewZoom(0)
                    } else {
                        const vr = aiResultViewEl.getBoundingClientRect()
                        setAiViewZoom(1, vr.left + vr.width / 2, vr.top + vr.height / 2)
                    }
                })
                // 分隔线可拖：先判断是不是在抓分隔线，再决定是否平移
                aiResultViewEl.addEventListener('pointerdown', (e) => {
                    if (e.button !== 0 || !aiViewState) return
                    if (aiViewNearSplit(e.clientX)) {
                        aiViewSplitDrag = true
                        aiViewPan = null
                        try { aiResultViewEl.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
                        aiResultViewEl.style.cursor = 'ew-resize'
                        e.preventDefault()
                        return
                    }
                    // 放大后按住拖动平移（适应窗口时不需要，交给默认行为）
                    if (!aiViewZoom) return
                    aiViewPan = {
                        x: e.clientX,
                        y: e.clientY,
                        left: aiResultViewEl.scrollLeft,
                        top: aiResultViewEl.scrollTop,
                    }
                    try { aiResultViewEl.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
                    aiResultViewEl.style.cursor = 'grabbing'
                })
                aiResultViewEl.addEventListener('pointermove', (e) => {
                    if (aiViewSplitDrag) {
                        aiViewSplit = Math.min(0.98, Math.max(0.02, aiViewFracX(e.clientX)))
                        scheduleAiViewDraw()
                        return
                    }
                    if (aiViewPan) {
                        aiResultViewEl.scrollLeft = aiViewPan.left - (e.clientX - aiViewPan.x)
                        aiResultViewEl.scrollTop = aiViewPan.top - (e.clientY - aiViewPan.y)
                        return
                    }
                    // 悬停在分隔线上时给出可拖动的指针，离开就恢复
                    if (aiViewState) {
                        aiResultViewEl.style.cursor = aiViewNearSplit(e.clientX) ? 'ew-resize' : ''
                    }
                })
                const endDrag = () => {
                    const wasSplit = aiViewSplitDrag
                    aiViewSplitDrag = false
                    aiViewPan = null
                    aiResultViewEl.style.cursor = ''
                    if (wasSplit) drawAiView()
                }
                aiResultViewEl.addEventListener('pointerup', endDrag)
                aiResultViewEl.addEventListener('pointercancel', endDrag)
            }
            // 弹窗内的按键不触发操作条的 Enter 应用 / Esc 退出
            aiResultDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    closeAiResultView()
                }
            })
        }
        if (aiLocalEl) aiLocalEl.addEventListener('click', () => setLocalAiMode(!localAiOn()))
        if (aiLocalSetEl) aiLocalSetEl.addEventListener('click', openLocalSettings)
        if (aiLocalLogBtnEl) aiLocalLogBtnEl.addEventListener('click', openLocalLog)
        if (aiLocalStartEl) {
            aiLocalStartEl.addEventListener('click', () => {
                if (!localAiOn()) { setLocalAiMode(true); return }
                // 未运行时 Restart() 等同启动；运行中则先停止再拉起，用来换模型 / 释放卡住的显存
                restartLocalAi()
            })
        }
        if (aiStepEl) aiStepEl.addEventListener('change', () => saveLocalSteps(aiStepEl.value))
        if (aiCountResetEl) {
            aiCountResetEl.addEventListener('click', () => {
                aiCallStats = { success: 0, failed: 0 }
                updateAiCount()
                saveCfg()
                info('AI 调用统计已清零')
            })
        }
        if (window.electronAPI && window.electronAPI.OnAiInpaintProgress) {
            window.electronAPI.OnAiInpaintProgress(handleAiProgress)
        }
        if (window.electronAPI && window.electronAPI.OnComfyuiStatus) {
            window.electronAPI.OnComfyuiStatus(handleComfyuiStatus)
        }
        if (aiPromptEl) aiPromptEl.addEventListener('input', saveCfg)
        if (aiRefEl) aiRefEl.addEventListener('click', pickAiRefImage)
        if (aiRefClearEl) {
            aiRefClearEl.addEventListener('click', (e) => {
                e.stopPropagation()
                clearAiRef()
            })
        }
        if (aiFullEl) {
            aiFullEl.addEventListener('change', () => {
                saveCfg()
                if (active && !busy) {
                    setStatus(aiFullOn()
                        ? '默认已改为上传整张图片：普通「应用」也会把整张原图发给 AI（仍只重绘遮罩内）'
                        : '默认已改为只上传涂抹区域附近（「填充全图」始终上传整张图片）')
                }
            })
        }
        if (aiPromptResetEl) {
            aiPromptResetEl.addEventListener('click', () => {
                if (!aiPromptEl) return
                aiPromptEl.value = defaultAiPrompt(aiPromptEngine)
                saveCfg()
                updatePromptHint()
                closePromptHistory()
                info('已恢复默认 AI 提示词')
                try { aiPromptEl.focus() } catch (e) { /* 忽略 */ }
            })
        }
        if (aiPromptTranslateEl) aiPromptTranslateEl.addEventListener('click', () => translatePrompt(false))
        if (aiPromptHistoryEl) aiPromptHistoryEl.addEventListener('click', openPromptHistory)
        if (aiHistoryDlg) {
            if (aiHistoryCloseEl) aiHistoryCloseEl.addEventListener('click', closePromptHistory)
            if (aiHistoryFilterEl) {
                aiHistoryFilterEl.addEventListener('click', () => {
                    aiHistoryFilterCurrent = !aiHistoryFilterCurrent
                    renderPromptHistory()
                })
            }
            // 弹窗内的按键不触发操作条的 Enter 应用 / Esc 退出
            aiHistoryDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    closePromptHistory()
                }
            })
        }
        if (aiTranslateRetryEl) aiTranslateRetryEl.addEventListener('click', () => translatePrompt(true))
        if (aiTranslateModeEl) {
            aiTranslateModeEl.addEventListener('change', () => {
                setTranslateModeFromSelect(aiTranslateModeEl)
                // 换方式后自动重新翻译，右侧英文会被覆盖；想保留手改内容就别切换
                translatePrompt(true)
            })
        }
        if (aiTranslateDlg) {
            el('ai-translate-cancel').addEventListener('click', closeTranslateDialog)
            el('ai-translate-apply').addEventListener('click', applyTranslatedPrompt)
            // 弹窗内的按键不再触发操作条的 Enter 应用 / Esc 退出；Ctrl+Enter 直接应用
            aiTranslateDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    closeTranslateDialog()
                } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault()
                    applyTranslatedPrompt()
                }
            })
        }
        if (aiKeyEl) {
            aiKeyEl.addEventListener('input', () => {
                if (aiKeyEl.value.trim() && aiKeyClearEl) aiKeyClearEl.checked = false
            })
        }
        if (aiModelPresetEl) {
            aiModelPresetEl.addEventListener('change', () => {
                const v = String(aiModelPresetEl.value || '')
                if (v && aiModelEl) {
                    aiModelEl.value = v
                    syncAiModelPreset()
                } else if (aiModelEl) {
                    // 选「自定义」：保留当前模型名，直接改下面的输入框
                    try { aiModelEl.focus() } catch (e) { /* 忽略 */ }
                }
            })
        }
        if (aiModelEl) aiModelEl.addEventListener('input', syncAiModelPreset)
        if (aiKeyClearEl) {
            aiKeyClearEl.addEventListener('change', () => {
                if (aiKeyClearEl.checked && aiKeyEl) aiKeyEl.value = ''
            })
        }
        if (aiDlg) {
            el('ai-save').addEventListener('click', saveAiSettings)
            el('ai-cancel').addEventListener('click', closeAiSettings)
            el('ai-help').addEventListener('click', openAiHelp)
            if (aiTipBtnEl) {
                aiTipBtnEl.addEventListener('click', () => {
                    setTipOpen(aiTipEl, aiTipBtnEl, aiTipEl.classList.contains('hidden'))
                })
            }
            const consoleLink = el('ai-console-link')
            if (consoleLink) {
                consoleLink.addEventListener('click', (e) => {
                    e.preventDefault()
                    openBailianConsole()
                })
            }
            const keyLink = el('ai-key-link')
            if (keyLink) {
                keyLink.addEventListener('click', (e) => {
                    e.preventDefault()
                    openBailianConsole('api-key')
                })
            }
            // 弹窗内的按键不再触发操作条的 Enter 应用 / Esc 退出
            aiDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    if (aiHelpDlg && !aiHelpDlg.classList.contains('hidden')) closeAiHelp()
                    else closeAiSettings()
                }
            })
        }
        if (aiHelpDlg) {
            el('ai-help-close').addEventListener('click', closeAiHelp)
            el('ai-help-key').addEventListener('click', () => openBailianConsole('api-key'))
            el('ai-help-console').addEventListener('click', () => openBailianConsole())
            const helpKeyLink = el('ai-help-key-link')
            if (helpKeyLink) {
                helpKeyLink.addEventListener('click', (e) => {
                    e.preventDefault()
                    openBailianConsole('api-key')
                })
            }
            // 帮助层叠在设置层之上：Esc 只关帮助，再按 Esc 才关设置
            aiHelpDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    closeAiHelp()
                }
            })
        }
        if (aiLocalDlg) {
            el('ai-local-save').addEventListener('click', () => saveLocalSettings())
            el('ai-local-cancel').addEventListener('click', closeLocalSettings)
            el('ai-local-help').addEventListener('click', openLocalHelp)
            el('ai-local-pick').addEventListener('click', pickLocalDir)
            const upRefresh = el('ai-local-upscale-refresh')
            if (upRefresh) upRefresh.addEventListener('click', () => fillUpscaleModels())
            if (aiLocalUpscaleEl) aiLocalUpscaleEl.addEventListener('change', () => {
                fillUpscaleModels()
                syncUpscaleStrategy()
            })
            const sdRefresh = el('ai-local-seedvr-refresh')
            if (sdRefresh) {
                sdRefresh.addEventListener('click', async () => {
                    await fillLocalModels()
                    updateSeedvrNote()
                })
            }
            if (aiLocalSeedvrModelEl) aiLocalSeedvrModelEl.addEventListener('input', updateSeedvrNote)
            if (aiLocalSeedvrVaeEl) aiLocalSeedvrVaeEl.addEventListener('input', updateSeedvrNote)
            if (aiLocalTipBtnEl) {
                aiLocalTipBtnEl.addEventListener('click', () => {
                    setTipOpen(aiLocalTipEl, aiLocalTipBtnEl, aiLocalTipEl.classList.contains('hidden'))
                })
            }
            const presetSel = el('ai-local-preset')
            if (presetSel) presetSel.addEventListener('change', () => applyLocalPreset(presetSel.value))
            const presetReset = el('ai-local-preset-reset')
            if (presetReset) presetReset.addEventListener('click', resetLocalPreset)
            if (aiLocalArchEl) {
                aiLocalArchEl.addEventListener('change', () => {
                    updateArchFields()
                    applyArchDefaults(aiLocalArchEl.value)
                    syncTurboFields()
                    syncPresetFromFields()
                    setLocalDlgStatus('已切换模型类型并填入常用参数，点「保存」后生效', 'ok')
                })
            }
            if (aiLocalLoaderEl) {
                aiLocalLoaderEl.addEventListener('change', () => {
                    syncPresetFromFields()
                    setLocalReady('')
                    setLocalDlgStatus('已切换加载方式，点「保存」后生效', 'ok')
                })
            }
            if (aiLocalTurboEl) {
                aiLocalTurboEl.addEventListener('change', () => {
                    syncTurboFields()
                    syncPresetFromFields()
                    setLocalReady('')
                    setLocalDlgStatus(aiLocalTurboEl.checked
                        ? 'Turbo 模式：固定 8 步 / CFG 1，负面提示词不生效；请确认扩散模型是 qwen_image_2.1_turbo_*，点「保存」后生效'
                        : '已取消 Turbo，按普通模型采样；点「保存」后生效', 'ok')
                })
            }
            // 选中文件名带 turbo 的模型时自动勾上 Turbo，避免漏勾后用普通步数跑蒸馏模型
            if (aiLocalQwenUnetEl) {
                aiLocalQwenUnetEl.addEventListener('change', () => {
                    if (/turbo/i.test(aiLocalQwenUnetEl.value) && aiLocalTurboEl && !aiLocalTurboEl.checked) {
                        aiLocalTurboEl.checked = true
                        syncTurboFields()
                        setLocalDlgStatus('检测到 Turbo 模型，已自动勾选 Turbo 模式（8 步 / CFG 1）', 'ok')
                    }
                    syncPresetFromFields()
                })
            }
            for (const node of [aiLocalTextCpuEl, aiLocalLowvramEl]) {
                if (!node) continue
                node.addEventListener('change', () => {
                    setLocalReady('')
                    setLocalDlgStatus(node === aiLocalLowvramEl
                        ? '修改后点「保存」生效；--lowvram 是启动参数，需要重启本地 AI'
                        : '修改后点「保存」生效，下次生成时使用', 'ok')
                })
            }
            const presetFields = [
                'ai-local-unet', 'ai-local-clip', 'ai-local-t5', 'ai-local-vae', 'ai-local-checkpoint',
                'ai-local-qwen-unet', 'ai-local-qwen-clip', 'ai-local-qwen-vae',
                'ai-local-steps', 'ai-local-guidance', 'ai-local-max-side',
            ]
            for (const id of presetFields) {
                const node = el(id)
                if (!node) continue
                node.addEventListener('input', syncPresetFromFields)
                node.addEventListener('change', syncPresetFromFields)
            }
            el('ai-local-start').addEventListener('click', async () => {
                // 先保存当前表单，避免改了目录 / 模型却没保存就开始启动
                if (await saveLocalSettings(true)) startLocalAi()
            })
            el('ai-local-stop').addEventListener('click', stopLocalAi)
            const restartBtn = el('ai-local-restart')
            if (restartBtn) {
                restartBtn.addEventListener('click', async () => {
                    // 先保存当前表单，避免改了目录 / 模型却没保存就重启
                    if (await saveLocalSettings(true)) restartLocalAi()
                })
            }
            const testBtn = el('ai-local-test')
            if (testBtn) {
                testBtn.addEventListener('click', async () => {
                    setLocalDlgStatus('正在检测连接、节点和模型…')
                    const st = await refreshLocalStatus()
                    if (!st.running) {
                        setLocalReady('')
                        setLocalDlgStatus('未连接：' + (st.err || '请先启动本地 AI'), 'err')
                        return
                    }
                    const r = await checkLocalReady(false, { force: true })
                    if (!r) return
                    if (r.ok) {
                        setLocalDlgStatus('连接成功：' + (r.version ? 'ComfyUI ' + r.version + '，' : '') + '节点和模型都齐全', 'ok')
                    } else {
                        setLocalDlgStatus('已连接，但节点或模型没准备好，详情见上方', 'err')
                    }
                })
            }
            aiLocalDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    if (aiLocalLogDlg && !aiLocalLogDlg.classList.contains('hidden')) closeLocalLog()
                    else if (aiLocalHelpDlg && !aiLocalHelpDlg.classList.contains('hidden')) closeLocalHelp()
                    else closeLocalSettings()
                }
            })
        }
        if (aiLocalLogDlg) {
            el('ai-local-log-close').addEventListener('click', closeLocalLog)
            el('ai-local-log-refresh').addEventListener('click', () => refreshLocalLog(true))
            el('ai-local-log-open').addEventListener('click', openLocalLogFile)
            el('ai-local-log-copy').addEventListener('click', copyLocalLog)
            if (aiLocalLogAutoEl) aiLocalLogAutoEl.addEventListener('change', scheduleLocalLog)
            aiLocalLogDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    closeLocalLog()
                }
            })
        }
        if (aiLocalHelpDlg) {
            el('ai-local-help-close').addEventListener('click', closeLocalHelp)
            const dirBtn = el('ai-local-help-dir')
            if (dirBtn) dirBtn.addEventListener('click', openLocalDir)
            aiLocalHelpDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    closeLocalHelp()
                }
            })
        }
        if (aiMissingDlg) {
            const closeBtn = el('ai-missing-close')
            if (closeBtn) closeBtn.addEventListener('click', closeMissingModels)
            const copyAllBtn = el('ai-missing-copy-all')
            if (copyAllBtn) {
                copyAllBtn.addEventListener('click', () => {
                    if (!missingItems.length) { info('没有可复制的模型信息'); return }
                    copyText(missingAllText(missingItems), '全部模型下载信息已复制')
                })
            }
            const dirBtn = el('ai-missing-dir')
            if (dirBtn) dirBtn.addEventListener('click', () => openModelDir('models'))
            const setBtn = el('ai-missing-settings')
            if (setBtn) {
                setBtn.addEventListener('click', () => {
                    // 不关闭下载弹框：设置面板会盖在上面，关掉设置后可以继续复制
                    openLocalSettings()
                })
            }
            aiMissingDlg.addEventListener('keydown', (e) => {
                e.stopPropagation()
                if (e.key === 'Escape') {
                    e.preventDefault()
                    closeMissingModels()
                }
            })
        }
        // 保存 / 退出按钮已移到内容编辑统一操作条（render/edit.js）

        canvas.addEventListener('pointerdown', onPointerDown)
        canvas.addEventListener('pointermove', onPointerMove)
        canvas.addEventListener('pointerup', endStroke)
        canvas.addEventListener('pointercancel', endStroke)
        canvas.addEventListener('pointerleave', onPointerLeave)
        canvas.addEventListener('lostpointercapture', () => endStroke(null))
        // 复制模式下右键用于旋转：在捕获阶段拦掉整个窗口的右键菜单，
        // 避免指针移出画布松开时弹出视图菜单
        window.addEventListener('contextmenu', (e) => {
            if (!active || !enabled || !copyOn) return
            if (document.querySelector('.modal:not(.hidden)')) return
            e.preventDefault()
            e.stopPropagation()
        }, true)
        // passive:false 才能 preventDefault，阻止 Ctrl+滚轮触发页面缩放
        canvas.addEventListener('wheel', onWheel, { passive: false })

        // 操作条里的输入不触发全局快捷键；Esc 交给内容编辑统一退出，
        // Enter 仍是「应用 / 粘贴」（复制模式下为粘贴）
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (hook && hook.editKey && hook.editKey(e)) return
            if (e.key === 'Escape') { e.preventDefault(); exit() }
            else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                enterKey()
            }
        })
        // Alt 状态只用于提示和画笔圈颜色，不拦截按键：真正落笔时还会读 pointerdown 的 altKey
        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('keydown', (e) => {
            if (!active || !enabled || e.key !== 'Alt') return
            if (document.querySelector('.modal:not(.hidden)')) return
            setAltDown(true)
        })
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Alt') setAltDown(false)
        })
        // 空格拖动平移：按下时换成抓手光标并给提示，松开恢复。
        // 文本输入框和下拉框保留自己的空格；数字框等先释放焦点再进入平移。
        window.addEventListener('keydown', (e) => {
            if (!active || !enabled || e.code !== 'Space') return
            if (e.ctrlKey || e.metaKey || e.altKey) return
            if (document.querySelector('.modal:not(.hidden)')) return
            const ae = document.activeElement
            const typing = ae && (ae.isContentEditable || ae.tagName === 'TEXTAREA' ||
                (ae.tagName === 'INPUT' && /^(text|search|url|email|password|tel)$/i.test(ae.type || 'text')))
            if (typing || (ae && ae.tagName === 'SELECT')) return
            e.preventDefault()
            e.stopPropagation()
            if (ae && ae !== document.body && typeof ae.blur === 'function') ae.blur()
            if (!spaceDown) {
                spaceDown = true
                spaceStatusBefore = statusEl ? statusEl.textContent : ''
                // 刚做完填充 / 粘贴 / 高清修复 / 放大时，空格先用来对比应用前；
                // 一旦按住拖动就切回平移，避免和原有的「空格拖动平移」冲突。
                if (hasApplyCompare()) {
                    setApplyCompareHold(true)
                    setStatus('按住空格查看应用前，松开回到当前结果；按住拖动可平移画面，滚轮以指针为中心缩放')
                } else {
                    setStatus('按住空格拖动可平移画面（也可用中键）；滚轮以指针为中心缩放')
                }
                syncCanvasCursor()
                scheduleSync()
            }
        }, true)
        window.addEventListener('keyup', (e) => {
            if (e.code !== 'Space' || !spaceDown) return
            e.preventDefault()
            e.stopPropagation()
            spaceDown = false
            setApplyCompareHold(false)
            if (panDrag) {
                const id = panDrag.pointer
                panDrag = null
                if (id !== undefined && canvas) {
                    try { canvas.releasePointerCapture(id) } catch (err) { /* 忽略 */ }
                }
            }
            // 恢复按住空格前的状态栏提示（平移期间可能被其它提示覆盖，只在仍是平移提示时恢复）
            if (spaceStatusBefore) {
                if (statusEl && /按住空格(拖动可平移|查看应用前)/.test(statusEl.textContent || '')) {
                    setStatus(spaceStatusBefore)
                }
                spaceStatusBefore = ''
            }
            syncCanvasCursor()
            scheduleSync()
        }, true)
        window.addEventListener('blur', () => {
            setAltDown(false)
            // 空格平移状态窗口失焦后收不到 keyup，一并清掉
            spaceDown = false
            setApplyCompareHold(false)
            panDrag = null
            if (spaceStatusBefore) {
                if (statusEl && /按住空格(拖动可平移|查看应用前)/.test(statusEl.textContent || '')) {
                    setStatus(spaceStatusBefore)
                }
                spaceStatusBefore = ''
            }
            syncCanvasCursor()
            // 右键旋转时窗口失焦会收不到 pointerup，避免一直停在旋转状态
            if (copyRotating) {
                copyRotating = false
                copyRotatePointer = null
                scheduleSync()
            }
        })
        // 复制模式下方向键按原图像素微调粘贴位置；用捕获阶段拦下，
        // 避免 renderer 的方向键平移把图片一起挪走。输入框里的方向键仍归输入框。
        window.addEventListener('keydown', (e) => {
            if (!active || !enabled || !copyOn || !copySrc) return
            if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
            if (document.querySelector('.modal:not(.hidden)')) return
            const ae = document.activeElement
            if (ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable)) return
            let dx = 0, dy = 0
            if (e.key === 'ArrowUp') dy = -1
            else if (e.key === 'ArrowDown') dy = 1
            else if (e.key === 'ArrowLeft') dx = -1
            else if (e.key === 'ArrowRight') dx = 1
            else return
            if (!nudgeCopy(dx, dy)) return
            e.preventDefault()
            e.stopPropagation()
        }, true)

        setBrushMode('mask')
        updateButtons()

        // 高清修复 / 放大：具体流程在 render/inpaint-enhance.js，这里只注入它需要的状态与回调。
        if (root.InpaintEnhance) {
            root.InpaintEnhance.init({
                info,
                setStatus,
                invoke: (m) => (hook && hook.invoke ? hook.invoke(m) : Promise.reject(new Error('无法调用主进程'))),
                toBytes: canvasToBytes,
                composeVisible,
                replaceBaseline,
                startProgress: startAiProgress,
                stopProgress: stopAiProgress,
                setBusy: setEnhanceBusy,
                isBusy: () => busy,
                isRepaste: () => !!aiRepaste,
                sessionId: () => session,
                openSettings: (field) => openLocalSettings(field),
                // 高清修复 / 放大缺模型时优先弹下载框（与本地 AI 检查共用同一个弹框）
                showMissingModels: (list, opts) => showMissingModels(list, opts),
                // 高清修复 / 放大完成后：记住处理前后画面，按住空格查看处理前；
                // 高清修复 / 放大还会把整图结果登记到「查看」里，和 AI 返回图的用法一致。
                showEnhanceResult: (before, after, label, opts) => showEnhanceResult(before, after, label, opts),
                localAiOn,
                hasMask: hasMaskInput,
                // 区域高清修复：取红色遮罩外接框附近的 ROI，返回后再按遮罩贴回并做影调匹配
                seedvrRegionSource,
                applySeedvrRegion,
            })
        }
    }

    root.Inpaint = {
        init, start, toggle, isActive, sync, apply, enterKey, save, clear, exit, requestExit, hasUnsaved,
        setEnabled, showBar, paintResults, hasPendingMask, markSaved, isBusy,
        // 调试 / 测试用：当前编辑底图的像素尺寸（放大后应变成 2 倍）
        getSize: () => ({ width: maskW, height: maskH }),
        // 调试 / 测试用：直接登记一次处理前后画面（正常流程由 inpaint-enhance 调用）
        showEnhanceResult,
        getState: () => ({
            mask: maskStrokes.length,
            source: sourceStrokes.length,
            erase: eraseStrokes.length,
            patches: resultPatches.length,
            baselineUndo: !!baselineUndo,
            baselineDirty,
            // 调试 / 测试用：当前是否有「按住空格看应用前」的对比，以及是否正按住
            applyCompare: hasApplyCompare(),
            compareHold: applyCompareHold ? 'apply' : '',
        }),
    }
})(typeof self !== 'undefined' ? self : this)
