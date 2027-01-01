// 内容编辑 - 调色
//
// 以内容编辑底图（原图分辨率、自然方向）为源图，WebGL2 实时预览，保存时按原图分辨率导出。
// 画布几何跟随 #img-single（缩放 / 旋转 / 平移只改它的 CSS），所以不需要自己维护视图。
//
// 控件：点「通透」展开第二行的模式单选 + 特殊模式类型 + 总强度、第三行的黑场 / 白场 / 去灰 /
// 曲线 / 亮度 / 对比 / 饱和 / 色温滑块，选模式后出效果（「通透」是模块名，第三行的「去灰」
// 才是去灰 / 去雾力度）；天空 / 皮肤 / 水面模式的自动选区和配方分别在 grade-sky.js /
// grade-skin.js / grade-water.js，皮肤模式还会用同一份人脸关键点生成减淡 / 加深和眼睛
// 提亮辅助图，只作用在皮肤选区内（眼睛除外）；第一行的「选区」和特殊模式类型旁的「选区」打开同一个
// 选区笔刷（补选 / 去除 / 加强 / 减弱 / 均匀）；普通模式下「选区」打开减弱蒙版笔刷；
// 通透与去偏色各有一个「总强度」滑块，按比例缩放整个模块的效果；
// 按住对比、复位、「应用」（把当前所有效果压进底稿并清空滑块 / 蒙版，之后可以继续叠加）；
// 工具按钮（通透 / 去偏色 / 明暗 / 打光 / 选区）互斥，同一时间只展开一个；
// 另有「去偏色」：按画面里近中性的像素自动估计光源颜色并在线性光里拉平，也可以用吸管在
// 白 / 灰处取样手动校正，或按色相手动去掉红 / 绿 / 蓝 / 青 / 品 / 黄（自动结果不准时的兜底）；
// 「打光」：点「添加光源」新增一个光源（默认在画面中央），之后可直接拖动光源移动、拖外圈
// 调整范围；按住 Ctrl 点击画面可在点击处再新增一个光源；中心可以放到画面外；支持最多 4 个
// 光源叠加，每个光源可选种类（柔光 / 均匀 / 聚光 / 丁达尔）、
// 形状（圆形 / 伞形 / 条形 / 扇形）与角度，共用光强 / 光温 / 光边；
// 「明暗」：提亮 / 压暗笔刷，和磨皮里的同名功能一样只改明暗不改色相；
// 以及「减弱蒙版」：在画面上涂抹，把涂过的地方平滑地淡回原图（「加强」反向擦除，
// 「均匀」把涂抹处不同减弱量之间的高低差抹成平滑过渡）。
// 通透的算法与低频半径见 render/grade-gl.js。
(function (root) {
    'use strict'

    const MAX_PIXELS = 8.2e6      // 预览位图像素上限（超出时等比缩小位图，仍按 CSS 尺寸显示）
    const MASK_MAX = 2048         // 减弱蒙版长边上限：羽化边缘不需要更高分辨率
    const BODY_MAX = 512          // 人体选区画布长边上限：够修发丝 / 衣角，又不会让边界笔刷卡顿
    const MASK_BRUSH_MIN = 20     // 笔刷直径（图像像素）
    const MASK_BRUSH_MAX = 1200
    const MASK_HISTORY_MAX = 40   // 可撤销的涂抹笔数
    const EVEN_BLEND_RADIUS = 0.35 // 「均匀」的平均半径（占笔刷半径）
    const EVEN_BLEND_MIX = 0.55    // 「均匀」每个笔刷点的混合比例：越大抹得越快
    const LIGHT_MARGIN = 0.45     // 打光时覆盖层向图片四周多出的比例，用来放置画面外的光源
    const LIGHT_MAX = 4
    const LIGHT_DEFAULT_R = 0.22  // 新增光源的默认半径（占画面宽度）
    // 提亮 / 压暗：和减弱蒙版同分辨率的一张灰度图，128 为中性，>128 提亮，<128 压暗
    const TONE_MAX = MASK_MAX
    const TONE_NEUTRAL = 128
    const TONE_BRUSH_MIN = 20
    const TONE_BRUSH_MAX = 1200
    const TONE_HISTORY_MAX = 40
    // 特殊模式配方会写进这些滑块；用户在模式里手动动过其中任意一个，就不再被模型精修后的类型覆盖
    const RECIPE_PARAM_KEYS = ['clarity', 'blacks', 'whites', 'curve', 'contrast', 'saturation', 'temperature', 'brightness']
    const TONE_FLOW = 10          // 力度 100 时每个笔刷点写入的灰度（叠加后封顶 127）

    // 调色模式：同样是「一键预设」，差别不只在滑块数值，还在通透内部几项的比例上。
    //   blacks  黑场默认拉多少（0~100，100 = 自动检测到的第一处黑点）
    //   whites  白场默认拉多少（0~100，100 = 自动检测到的第一处白点）
    //   curve   轻 S 曲线的默认强度（0~100，暗部压一点、亮部提一点，中间调不动）
    //   local   局部对比强度（人像默认接近 1，靠 skin 只保护肤色区域）
    //   dehaze  局部去雾强度
    //   vib     自然饱和度倍数
    //   skin    肤色保护：脸 / 手上的局部对比、去雾、饱和按比例收力，背景保持完整力度
    // 选完模式之后滑块照常可以继续微调，模式只决定「怎么分配力度」。
    const MODES = {
        auto: {
            name: '自适应', desc: '按画面自动分配力度，适合大多数照片',
            clarity: 45, contrast: 6, saturation: 4,
            blacks: 100, whites: 100,
            curve: 35, local: 1, dehaze: 1, vib: 1, skin: 0,
        },
        portrait: {
            name: '人像', desc: '只保护脸和手的肤色，背景照常去雾、加细节',
            clarity: 40, contrast: 4, saturation: 3,
            blacks: 90, whites: 95,
            curve: 25, local: 1, dehaze: 0.9, vib: 0.9, skin: 1,
        },
        landscape: {
            name: '风景', desc: '强化远山、雾气和细节，适合风光 / 城市远景',
            clarity: 48, contrast: 7, saturation: 5,
            blacks: 100, whites: 100,
            curve: 40, local: 1.05, dehaze: 1.08, vib: 1.05, skin: 0,
        },
        highkey: {
            name: '高调', desc: '白底 / 雪景 / 逆光过曝，几乎不压黑场，只提层次',
            clarity: 32, contrast: 2, saturation: 2,
            blacks: 30, whites: 55,
            curve: 20, local: 0.55, dehaze: 0.2, vib: 0.8, skin: 0,
        },
        sky: {
            name: '天空', desc: '只处理天空：自动识别天空区域，按当前照片天空的实际情况选重点，地面完全不动',
            clarity: 45, contrast: 8, saturation: 2,
            blacks: 100, whites: 88,
            curve: 30, local: 1.1, dehaze: 1.2, vib: 0.6, skin: 0, sky: 1,
        },
        skin: {
            name: '皮肤', desc: '只处理肤色区域：轻提曝光、压高光，橙色降饱和提亮，保留皮肤纹理',
            clarity: 26, contrast: 6, saturation: 2,
            blacks: 88, whites: 96,
            curve: 18, local: 0.28, dehaze: 0.12, vib: 0.5, skin: 0, sky: 1,
        },
        water: {
            name: '水面', desc: '只处理水面 / 倒影：去灰、净化水色，远处轻压曝光，保留波光',
            clarity: 42, contrast: 14, saturation: 4,
            blacks: 92, whites: 94,
            curve: 30, local: 1.15, dehaze: 1.2, vib: 0.9, skin: 0, sky: 1,
        },
    }

    // 调色风格：第一行「风格」按钮展开的风格行对应的整体色彩风格（独立于通透模式与第三行滑块）。
    // 这些风格由 shader 里的一层「风格」统一完成：明度、曝光软肩、色温 / 色调、哑光抬黑、
    // 对比 / 饱和、绿 / 蓝色相微调、清晰度、高光、锐化、冷暖分离色调与最后亮度；
    // 仍然按选区权重作用，普通模式全图、天空 / 皮肤 / 水面模式只作用在选区内。
    // 滑块、模式与风格可以叠加，互不覆盖数值。
    const STYLES = {
        none: { name: '默认', desc: '不使用风格，只保留通透、去偏色与手动参数' },
        warm: {
            name: '温暖色',
            desc: '暖阳氛围：整体偏暖、肤色红润、亮部带金色，色彩更饱满',
            bright: 0.04, temp: 0.75, tint: 0.12, sat: 0.48, contrast: 0.02, fade: 0.16,
            shadow: [0.035, 0.010, -0.015],
            high: [0.085, 0.040, -0.040],
            green: -0.05, blueHue: 0, blueSat: 0, cyan: 0, warm: 0.12, clarity: 0.08,
        },
        fresh: {
            name: '日系清新',
            desc: '明亮轻透的日系空气感：抬暗部、低对比、奶油高光与青色阴影，草木更清透',
            bright: 0.95, temp: -0.10, tint: -0.02, sat: 0.42, contrast: -0.18, fade: 0.62,
            shadow: [0.010, 0.038, 0.060],
            high: [0.020, 0.028, 0.030],
            green: 1.25, blueHue: -0.045, blueSat: 0.42, cyan: 0.42, warm: 0, clarity: 0,
        },
        tealorange: {
            name: '冷暖色调',
            desc: '冷青阴影配暖橙高光，提高对比与色彩，通透又有电影感',
            bright: 0.10, temp: 0.0, tint: 0.0, sat: 0.62, contrast: 0.58, fade: 0.0,
            shadow: [-0.080, 0.030, 0.110],
            high: [0.060, 0.025, -0.010],
            green: 0.25, blueHue: -0.060, blueSat: 0.55, cyan: 1.05, warm: 0.75, clarity: 0.80,
        },
        coolpure: {
            name: '清冷纯净',
            desc: '清冷青蓝调，蓝天更纯净、对比清晰，画面干净克制',
            bright: -0.10, temp: -0.24, tint: -0.015, sat: 0.05, contrast: 0.26, fade: 0.0,
            shadow: [-0.020, 0.010, 0.040],
            high: [-0.005, 0.010, 0.040],
            green: 0.02, blueHue: -0.015, blueSat: 0.0, cyan: 0.05, warm: 0, clarity: 0.22,
        },
        vintage: {
            name: '复古暖色',
            desc: '暖橙奶油调、低对比哑光与抬高的暗部，像带暖色滤镜的旧照片',
            bright: 0.50, temp: 0.88, tint: 0.0, sat: 0.32, contrast: -0.05, fade: 0.48,
            shadow: [0.090, 0.045, 0.002],
            high: [0.130, 0.095, 0.020],
            green: -0.20, blueHue: 0, blueSat: -0.45, cyan: 0, warm: 0.08, clarity: 0,
        },
        goldenglow: {
            name: '浮光跃金',
            gold: true,
            desc: '浮光跃金：浓郁暖金与高饱和色彩，S 形明暗对比让暗部更深、金色高光更亮，细节锐利；原图光照少时会补一点高光，原图亮度够则不额外加',
            // 配方顺序：明度 +50 → 亮度 +100 → 对比度 +30 → 色彩清晰度 +100 → 高光 +100 →
            // 锐化 +30 → 色温 +30 → 最后亮度 -30。各档按 shader 软肩 / S 曲线 / 色彩浓度
            // 校准到参考图观感（对照「浮光跃金二-2」）：压暗部、提亮部、显著提高色彩浓度，
            // 高光泛金而不死白，暗部偏暖深；shadow / high / sat / warm 与色温共同组成暖金分离色调。
            // 高光 +100 按原图亮度自适应：暗图 / 光照少的图才给亮部补亮，原图够亮就不补，
            // 配合软肩避免亮图高光过曝。
            value: 0.50, bright: 0.38, contrast: 0.30, clarity: 1.00,
            highlight: 1.00, sharpen: 0.30, temp: 0.30, postBright: -0.24,
            sat: 0.14, fade: 0.0,
            shadow: [0.042, 0.020, -0.270],
            high: [0.020, 0.040, 0.0],
            green: 0, blueHue: 0, blueSat: 0, cyan: 0, warm: 0.26,
        },
    }

    // 特殊模式：自动识别选区后只处理选区内。每个方案单独放在一个文件里
    // （grade-sky.js / grade-skin.js / grade-water.js），主文件只负责通用流程：
    // 检测 → 套配方 → 把配方和选区送进 shader → 手动选区笔刷。
    const SPECIAL_MODES = {
        sky: { label: '当前天空', module: 'GradeSky' },
        skin: { label: '皮肤范围', module: 'GradeSkin' },
        water: { label: '水面类型', module: 'GradeWater' },
    }

    let gradeMode = ''
    let styleId = 'none'
    let styleOpen = false           // 第一行「风格」按钮展开的风格按钮行；收起后风格效果保留
    let styleBtns = []
    let styleBtn = null
    let styleRow = null
    let styleSwitching = false
    // 特殊模式检测结果（start / 应用后重新统计）和用户选的类型（auto = 按检测结果）。
    // regionCanvas 是可手动编辑的蒙版，regionAutoCanvas 是自动结果，用来「重置选区」。
    let regionInfo = null
    let regionChoice = 'auto'
    let regionToken = 0
    let regionCanvas = null
    let regionAutoCanvas = null
    // 皮肤模式的面部立体光 / 眼睛辅助图（R 减淡、G 加深、B 眼睛），其他模式为 null
    let regionFaceFx = null
    let regionCtx = null
    // 羽化副本：上传给 shader、以及「显示」叠加用的都是这一张。可编辑蒙版 regionCanvas
    // 本身保持清晰，所以反复涂抹不会越糊越窄，撤销 / 覆盖率也不受模糊影响。
    let regionTexCanvas = null
    let regionTexCtx = null
    let regionFeatherBuf = null
    let regionFeatherTmp = null
    let regionFeatherOut = null
    let regionCoverBuf = null
    let regionFeatherImg = null
    let regionW = 0
    let regionH = 0
    let regionEdited = false
    let regionParamsDirty = false
    let regionUndo = []
    let regionStroke = null
    let regionCursorNorm = null
    let regionToolOpen = false
    let regionEditMode = null
    let regionView = false
    let regionBrushSize = 300
    let regionBrushFeather = 70
    let regionBrushStrength = 30
    let regionSelStrength = 100      // 特殊模式选区整体强度 0..100：乘在选区权重上，不破坏手动强弱分布
    let regionBodyActive = false     // 当前特殊模式选区是否叠加了「人体识别」调整
    let regionBodyCanvas = null      // 特殊模式：当前人体选区边界（灰度权重，alpha 255）
    let regionBodyCtx = null
    let regionBodyAutoCanvas = null  // 特殊模式：自动识别人体边界（用于恢复自动）
    let regionBodyAutoCtx = null
    let regionBodyBaseCanvas = null  // 特殊模式：人体调整前的最终选区快照
    let regionBodyBaseCtx = null
    let regionBodyBaseValid = false
    let regionManualAfterBody = false // 人体选区完成后是否又手动修过特殊模式选区
    let regionPersonBtn = null
    let regionSelStrengthEl = null
    let regionSelStrengthVal = null
    let specialLeaving = false
    let modeSwitching = false

    // 手动去色：红 / 绿 / 蓝 / 青 / 品 / 黄六个色相方向，每个 -100..100。
    // 正数把这个色相往中灰收（去色），负数反过来把它推浓（加色）；只看色相，
    // 不是调 RGB 通道。和自动估计的「去偏色」互补，两项可以同时用。
    const REMOVE_KEYS = [
        ['R', '红'], ['G', '绿'], ['B', '蓝'],
        ['C', '青'], ['M', '品'], ['Y', '黄'],
    ]

    // 特殊操作：按颜色口诀做针对特定色相 / 色调的改色（参数名 -> shader 分支号）。
    const FX_OPS = {
        seaBlue: {
            id: 1, name: '海变蓝', brief: '减黄 · 加青',
            desc: '海变蓝：减黄，加青色更显蓝——只挑蓝色 / 青色相，压掉黄色干扰、提纯并往青偏一点，海天更干净通透',
        },
        waterGreen: {
            id: 2, name: '水变绿', brief: '减红 · 加绿',
            desc: '水变绿：先减红，再加绿——只挑蓝绿 / 青蓝水色相，压红补绿，让水色偏青绿',
        },
        grassGreen: {
            id: 3, name: '枯草返青', brief: '减洋红 · 加青黄',
            desc: '草枯黄更简单：减洋红，加青黄——只挑枯黄 / 黄绿色相，去洋红脏色、补青黄往青绿拉',
        },
        warm: {
            id: 4, name: '暖调', brief: '改红黄',
            desc: '要暖调改红黄——整体加红黄、收一点蓝，画面里的红橙黄再补一点饱和度与气色',
        },
    }

    let hook = null
    let active = false
    let enabled = false
    let committed = false
    let touched = false
    let busy = false
    // 已经用「应用」压进底稿、还没保存到文件：效果不再体现在滑块上，
    // 但底稿和磁盘上的原图已经不同，退出前仍然要提醒。
    let baseDirty = false
    let applying = false

    let canvas = null
    let overlay = null
    let bar = null
    let barResizeBound = false
    let statusEl = null
    let cmpBtn = null
    let modeBtns = []
    let specialGroup = null
    let specialLabel = null
    let specialBtnWrap = null
    let specialBtns = []
    let regionBtn = null
    let regionRow = null
    let regionHint = null
    let regionAddBtn = null
    let regionEraseBtn = null
    let regionStrongBtn = null
    let regionWeakBtn = null
    let regionEvenBtn = null
    let regionViewBtn = null
    let regionUndoBtn = null
    let regionSizeEl = null
    let regionSizeVal = null
    let regionFeatherEl = null
    let regionFeatherVal = null
    let regionStrengthEl = null
    let regionStrengthVal = null
    // 通透参数行默认收起，点「通透」才展开；和打光 / 明暗 / 去偏色 /
    // 蒙版互斥，同一时间只展开一个工具的参数。
    // 第二行是模式单选 + 总强度，第三行是去灰 / 亮度 / 对比 / 饱和 / 色温。
    let clarityOpen = false
    let clarityBtn = null
    let mainRow = null
    let paramRow = null
    // 总强度（%）：按比例缩放整个模块的效果，100 为滑块当前值的完整效果，0 为关闭。
    let clarityAmount = 100
    let clarityAmountEl = null
    let clarityAmountVal = null

    let source = null
    let W = 0
    let H = 0
    let gl = null
    let levels = { black: 0, white: 1 }

    // 去偏色：castGain 是估计出来的三通道增益（线性光），castStrength 是强度，
    // castManual 表示增益来自吸管取样，castAnchor 记录取样点用来画标记。
    let castGain = [1, 1, 1]
    let castMean = null
    let castStrength = 0
    let castManual = false
    let castAnchor = null
    let castPick = false
    let castOpen = false
    let castRemove = { R: 0, G: 0, B: 0, C: 0, M: 0, Y: 0 }
    // 去偏色总强度（%）：同时缩放自动白平衡和手动去色，100 为完整效果，0 为关闭。
    let castAmount = 100
    let castAmountEl = null
    let castAmountVal = null
    let castBtn = null
    let castRow = null
    let castRemoveRow = null
    let castStrengthEl = null
    let castStrengthVal = null
    let castPickBtn = null
    let castStateEl = null
    let castChannelEls = []
    let castChannelVals = []
    let castGainEdited = false
    let castAutoOn = false         // 「自动」是否被点过（用于按钮高亮，不代表一定有可见效果）
    let castAutoBtn = null
    let castRemoveEls = {}
    let castRemoveVals = {}

    // 特殊操作：fxId 为当前选中的口诀方案，fxAmount 0..100 统一控制强度。
    let fxId = ''
    let fxAmount = 65
    let fxOpen = false
    let fxBtn = null
    let fxRow = null
    let fxHint = null
    let fxAmountEl = null
    let fxAmountVal = null
    let fxClearBtn = null
    let fxBtns = []

    let params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0, blacks: 100, whites: 100, curve: 0 }
    let ranges = {}
    let vals = {}

    // 打光：light 用归一化坐标（左上角原点，r 相对画面宽度，中心可以落在画面外），
    // 渲染时再换成纹理 uv。shape / kind / angle 记在每个光源上，方便圆灯 + 条形轮廓光混用。
    let lights = []
    let lightMode = false
    let lightDrag = null           // 拖动已有光源：{ index, mode: 'move'|'resize', ... }
    let selectedLight = -1
    let lightKind = 0              // 0 柔光 1 均匀 2 聚光 3 丁达尔
    let lightShape = 0             // 0 圆形 1 伞形 2 条形 3 扇形
    let lightAngle = 0             // 形状角度（画面顺时针，度）
    let lightEdge = 40             // 光边 0..100，越大从越靠内开始柔和过渡
    let lightStrength = 45
    let lightTemp = 10
    let lightStrengthVal = null
    let lightTempVal = null
    let lightStrengthEl = null
    let lightTempEl = null
    let lightKindEl = null
    let lightShapeEl = null
    let lightEdgeEl = null
    let lightEdgeVal = null
    let lightAngleEl = null
    let lightAngleVal = null
    let lightBtn = null
    let lightRow = null
    let lightAddBtn = null

    // 减弱蒙版：mask 用左上角原点的画布坐标（长边最多 MASK_MAX），shader 里按 alpha 混回原图
    let maskCanvas = null
    let maskCtx = null
    let maskW = 0
    let maskH = 0
    let maskAlpha = null           // 最终蒙版透明度（= 减弱量 0..255），和画布同尺寸
    let maskAuto = null            // 蒙版底稿：人体识别直接调整这里，再由此叠上手动画笔笔迹
    let maskAutoTouched = null     // 底稿里用过的范围（0/1），显示蒙版时用
    let maskBasePainted = false    // 底稿是否已有内容（人体选区或折叠进来的手动笔迹）
    let maskAutoKind = ''          // '' | 'person'：当前底稿是否含人体选区调整
    let personBtn = null
    // 人体选区：全局最终蒙版只有一份（普通 / 风格是 maskAuto→maskAlpha，特殊模式是 regionCanvas）。
    // 每次人体识别只相当于自动选中人体区域（边界画布），再把这个区域内的蒙版数值调整到「选区强度」；
    // 两条路径共用同一套编辑交互与操作行。
    let bodyEditing = false
    let bodyTarget = ''            // 'mask' | 'region'
    let bodyEditMode = 'add'       // 'add' | 'erase'
    let bodyBusy = false           // 正在识别人体
    let bodyToken = 0              // 识别人体任务令牌：退出 / 切换模式后忽略旧结果
    let bodyStroke = null
    let bodyCursorNorm = null
    let bodyUndo = []              // 人体边界修改的撤销快照（ImageData，最多 12 步）
    let bodyBrushSize = 300
    let bodyBrushFeather = 70
    let bodyView = false           // 人体选区编辑时是否叠加红色显示（对应「显示」按钮）
    let bodyMaskCanvas = null      // 普通 / 风格模式：可编辑人体选区边界（RGB 写权重、alpha 255）
    let bodyMaskCtx = null
    let bodyMaskAutoCanvas = null  // 自动识别人体边界（用于恢复自动）
    let bodyMaskAutoCtx = null
    let bodyMaskW = 0
    let bodyMaskH = 0
    let bodyMaskExists = false     // 是否已建立过人体选区（点击「人体识别」时优先继续编辑）
    let bodyMaskAny = false        // 当前人体选区边界是否非空
    let bodyMaskStrength = 100     // 人体选区强度（全局共用）：100 = 人体完全应用效果，0 = 人体保持原样、不应用效果
    let bodyBaseMask = null        // 普通 / 风格模式：人体调整前的最终蒙版底稿快照（保护量）
    let bodyBaseTouched = null     // 人体调整前的已使用范围快照
    let bodyMaskBaseReady = false
    let bodySyncCanvas = null
    let bodySyncCtx = null
    let bodyOverlayCanvas = null
    let bodyOverlayCtx = null
    let bodyOverlayImg = null
    let personRow = null
    let personHint = null
    let personAddBtn = null
    let personEraseBtn = null
    let personStrengthEl = null
    let personStrengthVal = null
    let personSizeEl = null
    let personSizeVal = null
    let personFeatherEl = null
    let personFeatherVal = null
    let personUndoBtn = null
    let personRedetectBtn = null
    let personResetBtn = null
    let personClearBtn = null
    let personFinishBtn = null
    let personViewBtn = null
    let maskImg = null             // 写回画布用的 ImageData（只改 alpha 通道）
    let maskBase = null            // 这一笔开始时的蒙版快照：新的一笔从它往上累加
    let maskAcc = null             // 这一笔累计的笔刷覆盖：同一处反复涂过按次数累加
    let maskPrev = null            // 上一笔刷点在各像素的覆盖：只在覆盖上升时累计，保留径向羽化形状
    let maskTouched = null         // 涂抹过的区域（0/255），显示蒙版时加强到 0 也仍能看到
    let maskPending = null         // 还没写回画布的涂抹矩形
    let maskScratchA = null        // 「均匀」用的临时缓冲（横向 / 纵向平均）
    let maskScratchB = null
    let maskMode = null            // 'weaken' | 'strengthen' | 'even' | null
    let maskView = false
    let maskPainted = false
    let maskStrokes = []
    let maskStroke = null
    let maskLastPoint = null
    let maskPointerId = null
    let maskCursorNorm = null
    let maskDirty = null
    let maskNeedsFullUpload = false
    let brushSize = 300
    let brushFeather = 70
    let maskStrength = 15        // 减弱强度 0..100：每一笔写入的减弱量（之后的新笔迹才用）
    let shiftDown = false
    let overlayPan = null
    let weakenBtn = null
    let strengthenBtn = null
    let evenBtn = null
    let maskRow = null
    let maskHint = null
    let maskViewBtn = null
    let maskUndoBtn = null
    let maskClearBtn = null
    let brushSizeEl = null
    let brushSizeVal = null
    let brushFeatherEl = null
    let brushFeatherVal = null
    let maskStrengthEl = null
    let maskStrengthVal = null

    // 提亮 / 压暗：和蒙版同比例的一张灰度画布，128 为中性。
    // 每一笔把带符号的笔刷覆盖叠加上去，导出时 shader 用同一张图做幂次塑形。
    let toneCanvas = null
    let toneCtx = null
    let toneW = 0
    let toneH = 0
    let toneData = null             // 灰度值 0..255（128 中性），和画布同尺寸
    let toneImg = null              // 写回画布用的 ImageData
    let toneMode = null             // 'lighten' | 'darken' | null
    let toneStrokes = []
    let toneStroke = null
    let toneLastPoint = null
    let tonePointerId = null
    let toneCursorNorm = null
    let tonePending = null          // 还没写回画布的涂抹矩形
    let toneDirty = null            // 还没上传的脏矩形
    let toneNeedsFullUpload = false
    let toneHasAny = false
    let toneSize = 260
    let toneFeather = 70
    let toneStrength = 35
    let toneBtn = null
    let toneRow = null
    let toneHint = null
    let dodgeBtn = null
    let burnBtn = null
    let toneSizeEl = null
    let toneSizeVal = null
    let toneFeatherEl = null
    let toneFeatherVal = null
    let toneStrengthEl = null
    let toneStrengthVal = null
    let toneUndoBtn = null
    let toneClearBtn = null

    let comparing = false
    let spaceDown = false
    let cmpDown = false
    let needRender = false
    let raf = 0
    let overlayRaf = 0

    const el = (id) => document.getElementById(id)
    const info = (msg) => { if (hook && hook.info) hook.info(msg) }
    const clamp = (v, a, b) => v < a ? a : (v > b ? b : v)

    function imgEl() { return el('img-single') }

    function castGainDeviation() {
        const g = castGain || [1, 1, 1]
        return Math.max(Math.abs(g[0] - 1), Math.abs(g[1] - 1), Math.abs(g[2] - 1))
    }

    function clarityAmountMix() {
        return clamp(clarityAmount, 0, 100) / 100
    }

    function castAmountMix() {
        return clamp(castAmount, 0, 100) / 100
    }

    function clarityHasEffect() {
        if (!(clarityAmountMix() > 0.001)) return false
        return !!(params.clarity || params.brightness || params.contrast ||
            params.saturation || params.temperature)
    }

    function castHasEffect() {
        return !!(castAmountMix() > 0.001 && castStrength > 0 && castGainDeviation() > 0.01)
    }

    function castRemoveHasEffect() {
        return !!(castAmountMix() > 0.001 &&
            REMOVE_KEYS.some(([k]) => Math.abs(castRemove[k]) > 0.01))
    }

    // 特殊模式的选区 HSL / 高光 / 纹理 / 降噪 / 曝光不经过第三行滑块，
    // 用户把基础滑块全归零时 hasEffect 仍要认为有内容，否则保存 / 应用会跳过这部分效果。
    const REGION_EFFECT_KEYS = [
        'blueSat', 'blueLight', 'blueFill', 'cyanSat', 'cyanLight',
        'greenSat', 'greenLight', 'yellowSat', 'yellowLight',
        'orangeSat', 'orangeLight', 'redSat', 'redLight',
        'blueHue', 'orangeHue', 'greenHue',
        'high', 'shadow', 'texture', 'nr', 'grad', 'exposure', 'highComp',
        'faceDodge', 'faceBurn', 'faceEye',
    ]

    function regionEffectsHasEffect() {
        if (!(clarityAmountMix() > 0.001) || !specialCfg() || !regionCanvas) return false
        const r = regionRecipe()
        if (!r) return false
        return REGION_EFFECT_KEYS.some((k) => Math.abs(r[k] || 0) > 0.0001)
    }

    function fxHasEffect() {
        return !!(fxId && FX_OPS[fxId] && fxAmount > 0)
    }

    function hasEffect() {
        return !!(clarityHasEffect() || regionEffectsHasEffect() || styleHasEffect() ||
            (lights.length && lightStrength > 0) ||
            castHasEffect() || castRemoveHasEffect() || toneHasAny || fxHasEffect())
    }

    // 用近中性像素的均值描述偏色方向，只用于状态提示（不参与渲染）
    function describeCast(m) {
        if (!m || !(m[0] + m[1] + m[2] > 1e-6)) return '基本中性'
        const mean = (m[0] + m[1] + m[2]) / 3
        const warm = (m[0] - m[2]) / mean
        const green = (m[1] - (m[0] + m[2]) / 2) / mean
        const parts = []
        if (Math.abs(warm) >= 0.12) parts.push(warm > 0 ? '偏暖' : '偏冷')
        if (Math.abs(green) >= 0.10 && Math.abs(green) > Math.abs(warm) * 0.5) {
            parts.push(green > 0 ? '偏绿' : '偏洋红')
        }
        return parts.length ? parts.join('、') : '基本中性'
    }

    // ===== 未保存提醒 =====
    // 调色结果只存在 shader / 蒙版里，关闭窗口前要让主进程知道还有没保存的改动。
    // 和液化 / 磨皮共用同一个标记，退出或保存后同步清掉。
    let unsavedReported = false
    function notifyUnsaved() {
        const dirty = !!(active && (touched || baseDirty))
        if (dirty === unsavedReported) return
        unsavedReported = dirty
        if (!hook || !hook.invoke) return
        try {
            const r = hook.invoke({ type: 'inpaint-unsaved', unsaved: dirty })
            if (r && typeof r.catch === 'function') r.catch(() => { /* 忽略 */ })
        } catch (e) { /* 忽略 */ }
    }

    // touched 的所有写入口都走这里，状态一变就同步给主进程，避免漏掉某条路径
    function setTouched(v) {
        touched = !!v
        notifyUnsaved()
    }

    // ===== 画布几何 =====
    function hideUnderlying(hide) {
        const img = imgEl()
        if (img) img.style.visibility = hide ? 'hidden' : ''
        const base = el('edit-base-canvas')
        if (base) base.style.visibility = hide ? 'hidden' : ''
    }

    function imageCssSize() {
        const img = imgEl()
        if (!img) return { w: 0, h: 0 }
        return {
            w: parseFloat(img.style.width) || img.clientWidth || 0,
            h: parseFloat(img.style.height) || img.clientHeight || 0,
        }
    }

    // 打光时把覆盖层在图片四周放大一圈，这样光源中心可以直接放到画面外；
    // 对称放大不会改变中心，所以和图片共用同一个 rotate / transform-origin。
    function syncOverlayGeometry() {
        if (!overlay) return
        const img = imgEl()
        if (!img) return
        overlay.style.transform = img.style.transform || ''
        const w = parseFloat(img.style.width) || 0
        const h = parseFloat(img.style.height) || 0
        if (lightMode && w > 0 && h > 0) {
            const mx = Math.round(w * LIGHT_MARGIN)
            const my = Math.round(h * LIGHT_MARGIN)
            overlay.style.left = ((parseFloat(img.style.left) || 0) - mx) + 'px'
            overlay.style.top = ((parseFloat(img.style.top) || 0) - my) + 'px'
            overlay.style.width = (w + mx * 2) + 'px'
            overlay.style.height = (h + my * 2) + 'px'
        } else {
            overlay.style.left = img.style.left
            overlay.style.top = img.style.top
            overlay.style.width = img.style.width
            overlay.style.height = img.style.height
        }
    }

    // 覆盖层里图片所占的矩形（覆盖层坐标）：打光时会比图片大一圈
    function overlayImageGeom() {
        const size = imageCssSize()
        const ow = overlay ? overlay.clientWidth : size.w
        const oh = overlay ? overlay.clientHeight : size.h
        return {
            iw: size.w,
            ih: size.h,
            ox: Math.max(0, (ow - size.w) / 2),
            oy: Math.max(0, (oh - size.h) / 2),
        }
    }

    // 覆盖层覆盖整张图片：打光 / 减弱蒙版在这里接收拖动，平时也用它
    // 支持「空格 + 拖动」平移，避免编辑时误触底下的翻页、拖拽逻辑。
    function updateOverlayState() {
        if (!overlay) return
        const hidden = !canvas || canvas.style.display === 'none'
        overlay.style.display = hidden ? 'none' : 'block'
        overlay.style.pointerEvents = (!hidden && enabled) ? 'auto' : 'none'
        if (hidden) overlay.style.cursor = ''
        else if (spaceDown) overlay.style.cursor = 'grab'
        else if (bodyEditing || maskMode || toneMode || (regionToolOpen && regionEditMode)) overlay.style.cursor = 'none'
        else if (lightMode || castPick) overlay.style.cursor = 'crosshair'
        else overlay.style.cursor = ''
    }

    function sync() {
        if (!active || !canvas) return
        const img = imgEl()
        if (!img) return
        ;['left', 'top', 'width', 'height', 'transform'].forEach((k) => {
            canvas.style[k] = img.style[k]
        })
        syncOverlayGeometry()
        const hide = img.style.display === 'none'
        canvas.style.display = hide ? 'none' : 'block'
        updateOverlayState()
        scheduleFrame()
    }

    // ===== 渲染 =====
    function lightUniform(L) {
        return {
            x: L.x, y: 1 - L.y, r: L.r,
            shape: L.shape | 0,
            kind: L.kind | 0,
            angle: L.angle | 0,
        }
    }

    function mode() {
        return MODES[gradeMode] || MODES.auto
    }

    function gradeStyle() {
        return STYLES[styleId] || STYLES.none
    }

    // 原图是否光照偏少（0..1）：用底图亮度 90% 分位判断，p90 ≤ 0.70 算暗图 / 光照少，
    // p90 ≥ 0.80 算亮度足够，中间 smoothstep 过渡。只给浮光跃金的自适应高光用。
    function styleDimFactor() {
        const p90 = (levels && typeof levels.p90 === 'number') ? levels.p90 : 1
        const t = clamp((0.80 - p90) / (0.80 - 0.70), 0, 1)
        return t * t * (3 - 2 * t)
    }

    function styleHasEffect() {
        return !!(styleId && styleId !== 'none' && STYLES[styleId])
    }

    // 通透模块是否正在使用（选了模式或滑块已有变化）。风格和通透是同级二选一：
    // 两者不会同时生效，想叠加时先点「应用」把一边压进底稿，再选另一边。
    function clarityActive() {
        return !!(gradeMode || clarityHasEffect() || regionEffectsHasEffect())
    }

    // ===== 特殊模式（天空 / 皮肤 / 水面）=====
    function specialCfg() {
        return SPECIAL_MODES[gradeMode] || null
    }

    function regionModule() {
        const c = specialCfg()
        return c ? root[c.module] : null
    }

    // 当前生效的类型：手动选的就用手动的，否则用检测结果
    function regionTypeKey() {
        const mod = regionModule()
        const recipes = mod && mod.recipes
        if (!recipes) return ''
        if (regionChoice !== 'auto' && recipes[regionChoice]) return regionChoice
        if (regionInfo && recipes[regionInfo.type]) return regionInfo.type
        return mod.defaultType || Object.keys(recipes)[0] || ''
    }

    function regionRecipe() {
        const mod = regionModule()
        if (!mod || !mod.recipe) return null
        return mod.recipe(regionTypeKey(), regionInfo)
    }

    function regionCoverageNow() {
        if (!regionCanvas || !root.GradeRegion) return regionInfo ? regionInfo.coverage : 0
        // 人体调整会改写 regionCanvas 里人体区域的数值，此时 regionInfo.coverage 还是
        // 自动检测时的旧覆盖率，必须直接统计最终选区画布
        if (!regionEdited && regionInfo && !regionBodyActive) return regionInfo.coverage
        return root.GradeRegion.coverageOf(regionCanvas)
    }

    // ===== 选区外边缘自动羽化 =====
    // 只羽化「选区 ↔ 非选区」这条外轮廓，选区内部多个笔迹交接 / 强弱变化保持原样：
    // 先算一张小半径模糊的蒙版，再算二值支撑（有选区 / 没选区）在窗口里的占比；
    // 只有靠近外轮廓（占比 < 0.95）的地方才混入模糊结果，深处（占比 1）原样保留。
    // 自动识别的边界和补选 / 去除、加强 / 减弱留下的边缘都会自动带上一点过渡，
    // 笔刷「羽化」调到 0 也不会出现硬切线，但内部不会越涂越糊。
    const REGION_FEATHER_RATIO = 0.006

    function regionFeatherRadius() {
        return Math.max(2, Math.round(Math.max(regionW, regionH) * REGION_FEATHER_RATIO))
    }

    // 单通道盒式模糊：横向 src → tmp，纵向 tmp → dst。用滑动窗口，复杂度 O(w·h)。
    function boxBlurChannel(src, dst, tmp, w, h, r) {
        for (let y = 0; y < h; y++) {
            const row = y * w
            let acc = 0
            let cnt = 0
            for (let x = -r; x <= r; x++) {
                if (x >= 0 && x < w) { acc += src[row + x]; cnt++ }
            }
            for (let x = 0; x < w; x++) {
                tmp[row + x] = cnt ? acc / cnt : 0
                const ox = x - r
                const ix = x + r + 1
                if (ox >= 0) { acc -= src[row + ox]; cnt-- }
                if (ix < w) { acc += src[row + ix]; cnt++ }
            }
        }
        for (let x = 0; x < w; x++) {
            let acc = 0
            let cnt = 0
            for (let y = -r; y <= r; y++) {
                if (y >= 0 && y < h) { acc += tmp[y * w + x]; cnt++ }
            }
            for (let y = 0; y < h; y++) {
                dst[y * w + x] = cnt ? acc / cnt : 0
                const oy = y - r
                const iy = y + r + 1
                if (oy >= 0) { acc -= tmp[oy * w + x]; cnt-- }
                if (iy < h) { acc += tmp[iy * w + x]; cnt++ }
            }
        }
    }

    // 重建羽化副本。可编辑蒙版 regionCanvas 本身不动：涂抹读取、撤销、覆盖率统计都用它。
    function refreshRegionFeather() {
        if (!regionCanvas || !regionCtx || !(regionW > 0 && regionH > 0)) {
            regionTexCanvas = null
            regionTexCtx = null
            regionFeatherImg = null
            return
        }
        const w = regionW
        const h = regionH
        const n = w * h
        if (!regionTexCanvas || regionTexCanvas.width !== w || regionTexCanvas.height !== h) {
            regionTexCanvas = document.createElement('canvas')
            regionTexCanvas.width = w
            regionTexCanvas.height = h
            regionTexCtx = regionTexCanvas.getContext('2d')
            regionFeatherImg = null
        }
        if (!regionTexCtx) { regionTexCanvas = null; return }
        if (!regionFeatherBuf || regionFeatherBuf.length !== n) {
            regionFeatherBuf = new Float32Array(n)
            regionFeatherTmp = new Float32Array(n)
            regionFeatherOut = new Float32Array(n)
            regionCoverBuf = new Float32Array(n)
        }
        if (!regionFeatherImg) regionFeatherImg = regionTexCtx.createImageData(w, h)
        if (!regionFeatherImg) { regionTexCanvas = null; return }
        let img = null
        try { img = regionCtx.getImageData(0, 0, w, h) } catch (e) { regionTexCanvas = null; return }
        const src = regionFeatherBuf
        const cover = regionCoverBuf
        const sd = img.data
        for (let k = 0; k < n; k++) {
            const v = sd[k * 4] / 255
            src[k] = v
            cover[k] = v > 0.02 ? 1 : 0
        }
        const r = regionFeatherRadius()
        boxBlurChannel(src, regionFeatherOut, regionFeatherTmp, w, h, r)
        // 二值支撑原地模糊：横向写 tmp，纵向读 tmp 写回 cover，不会和横向冲突
        boxBlurChannel(cover, cover, regionFeatherTmp, w, h, r)
        const out = regionFeatherOut
        const od = regionFeatherImg.data
        for (let k = 0; k < n; k++) {
            // cover ≈ 窗口里在选区内的比例：1 = 完全在内部（原样保留），
            // 0.55 以下 = 已经贴近外轮廓，用模糊结果做过渡。
            let t = (cover[k] - 0.55) / 0.4
            t = t <= 0 ? 0 : (t >= 1 ? 1 : t)
            const mixF = 1 - t * t * (3 - 2 * t)
            const v = src[k] + (out[k] - src[k]) * mixF
            const a = v <= 0 ? 0 : (v >= 1 ? 255 : (v * 255 + 0.5) | 0)
            const p = k * 4
            od[p] = a
            od[p + 1] = a
            od[p + 2] = a
            od[p + 3] = 255
        }
        try { regionTexCtx.putImageData(regionFeatherImg, 0, 0) } catch (e) { regionTexCanvas = null; return }
        invalidateRegionTexture()
    }

    // 上传 / 显示用哪张：正在涂抹时用清晰的蒙版（拖动实时跟手），
    // 松手后再换成羽化副本，只柔化外轮廓。
    function regionUploadCanvas() {
        // 人体边界笔刷拖动时直接显示最终选区 regionCanvas（拖动中不反复做外轮廓羽化，松手后再刷新）
        return (regionStroke || (bodyEditing && bodyTarget === 'region' && bodyStroke) || !regionTexCanvas)
            ? regionCanvas : regionTexCanvas
    }

    // 可编辑选区固定长边 512：比自动检测的 256px 细一些，手动补选 / 去除的边缘更自然，
    // 又不会像原图分辨率那样占内存。自动结果先放大铺进去，之后所有笔迹都画在这张画布上。
    function prepareRegionCanvas(autoCanvas) {
        const sw = source && source.width ? source.width : 1
        const sh = source && source.height ? source.height : 1
        const sc = Math.min(1, 512 / Math.max(1, sw, sh))
        const w = Math.max(1, Math.round(sw * sc))
        const h = Math.max(1, Math.round(sh * sc))
        regionW = w
        regionH = h
        regionCanvas = document.createElement('canvas')
        regionCanvas.width = w
        regionCanvas.height = h
        regionCtx = regionCanvas.getContext('2d', { willReadFrequently: true })
        regionCtx.fillStyle = '#000'
        regionCtx.fillRect(0, 0, w, h)
        if (autoCanvas) {
            regionCtx.imageSmoothingEnabled = true
            regionCtx.imageSmoothingQuality = 'high'
            regionCtx.drawImage(autoCanvas, 0, 0, autoCanvas.width, autoCanvas.height, 0, 0, w, h)
        }
        regionAutoCanvas = document.createElement('canvas')
        regionAutoCanvas.width = w
        regionAutoCanvas.height = h
        regionAutoCanvas.getContext('2d').drawImage(regionCanvas, 0, 0)
        regionUndo = []
        regionEdited = false
        refreshRegionFeather()
    }

    function resetRegionState() {
        regionToken++
        if (bodyEditing && bodyTarget === 'region') {
            bodyEditing = false
            bodyTarget = ''
            bodyStroke = null
            bodyCursorNorm = null
            bodyUndo = []
            bodyView = false
            cancelBodyDetection()
        }
        resetRegionBodyLayer()
        regionSelStrength = 100
        regionInfo = null
        regionCanvas = null
        regionAutoCanvas = null
        regionFaceFx = null
        regionCtx = null
        regionTexCanvas = null
        regionTexCtx = null
        regionFeatherImg = null
        regionW = 0
        regionH = 0
        regionChoice = 'auto'
        regionEdited = false
        regionParamsDirty = false
        regionUndo = []
        regionStroke = null
        regionCursorNorm = null
        regionEditMode = null
        regionView = false
        try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
    }

    // 重新检测：底图变化（进入 / 应用）后调用；失败时留一张空选区，仍可用手动笔刷补。
    function detectRegion() {
        if (bodyEditing && bodyTarget === 'region') finishBodyEditing(true)
        resetRegionBodyLayer()
        regionSelStrength = 100
        if (regionSelStrengthEl) regionSelStrengthEl.value = '100'
        if (regionSelStrengthVal) regionSelStrengthVal.textContent = '100'
        const mod = regionModule()
        regionToken++
        const token = regionToken
        regionInfo = null
        regionCanvas = null
        regionAutoCanvas = null
        regionFaceFx = null
        regionCtx = null
        regionW = 0
        regionH = 0
        regionEdited = false
        regionUndo = []
        regionStroke = null
        regionCursorNorm = null
        if (mod && source) {
            try { regionInfo = mod.detect(source) } catch (e) { regionInfo = null }
        }
        regionFaceFx = (regionInfo && regionInfo.faceFx) || null
        prepareRegionCanvas(regionInfo && regionInfo.canvas ? regionInfo.canvas : null)
        try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
        // 异步精修（目前皮肤可选，占位保证以后接人物蒙版不改进主流程）
        if (mod && mod.refine && source) {
            const base = regionInfo
            try {
                Promise.resolve(mod.refine(source, base, (msg) => {
                    if (active && regionToken === token && gradeMode) setStatus(msg)
                })).then((info) => {
                    if (!active || regionToken !== token || regionEdited || regionBodyActive ||
                        (bodyEditing && bodyTarget === 'region')) return
                    // 模型失败 / 没检到：把状态从「正在识别…」恢复成普通选区提示
                    if (!info || !info.canvas) { updateRegionStatus(); return }
                    const oldType = base && base.type
                    regionInfo = info
                    regionFaceFx = info.faceFx || null
                    // 自动类型是用颜色蒙版估的；模型蒙版更准，如果类型变了就同步重套一次配方，
                    // 让滑块和实际效果保持一致。用户已经手动动过滑块时保留旧类型，避免滑块和配方打架。
                    if (regionChoice === 'auto' && info.type && oldType && info.type !== oldType) {
                        if (regionParamsDirty) {
                            info.type = oldType
                        } else {
                            applyRegionRecipe(regionRecipe())
                            syncUi()
                            updateClarityUi()
                        }
                    }
                    prepareRegionCanvas(info.canvas)
                    try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
                    // 模型精修可能在保存之后才回来：画面已经和刚保存的文件不同，
                    // 重新算作有改动，切换模式时仍会正常确认。
                    setTouched(hasEffect())
                    updateSpecialUi()
                    updateRegionUi()
                    updateRegionStatus()
                    scheduleFrame()
                }).catch(() => {
                    if (active && regionToken === token) updateRegionStatus()
                })
            } catch (e) { /* 忽略 */ }
        }
    }

    function uniforms() {
        // 打光位置：界面用左上角原点，纹理 uv 的 y 向上，这里顺手翻转
        const list = []
        for (const L of lights) list.push(lightUniform(L))
        // 去偏色：自动强度控制白平衡校正幅度；总强度再统一缩放自动中和与手动去色
        const ca = castAmountMix()
        const ga = clarityAmountMix()
        const wbMix = clamp(castStrength, 0, 100) / 100 * ca
        const g = castGain || [1, 1, 1]
        const wb = [
            1 + (g[0] - 1) * wbMix,
            1 + (g[1] - 1) * wbMix,
            1 + (g[2] - 1) * wbMix,
        ]
        const remA = [
            clamp(castRemove.R, -100, 100) / 100 * ca,
            clamp(castRemove.G, -100, 100) / 100 * ca,
            clamp(castRemove.B, -100, 100) / 100 * ca,
        ]
        const remB = [
            clamp(castRemove.C, -100, 100) / 100 * ca,
            clamp(castRemove.M, -100, 100) / 100 * ca,
            clamp(castRemove.Y, -100, 100) / 100 * ca,
        ]
        const cfg = specialCfg()
        const special = cfg ? regionRecipe() : null
        const specialOn = !!special
        // 特殊模式的 HSL / 高光 / 纹理 / 降噪 / 曝光也属于「通透」这一组，
        // 同样按总强度缩放：否则总强度只剩几个基础滑块在变，配方里的橙色调、
        // 压高光、降噪这些主力效果完全不受影响，皮肤模式下几乎看不出区别。
        const sa = specialOn ? ga : 0
        // 选区画布总是存在（没有自动结果时是一张全黑）；skyOn 打开后 shader 用蒙版
        // 权重缩放效果，全黑就等于选区外全部不动，手动补选后立刻生效。
        const skyOn = !!(cfg && regionCanvas)
        return {
            blacks: clamp(params.blacks, 0, 100) / 100,
            whites: clamp(params.whites, 0, 100) / 100,
            curve: clamp(params.curve, 0, 100) / 100,
            clarity: clamp(params.clarity, 0, 100) / 100 * ga,
            bright: clamp(params.brightness, -100, 100) / 100 * ga,
            contrast: clamp(params.contrast, -100, 100) / 100 * ga,
            sat: clamp(params.saturation, -100, 100) / 100 * ga,
            temp: clamp(params.temperature, -100, 100) / 100 * ga,
            black: levels.black,
            white: levels.white,
            haze: levels.haze || 0,
            local: special ? special.local : mode().local,
            dehaze: special ? special.dehaze : mode().dehaze,
            vib: special ? special.vib : mode().vib,
            skin: special ? 0 : mode().skin,
            // 特殊模式：选区蒙版 + 各方案自己的 HSL / 高光 / 纹理 / 降噪 / 渐变曝光
            skyOn,
            skyStrength: specialCfg() ? clamp(regionSelStrength, 0, 100) / 100 : 1,
            skyView: regionView ? 1 : 0,
            skyCanvas: regionUploadCanvas(),
            // 皮肤模式的面部立体光 / 眼睛辅助图（其他模式为 null，shader 不采样）
            faceFxCanvas: regionFaceFx,
            faceFxOn: !!(specialOn && regionFaceFx),
            faceDodge: specialOn ? (special.faceDodge || 0) * sa : 0,
            faceBurn: specialOn ? (special.faceBurn || 0) * sa : 0,
            faceEye: specialOn ? (special.faceEye || 0) * sa : 0,
            skyBlueSat: specialOn ? (special.blueSat || 0) / 100 * sa : 0,
            skyBlueLight: specialOn ? (special.blueLight || 0) / 100 * sa : 0,
            skyBlueFill: specialOn ? (special.blueFill || 0) / 100 * sa : 0,
            regCyanSat: specialOn ? (special.cyanSat || 0) / 100 * sa : 0,
            regCyanLight: specialOn ? (special.cyanLight || 0) / 100 * sa : 0,
            regGreenSat: specialOn ? (special.greenSat || 0) / 100 * sa : 0,
            regGreenLight: specialOn ? (special.greenLight || 0) / 100 * sa : 0,
            regYellowSat: specialOn ? (special.yellowSat || 0) / 100 * sa : 0,
            regYellowLight: specialOn ? (special.yellowLight || 0) / 100 * sa : 0,
            regOrangeSat: specialOn ? (special.orangeSat || 0) / 100 * sa : 0,
            regOrangeLight: specialOn ? (special.orangeLight || 0) / 100 * sa : 0,
            regRedSat: specialOn ? (special.redSat || 0) / 100 * sa : 0,
            regRedLight: specialOn ? (special.redLight || 0) / 100 * sa : 0,
            regBlueHue: specialOn ? (special.blueHue || 0) * sa : 0,
            regOrangeHue: specialOn ? (special.orangeHue || 0) * sa : 0,
            regGreenHue: specialOn ? (special.greenHue || 0) * sa : 0,
            regHigh: specialOn ? (special.high || 0) / 100 * sa : 0,
            regShadow: specialOn ? (special.shadow || 0) / 100 * sa : 0,
            regTexture: specialOn ? (special.texture || 0) / 100 * sa : 0,
            regNr: specialOn ? (special.nr || 0) * sa : 0,
            regGrad: specialOn ? (special.grad || 0) / 100 * sa : 0,
            skyExposure: specialOn ? (special.exposure || 0) / 100 * sa : 0,
            skyHighComp: specialOn ? (special.highComp || 0) * sa : 0,
            // 调色风格层（在 shader 里按 gw 作用，普通模式全图、特殊模式只作用在选区内）
            styleOn: styleHasEffect(),
            styleGold: styleHasEffect() && gradeStyle().gold ? 1 : 0,
            // 浮光跃金：按原图亮度 p90 判断光照是否偏少——p90 ≤ 0.70 全量补高光，
            // ≥ 0.80（原图本身够亮）不额外补，中间平滑过渡，避免亮图高光过曝
            styleDim: (styleHasEffect() && gradeStyle().gold) ? styleDimFactor() : 0,
            styleValue: styleHasEffect() ? (gradeStyle().value || 0) : 0,
            styleBright: styleHasEffect() ? (gradeStyle().bright || 0) : 0,
            styleTemp: styleHasEffect() ? (gradeStyle().temp || 0) : 0,
            styleTint: styleHasEffect() ? (gradeStyle().tint || 0) : 0,
            styleSat: styleHasEffect() ? (gradeStyle().sat || 0) : 0,
            styleContrast: styleHasEffect() ? (gradeStyle().contrast || 0) : 0,
            styleFade: styleHasEffect() ? (gradeStyle().fade || 0) : 0,
            styleShadow: styleHasEffect() ? (gradeStyle().shadow || [0, 0, 0]) : [0, 0, 0],
            styleHigh: styleHasEffect() ? (gradeStyle().high || [0, 0, 0]) : [0, 0, 0],
            styleGreen: styleHasEffect() ? (gradeStyle().green || 0) : 0,
            styleBlueHue: styleHasEffect() ? (gradeStyle().blueHue || 0) : 0,
            styleBlueSat: styleHasEffect() ? (gradeStyle().blueSat || 0) : 0,
            styleCyan: styleHasEffect() ? (gradeStyle().cyan || 0) : 0,
            styleWarm: styleHasEffect() ? (gradeStyle().warm || 0) : 0,
            styleClarity: styleHasEffect() ? (gradeStyle().clarity || 0) : 0,
            styleHighlight: styleHasEffect() ? (gradeStyle().highlight || 0) : 0,
            styleSharpen: styleHasEffect() ? (gradeStyle().sharpen || 0) : 0,
            stylePostBright: styleHasEffect() ? (gradeStyle().postBright || 0) : 0,
            compare: (comparing || spaceDown || cmpDown) ? 1 : 0,
            wbOn: castHasEffect(),
            wb,
            remOn: castRemoveHasEffect(),
            remA,
            remB,
            fxType: fxHasEffect() ? (FX_OPS[fxId].id | 0) : 0,
            fxAmt: fxHasEffect() ? clamp(fxAmount, 0, 100) / 100 : 0,
            lights: list,
            lightStrength: clamp(lightStrength, 0, 100) / 100,
            lightTemp: clamp(lightTemp, -100, 100) / 100,
            lightEdge: clamp(lightEdge, 0, 100) / 100,
            maskOn: !!maskPainted,
            // 普通 / 风格模式的人体选区编辑在覆盖层上用 2D 实时叠加绘制，避免拖动时频繁重传整张蒙版
            maskView: !!maskView && !(bodyEditing && bodyTarget === 'mask'),
            toneOn: !!toneHasAny,
        }
    }

    function flush() {
        raf = 0
        if (!active || !gl || !canvas) return
        const w = canvas.clientWidth
        const h = canvas.clientHeight
        if (!(w > 0 && h > 0)) return
        flushMaskUpload()
        flushToneUpload()
        const dpr = window.devicePixelRatio || 1
        let bw = Math.max(1, Math.round(w * dpr))
        let bh = Math.max(1, Math.round(h * dpr))
        const over = Math.sqrt(MAX_PIXELS / (bw * bh))
        if (over < 1) {
            bw = Math.max(1, Math.round(bw * over))
            bh = Math.max(1, Math.round(bh * over))
        }
        try {
            gl.render(bw, bh, uniforms())
        } catch (e) { /* 绘制失败时保留上一帧 */ }
        drawOverlay()
    }

    function scheduleFrame() {
        needRender = true
        if (raf) return
        raf = requestAnimationFrame(flush)
    }

    // 只重画笔刷圈 / 光源范围：移动鼠标但没落笔时不必重跑整条调色 shader
    function scheduleOverlay() {
        if (overlayRaf) return
        overlayRaf = requestAnimationFrame(() => {
            overlayRaf = 0
            drawOverlay()
        })
    }

    function refreshCompare() {
        if (cmpBtn) cmpBtn.classList.toggle('on', !!(comparing || spaceDown || cmpDown))
        scheduleFrame()
    }

    // ===== 打光 =====
    // 打光范围画在跟随图片的覆盖层上：画布与 #img-single 同一套 CSS 变换，
    // 所以本地坐标里画形状，旋转后自然跟着图片转，指针位置用 normFromClient 反算。
    function addLightPath(ctx, cx, cy, r, shape, angle) {
        ctx.beginPath()
        if (shape === 1) {
            ctx.ellipse(cx, cy, r, r / 1.38, angle, 0, Math.PI * 2)
        } else if (shape === 2) {
            ctx.ellipse(cx, cy, r, r / 2.9, angle, 0, Math.PI * 2)
        } else if (shape === 3) {
            const half = 0.62
            ctx.moveTo(cx, cy)
            ctx.arc(cx, cy, r, angle - half, angle + half)
            ctx.closePath()
        } else {
            ctx.arc(cx, cy, r, 0, Math.PI * 2)
        }
    }

    function drawLight(ctx, L, ox, oy, iw, ih, mode) {
        const cx = ox + L.x * iw
        const cy = oy + L.y * ih
        const r = Math.max(1, L.r * iw)
        const angle = (L.angle | 0) * Math.PI / 180
        const pending = mode === 'pending'
        const selected = mode === 'selected'
        addLightPath(ctx, cx, cy, r, L.shape | 0, angle)
        ctx.lineWidth = pending || selected ? 2 : 1.3
        ctx.strokeStyle = pending
            ? 'rgba(255, 236, 120, 0.98)'
            : (selected ? 'rgba(255, 196, 64, 0.98)' : 'rgba(255, 255, 255, 0.82)')
        ctx.setLineDash(pending || selected ? [] : [5, 4])
        ctx.stroke()
        ctx.setLineDash([])
        // 中心点：亮起表示可以直接拖走（可以拖到画面外）
        ctx.beginPath()
        ctx.arc(cx, cy, pending || selected ? 4 : 3, 0, Math.PI * 2)
        ctx.fillStyle = pending
            ? 'rgba(255, 236, 120, 1)'
            : (selected ? 'rgba(255, 196, 64, 1)' : 'rgba(255, 255, 255, 0.9)')
        ctx.fill()
    }

    function drawOverlay() {
        if (!active || !overlay || overlay.style.display === 'none') return
        const w = overlay.clientWidth
        const h = overlay.clientHeight
        if (!(w > 0 && h > 0)) return
        const dpr = window.devicePixelRatio || 1
        let bw = Math.max(1, Math.round(w * dpr))
        let bh = Math.max(1, Math.round(h * dpr))
        const over = Math.sqrt(MAX_PIXELS / (bw * bh))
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
        const geom = overlayImageGeom()
        // 普通 / 风格模式下的人体选区编辑：在覆盖层上实时叠加红色选区，
        // 不需要每落一个笔刷点就重算并重传整张效果蒙版
        if (bodyEditing && bodyTarget === 'mask' && bodyView) drawBodyOverlay(ctx, geom)
        if (bodyEditing && bodyTarget === 'region' && regionView) drawRegionBodyBoundary(ctx, geom)
        if (lightMode && geom.iw > 0 && geom.ih > 0) {
            for (let i = 0; i < lights.length; i++) {
                drawLight(ctx, lights[i], geom.ox, geom.oy, geom.iw, geom.ih,
                    i === selectedLight ? 'selected' : 'idle')
            }
        }

        // 去偏色的吸管取样点：留一个十字圈，方便确认校正依据的位置
        if (castAnchor && castManual && geom.iw > 0 && geom.ih > 0) {
            const x = geom.ox + castAnchor.nu * geom.iw
            const y = geom.oy + castAnchor.nv * geom.ih
            ctx.beginPath()
            ctx.arc(x, y, 7, 0, Math.PI * 2)
            ctx.lineWidth = 1.6
            ctx.strokeStyle = 'rgba(90, 220, 255, 0.98)'
            ctx.stroke()
            ctx.beginPath()
            ctx.moveTo(x - 11, y); ctx.lineTo(x - 4, y)
            ctx.moveTo(x + 4, y); ctx.lineTo(x + 11, y)
            ctx.moveTo(x, y - 11); ctx.lineTo(x, y - 4)
            ctx.moveTo(x, y + 4); ctx.lineTo(x, y + 11)
            ctx.lineWidth = 1.2
            ctx.strokeStyle = 'rgba(90, 220, 255, 0.98)'
            ctx.stroke()
        }

        // 提亮 / 压暗笔刷圈：橙色提亮、蓝色压暗，和蒙版笔刷区分开
        if (toneMode && toneCursorNorm && !spaceDown && !overlayPan) {
            const x = geom.ox + toneCursorNorm.nu * geom.iw
            const y = geom.oy + toneCursorNorm.nv * geom.ih
            const scale = W > 0 ? geom.iw / W : 1
            const r = Math.max(3, toneSize * 0.5 * scale)
            const inner = Math.max(1, featherInner(r, toneFeather))
            const mode = toneStroke ? toneStroke.mode : effectiveToneMode()
            const color = mode === 'darken' ? 'rgba(120, 190, 255, 0.98)' : 'rgba(255, 220, 120, 0.98)'
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 3
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 1.4
            ctx.strokeStyle = color
            ctx.stroke()
            if (inner > 1 && inner < r - 0.5) {
                ctx.beginPath()
                ctx.arc(x, y, inner, 0, Math.PI * 2)
                ctx.lineWidth = 1
                ctx.setLineDash([3, 3])
                ctx.strokeStyle = color.replace('0.98', '0.55')
                ctx.stroke()
                ctx.setLineDash([])
            }
            ctx.beginPath()
            ctx.arc(x, y, 2, 0, Math.PI * 2)
            ctx.fillStyle = color
            ctx.fill()
        }

        // 减弱 / 加强 / 均匀笔刷圈：外圈是笔刷范围，内圈是羽化起点，颜色区分当前是哪种涂抹
        if (maskMode && maskCursorNorm && !spaceDown && !overlayPan) {
            const x = geom.ox + maskCursorNorm.nu * geom.iw
            const y = geom.oy + maskCursorNorm.nv * geom.ih
            const scale = W > 0 ? geom.iw / W : 1
            const r = Math.max(3, brushSize * 0.5 * scale)
            const inner = Math.max(1, featherInner(r, brushFeather))
            const mode = maskStroke ? maskStroke.mode : effectiveMaskMode()
            const color = mode === 'even'
                ? 'rgba(150, 240, 140, 0.98)'
                : (mode === 'strengthen' ? 'rgba(110, 220, 255, 0.98)' : 'rgba(255, 170, 70, 0.98)')
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 3
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 1.4
            ctx.strokeStyle = color
            ctx.stroke()
            if (inner > 1 && inner < r - 0.5) {
                ctx.beginPath()
                ctx.arc(x, y, inner, 0, Math.PI * 2)
                ctx.lineWidth = 1
                ctx.setLineDash([3, 3])
                ctx.strokeStyle = color.replace('0.98', '0.55')
                ctx.stroke()
                ctx.setLineDash([])
            }
            ctx.beginPath()
            ctx.arc(x, y, 2, 0, Math.PI * 2)
            ctx.fillStyle = color
            ctx.fill()
        }

        // 特殊模式选区笔刷圈：绿色补选、红色去除、蓝色加强、橙色减弱
        if (regionToolOpen && regionEditMode && regionCursorNorm && !spaceDown && !overlayPan) {
            const x = geom.ox + regionCursorNorm.nu * geom.iw
            const y = geom.oy + regionCursorNorm.nv * geom.ih
            const scale = W > 0 ? geom.iw / W : 1
            const r = Math.max(3, regionBrushSize * 0.5 * scale)
            const inner = Math.max(1, featherInner(r, regionBrushFeather))
            const mode = effectiveRegionMode() || regionEditMode
            const color = mode === 'erase'
                ? 'rgba(255, 120, 110, 0.98)'
                : (mode === 'strengthen'
                    ? 'rgba(110, 220, 255, 0.98)'
                    : (mode === 'weaken'
                        ? 'rgba(255, 170, 70, 0.98)'
                        : (mode === 'even'
                            ? 'rgba(150, 240, 140, 0.98)'
                            : 'rgba(110, 240, 140, 0.98)')))
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 3
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 1.4
            ctx.strokeStyle = color
            ctx.stroke()
            if (inner > 1 && inner < r - 0.5) {
                ctx.beginPath()
                ctx.arc(x, y, inner, 0, Math.PI * 2)
                ctx.lineWidth = 1
                ctx.setLineDash([3, 3])
                ctx.strokeStyle = color.replace('0.98', '0.55')
                ctx.stroke()
                ctx.setLineDash([])
            }
            ctx.beginPath()
            ctx.arc(x, y, 2, 0, Math.PI * 2)
            ctx.fillStyle = color
            ctx.fill()
        }

        // 人体选区边界笔刷圈：补选绿、去除红，Shift 临时反向
        if (bodyEditing && bodyCursorNorm && !spaceDown && !overlayPan) {
            const x = geom.ox + bodyCursorNorm.nu * geom.iw
            const y = geom.oy + bodyCursorNorm.nv * geom.ih
            const scale = W > 0 ? geom.iw / W : 1
            const r = Math.max(3, bodyBrushSize * 0.5 * scale)
            const inner = Math.max(1, featherInner(r, bodyBrushFeather))
            const mode = effectiveBodyMode()
            const color = mode === 'erase' ? 'rgba(255, 120, 110, 0.98)' : 'rgba(110, 240, 140, 0.98)'
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 3
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(x, y, r, 0, Math.PI * 2)
            ctx.lineWidth = 1.4
            ctx.strokeStyle = color
            ctx.stroke()
            if (inner > 1 && inner < r - 0.5) {
                ctx.beginPath()
                ctx.arc(x, y, inner, 0, Math.PI * 2)
                ctx.lineWidth = 1
                ctx.setLineDash([3, 3])
                ctx.strokeStyle = color.replace('0.98', '0.55')
                ctx.stroke()
                ctx.setLineDash([])
            }
            ctx.beginPath()
            ctx.arc(x, y, 2, 0, Math.PI * 2)
            ctx.fillStyle = color
            ctx.fill()
        }
    }

    function syncLightControls() {
        if (lightKindEl) lightKindEl.value = String(lightKind)
        if (lightShapeEl) lightShapeEl.value = String(lightShape)
        if (lightEdgeEl) lightEdgeEl.value = String(lightEdge)
        if (lightEdgeVal) lightEdgeVal.textContent = String(lightEdge)
        if (lightAngleEl) lightAngleEl.value = String(lightAngle)
        if (lightAngleVal) lightAngleVal.textContent = lightAngle + '°'
        if (lightAngleEl) lightAngleEl.disabled = (lightShape === 0)
    }

    function updateLightUi() {
        if (lightBtn) {
            lightBtn.classList.toggle('on', lightMode)
            lightBtn.setAttribute('aria-pressed', lightMode ? 'true' : 'false')
        }
        syncLightControls()
        if (lightRow) lightRow.classList.toggle('hidden', !lightMode)
        if (lightAddBtn) {
            lightAddBtn.disabled = lights.length >= LIGHT_MAX
            lightAddBtn.title = lights.length >= LIGHT_MAX
                ? ('最多 ' + LIGHT_MAX + ' 个光源，先撤销或清除一个')
                : '添加一个光源（默认在画面中央），添加后拖动光源可移动位置、拖外圈调范围；也可按住 Ctrl 点击画面在该处新增光源'
        }
    }

    function selectLight(i) {
        selectedLight = (i >= 0 && i < lights.length) ? i : -1
        const L = lights[selectedLight]
        if (L) {
            lightKind = L.kind | 0
            lightShape = L.shape | 0
            lightAngle = L.angle | 0
        }
        updateLightUi()
        scheduleFrame()
    }

    function setLightKind(v) {
        lightKind = clamp(Math.round(v), 0, 3)
        const L = lights[selectedLight]
        if (L) { L.kind = lightKind; setTouched(true) }
        updateLightUi()
        scheduleFrame()
        setStatus(['柔光：边缘平滑过渡', '均匀：整片亮度一致，只在外圈收边',
            '聚光：中心集中，适合眼神光 / 局部强调', '丁达尔光：放射状光束，适合窗光 / 顶光'][lightKind])
    }

    function setLightShape(v) {
        lightShape = clamp(Math.round(v), 0, 3)
        const L = lights[selectedLight]
        if (L) { L.shape = lightShape; setTouched(true) }
        updateLightUi()
        scheduleFrame()
        setStatus(['圆形：最通用的面光', '伞形灯：横向椭圆，像撑开的柔光伞',
            '条形灯：细长灯条，适合轮廓光 / 侧逆光', '扇形光：从光源中心展开的光锥'][lightShape])
    }

    function setLightEdge(v) {
        lightEdge = clamp(Math.round(v), 0, 100)
        if (lightEdgeEl) lightEdgeEl.value = String(lightEdge)
        if (lightEdgeVal) lightEdgeVal.textContent = String(lightEdge)
        setTouched(hasEffect())
        scheduleFrame()
        setStatus('光边 ' + lightEdge + (lightEdge < 30 ? '：边缘较实' : (lightEdge > 75 ? '：非常柔和' : '')))
    }

    function setLightAngle(v) {
        lightAngle = clamp(Math.round(v), 0, 180)
        const L = lights[selectedLight]
        if (L) { L.angle = lightAngle; setTouched(true) }
        updateLightUi()
        scheduleFrame()
        setStatus('光源角度 ' + lightAngle + '°')
    }

    function setLightMode(on) {
        if (!active) return
        const next = !!on
        if (next && bodyEditing) finishBodyEditing(true)
        if (next && (maskMode || maskView)) {
            if (maskStroke) endMaskStroke()
            maskMode = null
            maskView = false
            maskLastPoint = null
            maskCursorNorm = null
            updateMaskUi()
        }
        if (next && toneMode) setToneMode(null)
        if (next) setClarityOpen(false)
        if (next) closeCastRow()
        if (next) closeFxRow()
        if (next) {
            if (regionToolOpen) setRegionTool(false)
            if (regionView) setRegionView(false)
        }
        lightMode = next
        lightDrag = null
        updateOverlayState()
        syncOverlayGeometry()
        updateLightUi()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        setStatus(lightMode
            ? '打光：点「添加光源」或按住 Ctrl 点击画面添加；拖动光源移动，拖外圈调范围；B 关闭'
            : '已关闭打光；光源效果保留，点「打光」可继续添加或调整')
    }

    function clearLights() {
        lights = []
        lightDrag = null
        selectedLight = -1
        setTouched(hasEffect())
        updateLightUi()
        if (!lightMode && lightRow) lightRow.classList.add('hidden')
        updateBarMetrics()
        scheduleFrame()
        setStatus('已清除全部光源')
    }

    function undoLight() {
        if (!lights.length) return
        lights.pop()
        selectedLight = Math.min(selectedLight, lights.length - 1)
        lightDrag = null
        setTouched(hasEffect())
        updateLightUi()
        if (!lightMode && !lights.length && lightRow) lightRow.classList.add('hidden')
        updateBarMetrics()
        scheduleFrame()
        setStatus(lights.length ? ('已撤销一个光源，还剩 ' + lights.length + ' 个') : '已撤销最后一个光源')
    }

    // 在指定归一化位置新增一个光源并选中（默认半径 LIGHT_DEFAULT_R）
    function addLightAt(x, y) {
        if (lights.length >= LIGHT_MAX) {
            info('最多 ' + LIGHT_MAX + ' 个光源，先点「清除光」或撤销一个')
            return null
        }
        const L = {
            x: clamp(x, -LIGHT_MARGIN, 1 + LIGHT_MARGIN),
            y: clamp(y, -LIGHT_MARGIN, 1 + LIGHT_MARGIN),
            r: LIGHT_DEFAULT_R,
            shape: lightShape,
            kind: lightKind,
            angle: lightAngle,
        }
        lights.push(L)
        selectedLight = lights.length - 1
        setTouched(true)
        selectLight(selectedLight)
        setStatus('已加光源 ' + lights.length + ' / ' + LIGHT_MAX + '：拖动移动，拖外圈调范围；Ctrl+点击再加，Delete 删除选中')
        return L
    }

    // 点「添加光源」：默认放在画面中央；中央附近已有光源时错开一点，避免完全重叠
    function addLightCentered() {
        if (!active || !lightMode) return
        const spots = [[0.5, 0.5], [0.62, 0.58], [0.38, 0.58], [0.5, 0.38]]
        let x = 0.5, y = 0.5
        for (let i = 0; i < spots.length; i++) {
            const sx = spots[i][0], sy = spots[i][1]
            if (!lights.some((L) => Math.abs(L.x - sx) < 0.06 && Math.abs(L.y - sy) < 0.06)) {
                x = sx; y = sy
                break
            }
        }
        addLightAt(x, y)
    }

    // 删除当前选中的光源（Delete / Backspace）；删完自动选中相邻的一个，方便连续调整
    function deleteSelectedLight() {
        if (!lights.length || selectedLight < 0 || selectedLight >= lights.length) return false
        const i = selectedLight
        lights.splice(i, 1)
        lightDrag = null
        setTouched(hasEffect())
        selectLight(lights.length ? Math.min(i, lights.length - 1) : -1)
        setStatus(lights.length ? ('已删除选中光源，还剩 ' + lights.length + ' 个') : '已删除最后一个光源')
        return true
    }

    function normFromClient(e) {
        if (!hook || !hook.normFromClient) return null
        try { return hook.normFromClient(e.clientX, e.clientY) } catch (err) { return null }
    }

    // 打光用不裁切的坐标：中心可以在图片外
    function normFreeFromClient(e) {
        if (hook && hook.normFromClientFree) {
            try {
                const p = hook.normFromClientFree(e.clientX, e.clientY)
                if (p) return p
            } catch (err) { /* 忽略，退回裁切版本 */ }
        }
        return normFromClient(e)
    }

    // 指针到光源中心的距离（CSS 像素）与把指针当作半径时的归一化半径
    function lightMetrics(p, L) {
        const size = imageCssSize()
        const dx = (p.nu - L.x) * size.w
        const dy = (p.nv - L.y) * size.h
        const dist = Math.sqrt(dx * dx + dy * dy)
        const rx = p.nu - L.x
        const ry = (p.nv - L.y) * (H > 0 ? H / W : 1)
        return { dist, radius: Math.sqrt(rx * rx + ry * ry), w: size.w, h: size.h }
    }

    // 命中测试按光源实际形状（圆形 / 椭圆伞形 / 条形 / 扇形）和角度判断：
    // 中心附近可直接拖动，形状内部可拖动移动，靠近轮廓 10px 内拖动改范围。
    function lightHitInfo(p, L) {
        const size = imageCssSize()
        const dx = (p.nu - L.x) * size.w
        const dy = (p.nv - L.y) * size.h
        const dist = Math.sqrt(dx * dx + dy * dy)
        const rpx = L.r * size.w
        if (dist <= Math.max(10, rpx * 0.14)) return { center: true, body: true, edge: 0 }
        const ang = (L.angle | 0) * Math.PI / 180
        const ca = Math.cos(ang), sa = Math.sin(ang)
        const lx = dx * ca + dy * sa
        const ly = -dx * sa + dy * ca
        const shape = L.shape | 0
        if (shape === 3) {
            const half = 0.62
            const ad = Math.abs(Math.atan2(ly, lx))
            const inside = dist <= rpx && ad <= half
            const side = inside ? dist * Math.sin(Math.max(0, half - ad)) : dist * Math.min(1, Math.abs(ad - half))
            const edgePx = Math.min(Math.abs(dist - rpx), side)
            return { center: false, body: inside, edge: edgePx }
        }
        const rx = Math.max(1, rpx)
        const ry = Math.max(1, shape === 1 ? rpx / 1.38 : (shape === 2 ? rpx / 2.9 : rpx))
        const m = Math.sqrt((lx / rx) * (lx / rx) + (ly / ry) * (ly / ry))
        const edgePx = Math.abs(m - 1) * Math.min(rx, ry)
        return { center: false, body: m <= 1, edge: edgePx }
    }

    function hitLight(p) {
        let ring = null
        let body = null
        const sizeW = imageCssSize().w
        for (let i = lights.length - 1; i >= 0; i--) {
            const L = lights[i]
            const h = lightHitInfo(p, L)
            if (h.center) return { index: i, mode: 'move' }
            if (!ring && L.r * sizeW > 12 && h.edge <= 10) ring = { index: i, mode: 'resize' }
            if (!body && h.body) body = { index: i, mode: 'move' }
        }
        return ring || body
    }

    function updateLightHoverCursor(e) {
        if (!overlay || !lightMode) return
        if (overlayPan || lightDrag) return
        if (e && (e.ctrlKey || e.metaKey)) {
            overlay.style.cursor = 'copy'
            return
        }
        const p = e ? normFreeFromClient(e) : null
        const hit = p ? hitLight(p) : null
        overlay.style.cursor = hit ? (hit.mode === 'resize' ? 'ew-resize' : 'move') : 'crosshair'
    }

    function onLightDown(e) {
        if (!active || !lightMode || e.button !== 0) return
        const p = normFreeFromClient(e)
        if (!p) return
        e.preventDefault()
        // 按住 Ctrl / Cmd + 点击：在点击处再新增一个光源；按住拖动可顺手移位置
        if (e.ctrlKey || e.metaKey) {
            const L = addLightAt(p.nu, p.nv)
            if (L) {
                lightDrag = {
                    index: lights.length - 1,
                    mode: 'move',
                    grabNu: 0,
                    grabNv: 0,
                    moved: false,
                    fresh: true,
                    orig: { x: L.x, y: L.y, r: L.r },
                }
                try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
                overlay.style.cursor = 'grabbing'
            }
            scheduleFrame()
            return
        }
        const hit = hitLight(p)
        if (hit) {
            const L = lights[hit.index]
            selectLight(hit.index)
            lightDrag = {
                index: hit.index,
                mode: hit.mode,
                grabNu: p.nu - L.x,
                grabNv: p.nv - L.y,
                moved: false,
                orig: { x: L.x, y: L.y, r: L.r },
            }
            try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            overlay.style.cursor = hit.mode === 'move' ? 'grabbing' : 'ew-resize'
            setStatus(hit.mode === 'move' ? '拖动光源移动位置（可拖到画面外）；按 Delete 删除选中光源' : '拖动外圈调整光照范围；按 Delete 删除选中光源')
            scheduleFrame()
            return
        }
        // 点空白处只取消选中；新增光源走「添加光源」按钮或 Ctrl+点击画面
        if (selectedLight !== -1) selectLight(-1)
        setStatus('拖动光源移动，拖外圈调范围；点「添加光源」或按住 Ctrl 点击画面新增光源')
        updateLightHoverCursor(e)
        scheduleFrame()
    }

    function onLightMove(e) {
        if (!lightDrag) return
        const p = normFreeFromClient(e)
        if (!p) return
        const L = lights[lightDrag.index]
        if (!L) return
        if (lightDrag.mode === 'move') {
            L.x = p.nu - lightDrag.grabNu
            L.y = p.nv - lightDrag.grabNv
        } else {
            L.r = clamp(lightMetrics(p, L).radius, 0.008, 4.0)
        }
        lightDrag.moved = true
        setTouched(true)
        scheduleFrame()
    }

    function onLightUp(e) {
        if (!lightDrag) return
        const d = lightDrag
        lightDrag = null
        try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        if (d.moved) setTouched(true)
        updateLightUi()
        updateLightHoverCursor(e)
        scheduleFrame()
        if (d.fresh) setStatus('已加光源 ' + lights.length + ' / ' + LIGHT_MAX + '：拖动移动，拖外圈调范围；Ctrl+点击再加，Delete 删除选中')
        else if (d.moved) setStatus('已调整光源位置 / 范围')
    }

    function cancelLightDrag() {
        if (lightDrag) {
            const L = lights[lightDrag.index]
            if (lightDrag.fresh && L && lightDrag.index === lights.length - 1) {
                // Ctrl+点击刚加的光源还在拖动中：Esc 取消时把这次新增也撤掉
                lights.pop()
                selectLight(lights.length - 1)
            } else if (L && lightDrag.orig) {
                L.x = lightDrag.orig.x
                L.y = lightDrag.orig.y
                L.r = lightDrag.orig.r
            }
        }
        lightDrag = null
        setTouched(hasEffect() || maskPainted)
        updateLightUi()
        scheduleFrame()
    }

    // ===== 减弱蒙版 =====
    // 蒙版和底图同比例（长边最多 MASK_MAX），只存透明度 = 「回到原图的比例」。
    // 每一遍涂过往蒙版里写入一份固定的强度（默认 15%），所以：
    //   - 同一处反复涂过会持续累加（15% 涂 4 遍约 60%），按住不用松开也会累加；
    //   - 笔刷沿路径按 12% 半径采样，每个笔刷点按间距归一化，涂一遍只推一档，
    //     不会因为同一条路径上的笔刷点重叠而一次推满；
    //   - 不同区域天然可以有不同减弱量，不再被全局滑块一刀切。
    // 「强度」滑块只影响之后的新笔迹，已经涂好的部分保持原样。
    // 笔刷内圈实心、外圈线性羽化；「加强」是同一份强度往回减（线性擦除，不是乘性）。
    function maskScale() {
        return W > 0 && maskW > 0 ? maskW / W : 1
    }

    function featherInner(rad, feather) {
        // 主体范围随羽化值非线性收窄：默认 70 仍保留约 2/3 半径的实心主体，
        // 只有外侧一段柔和过渡；羽化 100 才从中心附近开始衰减。
        const f = clamp(feather == null ? brushFeather : feather, 0, 100) / 100
        return Math.max(0.05, 1 - 0.95 * f * f * f) * rad
    }

    // 径向羽化曲线：内圈满强度，外圈 smoothstep 过渡到 1，不会只中心生效
    function brushFalloff(t) {
        return 1 - t * t * (3 - 2 * t)
    }

    function brushCoverage(dist, rad, inner) {
        if (!(dist < rad)) return 0
        if (dist <= inner) return 1
        const t = (dist - inner) / Math.max(1e-4, rad - inner)
        return t >= 1 ? 0 : brushFalloff(t)
    }

    function ensureMaskCanvas() {
        if (!(W > 0 && H > 0)) return false
        let w = W
        let h = H
        const long = Math.max(W, H)
        if (long > MASK_MAX) {
            const s = MASK_MAX / long
            w = Math.max(1, Math.round(W * s))
            h = Math.max(1, Math.round(H * s))
        }
        if (maskCanvas && maskCtx && maskW === w && maskH === h) return true
        maskCanvas = document.createElement('canvas')
        maskCanvas.width = w
        maskCanvas.height = h
        maskW = w
        maskH = h
        maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true })
        if (!maskCtx) {
            maskCanvas = null
            maskW = 0
            maskH = 0
            return false
        }
        maskCtx.clearRect(0, 0, w, h)
        maskAlpha = new Uint8ClampedArray(w * h)
        maskAuto = new Uint8ClampedArray(w * h)
        maskAutoTouched = new Uint8Array(w * h)
        maskBasePainted = false
        maskAutoKind = ''
        cancelBodyDetection()
        maskBase = new Uint8ClampedArray(w * h)
        maskAcc = new Float32Array(w * h)
        maskPrev = new Uint8Array(w * h)
        maskTouched = new Uint8Array(w * h)
        maskImg = maskCtx.createImageData(w, h)
        maskPending = null
        maskNeedsFullUpload = true
        maskDirty = null
        return true
    }

    // 把一个笔刷点写进蒙版：像素覆盖比上一次更高时，把上升的差值累加进 maskAcc。
    // 顺着路径涂一遍，上升量正好汇成该像素离路径的径向覆盖（保留完整羽化范围）；
    // 掉头再涂一遍会再次上升，所以按住反复涂抹会继续累加，不会沿途重复叠乘。
    function applyMaskDab(mx, my, stroke, sign) {
        if (!maskAlpha || !(stroke.rad > 0)) return null
        if (stroke.mode === 'even') return evenMaskDab(mx, my, stroke)
        if (!maskBase || !maskAcc || !maskPrev) return null
        const rad = stroke.rad
        const inner = featherInner(rad, stroke.feather)
        const amount = clamp(stroke.strength == null ? 1 : stroke.strength, 0, 1) * 255
        if (!(amount > 0)) return null
        const r2 = rad * rad
        const x0 = Math.max(0, Math.floor(mx - rad))
        const x1 = Math.min(maskW - 1, Math.ceil(mx + rad))
        const y0 = Math.max(0, Math.floor(my - rad))
        const y1 = Math.min(maskH - 1, Math.ceil(my + rad))
        if (x1 < x0 || y1 < y0) return null
        for (let y = y0; y <= y1; y++) {
            const dy = y + 0.5 - my
            const dy2 = dy * dy
            if (dy2 >= r2) continue
            const half = Math.sqrt(r2 - dy2)
            const sx = Math.max(x0, Math.ceil(mx - half))
            const ex = Math.min(x1, Math.floor(mx + half))
            if (ex < sx) continue
            let p = y * maskW + sx
            for (let x = sx; x <= ex; x++, p++) {
                const dx = x + 0.5 - mx
                const dist = Math.sqrt(dx * dx + dy2)
                if (dist >= rad) continue
                const cov = brushCoverage(dist, rad, inner)
                if (!(cov > 0)) continue
                const covByte = (cov * 255 + 0.5) | 0
                const prev = maskPrev[p]
                if (covByte > prev) {
                    maskPrev[p] = covByte
                    maskAcc[p] += (covByte - prev) / 255
                    const v = maskBase[p] + sign * amount * maskAcc[p]
                    maskAlpha[p] = v < 0 ? 0 : (v > 255 ? 255 : v)
                } else if (covByte < prev) {
                    maskPrev[p] = covByte
                }
                if (maskAlpha[p] > 0 && maskTouched) maskTouched[p] = 1
            }
        }
        return { x0, y0, x1, y1 }
    }

    // 均匀：把这一块蒙版做一次局部平均，再按笔刷覆盖混回去。
    // 不同笔数 / 不同强度留下的高低差会变成一段平滑过渡；反复涂会越来越均匀。
    // 平均半径跟着笔刷走（约 35% 笔刷半径），所以大笔刷拉得更长、小笔刷只抹平细碎的分界。
    function evenMaskDab(mx, my, stroke) {
        const rad = stroke.rad
        if (!(rad > 0) || !maskAlpha) return null
        const inner = featherInner(rad, stroke.feather)
        const br = Math.max(1, Math.round(rad * EVEN_BLEND_RADIUS))
        const dx0 = Math.max(0, Math.floor(mx - rad))
        const dx1 = Math.min(maskW - 1, Math.ceil(mx + rad))
        const dy0 = Math.max(0, Math.floor(my - rad))
        const dy1 = Math.min(maskH - 1, Math.ceil(my + rad))
        if (dx1 < dx0 || dy1 < dy0) return null
        const bx0 = Math.max(0, dx0 - br)
        const bx1 = Math.min(maskW - 1, dx1 + br)
        const by0 = Math.max(0, dy0 - br)
        const by1 = Math.min(maskH - 1, dy1 + br)
        const bw = bx1 - bx0 + 1
        const bh = by1 - by0 + 1
        const a = scratchBuf(0, bw * bh)
        const b = scratchBuf(1, bw * bh)
        const win = br * 2 + 1
        // 横向滑动窗口平均
        for (let y = 0; y < bh; y++) {
            const row = (by0 + y) * maskW + bx0
            let sum = 0
            for (let k = -br; k <= br; k++) sum += maskAlpha[row + clampi(k, bw)]
            for (let x = 0; x < bw; x++) {
                a[y * bw + x] = sum / win
                sum += maskAlpha[row + clampi(x + 1 + br, bw)] - maskAlpha[row + clampi(x - br, bw)]
            }
        }
        // 纵向滑动窗口平均
        for (let x = 0; x < bw; x++) {
            let sum = 0
            for (let k = -br; k <= br; k++) sum += a[clampi(k, bh) * bw + x]
            for (let y = 0; y < bh; y++) {
                b[y * bw + x] = sum / win
                sum += a[clampi(y + 1 + br, bh) * bw + x] - a[clampi(y - br, bh) * bw + x]
            }
        }
        // 只改笔刷圈内：中心按 100% 混合，羽化段逐渐变弱
        for (let y = dy0; y <= dy1; y++) {
            const dy = y + 0.5 - my
            const dy2 = dy * dy
            if (dy2 >= rad * rad) continue
            const half = Math.sqrt(rad * rad - dy2)
            const sx = Math.max(dx0, Math.ceil(mx - half))
            const ex = Math.min(dx1, Math.floor(mx + half))
            if (ex < sx) continue
            const brow = (y - by0) * bw - bx0
            let p = y * maskW + sx
            for (let x = sx; x <= ex; x++, p++) {
                const dx = x + 0.5 - mx
                const dist = Math.sqrt(dx * dx + dy2)
                if (dist >= rad) continue
                const cov = brushCoverage(dist, rad, inner)
                if (!(cov > 0)) continue
                const target = b[brow + x]
                const w = cov * EVEN_BLEND_MIX
                maskAlpha[p] = maskAlpha[p] + (target - maskAlpha[p]) * w
                if (maskAlpha[p] > 0 && maskTouched) maskTouched[p] = 1
            }
        }
        return { x0: dx0, y0: dy0, x1: dx1, y1: dy1 }
    }

    function clampi(v, n) { return v < 0 ? 0 : (v >= n ? n - 1 : v) }

    function scratchBuf(which, n) {
        let buf = which === 0 ? maskScratchA : maskScratchB
        if (!buf || buf.length < n) {
            buf = new Float32Array(n)
            if (which === 0) maskScratchA = buf
            else maskScratchB = buf
        }
        return buf
    }

    // 把 maskAlpha 的一块写回画布（纹理上传仍然读画布，导出也是同一张蒙版）
    function syncMaskRect(r) {
        if (!maskCtx || !maskImg || !maskAlpha || !r) return
        const x0 = clamp(Math.floor(r.x0), 0, maskW - 1)
        const y0 = clamp(Math.floor(r.y0), 0, maskH - 1)
        const x1 = clamp(Math.ceil(r.x1), 0, maskW - 1)
        const y1 = clamp(Math.ceil(r.y1), 0, maskH - 1)
        if (x1 < x0 || y1 < y0) return
        const d = maskImg.data
        for (let y = y0; y <= y1; y++) {
            let p = y * maskW + x0
            let o = p * 4
            for (let x = x0; x <= x1; x++, p++, o += 4) {
                const touched = maskTouched && maskTouched[p] ? 255 : 0
                d[o] = touched
                d[o + 1] = touched
                d[o + 2] = touched
                d[o + 3] = maskAlpha[p]
            }
        }
        maskCtx.putImageData(maskImg, 0, 0, x0, y0, x1 - x0 + 1, y1 - y0 + 1)
    }

    // 一次指针事件里可能落好几个笔刷点，结束时一次性写回画布
    function flushMaskPending() {
        if (!maskPending) return
        const r = maskPending
        maskPending = null
        syncMaskRect(r)
    }

    function markMaskDirty(x0, y0, x1, y1) {
        if (!maskDirty) {
            maskDirty = { x0, y0, x1, y1 }
            return
        }
        if (x0 < maskDirty.x0) maskDirty.x0 = x0
        if (y0 < maskDirty.y0) maskDirty.y0 = y0
        if (x1 > maskDirty.x1) maskDirty.x1 = x1
        if (y1 > maskDirty.y1) maskDirty.y1 = y1
    }

    function applyMaskPoint(mx, my) {
        if (!maskStroke) return
        const sign = maskStroke.mode === 'strengthen' ? -1 : 1
        const r = applyMaskDab(mx, my, maskStroke, sign)
        if (!r) return
        markMaskDirty(r.x0 - 2, r.y0 - 2, r.x1 + 2, r.y1 + 2)
        if (!maskPending) {
            maskPending = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }
        } else {
            if (r.x0 < maskPending.x0) maskPending.x0 = r.x0
            if (r.y0 < maskPending.y0) maskPending.y0 = r.y0
            if (r.x1 > maskPending.x1) maskPending.x1 = r.x1
            if (r.y1 > maskPending.y1) maskPending.y1 = r.y1
        }
    }

    function addMaskStrokePoint(mx, my) {
        if (!maskStroke) return
        maskStroke.points.push({ x: mx, y: my })
        applyMaskPoint(mx, my)
        maskLastPoint = { x: mx, y: my }
    }

    function effectiveMaskMode() {
        if (!maskMode) return null
        // 「均匀」不参与 Shift 反向：它只是在抹平过渡，反方向没有意义
        if (!shiftDown || maskMode === 'even') return maskMode
        return maskMode === 'weaken' ? 'strengthen' : 'weaken'
    }

    // 松开 Shift 时如果正在涂抹，保持这一笔开始时的方向，避免画到一半突然反转
    function beginMaskStroke(e) {
        if (!maskCtx || !maskMode) return false
        if (maskStroke) endMaskStroke()
        const p = normFromClient(e)
        if (!p) return false
        const mode = effectiveMaskMode()
        if (!mode) return false
        const strength = clamp(maskStrength, 0, 100) / 100
        if (mode !== 'even' && !(strength > 0)) {
            setStatus('减弱强度是 0：先把「强度」调大再涂抹')
            return false
        }
        e.preventDefault()
        maskPointerId = e.pointerId
        const rad = Math.max(0.75, brushSize * 0.5 * maskScale())
        const spacing = Math.max(1, rad * 0.12)
        maskStroke = {
            mode,
            rad,
            feather: brushFeather,
            strength,
            spacing,
            points: [],
        }
        if (mode !== 'even') {
            // 这一笔从现在这张蒙版往上累加：同一处反复涂过会继续累加
            maskBase.set(maskAlpha)
            maskAcc.fill(0)
            maskPrev.fill(0)
        }
        maskPending = null
        maskStrokes.push(maskStroke)
        if (maskStrokes.length > MASK_HISTORY_MAX) maskStrokes.shift()
        maskLastPoint = null
        addMaskStrokePoint(p.nu * maskW, p.nv * maskH)
        flushMaskPending()
        maskPainted = true
        setTouched(true)
        updateMaskUi()
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        setStatus(mode === 'weaken'
            ? '减弱：涂抹处效果变弱（Shift 反向）'
            : (mode === 'even'
                ? '均匀：把涂抹处的高低差抹成平滑过渡'
                : '加强：涂回被减弱的区域（Shift 反向）'))
        scheduleFrame()
        return true
    }

    function moveMaskStroke(e) {
        if (!maskStroke) return false
        const p = normFromClient(e)
        if (!p) {
            // 拖出图片范围时断开这一段的连线，重新进入后继续画
            maskLastPoint = null
            scheduleFrame()
            return false
        }
        const mx = p.nu * maskW
        const my = p.nv * maskH
        if (!maskLastPoint) {
            addMaskStrokePoint(mx, my)
            flushMaskPending()
            return true
        }
        const dx = mx - maskLastPoint.x
        const dy = my - maskLastPoint.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        const spacing = maskStroke.spacing || Math.max(1, maskStroke.rad * 0.12)
        if (dist < spacing) return true
        const steps = Math.floor(dist / spacing)
        const ux = dx / dist
        const uy = dy / dist
        let cx = maskLastPoint.x
        let cy = maskLastPoint.y
        for (let k = 0; k < steps; k++) {
            cx += ux * spacing
            cy += uy * spacing
            maskStroke.points.push({ x: cx, y: cy })
            applyMaskPoint(cx, cy)
        }
        maskLastPoint = { x: cx, y: cy }
        flushMaskPending()
        scheduleFrame()
        return true
    }

    function endMaskStroke() {
        if (!maskStroke) return
        flushMaskPending()
        maskStroke = null
        maskLastPoint = null
        if (maskPointerId != null) {
            try { overlay.releasePointerCapture(maskPointerId) } catch (err) { /* 忽略 */ }
            maskPointerId = null
        }
        maskPainted = maskStrokes.length > 0
        updateMaskUi()
        scheduleFrame()
    }

    function clearMaskPixels() {
        maskStrokes = []
        maskStroke = null
        maskLastPoint = null
        maskPainted = false
        maskPending = null
        maskAutoKind = ''
        maskBasePainted = false
        cancelBodyDetection()
        resetBodyMaskLayer()
        if (maskAlpha) maskAlpha.fill(0)
        if (maskAuto) maskAuto.fill(0)
        if (maskAutoTouched) maskAutoTouched.fill(0)
        if (maskAcc) maskAcc.fill(0)
        if (maskPrev) maskPrev.fill(0)
        if (maskTouched) maskTouched.fill(0)
        if (maskCtx && maskCanvas) maskCtx.clearRect(0, 0, maskW, maskH)
        maskDirty = null
        maskNeedsFullUpload = true
    }

    function clearMask() {
        if (!active) return
        if (bodyEditing && bodyTarget === 'mask') finishBodyEditing(true)
        if (maskStroke) endMaskStroke()
        clearMaskPixels()
        setTouched(hasEffect())
        updateMaskUi()
        updateOverlayState()
        updateBarMetrics()
        scheduleFrame()
        setStatus('已清空效果蒙版（含人体选区与手动笔迹）；调色、风格与光源保持不变')
    }

    // ===== 人体识别 / 人体选区 =====
    // 全局始终只维护一份最终蒙版：
    //   - 普通 / 风格模式（效果蒙版）：最终保护量在 maskAuto → maskAlpha；人体识别只把
    //     人体边界内的保护量调整为「选区强度」对应值，边界外和此前的手动笔迹保持底稿值。
    //   - 特殊模式（天空 / 皮肤 / 水面）：最终选区是 regionCanvas；人体识别只把人体边界内
    //     的选区权重调整为「选区强度」对应值，边界外原有的自动 / 手动选区值保持不变。
    // 人体边界画布只记录这次自动 / 手动选中的区域，用来重算区域内数值；
    // 两条路径共用同一行操作项与同一套「补选 / 去除」边界笔刷；完成后保留选区与强度，
    // 只退出编辑并收起红色叠加，避免用户不知道如何结束人体区域选择。
    function resetBodyMaskLayer() {
        bodyMaskCanvas = null
        bodyMaskCtx = null
        bodyMaskAutoCanvas = null
        bodyMaskAutoCtx = null
        bodyMaskW = 0
        bodyMaskH = 0
        bodyMaskExists = false
        bodyMaskAny = false
        bodyMaskStrength = 100
        bodyBaseMask = null
        bodyBaseTouched = null
        bodyMaskBaseReady = false
        bodyView = false
        bodyUndo = []
        bodyOverlayCanvas = null
        bodyOverlayCtx = null
        bodyOverlayImg = null
    }

    function resetRegionBodyLayer() {
        regionBodyActive = false
        regionBodyCanvas = null
        regionBodyCtx = null
        regionBodyAutoCanvas = null
        regionBodyAutoCtx = null
        regionBodyBaseCanvas = null
        regionBodyBaseCtx = null
        regionBodyBaseValid = false
        regionManualAfterBody = false
    }

    function cancelBodyDetection() {
        bodyToken++
        bodyBusy = false
        if (bodyStroke) {
            bodyStroke = null
            bodyCursorNorm = null
        }
    }

    function bodyTargetNow() {
        return specialCfg() ? 'region' : 'mask'
    }

    function activeBodyStrength() {
        return bodyMaskStrength
    }

    function activeBodyCanvas() {
        return bodyTarget === 'region' ? regionBodyCanvas : bodyMaskCanvas
    }

    function activeBodyCtx() {
        return bodyTarget === 'region' ? regionBodyCtx : bodyMaskCtx
    }

    function activeBodyW() {
        return bodyTarget === 'region' ? regionW : bodyMaskW
    }

    function activeBodyH() {
        return bodyTarget === 'region' ? regionH : bodyMaskH
    }

    function activeBodyAutoCanvas() {
        return bodyTarget === 'region' ? regionBodyAutoCanvas : bodyMaskAutoCanvas
    }

    function fillCanvasBlack(ctx, w, h) {
        if (!ctx || !(w > 0 && h > 0)) return
        ctx.save()
        ctx.globalCompositeOperation = 'source-over'
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, w, h)
        ctx.restore()
    }

    // 把 src 画成 dst 的整张内容（黑底 + source-over，保持不透明，R 通道即权重）
    function copyMaskCanvas(dst, w, h, src) {
        if (!dst || !src || !(w > 0 && h > 0)) return false
        const dctx = dst.getContext('2d')
        if (!dctx) return false
        try {
            fillCanvasBlack(dctx, w, h)
            dctx.imageSmoothingEnabled = true
            dctx.imageSmoothingQuality = 'high'
            dctx.drawImage(src, 0, 0, src.width || w, src.height || h, 0, 0, w, h)
            return true
        } catch (e) { return false }
    }

    function ensureBodyMaskCanvases() {
        if (!(W > 0 && H > 0)) return false
        const sc = Math.min(1, BODY_MAX / Math.max(1, W, H))
        const w = Math.max(1, Math.round(W * sc))
        const h = Math.max(1, Math.round(H * sc))
        if (bodyMaskCanvas && bodyMaskCtx && bodyMaskAutoCanvas && bodyMaskAutoCtx &&
            bodyMaskW === w && bodyMaskH === h) return true
        bodyMaskW = w
        bodyMaskH = h
        bodyMaskCanvas = document.createElement('canvas')
        bodyMaskCanvas.width = w
        bodyMaskCanvas.height = h
        bodyMaskCtx = bodyMaskCanvas.getContext('2d', { willReadFrequently: true })
        bodyMaskAutoCanvas = document.createElement('canvas')
        bodyMaskAutoCanvas.width = w
        bodyMaskAutoCanvas.height = h
        bodyMaskAutoCtx = bodyMaskAutoCanvas.getContext('2d', { willReadFrequently: true })
        if (!bodyMaskCtx || !bodyMaskAutoCtx) {
            resetBodyMaskLayer()
            return false
        }
        fillCanvasBlack(bodyMaskCtx, w, h)
        fillCanvasBlack(bodyMaskAutoCtx, w, h)
        bodyUndo = []
        bodyOverlayCanvas = null
        bodyOverlayCtx = null
        bodyOverlayImg = null
        return true
    }

    function ensureRegionBodyCanvases() {
        if (!(regionW > 0 && regionH > 0)) return false
        const w = regionW
        const h = regionH
        if (regionBodyCanvas && regionBodyCtx && regionBodyAutoCanvas && regionBodyAutoCtx &&
            regionBodyBaseCanvas && regionBodyBaseCtx &&
            regionBodyCanvas.width === w && regionBodyCanvas.height === h) return true
        regionBodyCanvas = document.createElement('canvas')
        regionBodyCanvas.width = w
        regionBodyCanvas.height = h
        regionBodyCtx = regionBodyCanvas.getContext('2d', { willReadFrequently: true })
        regionBodyAutoCanvas = document.createElement('canvas')
        regionBodyAutoCanvas.width = w
        regionBodyAutoCanvas.height = h
        regionBodyAutoCtx = regionBodyAutoCanvas.getContext('2d', { willReadFrequently: true })
        regionBodyBaseCanvas = document.createElement('canvas')
        regionBodyBaseCanvas.width = w
        regionBodyBaseCanvas.height = h
        regionBodyBaseCtx = regionBodyBaseCanvas.getContext('2d', { willReadFrequently: true })
        if (!regionBodyCtx || !regionBodyAutoCtx || !regionBodyBaseCtx) {
            resetRegionBodyLayer()
            return false
        }
        fillCanvasBlack(regionBodyCtx, w, h)
        fillCanvasBlack(regionBodyAutoCtx, w, h)
        fillCanvasBlack(regionBodyBaseCtx, w, h)
        regionBodyBaseValid = false
        regionManualAfterBody = false
        bodyUndo = []
        return true
    }

    // 开始一轮人体调整前，把当前最终效果蒙版（含已手动涂抹的笔迹）折叠成底稿快照。
    // 之后人体选区的强度 / 边界变化都先从这个底稿出发，再把区域内数值改成目标值，
    // 所以不会把此前的手动笔迹弄丢，也不会让旧的人体调整越叠越深。
    function initBodyMaskBase() {
        if (!ensureMaskCanvas() || !maskAlpha) return false
        const n = maskW * maskH
        if (!bodyBaseMask || bodyBaseMask.length !== n) bodyBaseMask = new Uint8ClampedArray(n)
        if (!bodyBaseTouched || bodyBaseTouched.length !== n) bodyBaseTouched = new Uint8Array(n)
        bodyBaseMask.set(maskAlpha)
        if (maskTouched) bodyBaseTouched.set(maskTouched)
        else bodyBaseTouched.fill(0)
        bodyMaskBaseReady = true
        maskStrokes = []
        maskStroke = null
        maskLastPoint = null
        maskPending = null
        if (maskAuto) maskAuto.set(bodyBaseMask)
        if (maskAutoTouched) maskAutoTouched.set(bodyBaseTouched)
        let any = false
        for (let p = 0; p < n; p++) {
            if (bodyBaseTouched[p] || bodyBaseMask[p] > 0) { any = true; break }
        }
        maskBasePainted = any
        maskAutoKind = bodyMaskExists ? 'person' : ''
        rebuildMask()
        return true
    }

    // 把当前人体选区边界 + 选区强度写进全局底稿：边界内数值向目标保护量混合，边界外保持底稿。
    // 普通 / 风格模式：目标保护量 = (1 - 强度/100) * 255（强度 100 完全应用效果，0 保持原样）。
    function applyBodyAdjustToMask() {
        if (!ensureMaskCanvas() || !maskAuto) return false
        const n = maskW * maskH
        if (!bodyMaskBaseReady || !bodyBaseMask || bodyBaseMask.length !== n ||
            !bodyBaseTouched || bodyBaseTouched.length !== n) {
            if (!initBodyMaskBase()) return false
        }
        if (!bodySyncCanvas) {
            bodySyncCanvas = document.createElement('canvas')
            bodySyncCtx = bodySyncCanvas.getContext('2d', { willReadFrequently: true })
        }
        if (!bodySyncCanvas || !bodySyncCtx) return false
        if (bodySyncCanvas.width !== maskW) bodySyncCanvas.width = maskW
        if (bodySyncCanvas.height !== maskH) bodySyncCanvas.height = maskH
        const target = Math.round((1 - clamp(bodyMaskStrength, 0, 100) / 100) * 255)
        let anyBoundary = false
        let anyPainted = false
        try {
            fillCanvasBlack(bodySyncCtx, maskW, maskH)
            bodySyncCtx.imageSmoothingEnabled = true
            bodySyncCtx.imageSmoothingQuality = 'high'
            if (bodyMaskCanvas && bodyMaskCtx && bodyMaskW > 0 && bodyMaskH > 0) {
                bodySyncCtx.drawImage(bodyMaskCanvas, 0, 0, bodyMaskW, bodyMaskH, 0, 0, maskW, maskH)
            }
            const d = bodySyncCtx.getImageData(0, 0, maskW, maskH).data
            for (let p = 0, i = 0; p < n; p++, i += 4) {
                const base = bodyBaseMask[p]
                const baseT = bodyBaseTouched[p]
                let wv = d[i] / 255
                if (wv < 0.008) wv = 0
                let a = base
                let t = baseT
                if (wv > 0) {
                    anyBoundary = true
                    a = Math.round(base + (target - base) * wv)
                    t = 1
                }
                maskAuto[p] = a
                if (maskAutoTouched) maskAutoTouched[p] = t
                if (t || a > 0) anyPainted = true
            }
        } catch (e) {
            maskAuto.set(bodyBaseMask)
            if (maskAutoTouched) maskAutoTouched.set(bodyBaseTouched)
            anyBoundary = false
            anyPainted = false
            for (let p = 0; p < n; p++) {
                if (bodyBaseTouched[p] || bodyBaseMask[p] > 0) { anyPainted = true; break }
            }
        }
        bodyMaskAny = anyBoundary
        maskBasePainted = anyPainted
        maskAutoKind = bodyMaskExists ? 'person' : ''
        rebuildMask()
        return true
    }

    // 开始一轮特殊模式人体调整前，把当前最终选区（天空 / 皮肤 / 水面自动或手动结果）复制为底稿。
    function initRegionBodyBase() {
        if (!regionCanvas || !regionCtx || !(regionW > 0 && regionH > 0)) return false
        if (!ensureRegionBodyCanvases()) return false
        if (!regionBodyBaseValid) {
            fillCanvasBlack(regionBodyCtx, regionW, regionH)
            fillCanvasBlack(regionBodyAutoCtx, regionW, regionH)
            copyMaskCanvas(regionBodyBaseCanvas, regionW, regionH, regionCanvas)
            regionBodyBaseValid = true
            regionManualAfterBody = false
            regionUndo = []
            regionStroke = null
            return true
        }
        if (regionManualAfterBody) {
            // 保留人体选区完成后又在边界外手动修过的选区值；边界内仍回到人体调整前底稿
            try {
                const cur = regionCtx.getImageData(0, 0, regionW, regionH).data
                const bnd = regionBodyCtx.getImageData(0, 0, regionW, regionH).data
                const bimg = regionBodyBaseCtx.getImageData(0, 0, regionW, regionH)
                const od = bimg.data
                for (let i = 0; i < cur.length; i += 4) {
                    if (bnd[i] < 4) {
                        od[i] = cur[i]
                        od[i + 1] = cur[i + 1]
                        od[i + 2] = cur[i + 2]
                        od[i + 3] = 255
                    }
                }
                regionBodyBaseCtx.putImageData(bimg, 0, 0)
            } catch (e) { /* 忽略 */ }
            regionManualAfterBody = false
        }
        return true
    }

    // 把人体选区边界 + 选区强度写进特殊模式的最终选区：只调整边界内的蒙版数值，
    // 边界外原有天空 / 皮肤 / 水面选区值保持不变。
    function applyBodyAdjustToRegion(live) {
        if (!regionCanvas || !regionCtx || !(regionW > 0 && regionH > 0)) return false
        if (!regionBodyBaseValid) initRegionBodyBase()
        if (!regionBodyBaseCanvas || !regionBodyCanvas || !regionBodyCtx) return false
        const w = regionW
        const h = regionH
        let baseData = null
        let bndData = null
        let img = null
        try {
            baseData = regionBodyBaseCtx.getImageData(0, 0, w, h).data
            bndData = regionBodyCtx.getImageData(0, 0, w, h).data
            img = regionCtx.getImageData(0, 0, w, h)
        } catch (e) { return false }
        const target = Math.round(clamp(bodyMaskStrength, 0, 100) / 100 * 255)
        const od = img.data
        let anyBoundary = false
        for (let i = 0; i < baseData.length; i += 4) {
            let wv = bndData[i] / 255
            if (wv < 0.008) wv = 0
            const b = baseData[i]
            let v = b
            if (wv > 0) {
                anyBoundary = true
                v = Math.round(b + (target - b) * wv)
            }
            od[i] = v
            od[i + 1] = v
            od[i + 2] = v
            od[i + 3] = 255
        }
        try { regionCtx.putImageData(img, 0, 0) } catch (e) { return false }
        bodyMaskAny = anyBoundary
        regionBodyActive = true
        regionEdited = true
        regionUndo = []
        regionStroke = null
        if (live) {
            invalidateRegionTexture()
        } else {
            refreshRegionFeather()
            invalidateRegionTexture()
        }
        return true
    }

    function applyDetectedBodyToMask(res) {
        if (!ensureBodyMaskCanvases()) return false
        fillCanvasBlack(bodyMaskCtx, bodyMaskW, bodyMaskH)
        if (res && res.canvas && res.canvas.width && res.canvas.height) {
            try {
                bodyMaskCtx.imageSmoothingEnabled = true
                bodyMaskCtx.imageSmoothingQuality = 'high'
                bodyMaskCtx.drawImage(res.canvas, 0, 0, res.canvas.width, res.canvas.height, 0, 0, bodyMaskW, bodyMaskH)
            } catch (e) { /* 保持空选区，仍可手动补选 */ }
        }
        copyMaskCanvas(bodyMaskAutoCanvas, bodyMaskW, bodyMaskH, bodyMaskCanvas)
        bodyMaskExists = true
        bodyUndo = []
        applyBodyAdjustToMask()
        return true
    }

    function applyDetectedBodyToRegion(res) {
        if (!regionCanvas || !regionCtx || !(regionW > 0 && regionH > 0)) return false
        if (!ensureRegionBodyCanvases()) return false
        fillCanvasBlack(regionBodyCtx, regionW, regionH)
        if (res && res.canvas && res.canvas.width && res.canvas.height) {
            try {
                regionBodyCtx.imageSmoothingEnabled = true
                regionBodyCtx.imageSmoothingQuality = 'high'
                regionBodyCtx.drawImage(res.canvas, 0, 0, res.canvas.width, res.canvas.height, 0, 0, regionW, regionH)
            } catch (e) { /* 保持空选区，仍可手动补选 */ }
        }
        copyMaskCanvas(regionBodyAutoCanvas, regionW, regionH, regionBodyCanvas)
        bodyUndo = []
        regionToken++
        applyBodyAdjustToRegion(false)
        regionEdited = false
        try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
        return true
    }

    function bodyCoverageNow() {
        const c = activeBodyCanvas()
        if (!c || !root.GradeRegion || !root.GradeRegion.coverageOf) return 0
        try { return root.GradeRegion.coverageOf(c) } catch (e) { return 0 }
    }

    function bodyCanvasHasMask(canvas) {
        if (!canvas || !canvas.width || !canvas.height ||
            !root.GradeRegion || !root.GradeRegion.coverageOf) return false
        try { return root.GradeRegion.coverageOf(canvas) > 0.002 } catch (e) { return false }
    }

    function effectiveBodyMode() {
        if (!bodyEditMode) return 'add'
        if (!shiftDown) return bodyEditMode
        return bodyEditMode === 'add' ? 'erase' : 'add'
    }

    // 补选 / 去除：和特殊模式选区笔刷同一套径向渐变，直接写进当前人体选区画布
    function applyBodyDab(mx, my, stroke) {
        const ctx = activeBodyCtx()
        if (!ctx || !stroke) return
        const r = stroke.rad
        const inner = stroke.inner
        const v = stroke.mode === 'erase' ? 0 : 255
        ctx.save()
        ctx.beginPath()
        ctx.arc(mx, my, r, 0, Math.PI * 2)
        if (!(r > inner + 0.01)) {
            ctx.fillStyle = 'rgb(' + v + ',' + v + ',' + v + ')'
            ctx.fill()
            ctx.restore()
            return
        }
        const g = ctx.createRadialGradient(mx, my, inner, mx, my, r)
        const stops = 8
        for (let i = 0; i <= stops; i++) {
            const t = i / stops
            const cov = brushFalloff(t)
            g.addColorStop(t, 'rgba(' + v + ',' + v + ',' + v + ',' + cov + ')')
        }
        ctx.fillStyle = g
        ctx.fill()
        ctx.restore()
    }

    function beginBodyStroke(e) {
        if (!active || !bodyEditing || bodyBusy || bodyStroke) return false
        const ctx = activeBodyCtx()
        const w = activeBodyW()
        const h = activeBodyH()
        if (!ctx || !(w > 0 && h > 0)) return false
        const p = normFromClient(e)
        if (!p) return false
        e.preventDefault()
        let snap = null
        try { snap = ctx.getImageData(0, 0, w, h) } catch (err) { snap = null }
        if (snap) {
            bodyUndo.push(snap)
            if (bodyUndo.length > 12) bodyUndo.shift()
        }
        const mode = effectiveBodyMode()
        const scale = W > 0 ? w / W : 1
        const raw = bodyBrushSize * 0.5 * scale
        const rad = Math.max(2, raw)
        const inner = Math.max(1, featherInner(rad, bodyBrushFeather))
        bodyStroke = {
            mode,
            rad,
            inner,
            spacing: Math.max(1, raw * 0.12),
            last: null,
            pointerId: e.pointerId,
        }
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        const mx = p.nu * w
        const my = p.nv * h
        bodyStroke.last = { x: mx, y: my }
        applyBodyDab(mx, my, bodyStroke)
        if (bodyTarget === 'region') {
            applyBodyAdjustToRegion(true)
            scheduleFrame()
        }
        updatePersonUi()
        scheduleOverlay()
        return true
    }

    function moveBodyStroke(e) {
        if (!bodyStroke) return false
        const p = normFromClient(e)
        if (!p) {
            bodyStroke.last = null
            scheduleOverlay()
            return false
        }
        const w = activeBodyW()
        const h = activeBodyH()
        const mx = p.nu * w
        const my = p.nv * h
        if (!bodyStroke.last) {
            bodyStroke.last = { x: mx, y: my }
            applyBodyDab(mx, my, bodyStroke)
        } else {
            const dx = mx - bodyStroke.last.x
            const dy = my - bodyStroke.last.y
            const dist = Math.sqrt(dx * dx + dy * dy)
            const spacing = bodyStroke.spacing || 1
            if (dist < spacing) return true
            const steps = Math.floor(dist / spacing)
            const ux = dx / dist
            const uy = dy / dist
            let cx = bodyStroke.last.x
            let cy = bodyStroke.last.y
            for (let k = 0; k < steps; k++) {
                cx += ux * spacing
                cy += uy * spacing
                applyBodyDab(cx, cy, bodyStroke)
            }
            bodyStroke.last = { x: cx, y: cy }
        }
        if (bodyTarget === 'region') {
            applyBodyAdjustToRegion(true)
            scheduleFrame()
        }
        scheduleOverlay()
        return true
    }

    function endBodyStroke() {
        if (!bodyStroke) return
        const pid = bodyStroke.pointerId
        bodyStroke = null
        if (pid != null) {
            try { overlay.releasePointerCapture(pid) } catch (err) { /* 忽略 */ }
        }
        if (bodyTarget === 'region') {
            regionEdited = true
            applyBodyAdjustToRegion(false)
            try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
        } else {
            applyBodyAdjustToMask()
        }
        setTouched(hasEffect() || maskPainted || regionBodyActive || regionEdited || maskStrokes.length > 0)
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        scheduleFrame()
        scheduleOverlay()
    }

    function undoBodyEdit() {
        if (bodyStroke) endBodyStroke()
        if (!bodyUndo.length) {
            info('没有可撤销的人体选区修改')
            return
        }
        const img = bodyUndo.pop()
        const ctx = activeBodyCtx()
        if (!ctx || !img) return
        try { ctx.putImageData(img, 0, 0) } catch (e) { /* 忽略 */ }
        if (bodyTarget === 'region') {
            regionEdited = true
            applyBodyAdjustToRegion(false)
            try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
        } else {
            applyBodyAdjustToMask()
        }
        setTouched(hasEffect() || maskPainted || regionBodyActive || regionEdited || maskStrokes.length > 0)
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        scheduleFrame()
        scheduleOverlay()
        setStatus(bodyUndo.length ? ('已撤销一次人体边界修改，还剩 ' + bodyUndo.length + ' 步') : '已撤销最后一次人体边界修改')
    }

    function resetBodyAuto() {
        if (bodyStroke) endBodyStroke()
        if (bodyBusy) return
        const ctx = activeBodyCtx()
        const w = activeBodyW()
        const h = activeBodyH()
        const auto = activeBodyAutoCanvas()
        if (!ctx || !auto) return
        copyMaskCanvas(activeBodyCanvas(), w, h, auto)
        bodyUndo = []
        if (bodyTarget === 'region') {
            regionEdited = false
            regionStroke = null
            applyBodyAdjustToRegion(false)
            regionEdited = false
            try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
        } else {
            applyBodyAdjustToMask()
        }
        setTouched(hasEffect() || maskPainted || regionBodyActive || regionEdited || maskStrokes.length > 0)
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        scheduleFrame()
        scheduleOverlay()
        setStatus('已恢复自动识别人体选区；仍可用补选 / 去除修边')
    }

    function clearBodySelection() {
        if (bodyStroke) endBodyStroke()
        if (bodyBusy) return
        const ctx = activeBodyCtx()
        const w = activeBodyW()
        const h = activeBodyH()
        if (!ctx || !(w > 0 && h > 0)) return
        let snap = null
        try { snap = ctx.getImageData(0, 0, w, h) } catch (e) { snap = null }
        if (snap) {
            bodyUndo.push(snap)
            if (bodyUndo.length > 12) bodyUndo.shift()
        }
        fillCanvasBlack(ctx, w, h)
        if (bodyTarget === 'region') {
            regionEdited = true
            applyBodyAdjustToRegion(false)
            regionBodyActive = false
            try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
        } else {
            applyBodyAdjustToMask()
        }
        setTouched(hasEffect() || maskPainted || regionBodyActive || regionEdited || maskStrokes.length > 0)
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        scheduleFrame()
        scheduleOverlay()
        setStatus('已清空人体选区（其他选区与手动笔迹保留）；可继续「补选」「恢复自动」或「重新识别」')
    }

    function setBodyEditMode(mode) {
        if (!bodyEditing) return
        const next = mode === 'erase' ? 'erase' : 'add'
        bodyEditMode = next
        updatePersonUi()
        updateOverlayState()
        scheduleOverlay()
        setStatus(next === 'add'
            ? '人体选区补选：涂抹处加入人体选区（Shift 临时变成去除）'
            : '人体选区去除：涂抹处移出人体选区（Shift 临时变成补选）')
    }

    function setBodyBrushSize(v) {
        const next = clamp(Math.round(v), MASK_BRUSH_MIN, MASK_BRUSH_MAX)
        if (next === bodyBrushSize) return
        bodyBrushSize = next
        if (personSizeEl) personSizeEl.value = String(next)
        if (personSizeVal) personSizeVal.textContent = String(next)
        scheduleOverlay()
        setStatus('人体选区笔刷 ' + next + ' px')
    }

    function setBodyBrushFeather(v) {
        const next = clamp(Math.round(v), 0, 100)
        if (next === bodyBrushFeather) return
        bodyBrushFeather = next
        if (personFeatherEl) personFeatherEl.value = String(next)
        if (personFeatherVal) personFeatherVal.textContent = String(next)
        scheduleOverlay()
        setStatus('人体选区笔刷羽化 ' + next)
    }

    function bodyViewOn() {
        return bodyTarget === 'region' ? regionView : bodyView
    }

    function setBodyView(on) {
        if (!active || !bodyEditing) return
        const next = !!on
        if (bodyTarget === 'region') {
            if (regionView === next) { updatePersonUi(); return }
            regionView = next
            updateRegionUi()
            scheduleFrame()
        } else {
            if (bodyView === next) { updatePersonUi(); return }
            bodyView = next
            scheduleOverlay()
        }
        updatePersonUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleOverlay()
        scheduleFrame()
        const pct = Math.round(bodyCoverageNow() * 100)
        setStatus(next
            ? ('显示人体选区：覆盖约 ' + pct + '%，红色越深 = 该处效果越强')
            : '已关闭人体选区显示；补选 / 去除仍可用')
    }

    function setActiveBodyStrength(v) {
        if (!active) return
        const next = clamp(Math.round(v), 0, 100)
        if (next === bodyMaskStrength) {
            updateMaskUi()
            updateRegionUi()
            updatePersonUi()
            return
        }
        bodyMaskStrength = next
        if (bodyTarget === 'region') {
            applyBodyAdjustToRegion(false)
            try { if (gl && gl.dropSky) gl.dropSky() } catch (e) { /* 忽略 */ }
        } else {
            applyBodyAdjustToMask()
        }
        setTouched(hasEffect() || regionEdited || regionBodyActive || maskPainted)
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        scheduleFrame()
        scheduleOverlay()
        setStatus(next <= 0
            ? '选区强度 0%：人体区域不应用当前效果（人物保持原样）'
            : (next >= 100
                ? '选区强度 100%：人体区域完全套用当前效果'
                : ('选区强度 ' + next + '%：人体区域按比例混合原图与效果')))
    }

    function setRegionSelStrength(v) {
        if (!active) return
        const next = clamp(Math.round(v), 0, 100)
        if (next === regionSelStrength) {
            updateRegionUi()
            updatePersonUi()
            return
        }
        regionSelStrength = next
        if (regionSelStrengthEl && parseFloat(regionSelStrengthEl.value) !== next) regionSelStrengthEl.value = String(next)
        if (regionSelStrengthVal) regionSelStrengthVal.textContent = String(next)
        setTouched(hasEffect() || regionEdited || regionBodyActive || maskPainted)
        updateRegionUi()
        updatePersonUi()
        scheduleFrame()
        setStatus(next <= 0
            ? '选区强度 0%：当前选区不应用效果'
            : (next >= 100
                ? '选区强度 100%：当前选区完全套用效果'
                : ('选区强度 ' + next + '%：当前选区按比例应用效果')))
    }

    function updatePersonUi() {
        const activeEdit = bodyEditing
        if (personRow) personRow.classList.toggle('hidden', !activeEdit)
        if (personAddBtn) {
            const on = bodyEditMode === 'add'
            personAddBtn.classList.toggle('on', on)
            personAddBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
            personAddBtn.disabled = bodyBusy
        }
        if (personEraseBtn) {
            const on = bodyEditMode === 'erase'
            personEraseBtn.classList.toggle('on', on)
            personEraseBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
            personEraseBtn.disabled = bodyBusy
        }
        const strength = activeBodyStrength()
        if (personStrengthEl) {
            if (parseFloat(personStrengthEl.value) !== strength) personStrengthEl.value = String(strength)
            personStrengthEl.disabled = bodyBusy
        }
        if (personStrengthVal) personStrengthVal.textContent = String(strength)
        if (personSizeEl) {
            if (parseFloat(personSizeEl.value) !== bodyBrushSize) personSizeEl.value = String(bodyBrushSize)
            personSizeEl.disabled = bodyBusy
        }
        if (personSizeVal) personSizeVal.textContent = String(bodyBrushSize)
        if (personFeatherEl) {
            if (parseFloat(personFeatherEl.value) !== bodyBrushFeather) personFeatherEl.value = String(bodyBrushFeather)
            personFeatherEl.disabled = bodyBusy
        }
        if (personFeatherVal) personFeatherVal.textContent = String(bodyBrushFeather)
        if (personUndoBtn) personUndoBtn.disabled = bodyBusy || !bodyUndo.length
        if (personRedetectBtn) personRedetectBtn.disabled = bodyBusy
        if (personResetBtn) personResetBtn.disabled = bodyBusy
        if (personClearBtn) personClearBtn.disabled = bodyBusy
        if (personViewBtn) {
            const viewOn = bodyTarget === 'region' ? regionView : bodyView
            personViewBtn.classList.toggle('on', viewOn)
            personViewBtn.setAttribute('aria-pressed', viewOn ? 'true' : 'false')
            personViewBtn.disabled = bodyBusy
        }
        if (personHint) {
            if (!activeEdit) {
                personHint.textContent = '人体选区'
            } else {
                const pct = Math.round(bodyCoverageNow() * 100)
                const targetName = bodyTarget === 'region' ? (mode().name + '选区') : '效果选区'
                personHint.textContent = bodyBusy
                    ? '人体选区 · 识别中…'
                    : ('人体选区 ' + pct + '%')
                const st = strength <= 0 ? '不应用效果（人物保持原样）'
                    : (strength >= 100 ? '完全应用当前效果' : ('按 ' + strength + '% 应用当前效果'))
                personHint.title = (bodyTarget === 'region'
                    ? ('人体选区（作为' + mode().name + '模式的' + targetName + '）：')
                    : '人体选区：') +
                    '覆盖约 ' + pct + '% · 选区强度 ' + strength + '%（' + st + '）· ' +
                    '红色越深 = 该处效果越强 · 补选 / 去除修改边界（Shift 临时反向）· ' +
                    '「显示」切换红色叠加 · 完成后点「完成」或按 Esc，保留选区和强度并收起选区显示'
            }
        }
    }

    async function runBodyDetection(force) {
        if (!active || !bodyEditing || bodyBusy) return
        const token = ++bodyToken
        if (!root.GradeStyle || !root.GradeStyle.detectPersons) {
            bodyBusy = false
            updateMaskUi()
            updateRegionUi()
            updatePersonUi()
            setStatus('人体识别：本地识别模块不可用，可用「补选」手动画出人体选区（完成后点「完成」或按 Esc）')
            return
        }
        bodyBusy = true
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        setStatus('正在识别人体…')
        let res = null
        try {
            res = await root.GradeStyle.detectPersons(source, (msg) => {
                if (active && token === bodyToken && bodyEditing) setStatus(msg)
            })
        } catch (e) { res = null }
        if (!active || token !== bodyToken || !bodyEditing) {
            if (token === bodyToken) {
                bodyBusy = false
                updatePersonUi()
            }
            return
        }
        bodyBusy = false
        const target = bodyTarget
        const hasBody = !!(res && res.canvas && res.coverage > 0.002)
        if (target === 'mask') {
            applyDetectedBodyToMask(hasBody ? res : null)
        } else if (target === 'region') {
            if (!regionCanvas || !regionCtx) prepareRegionCanvas(null)
            applyDetectedBodyToRegion(hasBody ? res : null)
        }
        setTouched(hasEffect() || maskPainted || regionBodyActive || regionEdited || maskStrokes.length > 0)
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        updateOverlayState()
        scheduleFrame()
        scheduleOverlay()
        if (!hasBody) {
            setStatus(res
                ? '没有识别人体：可用「补选」手动画出人体选区，完成后点「完成」或按 Esc'
                : '人体识别不可用或失败：可用「补选」手动画出人体选区，完成后点「完成」或按 Esc')
            return
        }
        setStatus('已识别人体：约占画面 ' + Math.round((res.coverage || 0) * 100) +
            '%，选区强度 ' + activeBodyStrength() + '%；可调强度或用「补选 / 去除」修改边界，完成后点「完成」或按 Esc')
    }

    function enterBodyEditing() {
        if (!active) return
        if (bodyEditing) {
            finishBodyEditing()
            return
        }
        bodyTarget = bodyTargetNow()
        if (bodyTarget === 'mask') {
            if (!ensureMaskCanvas() || !ensureBodyMaskCanvases()) {
                setStatus('人体识别：蒙版尚未准备好，请稍后再试')
                return
            }
        } else {
            if (!regionCanvas || !regionCtx) prepareRegionCanvas(null)
            if (!regionCanvas || !regionCtx) {
                setStatus('人体识别：选区尚未准备好，请稍后再试')
                return
            }
        }
        // 进入人体选区编辑前收起其它会抢指针的工具与常规选区笔刷
        if (lightMode) setLightMode(false)
        if (toneMode) setToneMode(null)
        if (castOpen || castPick) closeCastRow()
        if (clarityOpen) setClarityOpen(false)
        if (maskStroke) endMaskStroke()
        if (regionStroke) endRegionStroke()
        maskMode = null
        maskCursorNorm = null
        regionToolOpen = false
        regionEditMode = null
        regionStroke = null
        regionCursorNorm = null
        bodyEditing = true
        bodyEditMode = 'add'
        bodyStroke = null
        bodyCursorNorm = null
        bodyUndo = []
        bodyBusy = false
        bodyView = true
        let needDetect = false
        if (bodyTarget === 'mask') {
            // 人体调整必须作用在全局最终蒙版上：先把当前蒙版（含已有手动画笔）固化成底稿，
            // 再把人体选区内的数值调整到「选区强度」；之后强度 / 边界变化都重算这一区域
            if (!bodyMaskBaseReady) {
                fillCanvasBlack(bodyMaskCtx, bodyMaskW, bodyMaskH)
                fillCanvasBlack(bodyMaskAutoCtx, bodyMaskW, bodyMaskH)
                bodyMaskExists = true
                bodyMaskStrength = 100
                initBodyMaskBase()
                needDetect = true
            } else {
                bodyMaskExists = true
            }
            maskView = true
        } else {
            regionStroke = null
            regionCursorNorm = null
            if (!regionBodyBaseValid) {
                initRegionBodyBase()
                regionBodyActive = true
                regionEdited = false
                bodyMaskStrength = 100
                bodyUndo = []
                needDetect = true
            } else {
                // 之前完成过人体选区：继续在同一个全局最终选区上调整，保留外面手动修过的值
                initRegionBodyBase()
                regionBodyActive = true
                bodyUndo = []
            }
            regionView = true
        }
        setTouched(hasEffect() || maskPainted || regionBodyActive || regionEdited || maskStrokes.length > 0)
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        if (needDetect) {
            runBodyDetection(false)
        } else {
            setStatus(bodyTarget === 'region'
                ? '人体选区：红色越深 = 效果越强；可调选区强度或用补选 / 去除修改边界，完成后点「完成」或按 Esc'
                : '人体选区：红色越深 = 效果越强；可调选区强度或用补选 / 去除修改边界，完成后点「完成」或按 Esc')
        }
    }

    function finishBodyEditing(silent) {
        if (!bodyEditing) return
        if (bodyStroke) endBodyStroke()
        const target = bodyTarget
        bodyEditing = false
        cancelBodyDetection()
        bodyStroke = null
        bodyCursorNorm = null
        bodyEditMode = 'add'
        bodyUndo = []
        if (target === 'mask') {
            maskMode = null
            maskView = false
            maskCursorNorm = null
        } else {
            regionToolOpen = false
            regionEditMode = null
            regionView = false
            regionCursorNorm = null
            regionStroke = null
        }
        bodyTarget = ''
        bodyView = false
        updateMaskUi()
        updateRegionUi()
        updatePersonUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        if (!silent) {
            if (target === 'mask') {
                setStatus('已完成人体选区：选区与强度保留，红色叠加已收起；点「选区」→「人体识别」可继续修改')
            } else {
                setStatus(regionBodyActive
                    ? '已完成人体选区：选区与强度保留；可点「选区」继续修边或调整「选区强度」'
                    : '已结束人体选区编辑')
            }
        }
    }

    // 普通 / 风格模式人体选区编辑时的 2D 红色叠加：显示当前最终蒙版（含人体选区调整与
    // 手动笔迹），红色越深 = 该处调色效果越强，与 shader 里 maskView 的公式一致
    // （已使用 × (0.10 + 0.55 × (1 − 保护量))）。拖动人体边界笔刷时先用边界画布即时反馈，
    // 松手后再回到最终蒙版显示。
    function drawBodyOverlay(ctx, geom) {
        if (!bodyMaskW || !bodyMaskH) return
        const liveBoundary = !!bodyStroke
        const ow = bodyMaskW
        const oh = bodyMaskH
        if (!bodyOverlayCanvas || bodyOverlayCanvas.width !== ow || bodyOverlayCanvas.height !== oh) {
            bodyOverlayCanvas = document.createElement('canvas')
            bodyOverlayCanvas.width = ow
            bodyOverlayCanvas.height = oh
            bodyOverlayCtx = bodyOverlayCanvas.getContext('2d')
            bodyOverlayImg = null
        }
        if (!bodyOverlayCtx) return
        if (!bodyOverlayImg || bodyOverlayImg.width !== ow || bodyOverlayImg.height !== oh) {
            bodyOverlayImg = bodyOverlayCtx.createImageData(ow, oh)
        }
        const out = bodyOverlayImg.data
        if (liveBoundary) {
            if (!bodyMaskCanvas || !bodyMaskCtx) return
            let src = null
            try { src = bodyMaskCtx.getImageData(0, 0, ow, oh) } catch (e) { return }
            const d = src.data
            const keep = 1 - clamp(bodyMaskStrength, 0, 100) / 100
            for (let i = 0; i < d.length; i += 4) {
                const wgt = d[i] / 255
                if (!(wgt > 0.002)) {
                    out[i + 3] = 0
                    continue
                }
                const a = 0.10 + 0.55 * (1 - wgt * keep)
                out[i] = 255
                out[i + 1] = 77
                out[i + 2] = 46
                out[i + 3] = Math.round(clamp(a, 0, 1) * 255)
            }
        } else {
            if (!maskTouched || !maskAlpha || !maskW || !maskH) return
            for (let oy = 0; oy < oh; oy++) {
                const my = Math.min(maskH - 1, Math.floor((oy + 0.5) * maskH / oh))
                const row = my * maskW
                let o = oy * ow * 4
                for (let ox = 0; ox < ow; ox++, o += 4) {
                    const mx = Math.min(maskW - 1, Math.floor((ox + 0.5) * maskW / ow))
                    const p = row + mx
                    if (!maskTouched[p]) {
                        out[o + 3] = 0
                        continue
                    }
                    const a = 0.10 + 0.55 * (1 - maskAlpha[p] / 255)
                    out[o] = 255
                    out[o + 1] = 77
                    out[o + 2] = 46
                    out[o + 3] = Math.round(clamp(a, 0, 1) * 255)
                }
            }
        }
        try {
            bodyOverlayCtx.putImageData(bodyOverlayImg, 0, 0)
            ctx.save()
            ctx.imageSmoothingEnabled = true
            ctx.imageSmoothingQuality = 'high'
            ctx.drawImage(bodyOverlayCanvas, geom.ox, geom.oy, geom.iw, geom.ih)
            ctx.restore()
        } catch (e) { /* 忽略 */ }
    }

    // 特殊模式人体选区编辑时，人体边界本身用淡红标出（尤其选区强度为 0 / 中间值时仍能看清
    // 正在补选 / 去除的范围）；最终蒙版的强弱仍由 WebGL 的选区显示叠加。
    function drawRegionBodyBoundary(ctx, geom) {
        if (!regionBodyCanvas || !regionBodyCtx || !(regionW > 0 && regionH > 0) || !regionBodyCanvas.width) return
        const ow = regionBodyCanvas.width
        const oh = regionBodyCanvas.height
        let src = null
        try { src = regionBodyCtx.getImageData(0, 0, ow, oh) } catch (e) { return }
        if (!bodyOverlayCanvas || bodyOverlayCanvas.width !== ow || bodyOverlayCanvas.height !== oh) {
            bodyOverlayCanvas = document.createElement('canvas')
            bodyOverlayCanvas.width = ow
            bodyOverlayCanvas.height = oh
            bodyOverlayCtx = bodyOverlayCanvas.getContext('2d')
            bodyOverlayImg = null
        }
        if (!bodyOverlayCtx) return
        if (!bodyOverlayImg || bodyOverlayImg.width !== ow || bodyOverlayImg.height !== oh) {
            bodyOverlayImg = bodyOverlayCtx.createImageData(ow, oh)
        }
        const d = src.data
        const out = bodyOverlayImg.data
        const keep = 1 - clamp(bodyMaskStrength, 0, 100) / 100
        const baseAlpha = 0.07 + 0.22 * keep
        for (let i = 0; i < d.length; i += 4) {
            const w = d[i] / 255
            if (!(w > 0.004)) {
                out[i + 3] = 0
                continue
            }
            out[i] = 255
            out[i + 1] = 77
            out[i + 2] = 46
            out[i + 3] = Math.round(clamp(w * baseAlpha, 0, 0.4) * 255)
        }
        try {
            bodyOverlayCtx.putImageData(bodyOverlayImg, 0, 0)
            ctx.save()
            ctx.imageSmoothingEnabled = true
            ctx.imageSmoothingQuality = 'high'
            ctx.drawImage(bodyOverlayCanvas, geom.ox, geom.oy, geom.iw, geom.ih)
            ctx.restore()
        } catch (e) { /* 忽略 */ }
    }

    function rebuildMask() {
        if (!maskAlpha) return
        const n = maskW * maskH
        if (maskAuto) maskAlpha.set(maskAuto)
        else maskAlpha.fill(0)
        maskAcc.fill(0)
        if (maskTouched) {
            if (maskAutoTouched) {
                for (let p = 0; p < n; p++) maskTouched[p] = maskAutoTouched[p] ? 1 : 0
            } else {
                maskTouched.fill(0)
            }
        }
        for (const s of maskStrokes) {
            // 每一笔都从「落笔之前」的蒙版往上累加，重现当时的叠加顺序
            maskBase.set(maskAlpha)
            maskAcc.fill(0)
            maskPrev.fill(0)
            const sign = s.mode === 'strengthen' ? -1 : 1
            for (const pt of s.points) applyMaskDab(pt.x, pt.y, s, sign)
        }
        maskPending = null
        if (maskCtx && maskCanvas) maskCtx.clearRect(0, 0, maskW, maskH)
        syncMaskRect({ x0: 0, y0: 0, x1: maskW - 1, y1: maskH - 1 })
        maskPainted = !!maskBasePainted || maskStrokes.length > 0 ||
            (maskAutoKind === 'person' && bodyMaskAny)
        maskDirty = null
        maskNeedsFullUpload = true
    }

    function undoMask() {
        if (maskStroke) endMaskStroke()
        if (!maskStrokes.length) {
            info(maskAutoKind === 'person'
                ? '没有可撤销的手动笔迹；人体选区的边界修改请点「选区」→「人体识别」后用「撤销」'
                : '没有可撤销的减弱蒙版涂抹')
            return
        }
        maskStrokes.pop()
        rebuildMask()
        setTouched(hasEffect() || maskPainted)
        updateMaskUi()
        scheduleFrame()
        setStatus(maskPainted
            ? ('已撤销一笔涂抹，还剩 ' + maskStrokes.length + ' 笔')
            : '已撤销最后一笔涂抹')
    }

    function flushMaskUpload() {
        if (!gl || !maskCanvas) return
        // WebGL 上下文恢复后纹理会丢，重新整张上传
        if (!maskNeedsFullUpload && gl.maskReady && !gl.maskReady()) maskNeedsFullUpload = true
        if (maskNeedsFullUpload) {
            let ok = false
            try { ok = gl.uploadMask(maskCanvas) } catch (e) { ok = false }
            if (ok) {
                maskNeedsFullUpload = false
                maskDirty = null
            }
            return
        }
        if (maskDirty) {
            let ok = false
            try { ok = gl.updateMask(maskCanvas, maskDirty) } catch (e) { ok = false }
            if (ok) maskDirty = null
        }
    }

    function syncMaskUi() {
        if (brushSizeEl) brushSizeEl.value = String(Math.round(brushSize))
        if (brushSizeVal) brushSizeVal.textContent = String(Math.round(brushSize))
        if (brushFeatherEl) brushFeatherEl.value = String(Math.round(brushFeather))
        if (brushFeatherVal) brushFeatherVal.textContent = String(Math.round(brushFeather))
        if (maskStrengthEl) maskStrengthEl.value = String(Math.round(maskStrength))
        if (maskStrengthVal) maskStrengthVal.textContent = String(Math.round(maskStrength))
        updateMaskUi()
    }

    function updateMaskUi() {
        // 第一行的「选区」按钮在普通模式下代表减弱 / 加强 / 均匀，特殊模式下代表选区
        if (regionBtn && !specialCfg()) {
            const on = !!(maskMode || (bodyEditing && bodyTarget === 'mask'))
            regionBtn.classList.toggle('on', on)
            regionBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (weakenBtn) {
            weakenBtn.classList.toggle('on', maskMode === 'weaken')
            weakenBtn.setAttribute('aria-pressed', maskMode === 'weaken' ? 'true' : 'false')
        }
        if (strengthenBtn) {
            strengthenBtn.classList.toggle('on', maskMode === 'strengthen')
            strengthenBtn.setAttribute('aria-pressed', maskMode === 'strengthen' ? 'true' : 'false')
        }
        if (evenBtn) {
            evenBtn.classList.toggle('on', maskMode === 'even')
            evenBtn.setAttribute('aria-pressed', maskMode === 'even' ? 'true' : 'false')
        }
        if (maskViewBtn) {
            maskViewBtn.classList.toggle('on', maskView)
            maskViewBtn.setAttribute('aria-pressed', maskView ? 'true' : 'false')
        }
        if (maskUndoBtn) maskUndoBtn.disabled = !maskStrokes.length
        if (maskRow) {
            // 人体选区编辑时由独立的 #grade-person-row 接管操作项
            maskRow.classList.toggle('hidden', (bodyEditing && bodyTarget === 'mask') || !(maskMode || maskView))
        }
        if (personBtn) {
            const bodyHere = (bodyEditing && bodyTarget === 'mask') || maskAutoKind === 'person'
            const busyHere = !!(bodyEditing && bodyBusy && bodyTarget === 'mask')
            personBtn.classList.remove('hidden')
            personBtn.classList.toggle('on', bodyHere)
            personBtn.setAttribute('aria-pressed', bodyHere ? 'true' : 'false')
            personBtn.disabled = busyHere
            personBtn.textContent = busyHere ? '识别中…' : '人体识别'
            personBtn.title = bodyMaskExists
                ? '人体识别：继续编辑当前人体选区（统一调整「选区强度」、用补选 / 去除修改边界）；完成后点「完成」或按 Esc'
                : '人体识别：用本地语义分割模型自动识别人体并建立人体选区，统一用「选区强度」控制效果强弱（100 = 人体完全应用当前效果，0 = 人体保持原样、不应用当前效果），并可手动修改边界；完成后点「完成」或按 Esc。首次识别才会加载模型，不联网'
        }
        if (maskHint) {
            const hasBody = maskAutoKind === 'person' && bodyMaskAny
            let desc = ''
            if (maskMode === 'weaken') {
                desc = '减弱：涂抹处效果变弱（边缘已羽化）'
            } else if (maskMode === 'strengthen') {
                desc = '加强：涂回被减弱的区域'
            } else if (maskMode === 'even') {
                desc = '均匀：把涂抹处的高低差抹成平滑过渡'
            } else if (hasBody) {
                desc = bodyMaskStrength <= 0
                    ? '人体选区已建立：选区强度 0%（人体不应用当前效果）'
                    : (bodyMaskStrength >= 100
                        ? '人体选区已建立：选区强度 100%（人体完全应用当前效果）'
                        : ('人体选区已建立：选区强度 ' + bodyMaskStrength + '%（人体按比例应用效果）'))
            } else if (maskPainted) {
                desc = '已涂抹 ' + maskStrokes.length + ' 笔减弱蒙版'
            } else if (styleHasEffect()) {
                desc = '风格效果蒙版：可用减弱 / 加强 / 均匀修边，点「人体识别」可建立人体选区'
            } else {
                desc = '减弱蒙版：涂抹处效果变弱，边缘自动羽化；点「人体识别」可自动建立人体选区'
            }
            if (hasBody && maskMode) desc += ' · 人体选区强度 ' + bodyMaskStrength + '%'
            if (maskView) desc += ' · 红色越深 = 效果越强'
            // 行内只留短标题，长描述和当前状态都放进悬停提示，避免把操作条撑宽
            maskHint.textContent = '效果蒙版'
            maskHint.title = '效果蒙版：' + desc +
                ' · 涂抹减弱 / Shift 反向加强 / M 开关 / E 均匀 / V 显示 / Ctrl+滚轮或 [ ] 调笔刷 / 滚轮缩放'
        }
        updatePersonUi()
    }

    function setMaskMode(mode) {
        if (!active) return
        const next = (mode === 'weaken' || mode === 'strengthen' || mode === 'even') ? mode : null
        if (next && bodyEditing) finishBodyEditing(true)
        if (maskStroke) endMaskStroke()
        if (next && lightMode) setLightMode(false)
        if (next && toneMode) setToneMode(null)
        if (next) setClarityOpen(false)
        if (next) closeCastRow()
        if (next) closeFxRow()
        if (next) {
            if (regionToolOpen) setRegionTool(false)
            if (regionView) setRegionView(false)
        }
        maskMode = next
        if (next) {
            maskLastPoint = null
        }
        maskCursorNorm = null
        updateMaskUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        if (next === 'weaken') {
            setStatus('减弱：在画面上涂抹，涂到处效果变弱（M 关闭）')
        } else if (next === 'strengthen') {
            setStatus('加强：涂回被减弱的区域（Shift 反向）')
        } else if (next === 'even') {
            setStatus('均匀：涂抹处把蒙版的高低差抹成平滑过渡（E 关闭）')
        } else {
            setStatus(maskPainted ? '已退出蒙版涂抹；结果保留，按 M 继续' : '已关闭减弱蒙版')
        }
    }

    function setMaskView(on) {
        if (!active) return
        const next = !!on
        if (next && bodyEditing) finishBodyEditing(true)
        if (next) {
            if (lightMode) setLightMode(false)
            if (toneMode) setToneMode(null)
            closeCastRow()
            closeFxRow()
            setClarityOpen(false)
            if (regionToolOpen) setRegionTool(false)
            if (regionView) setRegionView(false)
        }
        maskView = next
        updateMaskUi()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        setStatus(maskView
            ? (maskPainted ? '显示蒙版：红色越深 = 调色效果越强（V 关闭）' : '显示蒙版：还没有涂抹减弱蒙版')
            : '已关闭蒙版查看')
    }

    function setBrushSize(v) {
        const next = clamp(Math.round(v), MASK_BRUSH_MIN, MASK_BRUSH_MAX)
        if (next === brushSize) return
        brushSize = next
        if (brushSizeEl) brushSizeEl.value = String(next)
        if (brushSizeVal) brushSizeVal.textContent = String(next)
        scheduleFrame()
        setStatus('笔刷 ' + next + ' px')
    }

    function setBrushFeather(v) {
        const next = clamp(Math.round(v), 0, 100)
        if (next === brushFeather) return
        brushFeather = next
        if (brushFeatherEl) brushFeatherEl.value = String(next)
        if (brushFeatherVal) brushFeatherVal.textContent = String(next)
        scheduleFrame()
        setStatus('羽化 ' + next)
    }

    function setMaskStrength(v) {
        const next = clamp(Math.round(v), 0, 100)
        if (next === maskStrength) return
        maskStrength = next
        if (maskStrengthEl) maskStrengthEl.value = String(next)
        if (maskStrengthVal) maskStrengthVal.textContent = String(next)
        setTouched(hasEffect() || maskPainted)
        scheduleFrame()
        setStatus('减弱强度 ' + next + '%' + (next === 100 ? '：涂抹处完全回到原图' : ''))
    }

    // ===== 提亮 / 压暗 =====
    // 和减弱蒙版共用笔刷形状，但记录的是带符号的明暗值：128 中性，提亮往上加、压暗往下减。
    // 每一笔的力度在落笔时固化，之后拖滑杆只影响新笔迹，撤销 / 重建结果保持一致。
    function toneScale() {
        return W > 0 && toneW > 0 ? toneW / W : 1
    }

    function ensureToneCanvas() {
        if (!(W > 0 && H > 0)) return false
        let w = W
        let h = H
        const long = Math.max(W, H)
        if (long > TONE_MAX) {
            const s = TONE_MAX / long
            w = Math.max(1, Math.round(W * s))
            h = Math.max(1, Math.round(H * s))
        }
        if (toneCanvas && toneCtx && toneW === w && toneH === h) return true
        toneCanvas = document.createElement('canvas')
        toneCanvas.width = w
        toneCanvas.height = h
        toneW = w
        toneH = h
        toneCtx = toneCanvas.getContext('2d', { willReadFrequently: true })
        if (!toneCtx) {
            toneCanvas = null
            toneW = 0
            toneH = 0
            return false
        }
        toneData = new Uint8ClampedArray(w * h)
        toneData.fill(TONE_NEUTRAL)
        toneImg = toneCtx.createImageData(w, h)
        const td = toneImg.data
        for (let i = 0; i < td.length; i += 4) {
            td[i] = TONE_NEUTRAL
            td[i + 1] = TONE_NEUTRAL
            td[i + 2] = TONE_NEUTRAL
            td[i + 3] = 255
        }
        toneCtx.putImageData(toneImg, 0, 0)
        tonePending = null
        toneDirty = null
        toneNeedsFullUpload = true
        return true
    }

    function toneDab(mx, my, stroke, sign) {
        if (!toneData || !(stroke.rad > 0)) return null
        const rad = stroke.rad
        const inner = featherInner(rad, stroke.feather)
        const amount = clamp(stroke.flow, 0, 255)
        if (!(amount > 0)) return null
        const r2 = rad * rad
        const x0 = Math.max(0, Math.floor(mx - rad))
        const x1 = Math.min(toneW - 1, Math.ceil(mx + rad))
        const y0 = Math.max(0, Math.floor(my - rad))
        const y1 = Math.min(toneH - 1, Math.ceil(my + rad))
        if (x1 < x0 || y1 < y0) return null
        for (let y = y0; y <= y1; y++) {
            const dy = y + 0.5 - my
            const dy2 = dy * dy
            if (dy2 >= r2) continue
            const half = Math.sqrt(r2 - dy2)
            const sx = Math.max(x0, Math.ceil(mx - half))
            const ex = Math.min(x1, Math.floor(mx + half))
            if (ex < sx) continue
            let p = y * toneW + sx
            for (let x = sx; x <= ex; x++, p++) {
                const dx = x + 0.5 - mx
                const dist = Math.sqrt(dx * dx + dy2)
                if (dist >= rad) continue
                const cov = brushCoverage(dist, rad, inner)
                if (!(cov > 0)) continue
                const v = toneData[p] + sign * amount * cov
                toneData[p] = v < 0 ? 0 : (v > 255 ? 255 : v)
            }
        }
        return { x0, y0, x1, y1 }
    }

    function syncToneRect(r) {
        if (!toneCtx || !toneImg || !toneData || !r) return
        const x0 = clamp(Math.floor(r.x0), 0, toneW - 1)
        const y0 = clamp(Math.floor(r.y0), 0, toneH - 1)
        const x1 = clamp(Math.ceil(r.x1), 0, toneW - 1)
        const y1 = clamp(Math.ceil(r.y1), 0, toneH - 1)
        if (x1 < x0 || y1 < y0) return
        const d = toneImg.data
        for (let y = y0; y <= y1; y++) {
            let p = y * toneW + x0
            let o = p * 4
            for (let x = x0; x <= x1; x++, p++, o += 4) {
                const v = toneData[p]
                d[o] = v
                d[o + 1] = v
                d[o + 2] = v
                d[o + 3] = 255
            }
        }
        toneCtx.putImageData(toneImg, 0, 0, x0, y0, x1 - x0 + 1, y1 - y0 + 1)
    }

    function flushTonePending() {
        if (!tonePending) return
        const r = tonePending
        tonePending = null
        syncToneRect(r)
    }

    function markToneDirty(x0, y0, x1, y1) {
        if (!toneDirty) {
            toneDirty = { x0, y0, x1, y1 }
            return
        }
        if (x0 < toneDirty.x0) toneDirty.x0 = x0
        if (y0 < toneDirty.y0) toneDirty.y0 = y0
        if (x1 > toneDirty.x1) toneDirty.x1 = x1
        if (y1 > toneDirty.y1) toneDirty.y1 = y1
    }

    function applyTonePoint(mx, my) {
        if (!toneStroke) return
        const sign = toneStroke.mode === 'lighten' ? 1 : -1
        const r = toneDab(mx, my, toneStroke, sign)
        if (!r) return
        markToneDirty(r.x0 - 2, r.y0 - 2, r.x1 + 2, r.y1 + 2)
        if (!tonePending) {
            tonePending = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }
        } else {
            if (r.x0 < tonePending.x0) tonePending.x0 = r.x0
            if (r.y0 < tonePending.y0) tonePending.y0 = r.y0
            if (r.x1 > tonePending.x1) tonePending.x1 = r.x1
            if (r.y1 > tonePending.y1) tonePending.y1 = r.y1
        }
    }

    function addTonePoint(mx, my) {
        if (!toneStroke) return
        toneStroke.points.push({ x: mx, y: my })
        applyTonePoint(mx, my)
        toneLastPoint = { x: mx, y: my }
    }

    function effectiveToneMode() {
        if (!toneMode) return null
        if (!shiftDown) return toneMode
        return toneMode === 'lighten' ? 'darken' : 'lighten'
    }

    function beginToneStroke(e) {
        if (!toneCtx || !toneMode) return false
        const p = normFromClient(e)
        if (!p) return false
        const mode = effectiveToneMode()
        if (!mode) return false
        const flow = clamp(toneStrength, 0, 100) / 100 * TONE_FLOW
        if (!(flow > 0)) {
            setStatus('力度是 0：先把「力度」调大再涂抹')
            return false
        }
        e.preventDefault()
        tonePointerId = e.pointerId
        toneStroke = {
            mode,
            rad: Math.max(0.75, toneSize * 0.5 * toneScale()),
            feather: toneFeather,
            flow,
            points: [],
        }
        toneStrokes.push(toneStroke)
        if (toneStrokes.length > TONE_HISTORY_MAX) toneStrokes.shift()
        toneLastPoint = null
        addTonePoint(p.nu * toneW, p.nv * toneH)
        flushTonePending()
        toneHasAny = true
        setTouched(true)
        updateToneUi()
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        setStatus(mode === 'lighten'
            ? '提亮：涂抹处变亮，暗部抬得多、高光保留层次（Shift 反向）'
            : '压暗：涂抹处变暗，中高光压得明显、暗部保留结构（Shift 反向）')
        scheduleFrame()
        return true
    }

    function moveToneStroke(e) {
        if (!toneStroke) return false
        const p = normFromClient(e)
        if (!p) {
            toneLastPoint = null
            scheduleFrame()
            return false
        }
        const mx = p.nu * toneW
        const my = p.nv * toneH
        if (!toneLastPoint) {
            addTonePoint(mx, my)
            flushTonePending()
            return true
        }
        const dx = mx - toneLastPoint.x
        const dy = my - toneLastPoint.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        const spacing = Math.max(1, toneStroke.rad * 0.12)
        if (dist < spacing) return true
        const steps = Math.floor(dist / spacing)
        const ux = dx / dist
        const uy = dy / dist
        let cx = toneLastPoint.x
        let cy = toneLastPoint.y
        for (let k = 0; k < steps; k++) {
            cx += ux * spacing
            cy += uy * spacing
            toneStroke.points.push({ x: cx, y: cy })
            applyTonePoint(cx, cy)
        }
        toneLastPoint = { x: cx, y: cy }
        flushTonePending()
        scheduleFrame()
        return true
    }

    function endToneStroke() {
        if (!toneStroke) return
        flushTonePending()
        toneStroke = null
        toneLastPoint = null
        if (tonePointerId != null) {
            try { overlay.releasePointerCapture(tonePointerId) } catch (err) { /* 忽略 */ }
            tonePointerId = null
        }
        toneHasAny = toneStrokes.length > 0
        updateToneUi()
        scheduleFrame()
    }

    function clearTonePixels() {
        toneStrokes = []
        toneStroke = null
        toneLastPoint = null
        toneHasAny = false
        tonePending = null
        if (toneData) toneData.fill(TONE_NEUTRAL)
        if (toneImg) {
            const td = toneImg.data
            for (let i = 0; i < td.length; i += 4) {
                td[i] = TONE_NEUTRAL
                td[i + 1] = TONE_NEUTRAL
                td[i + 2] = TONE_NEUTRAL
                td[i + 3] = 255
            }
            if (toneCtx) toneCtx.putImageData(toneImg, 0, 0)
        }
        toneDirty = null
        toneNeedsFullUpload = true
    }

    function clearTone() {
        if (!active) return
        if (toneStroke) endToneStroke()
        clearTonePixels()
        setTouched(hasEffect())
        updateToneUi()
        updateBarMetrics()
        scheduleFrame()
        setStatus('已清空提亮 / 压暗笔迹；调色、光源与蒙版保持不变')
    }

    function rebuildTone() {
        if (!toneData) return
        toneData.fill(TONE_NEUTRAL)
        for (const s of toneStrokes) {
            const sign = s.mode === 'lighten' ? 1 : -1
            for (const pt of s.points) toneDab(pt.x, pt.y, s, sign)
        }
        syncToneRect({ x0: 0, y0: 0, x1: toneW - 1, y1: toneH - 1 })
        toneHasAny = toneStrokes.length > 0
        tonePending = null
        toneDirty = null
        toneNeedsFullUpload = true
        updateToneUi()
    }

    function undoTone() {
        if (toneStroke) endToneStroke()
        if (!toneStrokes.length) {
            info('没有可撤销的提亮 / 压暗笔迹')
            return
        }
        toneStrokes.pop()
        rebuildTone()
        setTouched(hasEffect())
        scheduleFrame()
        setStatus(toneStrokes.length
            ? ('已撤销一笔，还剩 ' + toneStrokes.length + ' 笔')
            : '已撤销最后一笔提亮 / 压暗')
    }

    function flushToneUpload() {
        if (!gl || !toneCanvas) return
        // WebGL 上下文恢复后纹理会丢，重新整张上传
        if (!toneNeedsFullUpload && gl.toneReady && !gl.toneReady()) toneNeedsFullUpload = true
        if (toneNeedsFullUpload) {
            let ok = false
            try { ok = gl.uploadTone(toneCanvas) } catch (e) { ok = false }
            if (ok) {
                toneNeedsFullUpload = false
                toneDirty = null
            }
            return
        }
        if (toneDirty) {
            let ok = false
            try { ok = gl.updateTone(toneCanvas, toneDirty) } catch (e) { ok = false }
            if (ok) toneDirty = null
        }
    }

    function syncToneUi() {
        if (toneSizeEl) toneSizeEl.value = String(Math.round(toneSize))
        if (toneSizeVal) toneSizeVal.textContent = String(Math.round(toneSize))
        if (toneFeatherEl) toneFeatherEl.value = String(Math.round(toneFeather))
        if (toneFeatherVal) toneFeatherVal.textContent = String(Math.round(toneFeather))
        if (toneStrengthEl) toneStrengthEl.value = String(Math.round(toneStrength))
        if (toneStrengthVal) toneStrengthVal.textContent = String(Math.round(toneStrength))
        updateToneUi()
    }

    function updateToneUi() {
        if (toneBtn) {
            toneBtn.classList.toggle('on', !!toneMode)
            toneBtn.setAttribute('aria-pressed', toneMode ? 'true' : 'false')
        }
        if (dodgeBtn) {
            dodgeBtn.classList.toggle('on', toneMode === 'lighten')
            dodgeBtn.setAttribute('aria-pressed', toneMode === 'lighten' ? 'true' : 'false')
        }
        if (burnBtn) {
            burnBtn.classList.toggle('on', toneMode === 'darken')
            burnBtn.setAttribute('aria-pressed', toneMode === 'darken' ? 'true' : 'false')
        }
        if (toneRow) toneRow.classList.toggle('hidden', !toneMode)
        if (toneUndoBtn) toneUndoBtn.disabled = !toneStrokes.length
        if (toneHint) {
            if (toneMode === 'lighten') toneHint.textContent = '提亮：涂抹处变亮，Shift 临时压暗'
            else if (toneMode === 'darken') toneHint.textContent = '压暗：涂抹处变暗，Shift 临时提亮'
            else if (toneHasAny) toneHint.textContent = '提亮 / 压暗：已涂 ' + toneStrokes.length + ' 笔'
            else toneHint.textContent = '提亮 / 压暗：像重新打光，只改明暗不改色相'
        }
    }

    function setToneMode(mode) {
        if (!active) return
        const next = (mode === 'lighten' || mode === 'darken') ? mode : null
        if (next && bodyEditing) finishBodyEditing(true)
        if (toneStroke) endToneStroke()
        if (next) {
            if (lightMode) setLightMode(false)
            if (maskMode) setMaskMode(null)
            if (maskView) setMaskView(false)
            if (castOpen || castPick) closeCastRow()
            closeFxRow()
            setClarityOpen(false)
            if (regionToolOpen) setRegionTool(false)
            if (regionView) setRegionView(false)
        }
        toneMode = next
        toneLastPoint = null
        toneCursorNorm = null
        updateToneUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        if (next === 'lighten') {
            setStatus('提亮：在画面上涂抹，涂到处变亮（Shift 反向压暗）')
        } else if (next === 'darken') {
            setStatus('压暗：在画面上涂抹，涂到处变暗（Shift 反向提亮）')
        } else {
            setStatus(toneHasAny ? '已退出明暗笔刷；笔迹保留，按 1 / 2 继续' : '已关闭明暗笔刷')
        }
    }

    function setToneSize(v) {
        const next = clamp(Math.round(v), TONE_BRUSH_MIN, TONE_BRUSH_MAX)
        if (next === toneSize) return
        toneSize = next
        if (toneSizeEl) toneSizeEl.value = String(next)
        if (toneSizeVal) toneSizeVal.textContent = String(next)
        scheduleFrame()
        setStatus('笔刷 ' + next + ' px')
    }

    function setToneFeather(v) {
        const next = clamp(Math.round(v), 0, 100)
        if (next === toneFeather) return
        toneFeather = next
        if (toneFeatherEl) toneFeatherEl.value = String(next)
        if (toneFeatherVal) toneFeatherVal.textContent = String(next)
        scheduleFrame()
        setStatus('羽化 ' + next)
    }

    function setToneStrength(v) {
        const next = clamp(Math.round(v), 0, 100)
        if (next === toneStrength) return
        toneStrength = next
        if (toneStrengthEl) toneStrengthEl.value = String(next)
        if (toneStrengthVal) toneStrengthVal.textContent = String(next)
        // 力度只影响之后的新笔迹，已经涂好的部分不变，所以这里不改未保存状态
        scheduleFrame()
        setStatus('提亮 / 压暗力度 ' + next + '%')
    }

    // ===== 覆盖层指针（打光 / 减弱蒙版 / 明暗笔刷 / 空格拖动） =====
    function onOverlayDown(e) {
        if (!active || !enabled || e.button !== 0) return
        // 以指针事件的 Shift 状态为准，避免按键状态残留把加强 / 减弱方向带反
        if (typeof e.shiftKey === 'boolean' && e.shiftKey !== shiftDown) shiftDown = e.shiftKey
        if (spaceDown) {
            overlayPan = { x: e.clientX, y: e.clientY }
            e.preventDefault()
            try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            overlay.style.cursor = 'grabbing'
            return
        }
        if (castPick) {
            sampleNeutral(e)
            return
        }
        if (bodyEditing) {
            beginBodyStroke(e)
            return
        }
        if (regionToolOpen && regionEditMode) {
            beginRegionStroke(e)
            return
        }
        if (toneMode) {
            beginToneStroke(e)
            return
        }
        if (maskMode) {
            beginMaskStroke(e)
            return
        }
        if (lightMode) onLightDown(e)
    }

    function onOverlayMove(e) {
        if (!active || !enabled) return
        if (maskMode) {
            const p = normFromClient(e)
            maskCursorNorm = p ? { nu: p.nu, nv: p.nv } : null
            if (e.shiftKey !== shiftDown) shiftDown = e.shiftKey
        }
        if (toneMode) {
            const p = normFromClient(e)
            toneCursorNorm = p ? { nu: p.nu, nv: p.nv } : null
            if (e.shiftKey !== shiftDown) shiftDown = e.shiftKey
        }
        if (bodyEditing) {
            const p = normFromClient(e)
            bodyCursorNorm = p ? { nu: p.nu, nv: p.nv } : null
            if (e.shiftKey !== shiftDown) shiftDown = e.shiftKey
        }
        if (regionToolOpen && regionEditMode) {
            const p = normFromClient(e)
            regionCursorNorm = p ? { nu: p.nu, nv: p.nv } : null
            if (e.shiftKey !== shiftDown) shiftDown = e.shiftKey
        }
        if (overlayPan) {
            const dx = e.clientX - overlayPan.x
            const dy = e.clientY - overlayPan.y
            overlayPan.x = e.clientX
            overlayPan.y = e.clientY
            if (hook && hook.panBy) {
                try { hook.panBy(dx, dy) } catch (err) { /* 忽略 */ }
            }
            scheduleFrame()
        } else if (bodyStroke) {
            moveBodyStroke(e)
        } else if (toneStroke) {
            moveToneStroke(e)
        } else if (maskStroke) {
            moveMaskStroke(e)
        } else if (regionStroke) {
            moveRegionStroke(e)
        } else if (lightDrag) {
            onLightMove(e)
        } else if (bodyEditing || maskMode || toneMode || regionEditMode) {
            scheduleOverlay()
        }
        if (lightMode && !lightDrag && !overlayPan) updateLightHoverCursor(e)
    }

    function onOverlayUp(e) {
        if (overlayPan) {
            overlayPan = null
            try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            updateOverlayState()
            scheduleOverlay()
            return
        }
        if (bodyStroke) {
            endBodyStroke()
            return
        }
        if (toneStroke) {
            endToneStroke()
            try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            return
        }
        if (maskStroke) {
            endMaskStroke()
            try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            return
        }
        if (regionStroke) {
            endRegionStroke()
            try { overlay.releasePointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
            return
        }
        if (lightDrag) onLightUp(e)
    }

    function onOverlayLeave() {
        if (bodyStroke || toneStroke || maskStroke || regionStroke || overlayPan || lightDrag) return
        let dirty = false
        if (bodyEditing && bodyCursorNorm) {
            bodyCursorNorm = null
            dirty = true
        }
        if (maskMode && maskCursorNorm) {
            maskCursorNorm = null
            dirty = true
        }
        if (toneMode && toneCursorNorm) {
            toneCursorNorm = null
            dirty = true
        }
        if (regionEditMode && regionCursorNorm) {
            regionCursorNorm = null
            dirty = true
        }
        if (dirty) scheduleOverlay()
    }

    function onOverlayWheel(e) {
        if (!active || !enabled) return
        e.preventDefault()
        e.stopPropagation()
        // 滚轮增量统一成按像素（按行 / 按页的设备也适用）
        let dy = e.deltaY
        if (e.deltaMode === 1) dy *= 16
        else if (e.deltaMode === 2) dy *= 400
        // Ctrl+滚轮调笔刷大小，和液化 / 磨皮保持一致；没有蒙版笔刷时仍用于缩放。
        if ((e.ctrlKey || e.metaKey) && (bodyEditing || maskMode || toneMode || regionEditMode)) {
            const k = Math.max(-2, Math.min(2, -dy / 100))
            if (k) {
                if (bodyEditing) setBodyBrushSize(bodyBrushSize * Math.pow(1.1, k))
                else if (maskMode) setBrushSize(brushSize * Math.pow(1.1, k))
                else if (toneMode) setToneSize(toneSize * Math.pow(1.1, k))
                else setRegionSize(regionBrushSize * Math.pow(1.1, k))
            }
            return
        }
        // 普通滚轮缩放画面；调色 / 蒙版画布跟着主界面几何一起更新
        if (hook && hook.zoomAt) {
            try { hook.zoomAt(dy < 0 ? 1.1 : 1 / 1.1, e.clientX, e.clientY) } catch (err) { /* 忽略 */ }
        }
    }

    // ===== 参数 / 界面 =====
    function setParam(key, v) {
        const lim = (key === 'clarity' || key === 'blacks' || key === 'whites' || key === 'curve') ? [0, 100] : [-100, 100]
        if (styleHasEffect()) {
            // 风格模式下通透参数行是收起的；防止残留输入 / 快捷键误改，保持两套状态分开
            const node0 = ranges[key]
            if (node0) node0.value = String(params[key])
            setStatus('当前是风格模式；先点「应用」保留风格，或点「默认」取消风格后再调通透')
            return
        }
        params[key] = clamp(Math.round(v), lim[0], lim[1])
        // 用户在特殊模式里手动动过配方滑块：模型精修回来时不再用新类型覆盖
        if (specialCfg() && RECIPE_PARAM_KEYS.indexOf(key) >= 0) regionParamsDirty = true
        const node = ranges[key]
        if (node && parseFloat(node.value) !== params[key]) node.value = String(params[key])
        const vn = vals[key]
        if (vn) vn.textContent = (key === 'clarity' || key === 'blacks' || key === 'whites' || key === 'curve')
            ? String(params[key])
            : (params[key] > 0 ? '+' : '') + params[key]
        setTouched(hasEffect())
        scheduleFrame()
    }

    // 通透总强度：只缩放通透模块的输出，不改各个滑块的值，方便在模式预设上整体加减力度
    function setClarityAmount(v) {
        if (!active) return
        if (styleHasEffect()) {
            if (clarityAmountEl) clarityAmountEl.value = String(clarityAmount)
            if (clarityAmountVal) clarityAmountVal.textContent = String(clarityAmount)
            setStatus('当前是风格模式；先点「应用」保留风格，或点「默认」取消风格后再调通透总强度')
            return
        }
        clarityAmount = clamp(Math.round(v), 0, 100)
        if (clarityAmountEl && parseFloat(clarityAmountEl.value) !== clarityAmount) {
            clarityAmountEl.value = String(clarityAmount)
        }
        if (clarityAmountVal) clarityAmountVal.textContent = String(clarityAmount)
        setTouched(hasEffect())
        scheduleFrame()
        setStatus(clarityAmount > 0
            ? ('通透总强度 ' + clarityAmount + '%')
            : '已关闭通透效果（滑块参数保留，调回总强度即可恢复）')
    }

    function syncUi() {
        Object.keys(ranges).forEach((k) => {
            const node = ranges[k]
            if (node) node.value = String(params[k])
            const vn = vals[k]
            if (vn) vn.textContent = (k === 'clarity' || k === 'blacks' || k === 'whites' || k === 'curve')
                ? String(params[k])
                : (params[k] > 0 ? '+' : '') + params[k]
        })
        if (clarityAmountEl) clarityAmountEl.value = String(clarityAmount)
        if (clarityAmountVal) clarityAmountVal.textContent = String(clarityAmount)
        if (castAmountEl) castAmountEl.value = String(castAmount)
        if (castAmountVal) castAmountVal.textContent = String(castAmount)
        if (lightStrengthEl) lightStrengthEl.value = String(lightStrength)
        if (lightStrengthVal) lightStrengthVal.textContent = String(lightStrength)
        if (lightTempEl) lightTempEl.value = String(lightTemp)
        if (lightTempVal) lightTempVal.textContent = (lightTemp > 0 ? '+' : '') + lightTemp
        syncMaskUi()
        syncToneUi()
        syncRegionUi()
        updateLightUi()
        updateCastUi()
        updateClarityUi()
        updateFxUi()
    }

    function setStatus(msg) {
        if (statusEl) {
            statusEl.textContent = msg
            statusEl.title = msg
        }
    }

    // ===== 特殊操作（按口诀的特化改色） =====
    function fxStatusText() {
        const op = FX_OPS[fxId]
        if (!op) return '特殊操作：选一个操作'
        if (fxAmount <= 0) return '特殊操作：' + op.name + '（强度 0，已关闭）'
        return '特殊操作：' + op.name + '（' + op.brief + '）· 强度 ' + Math.round(fxAmount) + '%'
    }

    function updateFxUi() {
        if (fxBtn) {
            fxBtn.classList.toggle('on', fxOpen)
            fxBtn.setAttribute('aria-pressed', fxOpen ? 'true' : 'false')
        }
        if (fxRow) fxRow.classList.toggle('hidden', !fxOpen)
        if (fxHint) {
            fxHint.textContent = fxId && FX_OPS[fxId] ? (FX_OPS[fxId].name + ' · ' + FX_OPS[fxId].brief) : '特殊操作'
            fxHint.title = fxStatusText() + ' · 只对匹配的颜色 / 色调生效，按选区权重作用；选操作后拖「强度」统一控制，点「清除」取消'
        }
        for (const b of fxBtns) {
            const on = b.dataset.fx === fxId
            b.classList.toggle('on', on)
            b.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (fxAmountEl && parseFloat(fxAmountEl.value) !== fxAmount) fxAmountEl.value = String(Math.round(fxAmount))
        if (fxAmountVal) fxAmountVal.textContent = String(Math.round(fxAmount))
        if (fxClearBtn) fxClearBtn.disabled = !fxId
    }

    function closeFxRow() {
        if (!fxOpen) return
        fxOpen = false
        updateFxUi()
        updateBarMetrics()
        ensureBarFits()
    }

    function setFxOpen(on) {
        if (!active) return
        const next = !!on
        if (next && bodyEditing) finishBodyEditing(true)
        if (next) {
            if (lightMode) setLightMode(false)
            if (toneMode) setToneMode(null)
            if (maskMode) setMaskMode(null)
            if (maskView) setMaskView(false)
            if (regionToolOpen) setRegionTool(false)
            if (regionView) setRegionView(false)
            if (castOpen || castPick) closeCastRow()
            if (clarityOpen) setClarityOpen(false)
            if (styleOpen) setStyleOpen(false)
        }
        fxOpen = next
        updateFxUi()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        if (next) setStatus(fxStatusText())
        else setStatus(fxHasEffect()
            ? '已收起特殊操作参数；效果保留，再点「特殊操作」继续调整'
            : '已收起特殊操作')
    }

    function setFx(id) {
        if (!active || !FX_OPS[id]) return
        fxId = id
        if (!fxOpen) fxOpen = true
        setTouched(true)
        updateFxUi()
        scheduleFrame()
        const op = FX_OPS[id]
        info('特殊操作：' + op.name + '（' + op.brief + '）')
        setStatus(fxStatusText())
    }

    function setFxAmount(v) {
        if (!active) return
        fxAmount = clamp(Math.round(v), 0, 100)
        if (fxId) setTouched(hasEffect())
        updateFxUi()
        scheduleFrame()
        setStatus(fxStatusText())
    }

    function clearFx() {
        if (!active) return
        fxId = ''
        setTouched(hasEffect())
        updateFxUi()
        scheduleFrame()
        setStatus('已清除特殊操作')
    }

    // ===== 去偏色 =====
    // 手动去 / 加色：正数是去掉这个色相，负数是加强这个色相
    function castRemoveText() {
        const parts = []
        for (const [k, name] of REMOVE_KEYS) {
            const v = castRemove[k]
            if (Math.abs(v) < 0.5) continue
            parts.push(name + ' ' + (v > 0 ? '+' : '') + v + '%')
        }
        return parts.join(' / ')
    }

    // 每通道实际生效的校正量（%）：正数 = 该通道被加强（增益 > 1），负数 = 被减弱。
    // 已经乘上「自动强度」和「总强度」，和行尾三个滑块显示的数值是同一个。
    function castAppliedPct() {
        const g = castGain || [1, 1, 1]
        const mix = clamp(castStrength, 0, 100) / 100 * castAmountMix()
        return [
            (g[0] - 1) * mix * 100,
            (g[1] - 1) * mix * 100,
            (g[2] - 1) * mix * 100,
        ]
    }

    function fmtPct(v) {
        return Math.abs(v) < 0.05 ? '0.0%' : ((v > 0 ? '+' : '') + v.toFixed(1) + '%')
    }

    function castStateText() {
        const rm = castRemoveText()
        const dev = castGainDeviation()
        const pct = castAppliedPct()
        const applied = Math.max(Math.abs(pct[0]), Math.abs(pct[1]), Math.abs(pct[2])) >= 0.05
        // 手动调过通道之后，原图的估计方向已经不代表实际校正，只报「已微调」
        if (castGainEdited) {
            const bits = []
            if (rm) bits.push('手动去色：' + rm)
            if (applied) bits.push('通道已微调')
            else if (castAmountMix() <= 0.001) bits.push('通道微调（总强度 0）')
            else if (castStrength < 1) bits.push('通道微调（自动强度 0）')
            else bits.push('通道已归零')
            return bits.join(' · ')
        }
        const dir = (!castMean || dev < 0.02) ? '' : describeCast(castMean)
        const auto = dir
            ? dir + (applied ? ' · 已中和' : '')
            : (applied ? '已中和' : '')
        if (rm) return '手动去色：' + rm + (auto ? ' · ' + auto : '')
        if (!castMean) return '自动估计：缺少中性参考'
        const prefix = castManual ? '手动取样：' : '自动估计：'
        if (dev < 0.02) return prefix + '基本中性'
        if (!applied) {
            return prefix + dir + (castAmountMix() <= 0.001 ? '（总强度 0）' : '（自动强度 0）')
        }
        return prefix + auto
    }

    // 行尾 R / G / B：滑块位置和右侧数值都是「最终生效」的通道调整量。
    function updateCastChannelUi() {
        const pct = castAppliedPct()
        for (let i = 0; i < 3; i++) {
            const node = castChannelEls[i]
            const vn = castChannelVals[i]
            const val = Math.round(clamp(pct[i], -40, 40) * 10) / 10
            if (node && Math.abs((parseFloat(node.value) || 0) - val) > 0.049) {
                node.value = String(val)
            }
            if (vn) vn.textContent = fmtPct(val)
        }
    }

    function updateCastUi() {
        if (castBtn) {
            castBtn.classList.toggle('on', castOpen || castPick)
            castBtn.setAttribute('aria-pressed', (castOpen || castPick) ? 'true' : 'false')
        }
        if (castRow) castRow.classList.toggle('hidden', !castOpen)
        if (castRemoveRow) castRemoveRow.classList.toggle('hidden', !castOpen)
        if (castAmountEl && parseFloat(castAmountEl.value) !== castAmount) {
            castAmountEl.value = String(castAmount)
        }
        if (castAmountVal) castAmountVal.textContent = String(castAmount)
        if (castStrengthEl && parseFloat(castStrengthEl.value) !== castStrength) {
            castStrengthEl.value = String(castStrength)
        }
        if (castStrengthVal) castStrengthVal.textContent = String(castStrength)
        for (const [k] of REMOVE_KEYS) {
            const node = castRemoveEls[k]
            if (node && parseFloat(node.value) !== castRemove[k]) node.value = String(castRemove[k])
            const vn = castRemoveVals[k]
            if (vn) vn.textContent = (castRemove[k] > 0 ? '+' : '') + castRemove[k]
        }
        if (castPickBtn) {
            castPickBtn.classList.toggle('on', castPick)
            castPickBtn.setAttribute('aria-pressed', castPick ? 'true' : 'false')
        }
        if (castAutoBtn) {
            // 自动校正真正生效期间保持高亮；进入吸管模式时让位给「吸管」
            const on = castAutoOn && !castPick && castHasEffect()
            castAutoBtn.classList.toggle('on', on)
            castAutoBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (castStateEl) {
            const txt = castStateText()
            castStateEl.textContent = txt
            castStateEl.title = txt
        }
        updateCastChannelUi()
    }

    function setCastRemove(key, v) {
        if (!(key in castRemove)) return
        castRemove[key] = clamp(Math.round(v), -100, 100)
        setTouched(hasEffect())
        updateCastUi()
        scheduleFrame()
        const name = (REMOVE_KEYS.find(([k]) => k === key) || [])[1] || key
        const cur = castRemove[key]
        setStatus(cur > 0
            ? ('手动去色：' + name + ' +' + cur + '%（正数去色）')
            : (cur < 0
                ? ('手动加色：' + name + ' ' + cur + '%（负数加色）')
                : ('已取消调整' + name)))
    }

    function clearCastRemove() {
        if (!active) return
        for (const [k] of REMOVE_KEYS) castRemove[k] = 0
        setTouched(hasEffect())
        updateCastUi()
        scheduleFrame()
        setStatus('已清空手动去色')
    }

    // 去偏色总强度：同时缩放自动白平衡与手动去色，不改各滑块本身的值
    function setCastAmount(v) {
        if (!active) return
        castAmount = clamp(Math.round(v), 0, 100)
        setTouched(hasEffect())
        updateCastUi()
        scheduleFrame()
        setStatus(castAmount > 0
            ? ('去偏色总强度 ' + castAmount + '%')
            : '已关闭去偏色（参数保留，调回总强度即可恢复）')
    }

    function setCastStrength(v) {
        castStrength = clamp(Math.round(v), 0, 100)
        setTouched(hasEffect())
        updateCastUi()
        scheduleFrame()
        setStatus(castStrength > 0
            ? ('自动估计强度 ' + castStrength + '%')
            : '已关闭自动去偏色（参数保留，可再拖回来）')
    }

    // 行尾 R / G / B 滑块：数值是最终生效的通道调整量，拖动时按当前强度反推增益。
    // 模块整个关着（自动强度或总强度为 0）就先把它们打开，否则拖了也没有任何变化。
    function setCastChannel(i, v) {
        if (!active || i < 0 || i > 2) return
        let mix = clamp(castStrength, 0, 100) / 100 * castAmountMix()
        if (mix < 0.005) {
            castStrength = 100
            castAmount = 100
            mix = 1
        }
        const target = clamp(v, -40, 40) / 100 / mix
        // 增益本身限制在能覆盖 ±40% 最终调整量的范围内，同时不让通道变成负值
        const lo = Math.max(1 - 0.4 / mix, 0.05)
        const hi = Math.min(1 + 0.4 / mix, 10)
        const g = (castGain || [1, 1, 1]).slice()
        g[i] = clamp(1 + target, lo, hi)
        castGain = g
        castGainEdited = true
        if (!castManual) castAutoOn = true
        setTouched(hasEffect())
        updateCastUi()
        scheduleFrame()
        setStatus('已微调 ' + 'RGB'[i] + ' 通道：' + fmtPct(castAppliedPct()[i]))
    }

    // 重新按整张图估计偏色（离开去偏色后图片没变，结果和进入时一致）
    function estimateCast() {
        let st = null
        try {
            st = (gl && gl.computeLevels) ? gl.computeLevels(source)
                : (root.GradeGL ? root.GradeGL.computeLevels(source) : null)
        } catch (e) { st = null }
        if (!st) return false
        castGain = (st.gain || [1, 1, 1]).slice()
        castGainEdited = false
        castAutoOn = false
        castMean = st.mean || null
        return true
    }

    function applyCastAuto() {
        if (!active) return
        estimateCast()
        castManual = false
        castAnchor = null
        castPick = false
        castOpen = true
        castAutoOn = true
        // 点「自动」= 直接按估计结果中和到底，滑块仍可再往回减弱
        if (castGainDeviation() > 0.01 && castStrength < 1) castStrength = 100
        if (castAmount < 1) castAmount = 100
        setTouched(hasEffect())
        syncUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        setStatus(!castMean
            ? '去偏色：画面里缺少可参考的中性色，点「吸管」在画面里指一块白 / 灰处'
            : (castHasEffect()
                ? ('去偏色：' + describeCast(castMean) + '，已自动中和')
                : '去偏色：画面基本中性，没有明显偏色'))
    }

    // 收起去偏色参数行：只关面板 / 退出吸管，已经生效的效果保持不动。
    // 其它工具（通透 / 明暗 / 打光 / 蒙版）抢占时也调用它，保证同一时间只展开一个参数行。
    function closeCastRow() {
        if (!castOpen && !castPick) return
        castOpen = false
        castPick = false
        updateCastUi()
        updateOverlayState()
        updateBarMetrics()
        scheduleOverlay()
    }

    function toggleCastRow() {
        if (!active) return
        if (!castOpen && bodyEditing) finishBodyEditing(true)
        if (castOpen) {
            closeCastRow()
            setStatus((castHasEffect() || castRemoveHasEffect())
                ? '已收起去偏色参数；效果保留，再点「去偏色」继续调整'
                : '已关闭去偏色')
            return
        }
        // 打开去偏色时收起其它工具，避免打光 / 涂抹仍然抢指针
        if (lightMode) setLightMode(false)
        if (toneMode) setToneMode(null)
        if (maskMode) setMaskMode(null)
        if (maskView) setMaskView(false)
        if (regionToolOpen) setRegionTool(false)
        if (regionView) setRegionView(false)
        closeFxRow()
        setClarityOpen(false)
        // 打开面板只是展开参数，不自动应用效果：要校正请点下面的「自动」或「吸管」。
        // 已经有效果（之前用过或手动去色）时保持原样，不会因为展开面板又叠一次。
        castOpen = true
        setTouched(hasEffect())
        syncUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        if (castManual) {
            setStatus('去偏色：继续使用吸管取样结果；点「自动」可重新按整张图估计')
        } else if (castHasEffect() || castRemoveHasEffect()) {
            setStatus('已展开去偏色参数；点「自动」或「吸管」可重新校正')
        } else {
            setStatus('去偏色：点「自动」按整张图估计，或用「吸管」点一块白 / 灰处')
        }
    }

    function setCastPick(on) {
        if (!active) return
        const next = !!on
        if (next && bodyEditing) finishBodyEditing(true)
        if (next) {
            if (lightMode) setLightMode(false)
            if (maskMode) setMaskMode(null)
            if (maskView) setMaskView(false)
            if (toneMode) setToneMode(null)
            if (regionToolOpen) setRegionTool(false)
            if (regionView) setRegionView(false)
            setClarityOpen(false)
            castOpen = true
        }
        castPick = next
        updateCastUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleOverlay()
        setStatus(next
            ? '吸管：在画面里点一块本该是白 / 灰的地方（白墙、灰卡、白纸）'
            : '已结束吸管取样')
    }

    // 吸管取样：取一小块区域的平均颜色，把三个通道拉到同一亮度
    function sampleNeutral(e) {
        if (!active || !source) return
        const p = normFromClient(e)
        if (!p) {
            setStatus('吸管：请点在画面内')
            return
        }
        e.preventDefault()
        const sw = source.width
        const sh = source.height
        const cx = clamp(Math.round(p.nu * sw), 0, sw - 1)
        const cy = clamp(Math.round(p.nv * sh), 0, sh - 1)
        const rad = clamp(Math.round(Math.min(sw, sh) * 0.005), 2, 12)
        const x0 = Math.max(0, cx - rad)
        const y0 = Math.max(0, cy - rad)
        const x1 = Math.min(sw, cx + rad + 1)
        const y1 = Math.min(sh, cy + rad + 1)
        const w = x1 - x0
        const h = y1 - y0
        if (!(w > 0 && h > 0)) return
        let R = 0, G = 0, B = 0, N = 0
        try {
            const c = document.createElement('canvas')
            c.width = w
            c.height = h
            const ctx = c.getContext('2d', { willReadFrequently: true })
            ctx.drawImage(source, x0, y0, w, h, 0, 0, w, h)
            const d = ctx.getImageData(0, 0, w, h).data
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 3] < 16) continue
                R += Math.pow(d[i] / 255, 2.2)
                G += Math.pow(d[i + 1] / 255, 2.2)
                B += Math.pow(d[i + 2] / 255, 2.2)
                N++
            }
        } catch (err) {
            setStatus('吸管：取样失败，请再点一次')
            return
        }
        if (!N) {
            setStatus('吸管：这块区域是透明的，换一处')
            return
        }
        R /= N; G /= N; B /= N
        if (!(R + G + B > 0.004)) {
            setStatus('吸管：这块太暗，换一块白 / 灰的地方')
            return
        }
        const mean = (R + G + B) / 3
        let gr = mean / Math.max(R, 1e-4)
        let gg = mean / Math.max(G, 1e-4)
        let gb = mean / Math.max(B, 1e-4)
        // 手动取样允许比自动估计更大的幅度，但仍限制在合理范围，避免点到极端颜色后画面失控
        gr = clamp(gr, 0.35, 2.8)
        gg = clamp(gg, 0.35, 2.8)
        gb = clamp(gb, 0.35, 2.8)
        const y0v = 0.2126 * R + 0.7152 * G + 0.0722 * B
        const y1v = 0.2126 * gr * R + 0.7152 * gg * G + 0.0722 * gb * B
        if (y1v > 1e-6) {
            const k = y0v / y1v
            gr *= k; gg *= k; gb *= k
        }
        castGain = [gr, gg, gb]
        castGainEdited = false
        castAutoOn = false
        castMean = [R, G, B]
        castManual = true
        castAnchor = { nu: p.nu, nv: p.nv }
        castPick = false
        castOpen = true
        if (castStrength < 1) castStrength = 100
        setTouched(hasEffect())
        syncUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        setStatus(castGainDeviation() < 0.02
            ? '吸管：取样点本来接近中性，没有明显偏色'
            : ('吸管：' + describeCast(castMean) + '，已按取样点中和'))
    }

    // 通透参数行：打开时先收起其它工具，避免多个参数行同时占屏、也避免在打光 / 涂抹时
    // 误拖滑块。效果不由打开面板本身触发——选模式或拖滑块才会产生效果。
    function updateClarityUi() {
        if (mainRow) mainRow.classList.toggle('hidden', !clarityOpen)
        if (paramRow) paramRow.classList.toggle('hidden', !clarityOpen)
        if (clarityBtn) {
            clarityBtn.classList.toggle('on', clarityOpen)
            clarityBtn.setAttribute('aria-pressed', clarityOpen ? 'true' : 'false')
        }
        // 模式是单选：同一时间只有一个按钮高亮；还没选模式时都不亮。
        for (const btn of modeBtns) {
            const on = !!gradeMode && btn.dataset.mode === gradeMode
            btn.classList.toggle('on', on)
            btn.setAttribute('aria-checked', on ? 'true' : 'false')
        }
        updateStyleUi()
        updateSpecialUi()
    }

    // 第一行「风格」按钮展开 / 收起的风格按钮行：单选一套风格，默认「默认」不启用风格层。
    // 风格行默认收起，和通透参数行一样同一时间只展开一个工具；收起参数行不会取消风格效果。
    // 人体识别是通用选区功能，不再依赖风格模式；这里只随机刷新一下效果蒙版行。
    function updateStyleUi() {
        if (styleBtn) {
            styleBtn.classList.toggle('on', styleOpen)
            styleBtn.setAttribute('aria-pressed', styleOpen ? 'true' : 'false')
        }
        if (styleRow) styleRow.classList.toggle('hidden', !styleOpen)
        for (const btn of styleBtns) {
            const on = btn.dataset.style === styleId
            btn.classList.toggle('on', on)
            btn.setAttribute('aria-checked', on ? 'true' : 'false')
        }
        updateMaskUi()
    }

    function setStyleOpen(on) {
        if (!active) return
        const next = !!on
        if (bodyEditing) finishBodyEditing(true)
        if (next) {
            // 和其它工具参数行互斥：打开风格行时收起通透 / 打光 / 明暗 / 蒙版 / 去偏色
            if (lightMode) setLightMode(false)
            if (toneMode) setToneMode(null)
            if (maskMode) setMaskMode(null)
            if (maskView) setMaskView(false)
            if (regionToolOpen && !specialCfg()) setRegionTool(false)
            if (regionView && !specialCfg()) setRegionView(false)
            closeCastRow()
            closeFxRow()
            if (clarityOpen) setClarityOpen(false)
        }
        styleOpen = next
        updateClarityUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleOverlay()
        if (next) {
            if (styleHasEffect()) {
                setStatus('风格：' + gradeStyle().name + '（点「应用」后可继续叠加通透；选区可人体识别）')
            } else if (clarityActive()) {
                setStatus('风格：当前通透效果保留；选一套风格会询问是否先应用通透再切换')
            } else {
                setStatus('风格：选一套整体色彩风格；风格和通透同级，点「应用」后可继续叠加')
            }
        } else {
            setStatus(styleHasEffect()
                ? '已收起风格参数；当前风格效果保留，再点「风格」继续调整'
                : '已收起风格参数')
        }
    }

    // 风格和通透是同级二选一：切换前如果当前效果还没应用，询问取消 / 丢弃并切换 / 应用并继续。
    // 选「应用并继续」会走和「应用」按钮相同的 applyToBase：把当前效果压进底稿，再切到另一边叠加。
    function confirmGradeKindSwitch(from, to) {
        if (!hook || !hook.invoke) return Promise.resolve('cancel')
        try {
            const r = hook.invoke({
                type: 'confirm-grade-kind-switch',
                from: from,
                to: to,
                name: from === 'style' ? gradeStyle().name : '',
            })
            return Promise.resolve(r).then((res) => {
                const c = res && res.choice
                return (c === 'apply' || c === 'discard') ? c : 'cancel'
            }, () => 'cancel')
        } catch (e) {
            return Promise.resolve('cancel')
        }
    }

    // 只清「通透」这一组的状态（风格接管或丢弃通透时用），不影响去偏色 / 光源 / 明暗 / 蒙版。
    function resetClarityState() {
        params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0, blacks: 100, whites: 100, curve: 0 }
        gradeMode = ''
        clarityAmount = 100
        regionChoice = 'auto'
        resetRegionState()
        regionToolOpen = false
        regionEditMode = null
        regionView = false
        regionStroke = null
        regionCursorNorm = null
        regionParamsDirty = false
    }

    // 只清「风格」这一组的状态（通透接管或取消风格时用）：人体选区是通用效果蒙版的一部分，
    // 和手动涂抹的蒙版笔迹一起保留，继续作用到通透等后续效果上。
    function resetStyleState() {
        styleId = 'none'
        if (!maskStrokes.length && !maskPainted) {
            maskMode = null
            maskView = false
            maskCursorNorm = null
        }
    }

    function applyStyleSelection(next) {
        const prev = styleId
        styleId = next
        if (next === 'none') {
            if (!maskStrokes.length && !maskPainted) {
                maskMode = null
                maskView = false
                maskCursorNorm = null
            }
            // 在风格面板里点「默认」只取消风格，面板留在风格行；要调通透再点第一行「通透」
        } else {
            if (clarityActive()) resetClarityState()
            clarityOpen = false
            styleOpen = true
        }
        updateClarityUi()
        updateMaskUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        setTouched(hasEffect() || maskPainted)
        if (next === 'none') {
            setStatus(prev !== 'none'
                ? '已取消风格（默认）；可继续选风格，或点第一行「通透」回到通透参数'
                : '当前已是默认（未使用风格）')
        } else {
            setStatus('风格：' + gradeStyle().name + '（和通透同级，点「应用」后可继续叠加；选区可人体识别）')
        }
    }

    function setStyle(value) {
        if (!active || styleSwitching) return
        if (bodyEditing) finishBodyEditing(true)
        const next = STYLES[value] && value !== 'none' ? value : 'none'
        if (next === styleId) {
            updateStyleUi()
            return
        }
        if (next !== 'none' && clarityActive()) {
            styleSwitching = true
            confirmGradeKindSwitch('clarity', 'style').then(async (choice) => {
                if (!active) { styleSwitching = false; return }
                if (choice === 'cancel') {
                    styleSwitching = false
                    updateClarityUi()
                    updateStyleUi()
                    setStatus('已取消切换；当前通透保留，可先点「应用」再选风格叠加')
                    return
                }
                if (choice === 'apply') {
                    if (hasEffect()) {
                        const ok = await applyToBase()
                        styleSwitching = false
                        if (!active) return
                        if (!ok) { updateClarityUi(); updateStyleUi(); return }
                    } else {
                        resetClarityState()
                        styleSwitching = false
                    }
                } else {
                    resetClarityState()
                    styleSwitching = false
                }
                if (!active) return
                applyStyleSelection(next)
            })
            return
        }
        applyStyleSelection(next)
    }

    // 从风格切回通透（点「通透」或选模式）：同样询问取消 / 丢弃并切换 / 应用并继续。
    // 返回 true 表示已经离开风格，可以继续操作通透。
    async function leaveStyleForClarity() {
        if (!styleHasEffect()) return true
        if (styleSwitching) return false
        styleSwitching = true
        const choice = await confirmGradeKindSwitch('style', 'clarity')
        if (!active) { styleSwitching = false; return false }
        if (choice === 'cancel') {
            styleSwitching = false
            updateClarityUi()
            updateStyleUi()
            setStatus('已取消切换；当前风格保留，可先点「应用」再选通透叠加')
            return false
        }
        if (choice === 'apply' && hasEffect()) {
            const ok = await applyToBase()
            styleSwitching = false
            if (!active) return false
            return ok
        }
        styleOpen = false
        if (choice === 'apply') {
            resetStyleState()
            styleSwitching = false
            updateClarityUi()
            updateMaskUi()
            updateOverlayState()
            updateBarMetrics()
            ensureBarFits()
            setTouched(hasEffect() || maskPainted)
            scheduleFrame()
            return true
        }
        resetStyleState()
        styleSwitching = false
        updateClarityUi()
        updateMaskUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        setTouched(hasEffect() || maskPainted)
        scheduleFrame()
        return true
    }

    // 特殊模式的类型按钮按当前方案动态生成（天空 / 皮肤 / 水面各自一套），
    // 只在「通透」展开且选中了特殊模式时出现。
    function updateSpecialUi() {
        const cfg = specialCfg()
        const mod = regionModule()
        const show = !!(clarityOpen && cfg && mod)
        if (specialGroup) specialGroup.classList.toggle('hidden', !show)
        if (!show || !specialGroup || !specialBtnWrap) return
        if (specialGroup.dataset.mode !== gradeMode) {
            specialGroup.dataset.mode = gradeMode
            specialLabel.textContent = mod.label || cfg.label
            specialBtnWrap.textContent = ''
            specialBtns = []
            for (const type of (mod.types || [])) {
                const b = document.createElement('button')
                b.type = 'button'
                b.className = 'btn grade-special-btn'
                b.dataset.type = type.key
                b.textContent = type.name
                if (type.title) b.title = type.title
                b.setAttribute('role', 'radio')
                b.setAttribute('aria-checked', 'false')
                b.addEventListener('click', () => setRegionType(type.key))
                b.addEventListener('mousedown', (e) => e.preventDefault())
                specialBtnWrap.appendChild(b)
                specialBtns.push(b)
            }
        }
        // 自动按钮的提示带上当前照片实际识别出的情况，让按钮读起来是在判断
        // 「这张照片属于哪种情况」，而不是单纯列几个风格选项。
        const autoDetected = (regionInfo && regionInfo.type && mod.recipes && mod.recipes[regionInfo.type])
            ? (mod.recipes[regionInfo.type].name || regionInfo.type)
            : ''
        const typeList = mod.types || []
        for (const btn of specialBtns) {
            if (btn.dataset.type === 'auto' && autoDetected) {
                const label = (mode() && mode().name) || ''
                btn.title = '自动判断：当前照片' + label + '识别为「' + autoDetected +
                    '」，已按这种情况处理；也可以点右边按钮手动指定当前照片属于哪种情况'
            } else {
                const type = typeList.find((t) => t.key === btn.dataset.type)
                if (type && type.title) btn.title = type.title
            }
            const on = regionChoice !== 'auto'
                ? btn.dataset.type === regionChoice
                : btn.dataset.type === 'auto'
            btn.classList.toggle('on', on)
            btn.setAttribute('aria-checked', on ? 'true' : 'false')
        }
    }

    function setClarityOpen(on) {
        if (!active) return
        const next = !!on
        if (next && bodyEditing) finishBodyEditing(true)
        if (next && styleHasEffect()) {
            setStatus('当前是风格模式；先点「应用」保留风格，或点「默认」取消风格后再用通透')
            return
        }
        if (next) {
            if (lightMode) setLightMode(false)
            if (toneMode) setToneMode(null)
            if (maskMode) setMaskMode(null)
            if (maskView) setMaskView(false)
            if (regionToolOpen && !specialCfg()) setRegionTool(false)
            if (regionView && !specialCfg()) setRegionView(false)
            closeCastRow()
            closeFxRow()
        }
        // 通透参数行和风格行互斥显示：展开 / 收起通透都会把风格行收起（风格效果保留）
        if (styleOpen) styleOpen = false
        clarityOpen = next
        updateClarityUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleOverlay()
        if (next && specialCfg()) {
            updateRegionStatus()
        } else {
            setStatus(next
                ? (gradeMode
                    ? ('通透：' + mode().name + '模式，可继续拖滑块微调')
                    : '通透：选一个模式后出效果')
                : '已收起通透参数；当前效果保留')
        }
    }

    // 「应用」：把当前所有效果（通透 / 亮度 / 对比 / 饱和 / 色温、去偏色与手动去色、
    // 打光、明暗笔迹、减弱 / 加强蒙版）按原图分辨率压进底稿，然后把滑块和蒙版归零。
    // 之后可以在新底稿上继续调整，保存时只压这一层新效果；底稿改动仍算未保存。
    async function applyToBase() {
        if (!active || applying) return false
        if (busy) {
            setStatus('正在导出 / 保存调色，请稍候再点「应用」')
            return false
        }
        if (!source) return false
        if (bodyEditing) finishBodyEditing(true)
        if (!hasEffect()) {
            setStatus(baseDirty
                ? '当前没有新的效果；之前「应用」的结果已经在底稿里'
                : '还没有可应用的效果')
            // 没有效果需要压平，视为成功：保存流程可以继续
            return true
        }
        if (maskStroke) endMaskStroke()
        if (toneStroke) endToneStroke()
        if (regionStroke) endRegionStroke()
        applying = true
        try {
            const ok = await paintResults(source.getContext('2d'))
            if (!ok) {
                info('调色应用失败，本次效果保留')
                return false
            }
            if (!active) return false
            baseDirty = true
            // 底稿内容已经变了：丢掉这张图之前的语义分割结果（换图 / 再次进入时会重跑）
            try { if (root.GradeSeg && root.GradeSeg.invalidate) root.GradeSeg.invalidate(source) } catch (e) { /* 忽略 */ }
            resetAfterApply()
            info('调色效果已应用到底稿')
            setStatus('已应用到底稿：效果已压平，滑块与蒙版归零')
            return true
        } finally {
            applying = false
        }
    }

    // 应用之后把「还没压平」的编辑状态归零：参数、光源、蒙版、明暗笔迹全部清空，
    // 再按新底稿重新统计黑白场 / 灰雾 / 偏色。模式回到「选择模式…」，笔刷大小等
    // 工具设置保留，方便接着用。
    // 「通透」「去偏色」这两块参数面板保持展开：应用后滑块归零，但面板不收起，
    // 用户可以接着在同一行重新选模式 / 调参数，不用再点一次工具按钮。
    function resetAfterApply() {
        if (bodyEditing) finishBodyEditing(true)
        // 风格模式下应用后恢复默认的通透面板，方便接着选通透模式叠加；其它情况下保持面板原样
        const hadStyle = styleHasEffect()
        const hadStylePanel = styleOpen || hadStyle
        params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0, blacks: 100, whites: 100, curve: 0 }
        gradeMode = ''
        styleId = 'none'
        styleOpen = false
        styleSwitching = false
        if (hadStylePanel) clarityOpen = true
        clarityAmount = 100
        castAmount = 100
        lights = []
        lightDrag = null
        lightMode = false
        selectedLight = -1
        lightKind = 0
        lightShape = 0
        lightAngle = 0
        lightEdge = 40
        maskMode = null
        maskView = false
        maskCursorNorm = null
        maskPointerId = null
        clearMaskPixels()
        toneMode = null
        toneStrokes = []
        toneStroke = null
        toneLastPoint = null
        tonePointerId = null
        toneCursorNorm = null
        toneHasAny = false
        clearTonePixels()
        castStrength = 0
        castManual = false
        castAnchor = null
        castPick = false
        for (const [k] of REMOVE_KEYS) castRemove[k] = 0
        levels = { black: 0, white: 1 }
        try {
            levels = (gl && gl.computeLevels) ? gl.computeLevels(source)
                : (root.GradeGL ? root.GradeGL.computeLevels(source) : levels)
        } catch (e) { /* 保持默认 0 / 1 */ }
        castGain = (levels.gain || [1, 1, 1]).slice()
        castGainEdited = false
        castAutoOn = false
        castMean = levels.mean || null
        fxId = ''
        fxAmount = 65
        fxOpen = false
        // 底图已经变了：清掉旧选区，下次进入特殊模式时重新检测
        resetRegionState()
        regionToolOpen = false
        regionEditMode = null
        regionView = false
        regionStroke = null
        regionCursorNorm = null
        // 底图已经变了，重新上传源纹理和 mipmap；蒙版 / 明暗图在下一帧按空白重传
        try { if (gl && gl.uploadSource) gl.uploadSource(source) } catch (e) { /* 忽略 */ }
        maskNeedsFullUpload = true
        toneNeedsFullUpload = true
        syncUi()
        updateLightUi()
        updateToneUi()
        updateMaskUi()
        updateCastUi()
        updateFxUi()
        updateRegionUi()
        updateOverlayState()
        syncOverlayGeometry()
        updateBarMetrics()
        ensureBarFits()
        setTouched(false)
        scheduleFrame()
    }

    // 切换模式：模式只决定通透内部各项的比例，同时给出一套起步参数；
    // 之后滑块照常可调，模式一直生效（直到复位或再换一个）。
    // 只有真正选中模式才应用参数：默认的「选择模式…」不会产生效果。
    async function setMode(value) {
        if (!active || specialLeaving || modeSwitching) return
        if (bodyEditing) finishBodyEditing(true)
        // 风格和通透同级二选一：选通透模式前先确认是否离开风格（可先应用风格再叠加）
        if (styleHasEffect()) {
            const left = await leaveStyleForClarity()
            if (!left || !active) return
        }
        // 单选：再点当前模式不重复套预设，避免把已经微调过的滑块又压回去
        if (value === gradeMode) {
            updateClarityUi()
            return
        }
        // 普通模式下已经手动改过滑块：切模式会被新模式的默认配方覆盖，先确认
        if (modeParamsChanged()) {
            modeSwitching = true
            const goOn = await confirmModeParamsOverwrite()
            modeSwitching = false
            if (!goOn) {
                updateClarityUi()
                return
            }
        }
        // 特殊模式一进去效果就已经套在画面上了：不管有没有手动改过选区，
        // 切到别的模式 / 退回「选择模式…」之前都先问一下「丢弃」还是「应用」。
        if (specialCfg() && !specialLeaving) {
            specialLeaving = true
            const choice = await confirmSpecialMaskExit()
            specialLeaving = false
            if (choice === 'cancel') return
            if (choice === 'apply' && hasEffect()) {
                await applyToBase()
                if (!active) return
            } else if (choice === 'apply') {
                setStatus('当前没有可应用的效果，已直接离开')
            }
            resetRegionState()
            regionToolOpen = false
            regionEditMode = null
            regionView = false
            regionStroke = null
            regionCursorNorm = null
            updateRegionUi()
        }
        if (!MODES[value]) {
            gradeMode = ''
            updateClarityUi()
            syncUi()
            return
        }
        regionToolOpen = false
        regionEditMode = null
        regionView = false
        regionStroke = null
        regionCursorNorm = null
        updateRegionUi()
        gradeMode = value
        const cfg = specialCfg()
        if (cfg) {
            // 每次进入 / 切换特殊模式都重新检测：选区跟着方案走（天空 ↔ 皮肤 ↔ 水面）
            detectRegion()
            applyRegionRecipe(regionRecipe())
            // 自动选区不一定准：进入后先把选区笔刷摆到用户面前，修好边再调滑块，
            // 避免用户带着错误选区调完参数、切模式时又要丢弃或重新来一遍。
            setRegionTool(true)
        } else {
            const m = mode()
            params.clarity = m.clarity
            params.blacks = m.blacks
            params.whites = m.whites
            params.curve = m.curve
            params.contrast = m.contrast
            params.saturation = m.saturation
            params.brightness = 0
            params.temperature = 0
        }
        if (clarityAmount < 1) clarityAmount = 100
        syncUi()
        setTouched(true)
        scheduleFrame()
        updateRegionStatus()
        if (cfg) setStatus(mode().name + '：选区已显示，先补选 / 去除修边；修好后再点「选区」收起')
    }

    // 把特殊模式配方写进第三行的滑块（曲线 / 黑场 / 白场 / 对比 / 饱和 / 色温 / 曝光），
    // HSL、高光、纹理、降噪等不进滑块，由配方直接送进 shader 的区域处理。
    function applyRegionRecipe(r) {
        if (!r) return
        params.clarity = r.clarity
        params.blacks = r.blacks
        params.whites = r.whites
        params.curve = r.curve
        params.contrast = r.contrast
        params.saturation = r.saturation
        params.temperature = r.temperature || 0
        params.brightness = r.brightness || 0
        regionParamsDirty = false
    }

    // 类型：'auto' 用检测结果，其余强制指定。切换时按新配方重新给滑块默认值。
    function setRegionType(t) {
        const mod = regionModule()
        if (!active || !mod) return
        regionChoice = mod.recipes[t] ? t : 'auto'
        applyRegionRecipe(regionRecipe())
        syncUi()
        updateClarityUi()
        setTouched(true)
        scheduleFrame()
        updateRegionStatus()
    }

    function regionTypeName(key) {
        const mod = regionModule()
        const r = mod && mod.recipes ? mod.recipes[key] : null
        return r ? r.name : key
    }

    function updateRegionStatus() {
        const cfg = specialCfg()
        if (!cfg || !clarityOpen) return
        const mod = regionModule()
        const key = regionTypeKey()
        const cover = regionCoverageNow()
        const min = (mod && mod.minCoverage) || 0.008
        const name = mode().name
        if (!regionEdited && (!regionInfo || cover < min)) {
            setStatus(name + '：没有识别到明显的区域，点「选区」用手动笔刷补选')
            return
        }
        const pct = Math.round(cover * 100)
        // 状态栏只有 260px，这里给短句；每种类型的处理重点写在按钮的悬停提示里
        setStatus(name + '：' + (regionEdited ? '手动 · ' : (regionChoice !== 'auto' ? '手动 · ' : '自动 · ')) +
            regionTypeName(key) + '（约占画面 ' + pct + '%）')
    }

    // ===== 特殊模式选区笔刷 =====
    function regionScale() {
        return regionW > 0 ? regionW / Math.max(1, W) : 1
    }

    function invalidateRegionTexture() {
        try { if (gl && gl.invalidateSky) gl.invalidateSky() } catch (e) { /* 忽略 */ }
    }

    function syncRegionUi() {
        if (regionSizeEl) regionSizeEl.value = String(Math.round(regionBrushSize))
        if (regionSizeVal) regionSizeVal.textContent = String(Math.round(regionBrushSize))
        if (regionFeatherEl) regionFeatherEl.value = String(Math.round(regionBrushFeather))
        if (regionFeatherVal) regionFeatherVal.textContent = String(Math.round(regionBrushFeather))
        if (regionStrengthEl) regionStrengthEl.value = String(Math.round(regionBrushStrength))
        if (regionStrengthVal) regionStrengthVal.textContent = String(Math.round(regionBrushStrength))
        updateRegionUi()
    }

    function updateRegionUi() {
        if (regionBtn) {
            // 普通模式下这个按钮打开的是减弱 / 加强 / 均匀蒙版，特殊模式下才是选区
            const on = specialCfg()
                ? !!(regionToolOpen || (bodyEditing && bodyTarget === 'region'))
                : !!(maskMode || (bodyEditing && bodyTarget === 'mask'))
            regionBtn.classList.toggle('on', on)
            regionBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (regionAddBtn) {
            const on = regionToolOpen && regionEditMode === 'add'
            regionAddBtn.classList.toggle('on', on)
            regionAddBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (regionEraseBtn) {
            const on = regionToolOpen && regionEditMode === 'erase'
            regionEraseBtn.classList.toggle('on', on)
            regionEraseBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (regionStrongBtn) {
            const on = regionToolOpen && regionEditMode === 'strengthen'
            regionStrongBtn.classList.toggle('on', on)
            regionStrongBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (regionWeakBtn) {
            const on = regionToolOpen && regionEditMode === 'weaken'
            regionWeakBtn.classList.toggle('on', on)
            regionWeakBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (regionEvenBtn) {
            const on = regionToolOpen && regionEditMode === 'even'
            regionEvenBtn.classList.toggle('on', on)
            regionEvenBtn.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
        if (regionViewBtn) {
            regionViewBtn.classList.toggle('on', regionView)
            regionViewBtn.setAttribute('aria-pressed', regionView ? 'true' : 'false')
        }
        if (regionUndoBtn) regionUndoBtn.disabled = !regionUndo.length
        if (regionRow) {
            regionRow.classList.toggle('hidden',
                (bodyEditing && bodyTarget === 'region') || !(regionToolOpen || regionView))
        }
        if (regionPersonBtn) {
            const bodyHere = (bodyEditing && bodyTarget === 'region') || regionBodyActive
            const busyHere = !!(bodyEditing && bodyBusy && bodyTarget === 'region')
            regionPersonBtn.classList.toggle('on', bodyHere)
            regionPersonBtn.setAttribute('aria-pressed', bodyHere ? 'true' : 'false')
            regionPersonBtn.disabled = busyHere
            regionPersonBtn.textContent = busyHere ? '识别中…' : '人体识别'
            regionPersonBtn.title = regionBodyActive
                ? '人体识别：继续编辑当前人体选区（调整人体区域内的蒙版数值、用补选 / 去除修改边界）；完成后点「完成」或按 Esc'
                : '人体识别：用本地语义分割模型自动识别人体，只调整人体区域内的蒙版数值（按「选区强度」：100 = 完全应用，0 = 不应用），人体外选区保持不变；可手动补选 / 去除修改边界，完成后点「完成」或按 Esc。首次识别才会加载模型，不联网'
        }
        if (regionSelStrengthEl) {
            if (parseFloat(regionSelStrengthEl.value) !== regionSelStrength) {
                regionSelStrengthEl.value = String(regionSelStrength)
            }
            regionSelStrengthEl.disabled = !!(bodyEditing && bodyBusy && bodyTarget === 'region')
        }
        if (regionSelStrengthVal) regionSelStrengthVal.textContent = String(regionSelStrength)
        if (regionHint) {
            const name = specialCfg() ? mode().name : '特殊模式'
            if (!specialCfg()) {
                regionHint.textContent = '选区'
                regionHint.title = '选区：先在模式里选「天空 / 皮肤 / 水面」，再调整选区'
            } else {
                // 行内只留覆盖率 + 手动 / 自动 + 非满强度提示，笔刷操作说明都放到悬停提示
                const pct = Math.round(regionCoverageNow() * 100)
                const kind = regionBodyActive ? '人体选区' : (name + '选区')
                const info = kind + ' ' + pct + '%' + (regionSelStrength < 100 ? ' · 强度 ' + regionSelStrength + '%' : '') +
                    ' · ' + (regionEdited ? '手动' : '自动')
                let action = '补选 / 去除修边'
                if (regionEditMode === 'add') action = '补选'
                else if (regionEditMode === 'erase') action = '去除'
                else if (regionEditMode === 'strengthen') action = '加强'
                else if (regionEditMode === 'weaken') action = '减弱'
                else if (regionEditMode === 'even') action = '均匀'
                regionHint.textContent = info
                regionHint.title = kind + '：覆盖约 ' + pct + '%（' + (regionEdited ? '手动修过边' : '自动识别') +
                    '）· 选区强度 ' + regionSelStrength + '%（统一缩放整体强度，0 = 不应用效果，100 = 完全应用）' +
                    ' · 当前笔刷：' + action +
                    ' · 补选 / 去除修边，加强 / 减弱调整边缘强度，均匀抹平过渡 · 红色越深 = 该处效果越强（选区权重越高），减弱 / 羽化过的边缘偏淡 · 显示时仍可直接涂抹' +
                    ' · 点「人体识别」只调整人体区域内的选区数值，其他区域保持不变'
            }
        }
        updatePersonUi()
    }

    function setRegionTool(on) {
        if (!active) return
        const next = !!on
        if (next && !specialCfg()) {
            setStatus('选区：先在模式里选「天空 / 皮肤 / 水面」，再调整选区')
            return
        }
        if (next && bodyEditing) finishBodyEditing(true)
        if (!next && regionStroke) endRegionStroke()
        if (next) {
            if (lightMode) setLightMode(false)
            if (toneMode) setToneMode(null)
            if (maskMode) setMaskMode(null)
            if (maskView) setMaskView(false)
            if (castOpen || castPick) closeCastRow()
            closeFxRow()
            // 特殊模式下参数行要留着：用户刚选完模式，就能在第二行直接看到类型按钮
            if (!specialCfg()) {
                if (clarityOpen) setClarityOpen(false)
                else if (styleOpen) styleOpen = false
            }
            if (!regionCanvas) detectRegion()
            if (!regionEditMode) regionEditMode = 'add'
        } else {
            regionEditMode = null
        }
        regionToolOpen = next
        // 打开选区就默认显示蒙版范围，方便边看边修；「显示」按钮只控制遮罩是否叠加，
        // 显示状态下笔刷仍然可用，两者互不排斥。
        regionView = next
        regionCursorNorm = null
        updateRegionUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        if (next) {
            setStatus('选区：红色越深 = 效果越强；补选 / 去除修边，加强 / 减弱调强度')
        } else {
            setStatus('已退出选区笔刷；蒙版保留')
        }
    }

    function setRegionEditMode(mode) {
        if (!active) return
        if (!specialCfg()) {
            setStatus('选区：先选天空 / 皮肤 / 水面模式')
            return
        }
        if (!regionToolOpen) setRegionTool(true)
        if (!regionCanvas) detectRegion()
        const ok = ['add', 'erase', 'strengthen', 'weaken', 'even']
        regionEditMode = ok.includes(mode) ? mode : 'add'
        updateRegionUi()
        updateOverlayState()
        scheduleFrame()
        scheduleOverlay()
        const names = {
            add: '选区补选：在蒙版上涂抹，涂到处加入选区',
            erase: '选区去除：在蒙版上涂抹，涂到处移出选区',
            strengthen: '选区加强：在蒙版上涂抹，把选区强度往 100% 提（Shift 反向）',
            weaken: '选区减弱：在蒙版上涂抹，把选区强度往 0% 压（Shift 反向）',
            even: '选区均匀：把涂抹处的高低差抹成平滑过渡',
        }
        setStatus(names[regionEditMode])
    }

    // 普通模式没有「选区」，同一个按钮和快捷键落到减弱蒙版上：
    // 补选 / 去除只在特殊模式有意义，加强 / 减弱 / 均匀两种模式都能用。
    function openBrushMode(mode) {
        if (!active) return
        if (specialCfg()) {
            if (regionToolOpen && regionEditMode === mode) {
                setRegionTool(false)
                return
            }
            if (!regionToolOpen) setRegionTool(true)
            setRegionEditMode(mode)
            return
        }
        if (mode === 'add' || mode === 'erase') {
            setStatus('补选 / 去除只在天空 / 皮肤 / 水面模式下可用；普通模式请用加强 / 减弱 / 均匀')
            return
        }
        setMaskMode(maskMode === mode ? null : mode)
    }

    function toggleEffectBrush() {
        if (!active) return
        // 人体选区编辑中再点第一行「选区」= 完成并退出选择（保留选区与强度），
        // 而不是把编辑留在后台、让人不知道该从哪里结束
        if (bodyEditing) {
            finishBodyEditing()
            return
        }
        if (specialCfg()) {
            setRegionTool(!regionToolOpen)
            return
        }
        if (maskMode || maskView) {
            if (maskView) setMaskView(false)
            if (maskMode) setMaskMode(null)
        } else {
            setMaskMode('weaken')
            // 普通模式也先把效果蒙版范围显示出来，和特殊模式的选区保持一致
            if (!maskView) setMaskView(true)
        }
    }

    // 「显示」只控制红色遮罩是否叠加，不退出笔刷、不清空当前补选 / 去除 / 加强 / 减弱，
    // 所以可以一边看范围一边继续涂抹。
    function setRegionView(on) {
        if (!active) return
        const next = !!on
        if (next && bodyEditing) finishBodyEditing(true)
        if (next && !specialCfg()) {
            setStatus('选区：先选天空 / 皮肤 / 水面模式')
            return
        }
        if (next && !regionCanvas) detectRegion()
        regionView = next
        regionCursorNorm = null
        updateRegionUi()
        updateOverlayState()
        updateBarMetrics()
        ensureBarFits()
        scheduleFrame()
        scheduleOverlay()
        const pct = Math.round(regionCoverageNow() * 100)
        setStatus(regionView
            ? '显示选区：' + (specialCfg() ? mode().name : '') + '覆盖约 ' + pct + '%，红色越深 = 效果越强'
            : '已关闭选区显示；笔刷仍可用')
    }

    function setRegionSize(v) {
        regionBrushSize = clamp(Math.round(v), MASK_BRUSH_MIN, MASK_BRUSH_MAX)
        if (regionSizeEl) regionSizeEl.value = String(regionBrushSize)
        if (regionSizeVal) regionSizeVal.textContent = String(regionBrushSize)
        scheduleFrame()
        setStatus('选区笔刷 ' + regionBrushSize + ' px')
    }

    function setRegionFeather(v) {
        regionBrushFeather = clamp(Math.round(v), 0, 100)
        if (regionFeatherEl) regionFeatherEl.value = String(regionBrushFeather)
        if (regionFeatherVal) regionFeatherVal.textContent = String(regionBrushFeather)
        scheduleFrame()
        setStatus('选区羽化 ' + regionBrushFeather)
    }

    function setRegionStrength(v) {
        regionBrushStrength = clamp(Math.round(v), 0, 100)
        if (regionStrengthEl) regionStrengthEl.value = String(regionBrushStrength)
        if (regionStrengthVal) regionStrengthVal.textContent = String(regionBrushStrength)
        scheduleFrame()
        setStatus('选区加强 / 减弱强度 ' + regionBrushStrength + '%（只影响之后的新笔迹）')
    }

    // 按住 Shift 时补选 ↔ 去除、加强 ↔ 减弱互换；均匀不变。
    function effectiveRegionMode() {
        const mode = regionStroke ? regionStroke.mode : regionEditMode
        if (!shiftDown || !mode || mode === 'even') return mode
        if (mode === 'add') return 'erase'
        if (mode === 'erase') return 'add'
        return mode === 'strengthen' ? 'weaken' : 'strengthen'
    }

    // 补选 / 去除：直接把笔刷圈内写成 255 / 0，边缘按羽化过渡。
    // 加强 / 减弱：以「这一笔开始前」的选区为基准，按「强度 × 累计覆盖」往 255 / 0 推；
    //   像素覆盖比上一笔刷点更高时把上升量记入累计，顺着路径涂一遍正好得到径向覆盖，
    //   掉头再涂一遍会再次上升，所以按住反复涂抹会继续累加，且保留整圈羽化范围。
    // 均匀：取笔刷范围内的平均值，再按覆盖混回去，抹平补选 / 去除留下的高低差。
    function applyRegionDab(mx, my, mode) {
        if (!regionCtx) return
        const st = (mode === 'strengthen' || mode === 'weaken') ? regionStroke : null
        const strokeBased = !!(st && st.base && st.img && st.acc && st.prev)
        const r = strokeBased ? st.rad : Math.max(2, regionBrushSize * 0.5 * regionScale())
        const inner = strokeBased ? st.inner : Math.max(1, featherInner(r, regionBrushFeather))
        if (mode === 'add' || mode === 'erase') {
            const v = mode === 'erase' ? 0 : 255
            regionCtx.beginPath()
            regionCtx.arc(mx, my, r, 0, Math.PI * 2)
            if (!(r > inner + 0.01)) {
                regionCtx.fillStyle = 'rgb(' + v + ',' + v + ',' + v + ')'
                regionCtx.fill()
                return
            }
            const g = regionCtx.createRadialGradient(mx, my, inner, mx, my, r)
            const stops = 8
            for (let i = 0; i <= stops; i++) {
                const t = i / stops
                const cov = brushFalloff(t)
                g.addColorStop(t, 'rgba(' + v + ',' + v + ',' + v + ',' + cov + ')')
            }
            regionCtx.fillStyle = g
            regionCtx.fill()
            return
        }
        const x0 = Math.max(0, Math.floor(mx - r))
        const x1 = Math.min(regionW - 1, Math.ceil(mx + r))
        const y0 = Math.max(0, Math.floor(my - r))
        const y1 = Math.min(regionH - 1, Math.ceil(my + r))
        if (x1 < x0 || y1 < y0) return
        const bw = x1 - x0 + 1
        const bh = y1 - y0 + 1
        const r2 = r * r
        const amt = strokeBased ? st.amt : clamp(regionBrushStrength, 0, 100) / 100
        let img = null
        let d = null
        if (strokeBased) {
            d = st.base.data
        } else {
            try { img = regionCtx.getImageData(x0, y0, bw, bh) } catch (e) { return }
            d = img.data
        }
        const work = strokeBased ? st.img.data : null
        // 均匀：先取笔刷圈内的平均强度（隔几个像素采样，够平滑又快）
        let avg = 0
        if (mode === 'even') {
            const step = Math.max(1, Math.round(r / 10))
            let sum = 0
            let n = 0
            for (let y = y0; y <= y1; y += step) {
                const dy = y + 0.5 - my
                for (let x = x0; x <= x1; x += step) {
                    const dx = x + 0.5 - mx
                    if (dx * dx + dy * dy > r2) continue
                    sum += d[((y - y0) * bw + (x - x0)) * 4]
                    n++
                }
            }
            avg = n ? sum / n : 0
        }
        for (let y = y0; y <= y1; y++) {
            const dy = y + 0.5 - my
            const dy2 = dy * dy
            if (dy2 >= r2) continue
            const half = Math.sqrt(r2 - dy2)
            const sx = Math.max(x0, Math.ceil(mx - half))
            const ex = Math.min(x1, Math.floor(mx + half))
            if (ex < sx) continue
            let p = strokeBased ? (y * regionW + sx) * 4 : ((y - y0) * bw + (sx - x0)) * 4
            for (let x = sx; x <= ex; x++) {
                const dx = x + 0.5 - mx
                const dist2 = dx * dx + dy2
                if (dist2 >= r2) { p += 4; continue }
                const dist = Math.sqrt(dist2)
                const cov = brushCoverage(dist, r, inner)
                if (!(cov > 0)) { p += 4; continue }
                if (strokeBased) {
                    const idx = y * regionW + x
                    const covByte = (cov * 255 + 0.5) | 0
                    const prev = st.prev[idx]
                    if (covByte > prev) {
                        st.prev[idx] = covByte
                        st.acc[idx] += (covByte - prev) / 255
                        const t = clamp(st.acc[idx] * amt, 0, 1)
                        const v = d[p]
                        const nv = mode === 'strengthen'
                            ? v + (255 - v) * t
                            : v * (1 - t)
                        work[p] = nv
                        work[p + 1] = nv
                        work[p + 2] = nv
                        work[p + 3] = 255
                    } else if (covByte < prev) {
                        st.prev[idx] = covByte
                    }
                } else {
                    const v = d[p]
                    let nv = v
                    if (mode === 'even') nv = v + (avg - v) * cov * EVEN_BLEND_MIX
                    nv = nv < 0 ? 0 : (nv > 255 ? 255 : nv)
                    d[p] = nv
                    d[p + 1] = nv
                    d[p + 2] = nv
                    d[p + 3] = 255
                }
                p += 4
            }
        }
        try {
            if (strokeBased) regionCtx.putImageData(st.img, 0, 0, x0, y0, bw, bh)
            else if (img) regionCtx.putImageData(img, x0, y0)
        } catch (e) { /* 忽略 */ }
    }

    function regionStrokeGeom() {
        const raw = regionBrushSize * 0.5 * regionScale()
        const rad = Math.max(2, raw)
        const inner = Math.max(1, featherInner(rad, regionBrushFeather))
        const spacing = Math.max(1, raw * 0.12)
        return { rad, inner, spacing }
    }

    function addRegionPoint(mx, my) {
        if (!regionStroke) return
        regionStroke.points.push({ x: mx, y: my })
        applyRegionDab(mx, my, regionStroke.mode)
        regionStroke.last = { x: mx, y: my }
    }

    function beginRegionStroke(e) {
        if (!regionCtx || !regionToolOpen || !regionEditMode) return false
        if (regionStroke) endRegionStroke()
        const p = normFromClient(e)
        if (!p) return false
        e.preventDefault()
        try { overlay.setPointerCapture(e.pointerId) } catch (err) { /* 忽略 */ }
        let snap = null
        try { snap = regionCtx.getImageData(0, 0, regionW, regionH) } catch (err) { /* 忽略 */ }
        if (snap) {
            regionUndo.push(snap)
            if (regionUndo.length > 12) regionUndo.shift()
        }
        const mode = effectiveRegionMode() || regionEditMode
        const sx = p.nu * regionW
        const sy = p.nv * regionH
        const geom = regionStrokeGeom()
        regionStroke = {
            mode,
            points: [],
            last: null,
            spacing: geom.spacing,
            rad: geom.rad,
            inner: geom.inner,
            amt: clamp(regionBrushStrength, 0, 100) / 100,
        }
        // 加强 / 减弱以这一笔开始前的选区为基准，按累计覆盖往 100% / 0% 推；
        // 同一处在一笔里反复涂过也会继续累加，不必松开重按。
        if (snap && (mode === 'strengthen' || mode === 'weaken')) {
            try {
                regionStroke.base = snap
                regionStroke.img = new ImageData(new Uint8ClampedArray(snap.data), regionW, regionH)
                regionStroke.acc = new Float32Array(regionW * regionH)
                regionStroke.prev = new Uint8Array(regionW * regionH)
            } catch (err) {
                regionStroke.base = null
                regionStroke.img = null
                regionStroke.acc = null
                regionStroke.prev = null
            }
        }
        addRegionPoint(sx, sy)
        invalidateRegionTexture()
        setTouched(true)
        updateRegionUi()
        scheduleFrame()
        return true
    }

    function moveRegionStroke(e) {
        if (!regionStroke) return false
        const p = normFromClient(e)
        if (!p) {
            regionStroke.last = null
            scheduleFrame()
            return false
        }
        const mx = p.nu * regionW
        const my = p.nv * regionH
        if (!regionStroke.last) {
            addRegionPoint(mx, my)
            invalidateRegionTexture()
            scheduleFrame()
            return true
        }
        const dx = mx - regionStroke.last.x
        const dy = my - regionStroke.last.y
        const dist = Math.sqrt(dx * dx + dy * dy)
        const spacing = regionStroke.spacing || Math.max(1, regionBrushSize * 0.5 * regionScale() * 0.12)
        if (dist < spacing) return true
        const steps = Math.floor(dist / spacing)
        const ux = dx / dist
        const uy = dy / dist
        let cx = regionStroke.last.x
        let cy = regionStroke.last.y
        for (let k = 0; k < steps; k++) {
            cx += ux * spacing
            cy += uy * spacing
            regionStroke.points.push({ x: cx, y: cy })
            applyRegionDab(cx, cy, regionStroke.mode)
        }
        regionStroke.last = { x: cx, y: cy }
        invalidateRegionTexture()
        scheduleFrame()
        return true
    }

    function endRegionStroke() {
        if (!regionStroke) return
        regionStroke = null
        regionEdited = true
        if (regionBodyActive) regionManualAfterBody = true
        // 松手后重建羽化副本：只柔化选区外轮廓，内部笔迹交接保持原样
        refreshRegionFeather()
        invalidateRegionTexture()
        updateRegionUi()
        updateRegionStatus()
        scheduleFrame()
    }

    function undoRegion() {
        if (regionStroke) endRegionStroke()
        if (!regionUndo.length) {
            info('没有可撤销的选区涂抹')
            return
        }
        const img = regionUndo.pop()
        try { regionCtx.putImageData(img, 0, 0) } catch (e) { /* 忽略 */ }
        regionEdited = true
        if (regionBodyActive) regionManualAfterBody = true
        refreshRegionFeather()
        invalidateRegionTexture()
        updateRegionUi()
        updateRegionStatus()
        setTouched(true)
        scheduleFrame()
        setStatus(regionUndo.length ? ('已撤销一笔，还剩 ' + regionUndo.length + ' 笔') : '已撤销最后一笔选区涂抹')
    }

    function resetRegionMask() {
        if (!regionAutoCanvas || !regionCtx) return
        if (bodyEditing && bodyTarget === 'region') finishBodyEditing(true)
        regionCtx.save()
        regionCtx.globalCompositeOperation = 'source-over'
        regionCtx.fillStyle = '#000'
        regionCtx.fillRect(0, 0, regionW, regionH)
        regionCtx.drawImage(regionAutoCanvas, 0, 0)
        regionCtx.restore()
        regionUndo = []
        regionEdited = false
        regionStroke = null
        resetRegionBodyLayer()
        bodyMaskStrength = 100
        refreshRegionFeather()
        invalidateRegionTexture()
        updateRegionUi()
        updateRegionStatus()
        setTouched(hasEffect())
        scheduleFrame()
        setStatus('已恢复自动识别的' + mode().name + '选区（人体选区已清除）；仍可用补选 / 去除修边')
    }

    function redetectRegion() {
        if (!specialCfg()) return
        detectRegion()
        updateRegionUi()
        updateRegionStatus()
        setTouched(hasEffect())
        scheduleFrame()
        setStatus('已重新识别选区：' + (regionInfo && regionInfo.coverage >= ((regionModule() || {}).minCoverage || 0.008)
            ? ('覆盖约 ' + Math.round(regionInfo.coverage * 100) + '%')
            : '没有找到明显区域，可手动补选'))
    }

    function resetAll() {
        if (!active) return
        if (bodyEditing) finishBodyEditing(true)
        params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0, blacks: 100, whites: 100, curve: 0 }
        regionChoice = 'auto'
        lights = []
        lightDrag = null
        lightMode = false
        selectedLight = -1
        lightKind = 0
        lightShape = 0
        lightAngle = 0
        lightEdge = 40
        maskMode = null
        maskView = false
        maskStrength = 15
        maskCursorNorm = null
        maskPointerId = null
        toneMode = null
        toneStroke = null
        toneLastPoint = null
        tonePointerId = null
        toneCursorNorm = null
        toneSize = 260
        toneFeather = 70
        toneStrength = 35
        castStrength = 0
        castManual = false
        castAnchor = null
        castPick = false
        castOpen = false
        for (const [k] of REMOVE_KEYS) castRemove[k] = 0
        fxId = ''
        fxAmount = 65
        fxOpen = false
        castGain = (levels.gain || [1, 1, 1]).slice()
        castGainEdited = false
        castAutoOn = false
        overlayPan = null
        gradeMode = ''
        styleId = 'none'
        styleOpen = false
        styleSwitching = false
        clarityOpen = true
        clarityAmount = 100
        castAmount = 100
        regionToolOpen = false
        regionEditMode = null
        regionView = false
        resetRegionState()
        clearMaskPixels()
        clearTonePixels()
        syncUi()
        setTouched(false)
        updateLightUi()
        updateToneUi()
        updateCastUi()
        updateRegionUi()
        updateOverlayState()
        syncOverlayGeometry()
        updateBarMetrics()
        scheduleFrame()
        setStatus(baseDirty
            ? '已复位当前滑块、风格、光源与蒙版；之前「应用」到底稿的结果保留'
            : '已复位：去偏色、调色、风格、光源、蒙版与明暗笔迹全部归零')
    }

    function bindRange(id, key) {
        const node = el(id)
        if (!node) return
        ranges[key] = node
        node.addEventListener('input', () => {
            setParam(key, parseFloat(node.value))
        })
        node.addEventListener('change', () => {
            setParam(key, parseFloat(node.value))
        })
    }

    // ===== 操作条位置 / 尺寸 =====
    function updateBarMetrics() {
        const rootEl = document.documentElement
        if (!rootEl) return
        const vp = el('viewport')
        if (!active || !bar || !vp || bar.classList.contains('hidden')) {
            rootEl.style.removeProperty('--grade-bar-h')
            return
        }
        const br = bar.getBoundingClientRect()
        const vr = vp.getBoundingClientRect()
        const h = Math.max(0, Math.round(br.bottom - vr.top + 12))
        if (h > 0) rootEl.style.setProperty('--grade-bar-h', h + 'px')
    }

    // 操作条宽度按「最宽的一行」固定：切换工具、展开 / 收起参数行时不会左右跳变。
    // 先全部收起量第一行，再逐行单独展开量每一行，取最大值；测量和恢复在同一个任务里
    // 完成，浏览器不会画出中间状态，所以看不到闪烁。
    function fitBarWidth() {
        if (!bar) return
        const rows = bar.querySelectorAll('.retouch-row')
        if (!rows.length) return
        // 先清掉上一次固定下来的宽度，才能重新量到真实的 max-content
        bar.style.width = ''
        const shown = []
        rows.forEach((row) => {
            shown.push(!row.classList.contains('hidden'))
            row.classList.add('hidden')
        })
        const width = () => bar.getBoundingClientRect().width
        let max = width()
        rows.forEach((row, i) => {
            row.classList.remove('hidden')
            max = Math.max(max, width())
            if (!shown[i]) row.classList.add('hidden')
        })
        rows.forEach((row, i) => {
            if (shown[i]) row.classList.remove('hidden')
        })
        if (max > 0) bar.style.width = Math.ceil(max) + 'px'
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

    // ===== 启停 =====
    function ensureRenderer() {
        if (gl && gl.isLost && gl.isLost()) {
            try { gl.dispose() } catch (e) { /* 忽略 */ }
            gl = null
        }
        if (gl) return true
        if (!root.GradeGL) return false
        try { gl = root.GradeGL.create(canvas) } catch (e) { gl = null }
        return !!gl
    }

    function start(baseCanvas) {
        if (active) return true
        if (!baseCanvas || !baseCanvas.width || !baseCanvas.height) {
            info('调色：原图尚未准备好')
            return false
        }
        if (!canvas || !bar) return false
        if (!ensureRenderer()) {
            info('当前环境不支持 WebGL2，调色暂时不可用')
            return false
        }
        source = baseCanvas
        W = source.width
        H = source.height
        active = true
        enabled = true
        comparing = false
        spaceDown = false
        cmpDown = false
        baseDirty = false
        setTouched(false)
        params = { clarity: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0, blacks: 100, whites: 100, curve: 0 }
        gradeMode = ''
        styleId = 'none'
        styleOpen = false
        styleSwitching = false
        // 进入调色时默认选中「通透」，展开模式和滑块，省一次点击；风格行收起，点第一行「风格」才展开
        clarityOpen = true
        clarityAmount = 100
        castAmount = 100
        lights = []
        lightMode = false
        lightDrag = null
        selectedLight = -1
        lightKind = 0
        lightShape = 0
        lightAngle = 0
        lightEdge = 40
        lightStrength = 45
        lightTemp = 10
        maskMode = null
        maskView = false
        maskPainted = false
        maskStrength = 15
        maskStrokes = []
        maskStroke = null
        maskLastPoint = null
        maskPointerId = null
        maskCursorNorm = null
        maskDirty = null
        maskNeedsFullUpload = false
        shiftDown = false
        overlayPan = null
        castGain = [1, 1, 1]
        castGainEdited = false
        castAutoOn = false
        castMean = null
        castStrength = 0
        castManual = false
        castAnchor = null
        castPick = false
        castOpen = false
        for (const [k] of REMOVE_KEYS) castRemove[k] = 0
        fxId = ''
        fxAmount = 65
        fxOpen = false
        toneMode = null
        toneStrokes = []
        toneStroke = null
        toneLastPoint = null
        tonePointerId = null
        toneCursorNorm = null
        toneHasAny = false
        toneSize = 260
        toneFeather = 70
        toneStrength = 35
        regionToolOpen = false
        regionEditMode = null
        regionView = false
        regionStroke = null
        regionCursorNorm = null
        specialLeaving = false
        bodyEditing = false
        bodyTarget = ''
        bodyEditMode = 'add'
        bodyStroke = null
        bodyCursorNorm = null
        bodyUndo = []
        cancelBodyDetection()
        resetBodyMaskLayer()
        ensureMaskCanvas()
        ensureToneCanvas()
        clearTonePixels()
        syncUi()
        updateLightUi()
        levels = { black: 0, white: 1 }
        try {
            levels = (gl.computeLevels ? gl.computeLevels(source) : root.GradeGL.computeLevels(source))
        } catch (e) { /* 用默认 0 / 1 */ }
        castGain = (levels.gain || [1, 1, 1]).slice()
        castGainEdited = false
        castAutoOn = false
        castMean = levels.mean || null
        regionToolOpen = false
        regionEditMode = null
        regionView = false
        regionStroke = null
        regionCursorNorm = null
        resetRegionState()
        updateRegionUi()
        updateCastUi()
        let ok = false
        try { ok = gl.uploadSource(source) } catch (e) { ok = false }
        if (!ok) {
            active = false
            enabled = false
            info('调色：底图读取失败')
            return false
        }
        // 一开始传一张空白蒙版 / 中性明暗图：没有涂抹时 shader 也能安全采样
        maskNeedsFullUpload = true
        flushMaskUpload()
        toneNeedsFullUpload = true
        flushToneUpload()
        hideUnderlying(true)
        if (canvas) canvas.style.pointerEvents = 'none'
        if (bar) bar.classList.remove('hidden')
        fitBarWidth()
        // 窗口宽度变化后重新量一次最宽的行：固定在新的宽度上，切换工具仍然不跳变
        if (!barResizeBound) {
            barResizeBound = true
            window.addEventListener('resize', () => {
                if (!active) return
                fitBarWidth()
                updateBarMetrics()
            })
        }
        if (cmpBtn) cmpBtn.classList.remove('on')
        sync()
        scheduleFrame()
        updateBarMetrics()
        ensureBarFits()
        setStatus('调色：已选中通透，选择模式开始调整；点「风格」展开风格按钮行')
        return true
    }

    function exit(silent) {
        if (!active) return
        active = false
        enabled = false
        comparing = false
        spaceDown = false
        cmpDown = false
        lightMode = false
        lightDrag = null
        selectedLight = -1
        lights = []
        lightKind = 0
        lightShape = 0
        lightAngle = 0
        lightEdge = 40
        maskMode = null
        maskView = false
        maskPainted = false
        maskStrokes = []
        maskStroke = null
        maskLastPoint = null
        maskPointerId = null
        maskCursorNorm = null
        maskDirty = null
        maskNeedsFullUpload = false
        shiftDown = false
        overlayPan = null
        maskCanvas = null
        maskCtx = null
        maskW = 0
        maskH = 0
        maskAlpha = null
        maskAuto = null
        maskAutoKind = ''
        bodyEditing = false
        bodyTarget = ''
        bodyEditMode = 'add'
        bodyStroke = null
        bodyCursorNorm = null
        bodyUndo = []
        cancelBodyDetection()
        resetBodyMaskLayer()
        maskImg = null
        maskBase = null
        maskAcc = null
        maskPrev = null
        maskTouched = null
        maskPending = null
        maskScratchA = null
        maskScratchB = null
        castPick = false
        castOpen = false
        clarityOpen = false
        styleId = 'none'
        styleOpen = false
        styleSwitching = false
        castManual = false
        castAnchor = null
        castStrength = 0
        castAmount = 100
        clarityAmount = 100
        for (const [k] of REMOVE_KEYS) castRemove[k] = 0
        castGain = [1, 1, 1]
        castGainEdited = false
        castAutoOn = false
        castMean = null
        fxId = ''
        fxAmount = 65
        fxOpen = false
        regionToolOpen = false
        regionEditMode = null
        regionView = false
        regionStroke = null
        regionCursorNorm = null
        specialLeaving = false
        resetRegionState()
        updateRegionUi()
        toneMode = null
        toneStrokes = []
        toneStroke = null
        toneLastPoint = null
        tonePointerId = null
        toneCursorNorm = null
        tonePending = null
        toneDirty = null
        toneNeedsFullUpload = false
        toneHasAny = false
        toneCanvas = null
        toneCtx = null
        toneW = 0
        toneH = 0
        toneData = null
        toneImg = null
        updateStyleUi()
        updateToneUi()
        updateCastUi()
        updateFxUi()
        if (raf) { try { cancelAnimationFrame(raf) } catch (e) { /* 忽略 */ } raf = 0 }
        if (overlayRaf) { try { cancelAnimationFrame(overlayRaf) } catch (e) { /* 忽略 */ } overlayRaf = 0 }
        if (gl) {
            try { gl.clear() } catch (e) { /* 忽略 */ }
            if (gl.dropMask) { try { gl.dropMask() } catch (e) { /* 忽略 */ } }
            if (gl.dropTone) { try { gl.dropTone() } catch (e) { /* 忽略 */ } }
        }
        if (canvas) {
            canvas.style.display = 'none'
            canvas.style.pointerEvents = 'none'
        }
        if (overlay) {
            overlay.style.display = 'none'
            overlay.style.pointerEvents = 'none'
            overlay.style.cursor = ''
            const octx = overlay.getContext('2d')
            if (octx) octx.clearRect(0, 0, overlay.width, overlay.height)
        }
        hideUnderlying(false)
        if (bar) bar.classList.add('hidden')
        if (cmpBtn) cmpBtn.classList.remove('on')
        if (lightBtn) {
            lightBtn.classList.remove('on')
            lightBtn.setAttribute('aria-pressed', 'false')
        }
        if (lightRow) lightRow.classList.add('hidden')
        source = null
        W = 0
        H = 0
        baseDirty = false
        applying = false
        setTouched(false)
        try { document.documentElement.style.removeProperty('--grade-bar-h') } catch (e) { /* 忽略 */ }
        if (!silent) {
            if (hook && hook.render) hook.render()
            info('已退出调色')
        }
    }

    // 离开特殊模式（切到别的模式或退出调色）前确认：三选一——取消 / 丢弃效果 / 先应用到底稿。
    // 特殊模式一进入就已经套用了效果，所以即使没手动改过选区也要确认。
    async function confirmSpecialMaskExit() {
        if (!hook || !hook.invoke) return 'discard'
        try {
            const r = await hook.invoke({ type: 'confirm-special-mask-exit', edited: !!regionEdited })
            if (r && (r.choice === 'apply' || r.choice === 'discard')) return r.choice
            return 'cancel'
        } catch (e) {
            return 'discard'
        }
    }

    // 普通模式（自适应 / 人像 / 风景 / 高调）下手动调过滑块时，切模式会用新模式的
    // 默认配方覆盖这些值。先确认一次，避免用户以为「天空只处理天空，其余保持自适应」。
    // 特殊模式离开本来就有「丢弃 / 应用并继续」确认，这里不重复弹窗。
    async function confirmModeParamsOverwrite() {
        if (!hook || !hook.invoke) return true
        try {
            const r = await hook.invoke({ type: 'confirm-mode-switch' })
            return !!(r && r.ok)
        } catch (e) {
            return true
        }
    }

    // 当前普通模式的滑块是否已经偏离该模式的默认配方。
    // 用「和默认值比较」而不是记一个 dirty 标记：拖回默认值再切换就不会多余弹窗。
    // 还没选模式时，以「复位后的初始值」为基准（黑场 / 白场 100，其余 0）。
    function modeParamsChanged() {
        if (specialCfg()) return false
        const m = gradeMode ? mode() : null
        for (const k of RECIPE_PARAM_KEYS) {
            let preset = 0
            if (m) preset = (k === 'brightness' || k === 'temperature') ? 0 : (m[k] || 0)
            else if (k === 'blacks' || k === 'whites') preset = 100
            if ((params[k] || 0) !== preset) return true
        }
        return false
    }

    async function requestExit(opts) {
        if (!active) return true
        if (specialLeaving) return false
        if (applying) {
            info('正在把调色应用到底稿，请稍候')
            return false
        }
        if (specialCfg()) {
            const choice = await confirmSpecialMaskExit()
            if (choice === 'cancel') return false
            if (choice === 'apply') {
                if (hasEffect()) {
                    await applyToBase()
                    if (!active) return true
                } else {
                    setStatus('当前没有可应用的效果，直接退出')
                }
            } else {
                // 用户明确选择丢弃：不再弹一次「结果尚未保存」
                touched = false
            }
        }
        if (touched || baseDirty) {
            let ok = true
            if (hook && hook.invoke) {
                try {
                    const r = await hook.invoke({ type: 'confirm-discard-inpaint' })
                    ok = !!(r && r.ok)
                } catch (e) { ok = true }
            }
            if (!ok) return false
        }
        exit(!!(opts && opts.silent))
        return true
    }

    // ===== 导出 =====
    async function paintResults(ctx) {
        if (!ctx) return false
        if (!active) return true
        if (!hasEffect()) return true
        if (busy) return false
        if (bodyStroke) endBodyStroke()
        busy = true
        try {
            info('正在应用调色…')
            // 让提示先画出来，再做整图导出
            await new Promise((r) => setTimeout(r, 0))
            flushMaskUpload()
            flushToneUpload()
            const p = uniforms()
            p.compare = 0
            p.maskView = 0
            // 显示选区只是预览辅助，导出时绝不能把红色遮罩压进底稿
            p.skyView = 0
            const out = gl ? gl.exportFull(p) : null
            if (!out) {
                info('调色导出失败：当前显卡 / 驱动不支持离线渲染')
                return false
            }
            // 调色结果覆盖整张图（导出的 alpha 保留原图透明区域），用 copy 避免
            // 半透明边缘与底图重复叠加后变实
            ctx.save()
            ctx.globalCompositeOperation = 'copy'
            ctx.drawImage(out, 0, 0)
            ctx.restore()
            return true
        } catch (e) {
            info('调色导出失败：' + ((e && e.message) || '未知错误'))
            return false
        } finally {
            busy = false
        }
    }

    function markSaved() {
        if (!active) return
        baseDirty = false
        setTouched(false)
    }
    function markCommitted() { committed = true }
    function resetCommitted() { committed = false }

    function isActive() { return active }
    function isBusy() { return busy || applying }
    function hasUnsaved() { return !!(active && (touched || baseDirty)) }

    // 普通画布不接收指针；打光 / 减弱蒙版共用覆盖层，在对应模式开启时接收拖动
    function setEnabled(on) {
        enabled = !!on
        updateOverlayState()
    }
    function showBar(on) {
        if (bar) bar.classList.toggle('hidden', !on)
        updateBarMetrics()
    }

    // ===== 初始化 =====
    function isTextInput() {
        const ae = document.activeElement
        if (!ae) return false
        if (ae.isContentEditable) return true
        const tag = ae.tagName
        if (tag === 'TEXTAREA' || tag === 'SELECT') return true
        if (tag === 'INPUT') {
            const t = (ae.type || 'text').toLowerCase()
            return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file'].includes(t)
        }
        return false
    }

    function init(h) {
        hook = h || {}
        canvas = el('grade-canvas')
        overlay = el('grade-overlay')
        bar = el('grade-bar')
        statusEl = el('grade-status')
        cmpBtn = el('grade-compare')
        clarityBtn = el('grade-auto')
        styleBtn = el('grade-style')
        styleRow = el('grade-style-row')
        mainRow = el('grade-main-row')
        paramRow = el('grade-param-row')
        modeBtns = bar ? Array.from(bar.querySelectorAll('.grade-mode-btn')) : []
        styleBtns = bar ? Array.from(bar.querySelectorAll('.grade-style-btn')) : []
        specialGroup = el('grade-special-group')
        specialLabel = el('grade-special-label')
        specialBtnWrap = el('grade-special-btns')
        regionBtn = el('grade-region')
        regionRow = el('grade-region-row')
        regionHint = el('grade-region-hint')
        regionAddBtn = el('grade-region-add')
        regionEraseBtn = el('grade-region-erase')
        regionStrongBtn = el('grade-region-strong')
        regionWeakBtn = el('grade-region-weak')
        regionEvenBtn = el('grade-region-even')
        regionViewBtn = el('grade-region-view')
        regionUndoBtn = el('grade-region-undo')
        regionSizeEl = el('grade-region-size')
        regionSizeVal = el('grade-region-size-val')
        regionFeatherEl = el('grade-region-feather')
        regionFeatherVal = el('grade-region-feather-val')
        regionStrengthEl = el('grade-region-strength')
        regionStrengthVal = el('grade-region-strength-val')
        regionPersonBtn = el('grade-region-person')
        regionSelStrengthEl = el('grade-region-sel-strength')
        regionSelStrengthVal = el('grade-region-sel-strength-val')
        lightBtn = el('grade-light')
        lightRow = el('grade-light-row')
        lightAddBtn = el('grade-light-add')
        lightStrengthEl = el('grade-light-strength')
        lightStrengthVal = el('grade-light-strength-val')
        lightTempEl = el('grade-light-temp')
        lightTempVal = el('grade-light-temp-val')
        lightKindEl = el('grade-light-kind')
        lightShapeEl = el('grade-light-shape')
        lightEdgeEl = el('grade-light-edge')
        lightEdgeVal = el('grade-light-edge-val')
        lightAngleEl = el('grade-light-angle')
        lightAngleVal = el('grade-light-angle-val')
        weakenBtn = el('grade-weaken')
        strengthenBtn = el('grade-strengthen')
        evenBtn = el('grade-even')
        maskRow = el('grade-mask-row')
        maskHint = el('grade-mask-hint')
        personBtn = el('grade-mask-person')
        personRow = el('grade-person-row')
        personHint = el('grade-person-hint')
        personAddBtn = el('grade-person-add')
        personEraseBtn = el('grade-person-erase')
        personStrengthEl = el('grade-person-strength')
        personStrengthVal = el('grade-person-strength-val')
        personSizeEl = el('grade-person-size')
        personSizeVal = el('grade-person-size-val')
        personFeatherEl = el('grade-person-feather')
        personFeatherVal = el('grade-person-feather-val')
        personUndoBtn = el('grade-person-undo')
        personRedetectBtn = el('grade-person-redetect')
        personResetBtn = el('grade-person-reset')
        personClearBtn = el('grade-person-clear')
        personFinishBtn = el('grade-person-finish')
        personViewBtn = el('grade-person-view')
        maskViewBtn = el('grade-mask-view')
        maskUndoBtn = el('grade-mask-undo')
        maskClearBtn = el('grade-mask-clear')
        brushSizeEl = el('grade-mask-size')
        brushSizeVal = el('grade-mask-size-val')
        brushFeatherEl = el('grade-mask-feather')
        brushFeatherVal = el('grade-mask-feather-val')
        maskStrengthEl = el('grade-mask-strength')
        maskStrengthVal = el('grade-mask-strength-val')
        castBtn = el('grade-cast')
        castRow = el('grade-cast-row')
        castRemoveRow = el('grade-cast-remove-row')
        castStrengthEl = el('grade-cast-strength')
        castStrengthVal = el('grade-cast-strength-val')
        castAmountEl = el('grade-cast-amount')
        castAmountVal = el('grade-cast-amount-val')
        castPickBtn = el('grade-cast-pick')
        castAutoBtn = el('grade-cast-auto')
        castStateEl = el('grade-cast-state')
        fxBtn = el('grade-fx')
        fxRow = el('grade-fx-row')
        fxHint = el('grade-fx-hint')
        fxAmountEl = el('grade-fx-amount')
        fxAmountVal = el('grade-fx-amount-val')
        fxClearBtn = el('grade-fx-clear')
        fxBtns = bar ? Array.from(bar.querySelectorAll('.grade-fx-btn')) : []
        castChannelEls = ['r', 'g', 'b'].map((k) => el('grade-cast-ch-' + k))
        castChannelVals = ['r', 'g', 'b'].map((k) => el('grade-cast-ch-' + k + '-val'))
        for (const [k] of REMOVE_KEYS) {
            const id = 'grade-cast-rm-' + k.toLowerCase()
            castRemoveEls[k] = el(id)
            castRemoveVals[k] = el(id + '-val')
        }
        toneBtn = el('grade-tone')
        toneRow = el('grade-tone-row')
        toneHint = el('grade-tone-hint')
        dodgeBtn = el('grade-dodge')
        burnBtn = el('grade-burn')
        toneSizeEl = el('grade-tone-size')
        toneSizeVal = el('grade-tone-size-val')
        toneFeatherEl = el('grade-tone-feather')
        toneFeatherVal = el('grade-tone-feather-val')
        toneStrengthEl = el('grade-tone-strength')
        toneStrengthVal = el('grade-tone-strength-val')
        toneUndoBtn = el('grade-tone-undo')
        toneClearBtn = el('grade-tone-clear')
        vals.blacks = el('grade-level-black-val')
        vals.curve = el('grade-curve-val')
        vals.whites = el('grade-level-white-val')
        vals.clarity = el('grade-clarity-val')
        vals.brightness = el('grade-brightness-val')
        vals.contrast = el('grade-contrast-val')
        vals.saturation = el('grade-saturation-val')
        vals.temperature = el('grade-temperature-val')
        clarityAmountEl = el('grade-amount')
        clarityAmountVal = el('grade-amount-val')
        bindRange('grade-level-black', 'blacks')
        bindRange('grade-curve', 'curve')
        bindRange('grade-level-white', 'whites')
        bindRange('grade-clarity', 'clarity')
        bindRange('grade-brightness', 'brightness')
        bindRange('grade-contrast', 'contrast')
        bindRange('grade-saturation', 'saturation')
        bindRange('grade-temperature', 'temperature')
        if (clarityAmountEl) {
            const sync = () => setClarityAmount(parseFloat(clarityAmountEl.value) || 0)
            clarityAmountEl.addEventListener('input', sync)
            clarityAmountEl.addEventListener('change', sync)
        }
        if (!canvas || !bar) return

        if (root.PicSeeBarDrag) root.PicSeeBarDrag.attach(bar)
        bar.addEventListener('pointerup', updateBarMetrics)
        bar.addEventListener('pointercancel', updateBarMetrics)

        const autoBtn = el('grade-auto')
        if (autoBtn) {
            autoBtn.addEventListener('click', async () => {
                if (!active) return
                if (bodyEditing) finishBodyEditing(true)
                // 风格模式下点「通透」：先询问取消 / 丢弃并切换 / 应用并继续，再展开通透参数
                if (styleHasEffect()) {
                    const left = await leaveStyleForClarity()
                    if (!left || !active) return
                    setClarityOpen(true)
                    return
                }
                setClarityOpen(!clarityOpen)
            })
            autoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (styleBtn) {
            styleBtn.addEventListener('click', () => setStyleOpen(!styleOpen))
            styleBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        for (const btn of modeBtns) {
            btn.addEventListener('click', () => setMode(btn.dataset.mode))
            btn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        for (const btn of styleBtns) {
            btn.addEventListener('click', () => setStyle(btn.dataset.style))
            btn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionBtn) {
            regionBtn.addEventListener('click', toggleEffectBrush)
            regionBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionAddBtn) {
            regionAddBtn.addEventListener('click', () => setRegionEditMode('add'))
            regionAddBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionEraseBtn) {
            regionEraseBtn.addEventListener('click', () => setRegionEditMode('erase'))
            regionEraseBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionStrongBtn) {
            regionStrongBtn.addEventListener('click', () => setRegionEditMode('strengthen'))
            regionStrongBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionWeakBtn) {
            regionWeakBtn.addEventListener('click', () => setRegionEditMode('weaken'))
            regionWeakBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionEvenBtn) {
            regionEvenBtn.addEventListener('click', () => setRegionEditMode('even'))
            regionEvenBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionViewBtn) {
            regionViewBtn.addEventListener('click', () => setRegionView(!regionView))
            regionViewBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionUndoBtn) {
            regionUndoBtn.addEventListener('click', undoRegion)
            regionUndoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const regionResetBtn = el('grade-region-reset')
        if (regionResetBtn) {
            regionResetBtn.addEventListener('click', resetRegionMask)
            regionResetBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const regionRedetectBtn = el('grade-region-redetect')
        if (regionRedetectBtn) {
            regionRedetectBtn.addEventListener('click', redetectRegion)
            regionRedetectBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionSizeEl) {
            regionSizeEl.addEventListener('input', () => setRegionSize(parseFloat(regionSizeEl.value)))
            regionSizeEl.addEventListener('change', () => setRegionSize(parseFloat(regionSizeEl.value)))
        }
        if (regionFeatherEl) {
            regionFeatherEl.addEventListener('input', () => setRegionFeather(parseFloat(regionFeatherEl.value)))
            regionFeatherEl.addEventListener('change', () => setRegionFeather(parseFloat(regionFeatherEl.value)))
        }
        if (regionStrengthEl) {
            regionStrengthEl.addEventListener('input', () => setRegionStrength(parseFloat(regionStrengthEl.value)))
            regionStrengthEl.addEventListener('change', () => setRegionStrength(parseFloat(regionStrengthEl.value)))
        }
        if (regionPersonBtn) {
            regionPersonBtn.addEventListener('click', () => { enterBodyEditing() })
            regionPersonBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (regionSelStrengthEl) {
            const sync = () => setRegionSelStrength(parseFloat(regionSelStrengthEl.value) || 0)
            regionSelStrengthEl.addEventListener('input', sync)
            regionSelStrengthEl.addEventListener('change', sync)
        }
        const resetBtn = el('grade-reset')
        if (resetBtn) {
            resetBtn.addEventListener('click', resetAll)
            resetBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const applyBtn = el('grade-apply')
        if (applyBtn) {
            applyBtn.addEventListener('click', () => { applyToBase() })
            applyBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (lightBtn) {
            lightBtn.addEventListener('click', () => setLightMode(!lightMode))
            lightBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (lightAddBtn) {
            lightAddBtn.addEventListener('click', addLightCentered)
            lightAddBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const lightClearBtn = el('grade-light-clear')
        if (lightClearBtn) {
            lightClearBtn.addEventListener('click', clearLights)
            lightClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        const lightUndoBtn = el('grade-light-undo')
        if (lightUndoBtn) {
            lightUndoBtn.addEventListener('click', undoLight)
            lightUndoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personBtn) {
            personBtn.addEventListener('click', () => { enterBodyEditing() })
            personBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personAddBtn) {
            personAddBtn.addEventListener('click', () => setBodyEditMode('add'))
            personAddBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personEraseBtn) {
            personEraseBtn.addEventListener('click', () => setBodyEditMode('erase'))
            personEraseBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personStrengthEl) {
            const sync = () => setActiveBodyStrength(parseFloat(personStrengthEl.value) || 0)
            personStrengthEl.addEventListener('input', sync)
            personStrengthEl.addEventListener('change', sync)
        }
        if (personSizeEl) {
            const sync = () => setBodyBrushSize(parseFloat(personSizeEl.value) || bodyBrushSize)
            personSizeEl.addEventListener('input', sync)
            personSizeEl.addEventListener('change', sync)
        }
        if (personFeatherEl) {
            const sync = () => setBodyBrushFeather(parseFloat(personFeatherEl.value) || 0)
            personFeatherEl.addEventListener('input', sync)
            personFeatherEl.addEventListener('change', sync)
        }
        if (personUndoBtn) {
            personUndoBtn.addEventListener('click', undoBodyEdit)
            personUndoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personRedetectBtn) {
            personRedetectBtn.addEventListener('click', () => {
                if (!bodyEditing || bodyBusy) return
                bodyUndo = []
                runBodyDetection(true)
            })
            personRedetectBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personResetBtn) {
            personResetBtn.addEventListener('click', resetBodyAuto)
            personResetBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personClearBtn) {
            personClearBtn.addEventListener('click', clearBodySelection)
            personClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personFinishBtn) {
            personFinishBtn.addEventListener('click', () => finishBodyEditing())
            personFinishBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (personViewBtn) {
            personViewBtn.addEventListener('click', () => setBodyView(!bodyViewOn()))
            personViewBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (weakenBtn) {
            weakenBtn.addEventListener('click', () => setMaskMode(maskMode === 'weaken' ? null : 'weaken'))
            weakenBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (strengthenBtn) {
            strengthenBtn.addEventListener('click', () => setMaskMode(maskMode === 'strengthen' ? null : 'strengthen'))
            strengthenBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (evenBtn) {
            evenBtn.addEventListener('click', () => setMaskMode(maskMode === 'even' ? null : 'even'))
            evenBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (maskViewBtn) {
            maskViewBtn.addEventListener('click', () => setMaskView(!maskView))
            maskViewBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (maskUndoBtn) {
            maskUndoBtn.addEventListener('click', undoMask)
            maskUndoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (maskClearBtn) {
            maskClearBtn.addEventListener('click', clearMask)
            maskClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (castBtn) {
            castBtn.addEventListener('click', toggleCastRow)
            castBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (castPickBtn) {
            castPickBtn.addEventListener('click', () => setCastPick(!castPick))
            castPickBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (castAutoBtn) {
            castAutoBtn.addEventListener('click', applyCastAuto)
            castAutoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (castStrengthEl) {
            const sync = () => setCastStrength(parseFloat(castStrengthEl.value) || 0)
            castStrengthEl.addEventListener('input', sync)
            castStrengthEl.addEventListener('change', sync)
        }
        if (castAmountEl) {
            const sync = () => setCastAmount(parseFloat(castAmountEl.value) || 0)
            castAmountEl.addEventListener('input', sync)
            castAmountEl.addEventListener('change', sync)
        }
        for (let i = 0; i < castChannelEls.length; i++) {
            const node = castChannelEls[i]
            if (!node) continue
            const sync = () => setCastChannel(i, parseFloat(node.value) || 0)
            node.addEventListener('input', sync)
            node.addEventListener('change', sync)
        }
        for (const [k] of REMOVE_KEYS) {
            const node = castRemoveEls[k]
            if (!node) continue
            const sync = () => setCastRemove(k, parseFloat(node.value) || 0)
            node.addEventListener('input', sync)
            node.addEventListener('change', sync)
        }
        const castRemoveClearBtn = el('grade-cast-rm-clear')
        if (castRemoveClearBtn) {
            castRemoveClearBtn.addEventListener('click', clearCastRemove)
            castRemoveClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (fxBtn) {
            fxBtn.addEventListener('click', () => setFxOpen(!fxOpen))
            fxBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        for (const b of fxBtns) {
            b.addEventListener('click', () => setFx(b.dataset.fx))
            b.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (fxAmountEl) {
            const sync = () => setFxAmount(parseFloat(fxAmountEl.value) || 0)
            fxAmountEl.addEventListener('input', sync)
            fxAmountEl.addEventListener('change', sync)
        }
        if (fxClearBtn) {
            fxClearBtn.addEventListener('click', clearFx)
            fxClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (toneBtn) {
            toneBtn.addEventListener('click', () => setToneMode(toneMode ? null : 'lighten'))
            toneBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (dodgeBtn) {
            dodgeBtn.addEventListener('click', () => setToneMode(toneMode === 'lighten' ? null : 'lighten'))
            dodgeBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (burnBtn) {
            burnBtn.addEventListener('click', () => setToneMode(toneMode === 'darken' ? null : 'darken'))
            burnBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (toneUndoBtn) {
            toneUndoBtn.addEventListener('click', undoTone)
            toneUndoBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (toneClearBtn) {
            toneClearBtn.addEventListener('click', clearTone)
            toneClearBtn.addEventListener('mousedown', (e) => e.preventDefault())
        }
        if (toneSizeEl) {
            const sync = () => setToneSize(parseFloat(toneSizeEl.value) || toneSize)
            toneSizeEl.addEventListener('input', sync)
            toneSizeEl.addEventListener('change', sync)
        }
        if (toneFeatherEl) {
            const sync = () => setToneFeather(parseFloat(toneFeatherEl.value) || 0)
            toneFeatherEl.addEventListener('input', sync)
            toneFeatherEl.addEventListener('change', sync)
        }
        if (toneStrengthEl) {
            const sync = () => setToneStrength(parseFloat(toneStrengthEl.value) || 0)
            toneStrengthEl.addEventListener('input', sync)
            toneStrengthEl.addEventListener('change', sync)
        }
        if (brushSizeEl) {
            const sync = () => setBrushSize(parseFloat(brushSizeEl.value) || brushSize)
            brushSizeEl.addEventListener('input', sync)
            brushSizeEl.addEventListener('change', sync)
        }
        if (brushFeatherEl) {
            const sync = () => setBrushFeather(parseFloat(brushFeatherEl.value) || 0)
            brushFeatherEl.addEventListener('input', sync)
            brushFeatherEl.addEventListener('change', sync)
        }
        if (maskStrengthEl) {
            const sync = () => setMaskStrength(parseFloat(maskStrengthEl.value) || 0)
            maskStrengthEl.addEventListener('input', sync)
            maskStrengthEl.addEventListener('change', sync)
        }
        if (lightStrengthEl) {
            lightStrengthEl.addEventListener('input', () => {
                lightStrength = clamp(Math.round(parseFloat(lightStrengthEl.value) || 0), 0, 100)
                if (lightStrengthVal) lightStrengthVal.textContent = String(lightStrength)
                setTouched(hasEffect())
                scheduleFrame()
            })
        }
        if (lightTempEl) {
            lightTempEl.addEventListener('input', () => {
                lightTemp = clamp(Math.round(parseFloat(lightTempEl.value) || 0), -100, 100)
                if (lightTempVal) lightTempVal.textContent = (lightTemp > 0 ? '+' : '') + lightTemp
                setTouched(hasEffect())
                scheduleFrame()
            })
        }
        if (lightKindEl) {
            lightKindEl.addEventListener('change', () => setLightKind(parseFloat(lightKindEl.value) || 0))
        }
        if (lightShapeEl) {
            lightShapeEl.addEventListener('change', () => setLightShape(parseFloat(lightShapeEl.value) || 0))
        }
        if (lightEdgeEl) {
            const sync = () => setLightEdge(parseFloat(lightEdgeEl.value) || 0)
            lightEdgeEl.addEventListener('input', sync)
            lightEdgeEl.addEventListener('change', sync)
        }
        if (lightAngleEl) {
            const sync = () => setLightAngle(parseFloat(lightAngleEl.value) || 0)
            lightAngleEl.addEventListener('input', sync)
            lightAngleEl.addEventListener('change', sync)
        }
        if (overlay) {
            overlay.addEventListener('pointerdown', onOverlayDown)
            overlay.addEventListener('pointermove', onOverlayMove)
            overlay.addEventListener('pointerup', onOverlayUp)
            overlay.addEventListener('pointercancel', onOverlayUp)
            overlay.addEventListener('lostpointercapture', onOverlayUp)
            overlay.addEventListener('pointerleave', onOverlayLeave)
            overlay.addEventListener('wheel', onOverlayWheel, { passive: false })
            overlay.addEventListener('contextmenu', (e) => e.preventDefault())
        }
        if (cmpBtn) {
            cmpBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); cmpDown = true; refreshCompare() })
            cmpBtn.addEventListener('pointerup', () => { cmpDown = false; refreshCompare() })
            cmpBtn.addEventListener('pointerleave', () => { cmpDown = false; refreshCompare() })
            cmpBtn.addEventListener('pointercancel', () => { cmpDown = false; refreshCompare() })
            window.addEventListener('pointerup', () => { cmpDown = false; refreshCompare() })
        }

        // 打光 / 减弱蒙版快捷键；Esc 先关当前工具、取消拖动，再交给内容编辑退出。
        // 反向修饰统一用 Shift（Shift+M 直接切到「加强」，涂抹时按住 Shift 临时反向）。
        window.addEventListener('keydown', (e) => {
            if (!active) return
            if (document.querySelector('.modal:not(.hidden)')) return
            if (e.key === 'Shift') {
                if (!shiftDown) {
                    shiftDown = true
                    if (bodyEditing) scheduleOverlay()
                    if (maskMode) scheduleFrame()
                    if (toneMode) scheduleOverlay()
                    if (regionToolOpen && regionEditMode) scheduleOverlay()
                }
                return
            }
            if (isTextInput()) return
            const cmd = e.ctrlKey || e.metaKey
            if (lightMode && selectedLight >= 0 && !cmd && !e.altKey &&
                (e.code === 'Delete' || e.code === 'Backspace')) {
                e.preventDefault()
                e.stopPropagation()
                if (deleteSelectedLight()) return
            }
            if (cmd && !e.shiftKey && e.code === 'KeyZ') {
                // 人体选区编辑时先撤销边界修改；否则明暗笔刷优先撤销自己的笔迹，再到减弱蒙版
                if (bodyEditing && bodyUndo.length) {
                    e.preventDefault()
                    e.stopPropagation()
                    undoBodyEdit()
                    return
                }
                if (bodyEditing) return
                if ((toneMode && toneStrokes.length) || (!maskStrokes.length && toneStrokes.length)) {
                    e.preventDefault()
                    e.stopPropagation()
                    undoTone()
                    return
                }
                if (maskStrokes.length) {
                    e.preventDefault()
                    e.stopPropagation()
                    undoMask()
                    return
                }
            }
            // 人体选区编辑期间只响应：Esc 结束选择、[ / ] 调笔刷、空格对比与 Ctrl+Z 撤销，
            // 避免误触 M / E / W 等快捷键把正在编辑的选区切走
            if (bodyEditing) {
                if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    if (bodyStroke) {
                        endBodyStroke()
                        setStatus('已结束本次边界涂抹')
                        return
                    }
                    finishBodyEditing()
                    return
                }
                if (e.code === 'KeyV' && !cmd && !e.altKey) {
                    e.preventDefault()
                    e.stopPropagation()
                    setBodyView(!bodyViewOn())
                    return
                }
                if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
                    e.preventDefault()
                    e.stopPropagation()
                    const k = e.code === 'BracketLeft' ? 0.9 : 1.1
                    setBodyBrushSize(bodyBrushSize * k)
                }
                return
            }
            if (e.code === 'KeyW' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                toggleCastRow()
                return
            }
            if ((e.code === 'Digit1' || e.code === 'Digit2') && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                const want = e.code === 'Digit1' ? 'lighten' : 'darken'
                setToneMode(toneMode === want ? null : want)
                return
            }
            if (e.code === 'KeyB' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                setLightMode(!lightMode)
                return
            }
            if (e.code === 'KeyM' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                const want = e.shiftKey ? 'strengthen' : 'weaken'
                if (specialCfg()) openBrushMode(want)
                else setMaskMode(maskMode === want ? null : want)
                return
            }
            if (e.code === 'KeyE' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                if (specialCfg()) openBrushMode('even')
                else setMaskMode(maskMode === 'even' ? null : 'even')
                return
            }
            if (e.code === 'KeyV' && !cmd && !e.altKey) {
                e.preventDefault()
                e.stopPropagation()
                if (specialCfg()) setRegionView(!regionView)
                else setMaskView(!maskView)
                return
            }
            if ((maskMode || toneMode || (regionToolOpen && regionEditMode)) && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
                e.preventDefault()
                e.stopPropagation()
                const k = e.code === 'BracketLeft' ? 0.9 : 1.1
                if (maskMode) setBrushSize(brushSize * k)
                else if (toneMode) setToneSize(toneSize * k)
                else setRegionSize(regionBrushSize * k)
                return
            }
            if (e.key === 'Escape') {
                if (lightDrag) {
                    e.preventDefault()
                    e.stopPropagation()
                    cancelLightDrag()
                    setStatus('已取消本次光源调整')
                    return
                }
                if (overlayPan) {
                    e.preventDefault()
                    e.stopPropagation()
                    overlayPan = null
                    updateOverlayState()
                    scheduleOverlay()
                    setStatus('已结束平移')
                    return
                }
                if (toneStroke) {
                    e.preventDefault()
                    e.stopPropagation()
                    endToneStroke()
                    setStatus('已结束本次涂抹')
                    return
                }
                if (maskStroke) {
                    e.preventDefault()
                    e.stopPropagation()
                    endMaskStroke()
                    setStatus('已结束本次涂抹')
                    return
                }
                if (castPick) {
                    e.preventDefault()
                    e.stopPropagation()
                    setCastPick(false)
                    return
                }
                if (lightMode) {
                    e.preventDefault()
                    e.stopPropagation()
                    setLightMode(false)
                    return
                }
                if (toneMode) {
                    e.preventDefault()
                    e.stopPropagation()
                    setToneMode(null)
                    return
                }
                if (maskMode) {
                    e.preventDefault()
                    e.stopPropagation()
                    setMaskMode(null)
                    return
                }
                if (maskView) {
                    e.preventDefault()
                    e.stopPropagation()
                    setMaskView(false)
                    return
                }
                if (regionToolOpen || regionView) {
                    e.preventDefault()
                    e.stopPropagation()
                    if (regionView) setRegionView(false)
                    if (regionToolOpen) setRegionTool(false)
                    return
                }
                if (fxOpen) {
                    e.preventDefault()
                    e.stopPropagation()
                    closeFxRow()
                    setStatus(fxHasEffect()
                        ? '已收起特殊操作参数；效果保留，再点「特殊操作」继续调整'
                        : '已收起特殊操作')
                }
            }
        }, true)

        // 空格按住看原图，与磨皮 / 液化一致；不抢输入框里的空格
        window.addEventListener('keydown', (e) => {
            if (!active || e.code !== 'Space' || e.ctrlKey || e.metaKey) return
            if (document.querySelector('.modal:not(.hidden)')) return
            if (isTextInput()) return
            e.preventDefault()
            e.stopPropagation()
            if (!spaceDown) {
                spaceDown = true
                updateOverlayState()
                refreshCompare()
                setStatus('正在显示调色前的原图（按住空格拖动可平移，松开恢复）')
            }
        }, true)
        window.addEventListener('keyup', (e) => {
            if (e.key === 'Shift') {
                shiftDown = false
                if (active && bodyEditing) scheduleOverlay()
                if (active && maskMode) scheduleFrame()
                if (active && toneMode) scheduleOverlay()
                if (active && regionToolOpen && regionEditMode) scheduleOverlay()
                return
            }
            if (e.code !== 'Space' || !spaceDown) return
            e.preventDefault()
            e.stopPropagation()
            spaceDown = false
            updateOverlayState()
            refreshCompare()
            setStatus('可随时点「通透」展开参数，选模式或风格后出效果')
        }, true)
        window.addEventListener('blur', () => {
            spaceDown = false
            cmpDown = false
            shiftDown = false
            if (lightDrag) cancelLightDrag()
            overlayPan = null
            if (bodyStroke) endBodyStroke()
            if (maskStroke) endMaskStroke()
            if (toneStroke) endToneStroke()
            if (regionStroke) endRegionStroke()
            bodyCursorNorm = null
            maskCursorNorm = null
            toneCursorNorm = null
            regionCursorNorm = null
            updateOverlayState()
            refreshCompare()
        })

        // 操作条里的按键转给内容编辑，保证 Enter 保存 / Esc 退出不受焦点影响
        bar.addEventListener('keydown', (e) => {
            e.stopPropagation()
            if (hook && hook.editKey && hook.editKey(e)) return
        })

        syncUi()
    }

    function debugState() {
        return {
            active, enabled, committed, touched, busy,
            baseDirty, applying,
            W, H, params: { ...params }, levels: { ...levels },
            mode: gradeMode, modePreset: mode(), clarityOpen,
            style: styleId, stylePreset: gradeStyle(),
            special: specialCfg() ? { label: specialCfg().label, type: regionTypeKey(), choice: regionChoice } : null,
            regionInfo: regionInfo ? { coverage: regionInfo.coverage, type: regionInfo.type, stats: regionInfo.stats } : null,
            region: {
                coverage: regionCoverageNow(), edited: regionEdited,
                size: [regionW, regionH], tool: regionToolOpen,
                editMode: regionEditMode, view: regionView,
                undo: regionUndo.length, strength: regionBrushStrength,
                selStrength: regionSelStrength, bodyActive: regionBodyActive,
                bodyBaseValid: regionBodyBaseValid,
                personBusy: bodyBusy && bodyTarget === 'region',
                faceFx: !!regionFaceFx,
            },
            body: {
                editing: bodyEditing, target: bodyTarget, mode: bodyEditMode,
                busy: bodyBusy, strength: activeBodyStrength(), view: bodyEditing ? bodyViewOn() : false,
                maskExists: bodyMaskExists, maskAny: bodyMaskAny, maskStrength: bodyMaskStrength,
                maskSize: [bodyMaskW, bodyMaskH],
                coverage: bodyEditing || bodyTarget === 'region' ? bodyCoverageNow() : 0,
                undo: bodyUndo.length, brushSize: bodyBrushSize, brushFeather: bodyBrushFeather,
                hasStroke: !!bodyStroke,
            },
            clarityAmount, castAmount,
            useGL: !!gl, comparing: comparing || spaceDown || cmpDown,
            lightMode, lightStrength, lightTemp,
            lightKind, lightShape, lightAngle, lightEdge, selectedLight,
            lights: lights.map((L) => ({ ...L })),
            maskMode, maskView, maskPainted, maskStrength,
            styleOpen,
            maskAutoKind,
            // 兼容旧调试字段：人体识别已改成通用选区，personRatio 对应普通 / 风格模式下的选区强度
            personBusy: bodyBusy,
            personRatio: bodyMaskStrength,
            maskStrokes: maskStrokes.length,
            maskSize: [maskW, maskH],
            brushSize, brushFeather,
            maskReady: !!(gl && gl.maskReady && gl.maskReady()),
            castStrength, castManual, castOpen, castAnchor,
            castGain: (castGain || [1, 1, 1]).slice(),
            castMean: castMean ? castMean.slice() : null,
            castRemove: { ...castRemove },
            fxId, fxAmount, fxOpen, fxActive: fxHasEffect(),
            toneMode, toneHasAny, toneStrength, toneSize, toneFeather,
            toneStrokes: toneStrokes.length,
            toneSizePx: [toneW, toneH],
        }
    }

    // 调试用：特殊模式选区图片（dataURL），确认检测范围 / 手动补选
    function regionMaskData() {
        try {
            const c = regionCanvas || (regionInfo && regionInfo.canvas)
            return c ? c.toDataURL('image/png') : ''
        } catch (e) { return '' }
    }

    // 调试用：实际送进 shader 的选区（外轮廓已自动羽化），用来核对羽化只作用在选区外缘
    function regionTexData() {
        try {
            const c = regionTexCanvas || regionCanvas
            return c ? c.toDataURL('image/png') : ''
        } catch (e) { return '' }
    }

    // 调试用：读取蒙版在归一化坐标处的透明度（0..255），确认叠加 / 均匀是否生效
    function maskAlphaAt(nx, ny) {
        if (!maskAlpha || !maskW || !maskH) return 0
        const x = clamp(Math.round(nx * maskW), 0, maskW - 1)
        const y = clamp(Math.round(ny * maskH), 0, maskH - 1)
        return maskAlpha[y * maskW + x]
    }

    root.Grade = {
        init, start, exit, requestExit, paintResults, applyToBase,
        isActive, isBusy, hasUnsaved, hasEffect,
        markSaved, markCommitted, resetCommitted,
        setEnabled, showBar, sync, debugState, maskAlphaAt, regionMaskData, regionTexData,
    }
})(typeof self !== 'undefined' ? self : this)
