// 全局共享常量（浏览器挂到 PICSEE_CONST，Node / worker 通过 require 使用）
//
// 这里只放"多个模块必须保持一致"的值；某个模块内部专用的常量仍留在各自文件里，
// 避免所有东西都堆进来。新增共享常量时按用途分组，并写清楚取值范围与原因。
(function (root, factory) {
    const C = factory()
    if (typeof module === 'object' && module.exports) module.exports = C
    if (root) root.PICSEE_CONST = C
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict'
    return {
        // 图像重编码质量档位（0~1）。渲染端 canvas.toDataURL/toBlob 直接用 0~1，
        // 主进程 sharp / nativeImage.toJPEG 用 0~100，取值时乘 100 换算，
        // 避免前后端各写一份 95 / 90 导致画质与体积悄悄漂移。
        IMG_QUALITY: {
            // ULTRA（极高）：视觉无损，打印 / 存档 / 还要继续修图（默认重编码质量）。
            // 切忌用 1.0 —— 编码器会把原图早已丢弃的高频细节连同 JPEG 自身的压缩痕迹
            // 一起重新花大量比特保留，体积成倍膨胀
            // （实测 1312x736 的图：原 101KB，q=1.0 重编码后 436KB）。
            ULTRA: 0.95,
            // FINE（精细）：比极高小一档，高质量但不过分膨胀；RAW 内嵌预览兜底用这一档。
            FINE: 0.90,
        },
    }
})
