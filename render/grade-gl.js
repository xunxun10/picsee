// 调色（去偏色 / 通透 / 亮度 / 对比度 / 饱和度 / 色温）与打光的 WebGL2 渲染层
//
// 预览与导出共用同一条 shader，只换画布尺寸，保证所见即所得。
// 导出按 2048² 分块渲染，避免为整图额外分配一份全尺寸帧缓冲。
//
// 「去偏色」在线性光里按通道乘增益，把三通道的均值拉平。增益先由 256px 缩略图估计：
// 饱和度越低的像素权重越大（近中性像素最能代表光源颜色），再限制在 ±28% 内并按亮度
// 归一化，所以夕阳、草地这类本来就有大面积鲜艳色的画面不会被强行拉成灰；需要更准时
// 可以用吸管在画面里点一块本该是白 / 灰的地方（白墙、灰卡、白纸），按该点重新计算。
//
// 「通透」用来去灰 / 去雾，全部在亮度域完成：
//   1. 自适应黑白场：预热时把底图缩到 256px，按亮度直方图找到 0.4% / 99.6% 分位；
//      再按暗通道 10% 分位估计灰雾程度，灰雾重的图把黑场裁得更深、拉伸更足，
//      干净的图则保持克制。黑白场只作用在亮度上，再按比例回写 RGB，色相不变。
//   2. 局部对比：用 mipmap 取两层低频亮度（约画面 3.5% 与 0.9%），把「像素 - 局部基准」
//      的差值加回去，大结构和纹理都更立体；低于 1~2 个色阶的抖动不放大，强边缘软限幅。
//   3. 自然饱和度：只补本来就偏灰的区域，肤色和已经很浓的颜色少动；高光用软肩去饱和。
//
// 低频用固定的 mip 级别（3.5% 对应 lod = log2(1 / 0.035) ≈ 4.84），不随原图尺寸漂移，
// 所以 25% 预览和原图导出量到的是同一条频带，不会出现「预览挺透、导出却变平」。
//
// 打光：最多 4 个光源，按画面宽度归一化半径；光源中心允许落在画面外（窗外光 / 太阳光）。
// 形状支持圆形、伞形（横向椭圆）、条形（细长灯条）、扇形（光锥），种类支持柔光、均匀、
// 聚光与丁达尔（放射状光束）；「光边」控制从边缘开始过渡的宽度，均匀光内部是大片平场，
// 不再只有中心亮。提亮放在线性光里做乘法，能保留肤色和纹理；按原图亮度给高光收力，
// 再用软肩把结果压在高光阈值（显示空间约 0.94）以内，多个光源叠加、光域中心成片区域
// 也不会出现死白。
//
// 减弱蒙版：和底图同比例的一张透明度画布。涂过的地方 alpha 高，shader 把调色 / 打光结果
// 按 alpha 混回原图；笔刷的径向渐变负责羽化，预览和导出都采样同一张蒙版。
//
// 提亮 / 压暗：另一张同比例的画布，灰度 128 为中性，>128 提亮、<128 压暗。shader 在线性光
// 里对亮度做幂次塑形（提亮抬暗部、压暗压中高光），再让 RGB 同比缩放，所以只改明暗、
// 不改色相；和磨皮的「提亮 / 压暗」笔刷同一套思路。
(function (root) {
    'use strict'

    const VERT = `#version 300 es
out vec2 vUv;
void main() {
    // 一个覆盖全屏的大三角形，不需要顶点缓冲
    vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
    vUv = p * 0.5 + 0.5;
    gl_Position = vec4(p, 0.0, 1.0);
}`

    const FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSrc;
uniform float uLod;       // 低频采样用的 mip 级别
uniform float uClarity;   // 通透 0..1
uniform float uHaze;      // 灰雾程度 0..1（由暗通道分位估计，0 = 画面干净）
uniform float uLevels;    // 黑白场拉伸量 0..1（高调 / 静物模式压低，保留高调氛围）
uniform float uLocal;     // 局部对比强度 0..1.5（人像模式降低，保护皮肤纹理）
uniform float uDehaze;    // 局部去雾强度 0..1.5（人像 / 高调模式降低）
uniform float uVib;       // 自然饱和度 0..1.2（人像模式略降）
uniform float uSkin;      // 肤色保护 0..1（人像模式打开：脸上少加对比 / 去雾 / 饱和）
uniform float uBlack;     // 通透生效后的黑场
uniform float uWhite;     // 通透生效后的白场
uniform float uBright;    // 亮度 -1..1
uniform float uContrast;  // 对比度 -1..1
uniform float uSat;       // 饱和度 -1..1
uniform float uTemp;      // 色温 -1..1（正 = 暖）
uniform float uWbOn;      // 1 = 应用去偏色增益
uniform vec3 uWbGain;     // 去偏色增益（线性光，三通道）
uniform float uCompare;   // 1 = 直接显示原图
uniform vec2 uUvOffset;   // 导出分块时映射到整图的子区域
uniform vec2 uUvScale;

// 减弱蒙版：涂过的地方 alpha 高，把调色 / 打光结果混回原图
uniform sampler2D uMask;
uniform float uMaskOn;        // 1 = 使用蒙版
uniform float uMaskView;      // 1 = 用红色标出蒙版范围（不参与导出）

// 提亮 / 压暗笔迹：灰度 128 为中性，>128 提亮，<128 压暗
uniform sampler2D uTone;
uniform float uToneOn;        // 1 = 有笔迹

#define MAX_LIGHTS 4
uniform int uLightCount;
uniform vec2 uLightPos[MAX_LIGHTS];   // 光源中心（纹理 uv，y 向上；可以落在画面外）
uniform float uLightRad[MAX_LIGHTS];  // 光照半径（相对画面宽度）
uniform float uLightShape[MAX_LIGHTS];// 0 圆形 1 伞形 2 条形 3 扇形
uniform float uLightKind[MAX_LIGHTS]; // 0 柔光 1 均匀 2 聚光 3 丁达尔
uniform float uLightAngle[MAX_LIGHTS];// 形状旋转（弧度，画面顺时针为正）
uniform float uLightStrength;         // 光强 0..1
uniform float uLightTemp;             // 光色温 -1..1（正 = 暖）
uniform float uLightEdge;             // 光边 0..1：越大从越靠内开始柔和过渡
uniform float uAspect;                // 画面宽高比

out vec4 fragColor;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

// 去偏色：显示空间先转到线性光再乘增益。直接乘显示值会让亮部色相偏移，
// 线性光里三个通道同比缩放更接近真实的白平衡。
vec3 applyWb(vec3 v) {
    if (uWbOn < 0.5) return v;
    vec3 lin = pow(max(v, vec3(0.0)), vec3(2.2));
    return pow(max(lin * uWbGain, vec3(0.0)), vec3(1.0 / 2.2));
}

// 肤色权重（0..1）：YCbCr 的 Cb / Cr 落在肤色簇里、饱和度又不是接近中性时接近 1。
// 用它来保护脸 / 手：人像模式下这些地方少加局部对比、去雾和饱和，背景照常拉透。
// 判断用的是低频颜色（见调用处），边界会跟着低频一起平滑过渡，不会在脸上留下保护边。
float skinWeight(vec3 c) {
    float y = dot(c, LUMA);
    float cb = (c.b - y) * 0.564 + 0.5;
    float cr = (c.r - y) * 0.713 + 0.5;
    float m = smoothstep(0.30, 0.36, cb) * (1.0 - smoothstep(0.49, 0.55, cb));
    m *= smoothstep(0.52, 0.56, cr) * (1.0 - smoothstep(0.70, 0.75, cr));
    float mx = max(c.r, max(c.g, c.b));
    float mn = min(c.r, min(c.g, c.b));
    float sat = mx > 1e-4 ? (mx - mn) / mx : 0.0;
    // 排除白墙 / 灰面（Cb、Cr 都接近 0.5）和很暗的头发（红棕发色也会落在肤色区间里）
    m *= smoothstep(0.05, 0.12, sat) * smoothstep(0.10, 0.18, y);
    return m;
}

// 单个光源的权重（0..1，未乘光强）。
// dv 以画面宽度为单位，所以半径和覆盖层上画出的圆是同一个尺度。
float lightProfile(vec2 dv, float rad, float shape, float kind, float angle, float edge, float phase) {
    float ca = cos(angle);
    float sa = sin(angle);
    // 形状在画面里顺时针转 angle；uv 的 y 向上，坐标反向旋转后落到形状本地坐标
    vec2 q = vec2(ca * dv.x - sa * dv.y, sa * dv.x + ca * dv.y) / max(rad, 1e-4);
    float d;
    float cone = 1.0;
    if (shape < 0.5) {
        d = length(q);
    } else if (shape < 1.5) {
        // 伞形：横向更宽的椭圆，像撑开的摄影伞 / 柔光伞
        d = length(vec2(q.x, q.y * 1.38));
    } else if (shape < 2.5) {
        // 条形：细长灯条，适合轮廓光 / 侧逆光
        d = length(vec2(q.x, q.y * 2.9));
    } else {
        // 扇形：从光源中心向外展开的光锥
        d = length(q);
        float a = atan(q.y, q.x + 1e-6);
        cone = 1.0 - smoothstep(0.36, 0.62, abs(a));
    }

    float e = clamp(edge, 0.0, 1.0);
    float f;
    if (kind > 0.5 && kind < 1.5) {
        // 均匀：内部一大片保持满强度，只在外圈收边，最适合补面光
        float w = mix(0.03, 0.42, e);
        f = 1.0 - smoothstep(1.0 - w, 1.0, d);
    } else if (kind > 1.5 && kind < 2.5) {
        // 聚光：中心集中，越靠外越暗
        f = pow(max(0.0, 1.0 - d), mix(3.6, 1.15, e));
    } else {
        // 柔光 / 丁达尔：从中心开始连续向外衰减，中心永远是全场最亮的地方。
        // 以前中圈是一大片 f = 1 的平场，光源放到画外、半径又大时，整张图几乎一样亮，
        // 再叠上高光收力，靠近光源的亮部反而看不出提亮，看起来像「光跑到了远处」。
        // 这里用 (1 - d²) 的穹顶：中心平缓、没有热点，但整块亮度单调向外下降；
        // 「光边」越大指数越小，外圈越亮、过渡越柔。
        float dome = max(1.0 - d * d, 0.0);
        f = pow(dome, mix(1.5, 0.55, e));
    }
    f *= cone;

    if (kind > 2.5 && f > 0.001) {
        // 丁达尔：沿半径方向叠加 3 组放射状条纹。条纹以 1 为中心上下摆动（亮的地方比
        // 平均更亮），而不是把整体压暗，这样光束才有存在感。越靠外条纹越明显。
        float a = atan(q.y, q.x + 1e-6);
        float ray = 1.0
            + 0.45 * sin(a * 9.0 + 1.7 + phase)
            + 0.24 * sin(a * 21.0 - 0.8 + phase * 1.7)
            + 0.12 * sin(a * 43.0 + 2.4 - phase);
        ray = clamp(ray, 0.15, 2.0);
        float mixAmt = clamp(0.35 + d * 0.50, 0.35, 0.85);
        f *= mix(1.0, ray, mixAmt);
    }
    return max(f, 0.0);
}

void main() {
    vec2 uv = uUvOffset + vUv * uUvScale;
    vec4 src = texture(uSrc, uv);
    if (uCompare > 0.5) { fragColor = src; return; }

    // 去偏色放在最前面：后面的通透、色温、打光都在中性色上继续处理
    vec3 c = applyWb(src.rgb);

    // 通透：亮度域黑白场拉伸 + 亮度域局部对比 + 自然饱和度
    // 黑白场和局部对比都只在亮度上做，再按比例回写 RGB：逐通道拉伸会改变色相 /
    // 饱和度、把轻微的色差放大成一块块色斑，这也是以前「通透」看起来脏的主要原因。
    if (uClarity > 0.0001) {
        // 黑白场按通透强度渐进启用。灰雾重的图（uHaze 高）需要把整层灰雾裁掉，
        // 拉伸给得足一些；干净的图则克制一点，避免把正常照片压得过黑过硬。
        // uLevels 是模式级的「拉伸量」：高调 / 静物模式只需要提层次，不裁黑场。
        float cs = clamp(uClarity * mix(1.25, 2.2, uHaze), 0.0, 1.0);
        float st = clamp(cs * uLevels, 0.0, 1.0);
        float range = max(uWhite - uBlack, 0.10);
        vec3 low = applyWb(textureLod(uSrc, uv, uLod).rgb);
        float L = dot(c, LUMA);
        float Llow = dot(low, LUMA);
        float Ls = mix(L, clamp((L - uBlack) / range, 0.0, 1.0), st);
        // 局部去雾：低频暗通道越高，说明这一块被灰雾蒙得越厚（远山、水面、林间薄雾）。
        // 用低频量是为了不跟着细节乱跳；减法再归一化相当于按「local veil」提高这一块
        // 的对比度。天空 / 白墙本身又亮又中性，低频暗通道也高，这里按亮度保护起来，
        // 不会把白天空压成脏灰。前景本来就暗（暗通道低）的地方完全不动，所以是
        // 「相机没拍透的远景被拉回来」，而不是整张图统一压暗。
        vec3 lowS = clamp((low - vec3(uBlack)) / range, 0.0, 1.0);
        float dcLow = min(lowS.r, min(lowS.g, lowS.b));
        float hv = smoothstep(0.34, 0.68, dcLow) * (1.0 - smoothstep(0.88, 1.0, Llow));
        // 人像模式：肤色区域的局部对比 / 去雾 / 饱和按比例收力，背景保持完整力度
        float skin = uSkin > 0.001 ? uSkin * skinWeight(low) : 0.0;
        float veil = hv * st * 0.60 * uDehaze * (1.0 - 0.85 * skin);
        Ls = clamp((Ls - veil) / max(1.0 - veil, 0.30), 0.0, 1.0);
        // 局部对比：原始亮度减去低频基准，强边缘软限幅，避免大树 / 屋檐边出现光晕。
        // 先做一点噪声门限：1~2 个色阶的细小抖动（JPEG 色块、传感器噪声）不放大，
        // 只放大真正的结构，画面不会因为通透而变得满屏颗粒 / 色斑。
        float d = L - Llow;
        float ad = max(abs(d) - 0.007, 0.0);
        d = d < 0.0 ? -ad : ad;
        // 灰雾越重的区域，细节给得越多：远景 / 水面这种整块被蒙住的地方能重新分出层次
        float dGain = (0.62 + 0.55 * hv) * uLocal * (1.0 - 0.70 * skin);
        d = d / (1.0 + max(abs(d) - 0.03, 0.0) * 8.0);
        // 高光附近降低细节增益，天空、水面不会因为细节层被推成一块块色斑
        float hi = smoothstep(0.78, 1.0, Ls);
        float Lt = clamp(Ls + d * (uClarity * dGain) * (1.0 - 0.55 * hi), 0.0, 1.0);
        // 更细的一层（约画面 0.9%）补一点「清晰度」：远景和皮肤纹理更利落，
        // 因为先过了噪声门限，不会把 JPEG 色块 / 传感器噪点一起放大。
        float Lf = dot(applyWb(textureLod(uSrc, uv, uLod + 2.0).rgb), LUMA);
        float df = L - Lf;
        float af = max(abs(df) - 0.005, 0.0);
        df = df < 0.0 ? -af : af;
        df = df / (1.0 + max(abs(df) - 0.02, 0.0) * 12.0);
        Lt = clamp(Lt + df * (0.26 * uClarity * uLocal * (1.0 - 0.80 * skin)) * (1.0 - 0.6 * hi), 0.0, 1.0);
        // 高光软肩：接近纯白时收力，保留层次，不会成片死白
        Lt -= 0.03 * uClarity * smoothstep(0.85, 1.0, Lt);
        // 用亮度比例回写 RGB，色相 / 饱和度不被逐通道裁切改变
        vec3 outc = c * (Lt / max(L, 1e-4));
        // 超出白场的部分按比例压回并补白，相当于高光去饱和：不会一刀切成纯色块
        float maxc = max(outc.r, max(outc.g, outc.b));
        if (maxc > 1.0) {
            float s = 1.0 / maxc;
            outc = outc * s + (1.0 - s);
        }
        c = clamp(outc, 0.0, 1.0);
        // 自然饱和度：只补本来就偏灰的区域，肤色和已经很浓的颜色少动
        float l = dot(c, LUMA);
        float mx = max(c.r, max(c.g, c.b));
        float mn = min(c.r, min(c.g, c.b));
        float sat = mx > 1e-4 ? (mx - mn) / mx : 0.0;
        float vib = (0.28 + 0.26 * hv) * uClarity * uVib * (1.0 - 0.5 * skin) * (1.0 - smoothstep(0.10, 0.62, sat));
        c = clamp(mix(vec3(l), c, 1.0 + vib), 0.0, 1.0);
    }

    // 亮度（曝光）
    if (abs(uBright) > 0.0001) c *= pow(2.0, uBright);

    // 色温：暖调抬红压蓝，冷调反过来；整体亮度基本不变
    if (abs(uTemp) > 0.0001) {
        c.r *= 1.0 + uTemp * 0.10;
        c.b *= 1.0 - uTemp * 0.10;
    }

    // 对比度（以中灰为轴）
    if (abs(uContrast) > 0.0001) {
        c = (c - 0.5) * (1.0 + uContrast * 0.9) + 0.5;
    }

    // 饱和度
    if (abs(uSat) > 0.0001) {
        float l2 = dot(c, LUMA);
        c = mix(vec3(l2), c, 1.0 + uSat);
    }

    // 打光：在线性光里做乘法提亮，保留肤色与纹理；高光按阈值收力，叠加多个光源也不发死白
    if (uLightCount > 0 && uLightStrength > 0.0001) {
        float t = clamp(uLightTemp * 0.5 + 0.5, 0.0, 1.0);
        vec3 tint = mix(vec3(0.90, 0.97, 1.10), vec3(1.10, 1.02, 0.90), t);
        vec3 acc = vec3(0.0);
        for (int i = 0; i < MAX_LIGHTS; i++) {
            if (i >= uLightCount) break;
            // dv 以画面宽度为单位（不在画面里的中心同样成立）
            vec2 dv = vec2(uv.x - uLightPos[i].x, (uv.y - uLightPos[i].y) / max(uAspect, 0.0001));
            float phase = uLightPos[i].x * 11.0 + uLightPos[i].y * 17.0;
            float f = lightProfile(dv, uLightRad[i], uLightShape[i], uLightKind[i], uLightAngle[i], uLightEdge, phase);
            acc += tint * f;
        }
        acc = min(acc, vec3(2.4)) * uLightStrength;
        float lum = dot(c, LUMA);
        // 越接近高光越少吃光，保住白衬衫 / 额头高光的层次；但保留一半以上，
        // 避免亮部完全不吃光后又显得「光只落在远处」。0.8 以下的亮皮肤仍然完全吃光。
        float protect = 1.0 - 0.5 * smoothstep(0.82, 1.0, lum);
        // 多个光源重叠时逐步收力，避免两盏灯叠在一起直接糊成死白
        vec3 gain = acc * protect;
        gain = gain / (1.0 + gain * 0.25);
        vec3 lin = pow(max(c, 0.0), vec3(2.2));
        // 纯乘法提亮 + 少量环境光，先算出「想加多少」；纯黑 / 很深的暗部也能被照亮，
        // 更像真实打光而不是单纯乘法。
        vec3 add = lin * gain * 3.0 + gain * 0.035;
        // 高光阈值：按通道留出到上限的余量做软肩压缩。离上限越近能加的越少，结果永远
        // 压在阈值内（显示空间约 240/255，不会到 255），所以光域内部成片区域也不会死白，
        // 亮部仍保留层次；原图本身已经亮过阈值的地方不再加光，白衬衫 / 天空不会被推白。
        const float CAP = 0.94;
        float capL = pow(CAP, 2.2);
        vec3 head = max(vec3(capL) - lin, vec3(0.0));
        lin += head * (1.0 - exp(-add / max(head, vec3(1e-4))));
        c = pow(max(lin, 0.0), vec3(1.0 / 2.2));
    }

    // 提亮 / 压暗：在线性光里按笔迹强度做幂次塑形。
    //   提亮 1 - (1-L)^(1+0.9a)：暗部抬得多，高光自然收敛，不会顶成死白；
    //   压暗 L^(1+0.5a)：中高光压得明显，暗部保留结构，不会糊成黑块。
    // 只缩放 RGB、不改比例，所以色相 / 饱和度不变，看起来像局部重新打光。
    if (uToneOn > 0.5) {
        float tone = clamp((texture(uTone, vec2(uv.x, 1.0 - uv.y)).r * 255.0 - 128.0) / 127.0, -1.0, 1.0);
        if (abs(tone) > 0.002) {
            vec3 tl = pow(max(c, 0.0), vec3(2.2));
            float L = max(dot(tl, LUMA), 1e-4);
            float a = abs(tone);
            float e = tone > 0.0 ? (1.0 + 0.90 * a) : (1.0 + 0.50 * a);
            float target = tone > 0.0
                ? 1.0 - pow(max(1.0 - L, 0.0), e)
                : pow(L, e);
            tl *= clamp(target / L, 0.08, 8.0);
            c = pow(max(tl, vec3(0.0)), vec3(1.0 / 2.2));
        }
    }

    // 减弱蒙版：蒙版 alpha 已经是「回到原图的比例」本身——每一笔写入一份固定强度，
    // 重复涂抹会累加，所以不同区域可以有不同的强弱。这里不再乘全局强度。
    float mask = 0.0;
    if (uMaskOn > 0.5) {
        // 蒙版画布是左上角原点，纹理 uv 的 y 向上，所以这里翻转 v。
        mask = clamp(texture(uMask, vec2(uv.x, 1.0 - uv.y)).a, 0.0, 1.0);
        c = mix(c, src.rgb, mask);
    }
    if (uMaskView > 0.5 && mask > 0.001) {
        c = mix(c, vec3(1.0, 0.30, 0.18), mask * 0.55);
    }

    fragColor = vec4(clamp(c, 0.0, 1.0), src.a);
}`

    function compile(gl, type, src) {
        const sh = gl.createShader(type)
        gl.shaderSource(sh, src)
        gl.compileShader(sh)
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            try { console.error('[grade-gl] shader: ' + gl.getShaderInfoLog(sh)) } catch (e) { /* 忽略 */ }
            gl.deleteShader(sh)
            return null
        }
        return sh
    }

    function makeProgram(gl) {
        const vs = compile(gl, gl.VERTEX_SHADER, VERT)
        const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG)
        if (!vs || !fs) return null
        const p = gl.createProgram()
        gl.attachShader(p, vs)
        gl.attachShader(p, fs)
        gl.linkProgram(p)
        gl.deleteShader(vs)
        gl.deleteShader(fs)
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
            try { console.error('[grade-gl] link: ' + gl.getProgramInfoLog(p)) } catch (e) { /* 忽略 */ }
            gl.deleteProgram(p)
            return null
        }
        return p
    }

    // 从底图估算黑白场（0.4% / 99.6% 亮度分位）、偏色与灰雾程度。透明像素不参与统计。
    // 偏色只用「近中性像素」（sRGB 饱和度 < 0.30）的加权平均：饱和度越低权重越大，
    // 再限制增益幅度并按亮度归一化，所以大面积鲜艳色（夕阳、草地、红墙）不会被强行
    // 拉成灰。中性像素不够时 mean / gain 保持初始值（等于不校正），由吸管兜底。
    // 返回的 mean 是估计用的线性光三通道均值，gain 是已经乘好强度前的通道增益。
    // haze 是「暗通道 10% 分位」换算的灰雾程度：干净的图暗部仍然很暗，haze ≈ 0；
    // 蒙着一层灰雾的图连最暗处都被抬起来，haze → 1。透视去雾只在 haze 高时启用。
    function computeLevels(srcCanvas) {
        const out = { black: 0, white: 1, gain: [1, 1, 1], mean: null, neutral: 0, haze: 0 }
        try {
            const sc = Math.min(1, 256 / Math.max(1, srcCanvas.width, srcCanvas.height))
            const w = Math.max(1, Math.round(srcCanvas.width * sc))
            const h = Math.max(1, Math.round(srcCanvas.height * sc))
            const c = document.createElement('canvas')
            c.width = w
            c.height = h
            const ctx = c.getContext('2d', { willReadFrequently: true })
            ctx.drawImage(srcCanvas, 0, 0, w, h)
            const d = ctx.getImageData(0, 0, w, h).data
            const hist = new Uint32Array(256)
            // 暗通道直方图：每个像素取最暗的通道，灰雾越重最暗处也被抬得越高
            const dhist = new Uint32Array(256)
            let n = 0
            // 偏色统计：只累计中间调的近中性像素，饱和度越低权重越大
            let midN = 0
            let wSum = 0, wR = 0, wG = 0, wB = 0
            for (let i = 0; i < d.length; i += 4) {
                if (d[i + 3] < 16) continue
                const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]
                hist[l < 0 ? 0 : (l > 255 ? 255 : l | 0)]++
                dhist[Math.min(d[i], Math.min(d[i + 1], d[i + 2]))]++
                n++
                // 只统计中间调：死黑 / 死白已经被裁切，带不来可靠的颜色信息
                if (l < 12 || l > 243) continue
                const sr = d[i] / 255
                const sg = d[i + 1] / 255
                const sb = d[i + 2] / 255
                midN++
                // 饱和度用 sRGB 空间算，更接近人眼对「白 / 灰」的判断；线性光的
                // 同一点色差会被放得很大，用它当门限容易把普通的暖白墙直接排除掉。
                const smx = sr > sg ? (sr > sb ? sr : sb) : (sg > sb ? sg : sb)
                const smn = sr < sg ? (sr < sb ? sr : sb) : (sg < sb ? sg : sb)
                const sat = smx > 1e-6 ? (smx - smn) / smx : 0
                // 0.30 以内才算「近中性」：能覆盖阴天 / 室内暖光这类常见偏色，
                // 又不会把皮肤、夕阳、绿植这类被摄物本身的颜色当成光源；
                // 超出这个范围直接不参与统计，避免大面积鲜艳色把估计拖偏。
                if (sat >= 0.30) continue
                out.neutral++
                // 饱和度 0.18 左右权重降到一半；越接近灰 / 白越能代表光源颜色
                const wgt = 1 / (1 + (sat / 0.18) * (sat / 0.18))
                wSum += wgt
                wR += Math.pow(sr, 2.2) * wgt
                wG += Math.pow(sg, 2.2) * wgt
                wB += Math.pow(sb, 2.2) * wgt
            }
            if (!n) return out
            const pick = (frac) => {
                const target = n * frac
                let acc = 0
                for (let i = 0; i < 256; i++) {
                    acc += hist[i]
                    if (acc >= target) return i / 255
                }
                return 1
            }
            const pickDark = (frac) => {
                const target = n * frac
                let acc = 0
                for (let i = 0; i < 256; i++) {
                    acc += dhist[i]
                    if (acc >= target) return i / 255
                }
                return 1
            }
            let black = pick(0.004)
            let white = pick(0.996)
            // 灰雾程度：暗通道 10% 分位在 0.31 以下说明暗部还干净，0.47 以上说明
            // 连最暗处都被蒙住了。中间用 smoothstep 过渡，避免阈值跳变。
            const dc = pickDark(0.10)
            const ht = Math.min(1, Math.max(0, (dc - 0.31) / (0.47 - 0.31)))
            out.haze = ht * ht * (3 - 2 * ht)
            // 高调照片（雪景、白背景、逆光过曝）的 10% 亮度分位本来就很亮，整张图
            // 「没有暗部」是被摄物 / 曝光决定的，不是灰雾；这种情况压下灰雾判定，
            // 否则自动黑白场会把画面中部当成雾一刀切掉，出现很硬的 HDR 感。
            const p10L = pick(0.10)
            const hk = Math.min(1, Math.max(0, (p10L - 0.52) / (0.72 - 0.52)))
            const hkS = hk * hk * (3 - 2 * hk)
            out.haze *= 1 - hkS
            // 黑场太高会把暗部直接切掉，做个上限；灰雾重的画面允许裁得更深，
            // 才能把整层灰雾去掉，干净的图仍然限制在 0.35；高调图再收一次。
            const blackCap = (0.35 + 0.12 * out.haze) * (1 - 0.45 * hkS)
            black = Math.max(0, Math.min(blackCap, black))
            white = Math.max(Math.max(0.5, black + 0.3), Math.min(1, white))
            out.black = black
            out.white = white

            // 没有足够的近中性像素时不做自动估计：画面里全是鲜艳色（夕阳、草地、红墙、
            // 贴着拍的皮肤）时，「整张图的平均色」本身就是被摄物，而不是光源，硬拉会把这
            // 类画面洗成灰的。这种情况留给吸管，由用户指一块本该是白 / 灰的地方。
            if (!(wSum > 1e-6 && out.neutral >= Math.max(4, midN * 0.002))) return out
            const R = wR / wSum
            const G = wG / wSum
            const B = wB / wSum
            if (!(R > 1e-5 && G > 1e-5 && B > 1e-5)) return out
            out.mean = [R, G, B]
            const mean = (R + G + B) / 3
            let gr = mean / R
            let gg = mean / G
            let gb = mean / B
            // 自动估计保持保守：最多校正 ±28%，避免把本来有色调的画面拉灰
            const LIM = 0.28
            gr = Math.min(1 + LIM, Math.max(1 - LIM, gr))
            gg = Math.min(1 + LIM, Math.max(1 - LIM, gg))
            gb = Math.min(1 + LIM, Math.max(1 - LIM, gb))
            // 按亮度归一化，去偏色不改变整体明暗
            const y0 = 0.2126 * R + 0.7152 * G + 0.0722 * B
            const y1 = 0.2126 * gr * R + 0.7152 * gg * G + 0.0722 * gb * B
            if (y1 > 1e-6) {
                const k = y0 / y1
                gr *= k; gg *= k; gb *= k
            }
            // 归一化会按比例放大三个增益，极端偏色下可能又超出限幅，这里再收一次，
            // 保证「自动估计最多 ±28%」真的成立（只在极端情况下会带来极小的亮度偏移）
            gr = Math.min(1 + LIM, Math.max(1 - LIM, gr))
            gg = Math.min(1 + LIM, Math.max(1 - LIM, gg))
            gb = Math.min(1 + LIM, Math.max(1 - LIM, gb))
            // 偏差小于 2% 视为基本中性，不产生无意义的变化
            if (Math.abs(gr - 1) + Math.abs(gg - 1) + Math.abs(gb - 1) < 0.02) {
                gr = 1; gg = 1; gb = 1
            }
            out.gain = [gr, gg, gb]
        } catch (e) { /* 读像素失败时保持 0 / 1（等于不拉伸） */ }
        return out
    }

    function create(canvas) {
        if (!canvas) return null
        let gl = null
        try {
            gl = canvas.getContext('webgl2', {
                alpha: true,
                premultipliedAlpha: false,
                antialias: false,
                depth: false,
                stencil: false,
                preserveDrawingBuffer: false,
            })
        } catch (e) { gl = null }
        if (!gl) return null

        let program = null
        try { program = makeProgram(gl) } catch (e) { program = null }
        if (!program) return null

        const loc = {
            src: gl.getUniformLocation(program, 'uSrc'),
            lod: gl.getUniformLocation(program, 'uLod'),
            clarity: gl.getUniformLocation(program, 'uClarity'),
            haze: gl.getUniformLocation(program, 'uHaze'),
            levels: gl.getUniformLocation(program, 'uLevels'),
            local: gl.getUniformLocation(program, 'uLocal'),
            dehaze: gl.getUniformLocation(program, 'uDehaze'),
            vib: gl.getUniformLocation(program, 'uVib'),
            skin: gl.getUniformLocation(program, 'uSkin'),
            black: gl.getUniformLocation(program, 'uBlack'),
            white: gl.getUniformLocation(program, 'uWhite'),
            bright: gl.getUniformLocation(program, 'uBright'),
            contrast: gl.getUniformLocation(program, 'uContrast'),
            sat: gl.getUniformLocation(program, 'uSat'),
            temp: gl.getUniformLocation(program, 'uTemp'),
            wbOn: gl.getUniformLocation(program, 'uWbOn'),
            wbGain: gl.getUniformLocation(program, 'uWbGain'),
            compare: gl.getUniformLocation(program, 'uCompare'),
            uvOffset: gl.getUniformLocation(program, 'uUvOffset'),
            uvScale: gl.getUniformLocation(program, 'uUvScale'),
            mask: gl.getUniformLocation(program, 'uMask'),
            maskOn: gl.getUniformLocation(program, 'uMaskOn'),
            maskView: gl.getUniformLocation(program, 'uMaskView'),
            tone: gl.getUniformLocation(program, 'uTone'),
            toneOn: gl.getUniformLocation(program, 'uToneOn'),
            aspect: gl.getUniformLocation(program, 'uAspect'),
            lightCount: gl.getUniformLocation(program, 'uLightCount'),
            lightPos: gl.getUniformLocation(program, 'uLightPos[0]'),
            lightRad: gl.getUniformLocation(program, 'uLightRad[0]'),
            lightShape: gl.getUniformLocation(program, 'uLightShape[0]'),
            lightKind: gl.getUniformLocation(program, 'uLightKind[0]'),
            lightAngle: gl.getUniformLocation(program, 'uLightAngle[0]'),
            lightStrength: gl.getUniformLocation(program, 'uLightStrength'),
            lightTemp: gl.getUniformLocation(program, 'uLightTemp'),
            lightEdge: gl.getUniformLocation(program, 'uLightEdge'),
        }

        let lost = false
        canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true })
        canvas.addEventListener('webglcontextrestored', () => {
            lost = false
            program = null
            sourceTex = null
            sourceW = 0
            sourceH = 0
            maskTex = null
            maskReady = false
            maskW = 0
            maskH = 0
            toneTex = null
            toneUploaded = false
            toneW = 0
            toneH = 0
            try { program = makeProgram(gl) } catch (e) { program = null }
        })

        let sourceTex = null
        let sourceW = 0
        let sourceH = 0
        let maskTex = null
        let maskReady = false
        let maskW = 0
        let maskH = 0
        let toneTex = null
        let toneUploaded = false
        let toneW = 0
        let toneH = 0
        const lightPos = new Float32Array(8)
        const lightRad = new Float32Array(4)
        const lightShape = new Float32Array(4)
        const lightKind = new Float32Array(4)
        const lightAngle = new Float32Array(4)

        function uploadSource(srcCanvas) {
            if (lost || !srcCanvas || !srcCanvas.width || !srcCanvas.height) return false
            sourceW = srcCanvas.width
            sourceH = srcCanvas.height
            if (!sourceTex) sourceTex = gl.createTexture()
            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, sourceTex)
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, srcCanvas)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            gl.generateMipmap(gl.TEXTURE_2D)
            return true
        }

        // 低频半径按原图尺寸的 3.5% 换算成 mip 级别：lod = log2(1 / 0.035) ≈ 4.84。
        // 这样不管原图是 800px 还是 8000px，量到的都是相对画面同样大小的一条频带，
        // 预览和导出结果一致。以前写成 log2(max(W,H) * 0.035)，结果半径固定成约
        // 29 个像素，大图上几乎量不到低频，小图上又糊成一片。
        function lodFor(w, h) {
            const maxLod = Math.max(0, Math.log2(Math.max(1, w, h)) - 1)
            return Math.max(0, Math.min(maxLod, Math.log2(1 / 0.035)))
        }

        // ===== 减弱蒙版纹理 =====
        // 蒙版画布和底图同比例（长边由 grade.js 限制），这里只负责上传。
        // 画布用左上角原点，上传时不做 Y 翻转；shader 里用 (uv.x, 1 - uv.y) 采样。
        function makeMaskTexture() {
            if (lost) return null
            if (maskTex) return maskTex
            gl.activeTexture(gl.TEXTURE1)
            maskTex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                new Uint8Array([0, 0, 0, 0]))
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            return maskTex
        }

        function uploadMask(maskCanvas) {
            if (lost || !maskCanvas || !maskCanvas.width || !maskCanvas.height) return false
            if (!makeMaskTexture()) return false
            gl.activeTexture(gl.TEXTURE1)
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, maskCanvas)
            maskW = maskCanvas.width
            maskH = maskCanvas.height
            maskReady = true
            return true
        }

        // 只上传涂抹过的矩形，避免每一帧都重传整张蒙版（大图下差别明显）。
        // rect 是画布左上角原点的像素坐标；不做 Y 翻转，所以 yoffset 直接等于 y0。
        function updateMask(maskCanvas, rect) {
            if (lost || !maskCanvas || !maskCanvas.width || !maskCanvas.height) return false
            if (!maskReady || maskW !== maskCanvas.width || maskH !== maskCanvas.height) {
                return uploadMask(maskCanvas)
            }
            let x0 = Math.floor(rect.x0)
            let y0 = Math.floor(rect.y0)
            let x1 = Math.ceil(rect.x1)
            let y1 = Math.ceil(rect.y1)
            x0 = Math.max(0, Math.min(maskW, x0))
            y0 = Math.max(0, Math.min(maskH, y0))
            x1 = Math.max(0, Math.min(maskW, x1))
            y1 = Math.max(0, Math.min(maskH, y1))
            const w = x1 - x0
            const h = y1 - y0
            if (w <= 0 || h <= 0) return true
            const ctx = maskCanvas.getContext('2d', { willReadFrequently: true })
            if (!ctx) return false
            const data = ctx.getImageData(x0, y0, w, h)
            gl.activeTexture(gl.TEXTURE1)
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data)
            return true
        }

        function maskReadyNow() { return !!(maskReady && maskTex) }

        // 退出调色时释放蒙版纹理；下次进入会重新上传
        function dropMask() {
            if (!maskTex) return
            try { gl.deleteTexture(maskTex) } catch (e) { /* 忽略 */ }
            maskTex = null
            maskReady = false
            maskW = 0
            maskH = 0
        }

        function bindMask() {
            // 切到 1 号纹理单元再创建 / 绑定，避免在 applyUniforms 里把 0 号的源图纹理顶掉
            gl.activeTexture(gl.TEXTURE1)
            if (!maskTex) makeMaskTexture()
            if (!maskTex) return false
            gl.bindTexture(gl.TEXTURE_2D, maskTex)
            gl.uniform1i(loc.mask, 1)
            return true
        }

        // ===== 提亮 / 压暗纹理 =====
        // 另一张和底图同比例的画布：灰度 128 中性，>128 提亮，<128 压暗。
        // 上传不做 Y 翻转，shader 里用 (uv.x, 1 - uv.y) 采样，和蒙版一致。
        function makeToneTexture(w, h, data) {
            if (lost) return null
            if (toneTex) {
                try { gl.deleteTexture(toneTex) } catch (e) { /* 忽略 */ }
                toneTex = null
            }
            gl.activeTexture(gl.TEXTURE2)
            toneTex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, toneTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            toneW = w
            toneH = h
            toneUploaded = w > 1 && h > 1
            return toneTex
        }

        function uploadTone(toneCanvas) {
            if (lost || !toneCanvas || !toneCanvas.width || !toneCanvas.height) return false
            if (!toneTex || toneW !== toneCanvas.width || toneH !== toneCanvas.height) {
                if (!makeToneTexture(toneCanvas.width, toneCanvas.height, toneCanvas)) return false
                return true
            }
            gl.activeTexture(gl.TEXTURE2)
            gl.bindTexture(gl.TEXTURE_2D, toneTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, toneCanvas)
            toneUploaded = true
            return true
        }

        function updateTone(toneCanvas, rect) {
            if (lost || !toneCanvas || !toneCanvas.width || !toneCanvas.height) return false
            if (!toneTex || toneW !== toneCanvas.width || toneH !== toneCanvas.height) {
                return uploadTone(toneCanvas)
            }
            let x0 = Math.floor(rect.x0)
            let y0 = Math.floor(rect.y0)
            let x1 = Math.ceil(rect.x1)
            let y1 = Math.ceil(rect.y1)
            x0 = Math.max(0, Math.min(toneW, x0))
            y0 = Math.max(0, Math.min(toneH, y0))
            x1 = Math.max(0, Math.min(toneW, x1))
            y1 = Math.max(0, Math.min(toneH, y1))
            const w = x1 - x0
            const h = y1 - y0
            if (w <= 0 || h <= 0) return true
            const ctx = toneCanvas.getContext('2d', { willReadFrequently: true })
            if (!ctx) return false
            const data = ctx.getImageData(x0, y0, w, h)
            gl.activeTexture(gl.TEXTURE2)
            gl.bindTexture(gl.TEXTURE_2D, toneTex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data)
            toneUploaded = true
            return true
        }

        function toneReadyNow() { return !!(toneTex && toneUploaded) }

        function bindTone() {
            gl.activeTexture(gl.TEXTURE2)
            if (!toneTex) makeToneTexture(1, 1, new Uint8Array([128, 128, 128, 255]))
            if (!toneTex) return false
            gl.bindTexture(gl.TEXTURE_2D, toneTex)
            gl.uniform1i(loc.tone, 2)
            return true
        }

        // 退出调色时释放；下次进入重新上传
        function dropTone() {
            toneUploaded = false
            if (!toneTex) return
            try { gl.deleteTexture(toneTex) } catch (e) { /* 忽略 */ }
            toneTex = null
            toneW = 0
            toneH = 0
        }

        function applyUniforms(p) {
            const clarity = p.clarity || 0
            const blackPt = (p.black == null) ? 0 : p.black
            const whitePt = (p.white == null) ? 1 : p.white
            gl.uniform1i(loc.src, 0)
            gl.uniform1f(loc.lod, lodFor(sourceW, sourceH))
            gl.uniform1f(loc.clarity, clarity)
            gl.uniform1f(loc.haze, p.haze || 0)
            gl.uniform1f(loc.levels, p.levels == null ? 1 : p.levels)
            gl.uniform1f(loc.local, p.local == null ? 1 : p.local)
            gl.uniform1f(loc.dehaze, p.dehaze == null ? 1 : p.dehaze)
            gl.uniform1f(loc.vib, p.vib == null ? 1 : p.vib)
            gl.uniform1f(loc.skin, p.skin == null ? 0 : p.skin)
            gl.uniform1f(loc.black, blackPt)
            gl.uniform1f(loc.white, whitePt)
            gl.uniform1f(loc.bright, p.bright || 0)
            gl.uniform1f(loc.contrast, p.contrast || 0)
            gl.uniform1f(loc.sat, p.sat || 0)
            gl.uniform1f(loc.temp, p.temp || 0)
            const wb = p.wb || null
            gl.uniform1f(loc.wbOn, (p.wbOn && wb) ? 1 : 0)
            gl.uniform3f(loc.wbGain,
                wb ? wb[0] : 1,
                wb ? wb[1] : 1,
                wb ? wb[2] : 1)
            gl.uniform1f(loc.compare, p.compare ? 1 : 0)
            const uo = p.uvOffset || [0, 0]
            const us = p.uvScale || [1, 1]
            gl.uniform2f(loc.uvOffset, uo[0] || 0, uo[1] || 0)
            gl.uniform2f(loc.uvScale, us[0] == null ? 1 : us[0], us[1] == null ? 1 : us[1])

            // 减弱蒙版：始终绑定一张纹理（没涂抹时是 1×1 透明），避免部分驱动
            // 在 maskOn = 0 时仍去采样未绑定的 1 号单元
            bindMask()
            gl.uniform1f(loc.maskOn, (p.maskOn && maskReadyNow()) ? 1 : 0)
            gl.uniform1f(loc.maskView, p.maskView ? 1 : 0)

            // 提亮 / 压暗：没有笔迹时也绑一张 1×1 中性纹理，避免采样未绑定的 2 号单元
            bindTone()
            gl.uniform1f(loc.toneOn, p.toneOn ? 1 : 0)

            // 打光：位置按纹理 uv 传入（y 向上），半径相对画面宽度
            const lights = p.lights || []
            const n = Math.min(4, lights.length)
            lightPos.fill(0)
            lightRad.fill(0)
            lightShape.fill(0)
            lightKind.fill(0)
            lightAngle.fill(0)
            for (let i = 0; i < n; i++) {
                const L = lights[i] || {}
                lightPos[i * 2] = L.x || 0
                lightPos[i * 2 + 1] = L.y || 0
                lightRad[i] = Math.max(0, L.r || 0)
                lightShape[i] = L.shape || 0
                lightKind[i] = L.kind || 0
                lightAngle[i] = (L.angle || 0) * Math.PI / 180
            }
            gl.uniform1i(loc.lightCount, n)
            gl.uniform2fv(loc.lightPos, lightPos)
            gl.uniform1fv(loc.lightRad, lightRad)
            gl.uniform1fv(loc.lightShape, lightShape)
            gl.uniform1fv(loc.lightKind, lightKind)
            gl.uniform1fv(loc.lightAngle, lightAngle)
            gl.uniform1f(loc.lightStrength, p.lightStrength || 0)
            gl.uniform1f(loc.lightTemp, p.lightTemp || 0)
            gl.uniform1f(loc.lightEdge, p.lightEdge == null ? 0.4 : p.lightEdge)
            gl.uniform1f(loc.aspect, sourceH > 0 ? sourceW / sourceH : 1)
        }

        function draw(p) {
            if (lost || !program || !sourceTex) return false
            gl.useProgram(program)
            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, sourceTex)
            applyUniforms(p)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            return true
        }

        function render(w, h, p) {
            if (lost || !program || !sourceTex) return false
            w = Math.max(1, Math.round(w))
            h = Math.max(1, Math.round(h))
            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w
                canvas.height = h
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.viewport(0, 0, w, h)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            return draw(p)
        }

        // 导出：用同一个上下文渲染到 W×H 的 FBO，readPixels 后翻成 2D canvas。
        // 不额外创建全尺寸 WebGL 画布，峰值内存只多一份像素缓冲。
        // 导出：用同一个上下文分块渲染到 2048² 的 FBO，逐块 readPixels 后写进整张 ImageData。
        // 这样不会为整图额外分配一份全尺寸 WebGL 纹理，4000 万像素的图也只需
        // 「整图 ImageData + 输出画布 + 一小块 FBO」，明显降低显存 / 内存峰值。
        function exportFull(p) {
            if (lost || !program || !sourceTex || !sourceW || !sourceH) return null
            const W = sourceW
            const H = sourceH
            const TILE = 2048
            const TW = Math.min(TILE, W)
            const TH = Math.min(TILE, H)
            const tex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, tex)
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, TW, TH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            const fb = gl.createFramebuffer()
            gl.bindFramebuffer(gl.FRAMEBUFFER, fb)
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
            let ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE

            const out = document.createElement('canvas')
            out.width = W
            out.height = H
            const octx = out.getContext('2d')
            const img = octx.createImageData(W, H)
            const dst = img.data
            const row = W * 4
            const buf = new Uint8Array(TW * TH * 4)
            const tile = Object.assign({}, p, { uvOffset: [0, 0], uvScale: [1, 1] })

            for (let ty = 0; ok && ty < H; ty += TILE) {
                for (let tx = 0; ok && tx < W; tx += TILE) {
                    const tw = Math.min(TILE, W - tx)
                    const th = Math.min(TILE, H - ty)
                    gl.viewport(0, 0, tw, th)
                    gl.clearColor(0, 0, 0, 0)
                    gl.clear(gl.COLOR_BUFFER_BIT)
                    // 分块在整图中的位置（纹理 v 轴向上）
                    tile.uvOffset = [tx / W, 1 - (ty + th) / H]
                    tile.uvScale = [tw / W, th / H]
                    if (!draw(tile)) { ok = false; break }
                    gl.readPixels(0, 0, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, buf)
                    // readPixels 自下而上；块内第 y 行对应整图自上而下的 ty + th-1-y
                    const trow = tw * 4
                    for (let y = 0; y < th; y++) {
                        const s = y * trow
                        dst.set(buf.subarray(s, s + trow), (ty + th - 1 - y) * row + tx * 4)
                    }
                }
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.deleteFramebuffer(fb)
            gl.deleteTexture(tex)
            if (!ok) return null
            octx.putImageData(img, 0, 0)
            return out
        }

        function dispose() {
            try {
                if (sourceTex) gl.deleteTexture(sourceTex)
                if (maskTex) gl.deleteTexture(maskTex)
                if (toneTex) gl.deleteTexture(toneTex)
                if (program) gl.deleteProgram(program)
                const lose = gl.getExtension('WEBGL_lose_context')
                if (lose) lose.loseContext()
            } catch (e) { /* 忽略 */ }
        }

        return {
            gl,
            isLost: () => lost,
            uploadSource,
            uploadMask,
            updateMask,
            maskReady: maskReadyNow,
            dropMask,
            uploadTone,
            updateTone,
            toneReady: toneReadyNow,
            dropTone,
            render,
            exportFull,
            computeLevels,
            clear: () => {
                if (lost) return
                gl.bindFramebuffer(gl.FRAMEBUFFER, null)
                gl.viewport(0, 0, canvas.width, canvas.height)
                gl.clearColor(0, 0, 0, 0)
                gl.clear(gl.COLOR_BUFFER_BIT)
            },
            dispose,
        }
    }

    root.GradeGL = { create, computeLevels }
})(typeof self !== 'undefined' ? self : this)
