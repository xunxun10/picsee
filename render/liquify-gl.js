// 液化预览 / 导出的 WebGL2 渲染层
//
// 设计要点（详见 docs/liquify-plan.md）：
//   - 场（Float32Array）在 CPU，GPU 只负责「按场采样源图」；上下文丢失不会丢数据。
//   - 预览画布与视口等大，片元里用 gl_FragCoord 反算图像坐标，
//     所以放大到 800% 时绘制量仍只有视口像素数。
//   - 源图按「当前可见区域 + 位移外扩」上传成一张 1:1 纹理（长边 ≤ 4096），
//     缩小查看时自动退化为整图缩放纹理；平移 / 缩放只在几何变化时重传。
//   - 导出用 1024² 瓦片逐个渲染，再 drawImage 回 2D canvas；瓦片的源区域
//     按该瓦片内的局部最大位移外扩，避免接缝。
//   - 纹理统一 RGBA8（非 sRGB）→ 在 gamma 空间插值，与 PS / Canvas2D 一致。
(function (root) {
    'use strict'

    const CFG = {
        EXPORT_TILE: 1024,
        EXPORT_HALO: 8,
        CROP_MAX: 4096,
        CROP_MAX_PIXELS: 8.3e6,
    }

    const VERT = `#version 300 es
void main() {
    // 全屏三角形，不依赖顶点缓冲
    vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
    gl_Position = vec4(p, 0.0, 1.0);
}`

    const FRAG = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uField;      // RG32F，gw×gh，NEAREST
uniform vec2  uGrid;           // (gw, gh)
uniform float uSpacing;        // 格距 g（图像像素）
uniform sampler2D uSource;     // 源图（带 mip）
uniform vec2  uSrcOrigin;      // 源纹理左上角（图像像素）
uniform vec2  uSrcSize;        // 源纹理覆盖的图像像素尺寸
uniform vec2  uImageSize;      // (W, H)
uniform int   uQuality;        // 0=双线性（拖动中） 1=Catmull-Rom（松手/导出）
uniform int   uIdentity;       // 1=直接采样原图（按住空格看原图）
uniform int   uSuper;          // 1=压缩区超采样（导出）
uniform int   uMode;           // 0=预览 1=瓦片导出
uniform vec2  uViewCenter;     // 预览：图像中心在画布上的位置
uniform float uViewScale;      // 预览：屏幕像素 / 图像像素
uniform float uViewAngle;      // 预览：旋转角（弧度）
uniform float uFlipH;          // 画布高度（翻转 gl_FragCoord.y）
uniform vec2  uTileOrigin;     // 导出：瓦片左上角（图像像素）

out vec4 oColor;

ivec2 gridMax() { return ivec2(uGrid) - ivec2(1); }

vec2 fetchField(ivec2 i) {
    return texelFetch(uField, clamp(i, ivec2(0), gridMax()), 0).xy;
}

vec2 fieldBilinear(vec2 p) {
    vec2 t = clamp(p, vec2(0.0), uImageSize - vec2(1.0)) / uSpacing;
    vec2 f = floor(t);
    vec2 w = t - f;
    ivec2 i = ivec2(f);
    vec2 s00 = fetchField(i);
    vec2 s10 = fetchField(i + ivec2(1, 0));
    vec2 s01 = fetchField(i + ivec2(0, 1));
    vec2 s11 = fetchField(i + ivec2(1, 1));
    return mix(mix(s00, s10, w.x), mix(s01, s11, w.x), w.y);
}

vec4 catmullW(float t) {
    float t2 = t * t;
    float t3 = t2 * t;
    return vec4(
        -0.5 * t3 + t2 - 0.5 * t,
         1.5 * t3 - 2.5 * t2 + 1.0,
        -1.5 * t3 + 2.0 * t2 + 0.5 * t,
         0.5 * t3 - 0.5 * t2);
}

vec2 fieldCatmull(vec2 p) {
    vec2 t = clamp(p, vec2(0.0), uImageSize - vec2(1.0)) / uSpacing;
    vec2 f = floor(t);
    vec2 u = t - f;
    vec4 wx = catmullW(u.x);
    vec4 wy = catmullW(u.y);
    ivec2 base = ivec2(f) - ivec2(1);
    vec2 acc = vec2(0.0);
    for (int b = 0; b < 4; b++) {
        for (int a = 0; a < 4; a++) {
            acc += fetchField(base + ivec2(a, b)) * wx[a] * wy[b];
        }
    }
    return acc;
}

vec2 sampleField(vec2 p) {
    if (uIdentity == 1) return p;
    return (uQuality == 1) ? fieldCatmull(p) : fieldBilinear(p);
}

vec4 warpAt(vec2 p) {
    vec2 q = clamp(sampleField(p), vec2(0.0), uImageSize - vec2(1.0));
    vec2 uv = (q - uSrcOrigin) / uSrcSize;
    return texture(uSource, uv);
}

vec4 warpAtLod0(vec2 p) {
    vec2 q = clamp(sampleField(p), vec2(0.0), uImageSize - vec2(1.0));
    vec2 uv = (q - uSrcOrigin) / uSrcSize;
    return textureLod(uSource, uv, 0.0);
}

// 雅可比行列式绝对值：<1 表示像素被压缩（需要超采样），>1 表示拉伸
float jacobian(vec2 p) {
    float e = 0.75;
    vec2 l = sampleField(p - vec2(e, 0.0));
    vec2 r = sampleField(p + vec2(e, 0.0));
    vec2 t = sampleField(p - vec2(0.0, e));
    vec2 b = sampleField(p + vec2(0.0, e));
    vec2 dx = (r - l) / (2.0 * e);
    vec2 dy = (b - t) / (2.0 * e);
    return abs(dx.x * dy.y - dx.y * dy.x);
}

void main() {
    vec2 px = vec2(gl_FragCoord.x, uFlipH - gl_FragCoord.y);
    vec2 p;
    if (uMode == 0) {
        vec2 d = px - uViewCenter;
        float c = cos(-uViewAngle);
        float s = sin(-uViewAngle);
        vec2 l = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
        p = l / uViewScale + uImageSize * 0.5;
        if (p.x < 0.0 || p.y < 0.0 || p.x > uImageSize.x - 1.0 || p.y > uImageSize.y - 1.0) discard;
    } else {
        p = uTileOrigin + px;
        if (p.x >= uImageSize.x || p.y >= uImageSize.y) discard;
    }

    if (uSuper == 1) {
        float det = jacobian(p);
        if (det < 0.35) {
            int n = (det < 0.15) ? 4 : 2;
            vec4 acc = vec4(0.0);
            for (int j = 0; j < 4; j++) {
                if (j >= n) break;
                for (int i = 0; i < 4; i++) {
                    if (i >= n) break;
                    vec2 o = (vec2(float(i), float(j)) + 0.5) / float(n) - 0.5;
                    acc += warpAtLod0(p + o);
                }
            }
            oColor = acc / float(n * n);
            return;
        }
    }
    oColor = warpAt(p);
}`

    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v) }

    function makeContext(canvas) {
        const attrs = {
            alpha: true,
            antialias: false,
            depth: false,
            stencil: false,
            premultipliedAlpha: true,
            preserveDrawingBuffer: true,
            powerPreference: 'high-performance',
        }
        let gl = null
        try { gl = canvas.getContext('webgl2', attrs) } catch (e) { gl = null }
        return gl
    }

    // 创建一个渲染器：预览画布 + 导出用离屏画布
    function create(canvas) {
        const twgl = root.twgl
        if (!twgl) return null
        const gl = makeContext(canvas)
        if (!gl) return null

        let progInfo = null
        try { progInfo = twgl.createProgramInfo(gl, [VERT, FRAG]) } catch (e) { progInfo = null }
        // 着色器编译失败时直接退回 CPU：不主动丢弃上下文，避免画布之后拿不到 2D 上下文
        if (!progInfo) return null

        const anisoExt = gl.getExtension('EXT_texture_filter_anisotropic') ||
            gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic')

        const maxTex = Math.min(CFG.CROP_MAX, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096)

        gl.disable(gl.DEPTH_TEST)
        gl.disable(gl.CULL_FACE)
        gl.disable(gl.BLEND)
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4)
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)

        // 场纹理
        let fieldTex = null
        let fieldW = 0, fieldH = 0
        // 源纹理
        let srcTex = null
        let srcOrigin = [0, 0]
        let srcSize = [1, 1]
        let cropCache = null       // { key, scale, origin, size }
        let cropPad = 0
        let lost = false

        canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true })
        canvas.addEventListener('webglcontextrestored', () => {
            lost = false
            fieldTex = null
            srcTex = null
            cropCache = null
        })

        // ===== 纹理 =====
        function ensureFieldTexture(field) {
            if (fieldTex && fieldW === field.gw && fieldH === field.gh) return
            if (fieldTex) gl.deleteTexture(fieldTex)
            fieldTex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, fieldTex)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, field.gw, field.gh, 0, gl.RG, gl.FLOAT, null)
            fieldW = field.gw
            fieldH = field.gh
            uploadField(field, null)
        }

        let scratch = null
        function uploadField(field, rect) {
            if (!fieldTex || fieldW !== field.gw || fieldH !== field.gh) {
                ensureFieldTexture(field)
                return
            }
            gl.bindTexture(gl.TEXTURE_2D, fieldTex)
            if (!rect) {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, field.gw, field.gh, gl.RG, gl.FLOAT, field.xy)
                return
            }
            const i0 = clamp(rect.i0, 0, field.gw - 1)
            const i1 = clamp(rect.i1, 0, field.gw - 1)
            const j0 = clamp(rect.j0, 0, field.gh - 1)
            const j1 = clamp(rect.j1, 0, field.gh - 1)
            const w = i1 - i0 + 1, h = j1 - j0 + 1
            if (w <= 0 || h <= 0) return
            const need = w * h * 2
            if (!scratch || scratch.length < need) scratch = new Float32Array(need)
            for (let y = 0; y < h; y++) {
                const row = ((j0 + y) * field.gw + i0) * 2
                scratch.set(field.xy.subarray(row, row + w * 2), y * w * 2)
            }
            gl.texSubImage2D(gl.TEXTURE_2D, 0, i0, j0, w, h, gl.RG, gl.FLOAT, scratch.subarray(0, need))
        }

        const cropCanvas = document.createElement('canvas')
        const cropCtx = cropCanvas.getContext('2d')

        function deleteSourceTexture() {
            if (srcTex) { gl.deleteTexture(srcTex); srcTex = null }
        }

        // 按「可见图像区域 + 位移外扩」上传 1:1 源纹理
        function updateSource(field, srcCanvas, view, opts) {
            const pad = Math.ceil(field.maxDisp || 0) + Math.ceil((opts && opts.pad) || 24)
            const key = view.W + 'x' + view.H + '|' + Math.round(view.centerX) + ',' + Math.round(view.centerY) +
                '|' + view.scale.toFixed(4) + '|' + (view.angle % (Math.PI * 2)).toFixed(3) +
                '|' + view.canvasW + 'x' + view.canvasH
            // 位移变大后外扩不够，需要重传（留 16px 余量，避免每帧重传大纹理）。
            // 拖动过程中位移每帧都在变大，这里先不补：松手后的高质量重绘会补上，
            // 否则整块源纹理（含 generateMipmap）会在拖动中被反复重传，帧率掉得厉害。
            if (cropCache && cropCache.key === key) {
                if (opts && opts.live) return
                if (cropPad + 16 >= pad) return
            }
            cropPad = pad

            // 可见矩形（图像坐标）：把画布四角反算回图像空间
            const cosA = Math.cos(-view.angle), sinA = Math.sin(-view.angle)
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
            const corners = [
                [0, 0], [view.canvasW, 0], [0, view.canvasH], [view.canvasW, view.canvasH],
            ]
            for (const c of corners) {
                const dx = c[0] - view.centerX
                const dy = c[1] - view.centerY
                const lx = dx * cosA - dy * sinA
                const ly = dx * sinA + dy * cosA
                const px = lx / view.scale + view.W / 2
                const py = ly / view.scale + view.H / 2
                if (px < minX) minX = px
                if (px > maxX) maxX = px
                if (py < minY) minY = py
                if (py > maxY) maxY = py
            }
            minX = Math.floor(minX - pad); maxX = Math.ceil(maxX + pad)
            minY = Math.floor(minY - pad); maxY = Math.ceil(maxY + pad)
            minX = clamp(minX, 0, view.W); maxX = clamp(maxX, 0, view.W)
            minY = clamp(minY, 0, view.H); maxY = clamp(maxY, 0, view.H)
            let cw = Math.max(1, maxX - minX), ch = Math.max(1, maxY - minY)

            let scale = Math.min(1, maxTex / cw, maxTex / ch,
                Math.sqrt(CFG.CROP_MAX_PIXELS / (cw * ch)))
            const tw = Math.max(1, Math.round(cw * scale))
            const th = Math.max(1, Math.round(ch * scale))

            if (cropCanvas.width !== tw) cropCanvas.width = tw
            if (cropCanvas.height !== th) cropCanvas.height = th
            cropCtx.clearRect(0, 0, tw, th)
            cropCtx.imageSmoothingEnabled = true
            cropCtx.imageSmoothingQuality = 'high'
            cropCtx.drawImage(srcCanvas, minX, minY, cw, ch, 0, 0, tw, th)

            if (!srcTex) srcTex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, srcTex)
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, cropCanvas)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            if (anisoExt) {
                const maxA = gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1
                gl.texParameterf(gl.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, maxA))
            }
            gl.generateMipmap(gl.TEXTURE_2D)

            srcOrigin = [minX, minY]
            srcSize = [cw, ch]
            cropCache = { key: key }
        }

        function setUniforms(field, view, opts) {
            gl.useProgram(progInfo.program)
            // twgl 的 sampler uniform 直接接收 WebGLTexture，并自动分配纹理单元
            twgl.setUniforms(progInfo, {
                uField: fieldTex,
                uGrid: [field.gw, field.gh],
                uSpacing: field.g,
                uSource: srcTex,
                uSrcOrigin: srcOrigin,
                uSrcSize: srcSize,
                uImageSize: [view.W, view.H],
                uQuality: opts.quality ? 1 : 0,
                uIdentity: opts.identity ? 1 : 0,
                uSuper: opts.super ? 1 : 0,
                uMode: opts.mode || 0,
                uViewCenter: [view.centerX, view.centerY],
                uViewScale: view.scale,
                uViewAngle: view.angle,
                uFlipH: opts.flipH,
                uTileOrigin: opts.tileOrigin || [0, 0],
            })
        }

        // ===== 预览 =====
        function render(field, srcCanvas, view, opts) {
            if (lost) return false
            const vw = view.canvasW, vh = view.canvasH
            if (canvas.width !== vw) canvas.width = vw
            if (canvas.height !== vh) canvas.height = vh
            ensureFieldTexture(field)
            updateSource(field, srcCanvas, view, opts)
            if (!srcTex) return false

            gl.bindFramebuffer(gl.FRAMEBUFFER, null)
            gl.viewport(0, 0, vw, vh)
            const rect = opts && opts.rect
            let useScissor = false
            let sx = 0, sy = 0, sw = 0, sh = 0
            // 脏矩形换算后可能是 NaN（坐标异常）：这时退回整屏重绘，绝不静默跳过。
            // 之前 NaN 会传进 gl.scissor，裁剪区域为空，拖动中整帧都不刷新。
            if (rect && isFinite(rect.x) && isFinite(rect.y) && isFinite(rect.w) && isFinite(rect.h)) {
                sx = Math.max(0, Math.floor(rect.x))
                sy = Math.max(0, Math.floor(rect.y))
                sw = Math.min(vw - sx, Math.ceil(rect.w + (rect.x - sx)))
                sh = Math.min(vh - sy, Math.ceil(rect.h + (rect.y - sy)))
                if (sw <= 0 || sh <= 0) return true
                useScissor = true
                gl.enable(gl.SCISSOR_TEST)
                gl.scissor(sx, vh - (sy + sh), sw, sh)
            }
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)

            setUniforms(field, view, {
                quality: !!(opts && opts.quality),
                identity: !!(opts && opts.identity),
                super: false,
                mode: 0,
                flipH: vh,
            })
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            if (useScissor) gl.disable(gl.SCISSOR_TEST)
            return true
        }

        // ===== 瓦片导出 =====
        // 返回 { canvas, width, height }
        async function exportFull(field, srcCanvas, onProgress) {
            if (lost) return null
            const W = field.W, H = field.H
            const out = document.createElement('canvas')
            out.width = W
            out.height = H
            const octx = out.getContext('2d')

            const exCanvas = document.createElement('canvas')
            const exAttrs = {
                alpha: true, antialias: false, depth: false, stencil: false,
                premultipliedAlpha: true, preserveDrawingBuffer: true,
            }
            const exGl = exCanvas.getContext('webgl2', exAttrs)
            if (!exGl) return null
            let exProg = null
            try { exProg = twgl.createProgramInfo(exGl, [VERT, FRAG]) } catch (e) { exProg = null }
            if (!exProg) return null
            exGl.disable(exGl.DEPTH_TEST)
            exGl.disable(exGl.CULL_FACE)
            exGl.disable(exGl.BLEND)
            exGl.pixelStorei(exGl.UNPACK_ALIGNMENT, 4)
            exGl.pixelStorei(exGl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)

            // 场纹理
            const exFieldTex = exGl.createTexture()
            exGl.bindTexture(exGl.TEXTURE_2D, exFieldTex)
            exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_MIN_FILTER, exGl.NEAREST)
            exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_MAG_FILTER, exGl.NEAREST)
            exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_WRAP_S, exGl.CLAMP_TO_EDGE)
            exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_WRAP_T, exGl.CLAMP_TO_EDGE)
            exGl.texImage2D(exGl.TEXTURE_2D, 0, exGl.RG32F, field.gw, field.gh, 0, exGl.RG, exGl.FLOAT, field.xy)

            const exSrcTex = exGl.createTexture()
            const exCrop = document.createElement('canvas')
            const exCropCtx = exCrop.getContext('2d')
            const maxExTex = Math.min(CFG.CROP_MAX, exGl.getParameter(exGl.MAX_TEXTURE_SIZE) || 4096)

            const T = CFG.EXPORT_TILE
            const cols = Math.ceil(W / T)
            const rows = Math.ceil(H / T)
            const total = cols * rows
            let done = 0

            for (let ty = 0; ty < H; ty += T) {
                for (let tx = 0; tx < W; tx += T) {
                    const tw = Math.min(T, W - tx)
                    const th = Math.min(T, H - ty)
                    // 该瓦片内的局部最大位移，决定源区域外扩
                    const halo = localHalo(field, tx, ty, tw, th) + CFG.EXPORT_HALO
                    const rx0 = Math.max(0, Math.floor(tx - halo))
                    const ry0 = Math.max(0, Math.floor(ty - halo))
                    const rx1 = Math.min(W, Math.ceil(tx + tw + halo))
                    const ry1 = Math.min(H, Math.ceil(ty + th + halo))
                    const rw = Math.max(1, rx1 - rx0), rh = Math.max(1, ry1 - ry0)
                    const sc = Math.min(1, maxExTex / rw, maxExTex / rh,
                        Math.sqrt(CFG.CROP_MAX_PIXELS / (rw * rh)))
                    const cw = Math.max(1, Math.round(rw * sc))
                    const chh = Math.max(1, Math.round(rh * sc))
                    if (exCrop.width !== cw) exCrop.width = cw
                    if (exCrop.height !== chh) exCrop.height = chh
                    exCropCtx.clearRect(0, 0, cw, chh)
                    exCropCtx.imageSmoothingEnabled = true
                    exCropCtx.imageSmoothingQuality = 'high'
                    exCropCtx.drawImage(srcCanvas, rx0, ry0, rw, rh, 0, 0, cw, chh)

                    exGl.bindTexture(exGl.TEXTURE_2D, exSrcTex)
                    exGl.texImage2D(exGl.TEXTURE_2D, 0, exGl.RGBA8, exGl.RGBA, exGl.UNSIGNED_BYTE, exCrop)
                    exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_MIN_FILTER, exGl.LINEAR_MIPMAP_LINEAR)
                    exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_MAG_FILTER, exGl.LINEAR)
                    exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_WRAP_S, exGl.CLAMP_TO_EDGE)
                    exGl.texParameteri(exGl.TEXTURE_2D, exGl.TEXTURE_WRAP_T, exGl.CLAMP_TO_EDGE)
                    exGl.generateMipmap(exGl.TEXTURE_2D)

                    if (exCanvas.width !== tw) exCanvas.width = tw
                    if (exCanvas.height !== th) exCanvas.height = th
                    exGl.viewport(0, 0, tw, th)
                    exGl.clearColor(0, 0, 0, 0)
                    exGl.clear(exGl.COLOR_BUFFER_BIT)
                    exGl.useProgram(exProg.program)
                    twgl.setUniforms(exProg, {
                        uField: exFieldTex,
                        uGrid: [field.gw, field.gh],
                        uSpacing: field.g,
                        uSource: exSrcTex,
                        uSrcOrigin: [rx0, ry0],
                        uSrcSize: [rw, rh],
                        uImageSize: [W, H],
                        uQuality: 1,
                        uSuper: 1,
                        uMode: 1,
                        uViewCenter: [0, 0],
                        uViewScale: 1,
                        uViewAngle: 0,
                        uFlipH: th,
                        uTileOrigin: [tx, ty],
                    })
                    exGl.drawArrays(exGl.TRIANGLES, 0, 3)
                    octx.drawImage(exCanvas, 0, 0, tw, th, tx, ty, tw, th)

                    done++
                    if (onProgress) onProgress(done / total)
                    // 让出主线程，进度提示能刷新
                    await new Promise((r) => setTimeout(r, 0))
                }
            }

            // 释放导出用的 GL 资源
            try {
                exGl.deleteTexture(exFieldTex)
                exGl.deleteTexture(exSrcTex)
                const lose = exGl.getExtension('WEBGL_lose_context')
                if (lose) lose.loseContext()
            } catch (e) { /* 忽略 */ }
            return out
        }

        function localHalo(field, tx, ty, tw, th) {
            const g = field.g
            let m = 0
            const i0 = clamp(Math.floor(tx / g) - 1, 0, field.gw - 1)
            const i1 = clamp(Math.ceil((tx + tw) / g) + 1, 0, field.gw - 1)
            const j0 = clamp(Math.floor(ty / g) - 1, 0, field.gh - 1)
            const j1 = clamp(Math.ceil((ty + th) / g) + 1, 0, field.gh - 1)
            for (let j = j0; j <= j1; j++) {
                const py = j * g
                for (let i = i0; i <= i1; i++) {
                    const o = (j * field.gw + i) * 2
                    const dx = field.xy[o] - i * g
                    const dy = field.xy[o + 1] - py
                    const d = Math.sqrt(dx * dx + dy * dy)
                    if (d > m) m = d
                }
            }
            return m
        }

        return {
            gl: gl,
            maxTextureSize: maxTex,
            isLost: () => lost,
            uploadField: uploadField,
            // 源图内容可能被重新合成（再次进入液化时底图变了），强制下次渲染重传纹理
            invalidateSource: () => { cropCache = null; cropPad = 0 },
            render: render,
            exportFull: exportFull,
            clear: () => {
                if (lost) return
                gl.bindFramebuffer(gl.FRAMEBUFFER, null)
                gl.viewport(0, 0, canvas.width, canvas.height)
                gl.clearColor(0, 0, 0, 0)
                gl.clear(gl.COLOR_BUFFER_BIT)
            },
            dispose: () => {
                try {
                    deleteSourceTexture()
                    if (fieldTex) gl.deleteTexture(fieldTex)
                    const lose = gl.getExtension('WEBGL_lose_context')
                    if (lose) lose.loseContext()
                } catch (e) { /* 忽略 */ }
            },
        }
    }

    root.LiquifyGL = { create: create, CFG: CFG }
})(typeof self !== 'undefined' ? self : this)
