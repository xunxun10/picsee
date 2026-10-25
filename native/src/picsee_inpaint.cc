/*
 * picsee_inpaint - PatchMatch 内容识别填充（原型）
 *
 * 接口：
 *   inpaint(rgba, width, height, mask, options) -> Promise<{ data, width, height, stats }>
 *     rgba   Uint8Array，长度 >= width*height*4，RGBA 排列
 *     mask   Uint8Array，长度 >= width*height，非 0 表示需要填充的孔洞
 *     options.patch       补丁边长（奇数，默认 9）
 *     options.iterations  每层 EM 迭代次数（默认 8）
 *     options.maxLevels   金字塔最大层数（默认 5）
 *     options.feather     边界羽化像素（默认 2）
 *     options.sigma       投票锐度，越小越信任最相似补丁（默认 10）
 *     options.colorAdapt  是否按目标补丁已知区域做颜色校正（默认 false；开启可减轻跨明暗区域的接缝）
 *     options.source      可选，长度 width*height 的 Uint8Array；非 0 表示“参考区域”，
 *                         提供后源补丁必须完全落在参考区域内（严格取样），ROI 也会扩展到参考区域
 *     options.seed        随机种子（默认固定，结果可复现）
 *
 * 算法（Wexler / Barnes 一脉的 PatchMatch 图像修补）：
 *   1) 按遮罩外接框 + 边距裁剪 ROI，只在该区域计算；遮罩贴图像边缘时向该侧
 *      复制 r 像素作为 padding，避免边缘处的目标补丁因越界没有候选
 *   2) 建立 1/2 金字塔；最粗层用扩散结果初始化孔洞，更细层用上一层结果上采样
 *   3) 每层交替执行：
 *        PatchMatch 最近邻搜索（左/上传播 + 右/下反向传播 + 指数缩小随机搜索）
 *        重叠补丁投票（按补丁相似度加权平均，只写回孔洞像素）
 *   4) 最细层按到孔洞边界的距离做羽化，和原图混合，避免接缝
 *
 * 关键约束：
 *   - 源补丁必须完全不与孔洞重叠；options.source 非空时还必须完全落在参考区域内
 *     这样红色涂抹区域（孔洞）无论是否与参考区域重叠，都不会被当作样本
 *   - 已知像素在迭代中保持不变，避免细节被反复平均而变糊
 *   - 全程单线程、只用 C++ 标准库，不引入任何第三方依赖
 *
 * 已知局限（原型阶段）：
 *   - 多个相距很远的孔洞会合并成一个 ROI，浪费算力
 *   - 遮罩极大（超过整图 88%）时找不到源区域，直接报错
 *   - 不做结构/颜色分层，强结构（长直线、人脸）的大面积移除效果有限
 *   - 只填充 RGB，Alpha 通道原样保留
 */

#include <napi.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace {

constexpr float kInf = std::numeric_limits<float>::max();

struct Params {
  int patch = 9;
  int iterations = 8;
  int maxLevels = 5;
  int feather = 2;
  float sigma = 10.0f;
  bool colorAdapt = false;
  uint32_t seed = 20240517u;
};

// 轻量随机数：xorshift32，避免 std::uniform_int_distribution 的构造开销
struct Rng {
  uint32_t state;
  explicit Rng(uint32_t seed) : state(seed != 0 ? seed : 1u) {}
  uint32_t Next() {
    state ^= state << 13;
    state ^= state >> 17;
    state ^= state << 5;
    return state;
  }
  int Int(int lo, int hi) {
    if (hi <= lo) return lo;
    return lo + static_cast<int>(Next() % static_cast<uint32_t>(hi - lo + 1));
  }
};

int ClampInt(int value, int lo, int hi) {
  return value < lo ? lo : (value > hi ? hi : value);
}

uint8_t ClampByte(float value) {
  const int v = static_cast<int>(std::lround(value));
  return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
}

struct Layer {
  int w = 0;
  int h = 0;
  std::vector<uint8_t> rgb;     // w*h*3
  std::vector<uint8_t> mask;    // w*h，1 = 孔洞
  std::vector<int32_t> sat;     // 遮罩积分图，(w+1)*(h+1)
  std::vector<uint8_t> target;  // w*h，1 = 补丁与孔洞重叠（需要求最近邻）
  // 用户指定的参考区域（可选）：w*h，1 = 允许取样。为空表示不限制（自动从孔洞周围取样）。
  // satSrc 是“不可取样”像素的积分图，用来快速判断一个补丁是否完全落在参考区域内。
  std::vector<uint8_t> srcRegion;
  std::vector<int32_t> satSrc;
  std::vector<int32_t> srcList; // 可作为源的中心点下标（补丁完全已知且在界内）
  std::vector<int32_t> nnx;     // 最近邻源中心 x
  std::vector<int32_t> nny;     // 最近邻源中心 y
  std::vector<float> acc;       // 投票累加，w*h*3
  std::vector<float> weight;    // 投票权重累加，w*h

  inline uint8_t *Px(int x, int y) {
    return &rgb[(static_cast<size_t>(y) * w + x) * 3];
  }
  inline const uint8_t *Px(int x, int y) const {
    return &rgb[(static_cast<size_t>(y) * w + x) * 3];
  }

  // 矩形内遮罩像素数（闭区间）
  int RectSum(int x0, int y0, int x1, int y1) const {
    const size_t stride = static_cast<size_t>(w) + 1;
    const int32_t a = sat[static_cast<size_t>(y0) * stride + x0];
    const int32_t b = sat[static_cast<size_t>(y0) * stride + (x1 + 1)];
    const int32_t c = sat[static_cast<size_t>(y1 + 1) * stride + x0];
    const int32_t d = sat[static_cast<size_t>(y1 + 1) * stride + (x1 + 1)];
    return d - b - c + a;
  }

  // 矩形内“不可取样”像素数（闭区间）；srcRegion 为空时不使用
  int RectSumSrc(int x0, int y0, int x1, int y1) const {
    const size_t stride = static_cast<size_t>(w) + 1;
    const int32_t a = satSrc[static_cast<size_t>(y0) * stride + x0];
    const int32_t b = satSrc[static_cast<size_t>(y0) * stride + (x1 + 1)];
    const int32_t c = satSrc[static_cast<size_t>(y1 + 1) * stride + x0];
    const int32_t d = satSrc[static_cast<size_t>(y1 + 1) * stride + (x1 + 1)];
    return d - b - c + a;
  }

  // 源补丁：整个补丁都在界内且不含孔洞；指定了参考区域时还必须完全落在参考区域内
  bool SourceValid(int x, int y, int r) const {
    const int x0 = x - r;
    const int y0 = y - r;
    const int x1 = x + r;
    const int y1 = y + r;
    if (x0 < 0 || y0 < 0 || x1 >= w || y1 >= h) return false;
    if (RectSum(x0, y0, x1, y1) != 0) return false;
    if (!srcRegion.empty() && RectSumSrc(x0, y0, x1, y1) != 0) return false;
    return true;
  }

  // 目标补丁：整个补丁在界内且至少含一个孔洞
  bool TargetValid(int x, int y, int r) const {
    const int x0 = x - r;
    const int y0 = y - r;
    const int x1 = x + r;
    const int y1 = y + r;
    if (x0 < 0 || y0 < 0 || x1 >= w || y1 >= h) return false;
    return RectSum(x0, y0, x1, y1) > 0;
  }
};

void BuildAux(Layer &layer, int r) {
  const int w = layer.w;
  const int h = layer.h;

  layer.sat.assign(static_cast<size_t>(w + 1) * (h + 1), 0);
  for (int y = 0; y < h; ++y) {
    int rowSum = 0;
    for (int x = 0; x < w; ++x) {
      rowSum += layer.mask[static_cast<size_t>(y) * w + x] ? 1 : 0;
      layer.sat[static_cast<size_t>(y + 1) * (w + 1) + (x + 1)] =
          layer.sat[static_cast<size_t>(y) * (w + 1) + (x + 1)] + rowSum;
    }
  }

  if (!layer.srcRegion.empty()) {
    layer.satSrc.assign(static_cast<size_t>(w + 1) * (h + 1), 0);
    for (int y = 0; y < h; ++y) {
      int rowSum = 0;
      for (int x = 0; x < w; ++x) {
        rowSum += layer.srcRegion[static_cast<size_t>(y) * w + x] ? 0 : 1;
        layer.satSrc[static_cast<size_t>(y + 1) * (w + 1) + (x + 1)] =
            layer.satSrc[static_cast<size_t>(y) * (w + 1) + (x + 1)] + rowSum;
      }
    }
  } else {
    layer.satSrc.clear();
  }

  layer.target.assign(static_cast<size_t>(w) * h, 0);
  layer.srcList.clear();
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      if (layer.SourceValid(x, y, r)) {
        layer.srcList.push_back(static_cast<int32_t>(y) * w + x);
      } else if (layer.TargetValid(x, y, r)) {
        layer.target[static_cast<size_t>(y) * w + x] = 1;
      }
    }
  }
}

// 2x2 下采样：颜色只用已知子像素平均，遮罩取“任意一个是孔洞”
Layer Downsample(const Layer &src) {
  Layer dst;
  dst.w = std::max(1, src.w / 2);
  dst.h = std::max(1, src.h / 2);
  dst.rgb.assign(static_cast<size_t>(dst.w) * dst.h * 3, 0);
  dst.mask.assign(static_cast<size_t>(dst.w) * dst.h, 0);
  if (!src.srcRegion.empty()) dst.srcRegion.assign(static_cast<size_t>(dst.w) * dst.h, 0);

  for (int y = 0; y < dst.h; ++y) {
    for (int x = 0; x < dst.w; ++x) {
      int count = 0;
      int sum[3] = {0, 0, 0};
      bool hole = false;
      bool source = false;
      for (int dy = 0; dy < 2; ++dy) {
        const int sy = std::min(src.h - 1, y * 2 + dy);
        for (int dx = 0; dx < 2; ++dx) {
          const int sx = std::min(src.w - 1, x * 2 + dx);
          const size_t si = static_cast<size_t>(sy) * src.w + sx;
          if (src.mask[si]) {
            hole = true;
            continue;
          }
          if (!src.srcRegion.empty() && src.srcRegion[si]) source = true;
          const uint8_t *p = &src.rgb[si * 3];
          sum[0] += p[0];
          sum[1] += p[1];
          sum[2] += p[2];
          ++count;
        }
      }
      const size_t di = static_cast<size_t>(y) * dst.w + x;
      dst.mask[di] = hole ? 1 : 0;
      // 参考区域用“任一子像素可取样即为 1”的宽松下采样：粗层只负责给 NNF 指方向，
      // 最细层仍按完整补丁严格包含来校验，避免细长参考区域在粗层直接消失。
      if (!dst.srcRegion.empty()) dst.srcRegion[di] = source ? 1 : 0;
      if (count > 0) {
        uint8_t *q = &dst.rgb[di * 3];
        q[0] = static_cast<uint8_t>(sum[0] / count);
        q[1] = static_cast<uint8_t>(sum[1] / count);
        q[2] = static_cast<uint8_t>(sum[2] / count);
      }
    }
  }
  return dst;
}

long long CountHoles(const Layer &layer) {
  long long count = 0;
  for (uint8_t value : layer.mask) {
    if (value) ++count;
  }
  return count;
}

// 最粗层初始化：孔洞先填已知像素均值，再做若干次 Jacobi 扩散，得到平滑底色。
// 指定了参考区域时，只让参考区域内的已知像素参与均值和扩散，避免未涂掉的物体颜色先污染底色。
void DiffuseFill(Layer &layer) {
  const size_t n = static_cast<size_t>(layer.w) * layer.h;
  const bool restricted = !layer.srcRegion.empty();
  auto accumulateKnown = [&](bool onlySource, double sum[3], long long &known) {
    for (size_t i = 0; i < n; ++i) {
      if (layer.mask[i]) continue;
      if (onlySource && restricted && !layer.srcRegion[i]) continue;
      const uint8_t *p = &layer.rgb[i * 3];
      sum[0] += p[0];
      sum[1] += p[1];
      sum[2] += p[2];
      ++known;
    }
  };

  double sum[3] = {0, 0, 0};
  long long known = 0;
  accumulateKnown(true, sum, known);
  // 参考区域可能只覆盖孔洞（或全是孔洞），此时退回用全部已知像素，避免直接失败
  if (known == 0 && restricted) accumulateKnown(false, sum, known);
  if (known == 0) {
    throw std::runtime_error("遮罩覆盖了整幅图，没有可用于填充的已知像素");
  }

  const uint8_t mean[3] = {
      static_cast<uint8_t>(std::lround(sum[0] / known)),
      static_cast<uint8_t>(std::lround(sum[1] / known)),
      static_cast<uint8_t>(std::lround(sum[2] / known))};

  std::vector<uint8_t> a = layer.rgb;
  for (size_t i = 0; i < n; ++i) {
    if (!layer.mask[i]) continue;
    a[i * 3] = mean[0];
    a[i * 3 + 1] = mean[1];
    a[i * 3 + 2] = mean[2];
  }
  std::vector<uint8_t> b = a;

  const int w = layer.w;
  const int h = layer.h;
  for (int pass = 0; pass < 24; ++pass) {
    for (int y = 0; y < h; ++y) {
      for (int x = 0; x < w; ++x) {
        const size_t i = static_cast<size_t>(y) * w + x;
        if (!layer.mask[i]) continue;
        int count = 0;
        int s[3] = {0, 0, 0};
        const int nx[4] = {x - 1, x + 1, x, x};
        const int ny[4] = {y, y, y - 1, y + 1};
        for (int k = 0; k < 4; ++k) {
          if (nx[k] < 0 || nx[k] >= w || ny[k] < 0 || ny[k] >= h) continue;
          const size_t ni = static_cast<size_t>(ny[k]) * w + nx[k];
          // 未指定参考区域时行为不变；指定后，孔洞外的非参考像素不参与扩散
          if (restricted && !layer.mask[ni] && !layer.srcRegion[ni]) continue;
          const uint8_t *p = &a[ni * 3];
          s[0] += p[0];
          s[1] += p[1];
          s[2] += p[2];
          ++count;
        }
        if (count == 0) continue;
        uint8_t *q = &b[i * 3];
        q[0] = static_cast<uint8_t>(s[0] / count);
        q[1] = static_cast<uint8_t>(s[1] / count);
        q[2] = static_cast<uint8_t>(s[2] / count);
      }
    }
    std::swap(a, b);
  }
  layer.rgb = std::move(a);
}

// 补丁 SSD；sum 一旦超过当前最优就提前返回
inline float PatchDist(const Layer &layer, int x, int y, int sx, int sy, float best, int r) {
  float sum = 0.0f;
  for (int dy = -r; dy <= r; ++dy) {
    const uint8_t *a = layer.Px(x, y + dy);
    const uint8_t *b = layer.Px(sx, sy + dy);
    const int span = r * 3;
    for (int dx = -span; dx <= span; dx += 3) {
      const int d0 = static_cast<int>(a[dx]) - b[dx];
      const int d1 = static_cast<int>(a[dx + 1]) - b[dx + 1];
      const int d2 = static_cast<int>(a[dx + 2]) - b[dx + 2];
      sum += static_cast<float>(d0 * d0 + d1 * d1 + d2 * d2);
      if (sum >= best) return sum;
    }
  }
  return sum;
}

void RandomInitNNF(Layer &layer, Rng &rng) {
  const size_t n = static_cast<size_t>(layer.w) * layer.h;
  layer.nnx.assign(n, -1);
  layer.nny.assign(n, -1);
  if (layer.srcList.empty()) {
    throw std::runtime_error(layer.srcRegion.empty()
                                 ? "找不到可用的源区域（遮罩可能过大）"
                                 : "参考区域内找不到完整可用的样本，请扩大参考区域（蓝色）");
  }
  const int last = static_cast<int>(layer.srcList.size()) - 1;
  for (int y = 0; y < layer.h; ++y) {
    for (int x = 0; x < layer.w; ++x) {
      const size_t i = static_cast<size_t>(y) * layer.w + x;
      if (!layer.target[i]) continue;
      const int pick = layer.srcList[rng.Int(0, last)];
      layer.nnx[i] = pick % layer.w;
      layer.nny[i] = pick / layer.w;
    }
  }
}

void InitHoleFromCoarse(Layer &fine, const Layer &coarse) {
  for (int y = 0; y < fine.h; ++y) {
    const int cy = std::min(coarse.h - 1, y / 2);
    for (int x = 0; x < fine.w; ++x) {
      const size_t i = static_cast<size_t>(y) * fine.w + x;
      if (!fine.mask[i]) continue;
      const int cx = std::min(coarse.w - 1, x / 2);
      const uint8_t *p = coarse.Px(cx, cy);
      uint8_t *q = fine.Px(x, y);
      q[0] = p[0];
      q[1] = p[1];
      q[2] = p[2];
    }
  }
}

void UpsampleNNF(Layer &fine, const Layer &coarse, int r, Rng &rng) {
  const size_t n = static_cast<size_t>(fine.w) * fine.h;
  fine.nnx.assign(n, -1);
  fine.nny.assign(n, -1);
  if (fine.srcList.empty()) {
    throw std::runtime_error(fine.srcRegion.empty()
                                 ? "找不到可用的源区域（遮罩可能过大）"
                                 : "参考区域内找不到完整可用的样本，请扩大参考区域（蓝色）");
  }

  for (int y = 0; y < fine.h; ++y) {
    const int cy = std::min(coarse.h - 1, y / 2);
    for (int x = 0; x < fine.w; ++x) {
      const size_t i = static_cast<size_t>(y) * fine.w + x;
      if (!fine.target[i]) continue;
      const int cx = std::min(coarse.w - 1, x / 2);
      const int coarseIndex = cy * coarse.w + cx;
      int sx = coarse.nnx[static_cast<size_t>(coarseIndex)];
      int sy = coarse.nny[static_cast<size_t>(coarseIndex)];
      if (sx < 0 || sy < 0) continue;
      sx = ClampInt(sx * 2, r, fine.w - 1 - r);
      sy = ClampInt(sy * 2, r, fine.h - 1 - r);
      if (fine.SourceValid(sx, sy, r)) {
        fine.nnx[i] = sx;
        fine.nny[i] = sy;
      }
    }
  }

  const int last = static_cast<int>(fine.srcList.size()) - 1;
  for (size_t i = 0; i < n; ++i) {
    if (!fine.target[i] || fine.nnx[i] >= 0) continue;
    const int pick = fine.srcList[rng.Int(0, last)];
    fine.nnx[i] = pick % fine.w;
    fine.nny[i] = pick / fine.w;
  }
}

// 一遍 PatchMatch：正向/反向传播 + 指数缩小随机搜索
void SearchOnce(Layer &layer, int r, Rng &rng) {
  const int w = layer.w;
  const int h = layer.h;

  auto tryCandidate = [&](size_t i, int x, int y, int cx, int cy, float &best, int &bx, int &by) {
    if (cx == bx && cy == by) return;
    if (!layer.SourceValid(cx, cy, r)) return;
    const float d = PatchDist(layer, x, y, cx, cy, best, r);
    if (d < best) {
      best = d;
      bx = cx;
      by = cy;
    }
  };

  // 正向：左、上
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      int bx = layer.nnx[i];
      int by = layer.nny[i];
      float best = (bx >= 0 && by >= 0) ? PatchDist(layer, x, y, bx, by, kInf, r) : kInf;
      if (x > 0 && layer.target[i - 1] && layer.nnx[i - 1] >= 0) {
        tryCandidate(i, x, y, layer.nnx[i - 1] + 1, layer.nny[i - 1], best, bx, by);
      }
      if (y > 0) {
        const size_t up = static_cast<size_t>(y - 1) * w + x;
        if (layer.target[up] && layer.nnx[up] >= 0) {
          tryCandidate(i, x, y, layer.nnx[up], layer.nny[up] + 1, best, bx, by);
        }
      }
      layer.nnx[i] = bx;
      layer.nny[i] = by;
    }
  }

  // 反向：右、下
  for (int y = h - 1; y >= 0; --y) {
    for (int x = w - 1; x >= 0; --x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      int bx = layer.nnx[i];
      int by = layer.nny[i];
      float best = (bx >= 0 && by >= 0) ? PatchDist(layer, x, y, bx, by, kInf, r) : kInf;
      if (x + 1 < w && layer.target[i + 1] && layer.nnx[i + 1] >= 0) {
        tryCandidate(i, x, y, layer.nnx[i + 1] - 1, layer.nny[i + 1], best, bx, by);
      }
      if (y + 1 < h) {
        const size_t down = static_cast<size_t>(y + 1) * w + x;
        if (layer.target[down] && layer.nnx[down] >= 0) {
          tryCandidate(i, x, y, layer.nnx[down], layer.nny[down] - 1, best, bx, by);
        }
      }
      layer.nnx[i] = bx;
      layer.nny[i] = by;
    }
  }

  // 随机搜索：以当前最优源为中心，半径从整幅图开始逐次减半
  const float startRadius = static_cast<float>(std::max(w, h));
  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      int bx = layer.nnx[i];
      int by = layer.nny[i];
      if (bx < 0 || by < 0) continue;
      float best = PatchDist(layer, x, y, bx, by, kInf, r);
      float radius = startRadius;
      for (int step = 0; step < 12 && radius >= 1.0f; ++step) {
        const int span = static_cast<int>(radius);
        const int cx = ClampInt(bx + rng.Int(-span, span), r, w - 1 - r);
        const int cy = ClampInt(by + rng.Int(-span, span), r, h - 1 - r);
        tryCandidate(i, x, y, cx, cy, best, bx, by);
        radius *= 0.5f;
      }
      layer.nnx[i] = bx;
      layer.nny[i] = by;
    }
  }
}

// 重叠补丁投票：相似度越高权重越大；只把结果写回孔洞像素。
// colorAdapt 开启时，按目标补丁“已知像素”的均值差平移源补丁颜色，减轻接缝。
void Vote(Layer &layer, int r, const Params &params) {
  const int w = layer.w;
  const int h = layer.h;
  const size_t n = static_cast<size_t>(w) * h;
  // 复用上一轮迭代的缓冲区，避免每层迭代都重新分配几 MB 内存
  if (layer.acc.size() != n * 3) layer.acc.assign(n * 3, 0.0f);
  else std::fill(layer.acc.begin(), layer.acc.end(), 0.0f);
  if (layer.weight.size() != n) layer.weight.assign(n, 0.0f);
  else std::fill(layer.weight.begin(), layer.weight.end(), 0.0f);

  const float invArea = 1.0f / static_cast<float>((2 * r + 1) * (2 * r + 1) * 3);
  const float sigma = std::max(1.0f, params.sigma);
  const float denom = 2.0f * sigma * sigma;

  for (int y = r; y < h - r; ++y) {
    for (int x = r; x < w - r; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (!layer.target[i]) continue;
      const int sx = layer.nnx[i];
      const int sy = layer.nny[i];
      if (sx < 0 || sy < 0) continue;

      const float dist = PatchDist(layer, x, y, sx, sy, kInf, r);
      const float msd = dist * invArea;
      float weight = std::exp(-msd / denom);
      if (weight < 1e-4f) weight = 1e-4f;

      float shift[3] = {0.0f, 0.0f, 0.0f};
      if (params.colorAdapt) {
        double targetSum[3] = {0.0, 0.0, 0.0};
        double sourceSum[3] = {0.0, 0.0, 0.0};
        int count = 0;
        for (int dy = -r; dy <= r; ++dy) {
          for (int dx = -r; dx <= r; ++dx) {
            const size_t ti = static_cast<size_t>(y + dy) * w + (x + dx);
            if (layer.mask[ti]) continue;  // 只对齐已知像素
            const uint8_t *t = layer.Px(x + dx, y + dy);
            const uint8_t *s = layer.Px(sx + dx, sy + dy);
            targetSum[0] += t[0];
            targetSum[1] += t[1];
            targetSum[2] += t[2];
            sourceSum[0] += s[0];
            sourceSum[1] += s[1];
            sourceSum[2] += s[2];
            ++count;
          }
        }
        if (count > 0) {
          for (int c = 0; c < 3; ++c) {
            shift[c] = static_cast<float>((targetSum[c] - sourceSum[c]) / count);
          }
        }
      }

      for (int dy = -r; dy <= r; ++dy) {
        const size_t ti = static_cast<size_t>(y + dy) * w + (x - r);
        const uint8_t *src = layer.Px(sx - r, sy + dy);
        for (int dx = 0; dx <= 2 * r; ++dx) {
          const size_t index = ti + dx;
          const uint8_t *p = &src[dx * 3];
          float *a = &layer.acc[index * 3];
          a[0] += weight * (p[0] + shift[0]);
          a[1] += weight * (p[1] + shift[1]);
          a[2] += weight * (p[2] + shift[2]);
          layer.weight[index] += weight;
        }
      }
    }
  }

  for (size_t i = 0; i < n; ++i) {
    if (!layer.mask[i] || layer.weight[i] <= 0.0f) continue;
    const float inv = 1.0f / layer.weight[i];
    uint8_t *q = &layer.rgb[i * 3];
    q[0] = ClampByte(layer.acc[i * 3] * inv);
    q[1] = ClampByte(layer.acc[i * 3 + 1] * inv);
    q[2] = ClampByte(layer.acc[i * 3 + 2] * inv);
  }
}

// 到孔洞边界的 chamfer 距离（孔洞内为 0），用于羽化
void FeatherDistance(const Layer &layer, std::vector<float> &dist) {
  const int w = layer.w;
  const int h = layer.h;
  const size_t n = static_cast<size_t>(w) * h;
  const float diagonal = 1.41421356f;
  dist.assign(n, 1e9f);
  for (size_t i = 0; i < n; ++i) {
    if (layer.mask[i]) dist[i] = 0.0f;
  }

  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (dist[i] == 0.0f) continue;
      float best = dist[i];
      if (x > 0) best = std::min(best, dist[i - 1] + 1.0f);
      if (y > 0) best = std::min(best, dist[i - w] + 1.0f);
      if (x > 0 && y > 0) best = std::min(best, dist[i - w - 1] + diagonal);
      if (x + 1 < w && y > 0) best = std::min(best, dist[i - w + 1] + diagonal);
      dist[i] = best;
    }
  }

  for (int y = h - 1; y >= 0; --y) {
    for (int x = w - 1; x >= 0; --x) {
      const size_t i = static_cast<size_t>(y) * w + x;
      if (dist[i] == 0.0f) continue;
      float best = dist[i];
      if (x + 1 < w) best = std::min(best, dist[i + 1] + 1.0f);
      if (y + 1 < h) best = std::min(best, dist[i + w] + 1.0f);
      if (x + 1 < w && y + 1 < h) best = std::min(best, dist[i + w + 1] + diagonal);
      if (x > 0 && y + 1 < h) best = std::min(best, dist[i + w - 1] + diagonal);
      dist[i] = best;
    }
  }
}

struct InpaintResult {
  std::vector<uint8_t> rgba;
  int width = 0;
  int height = 0;
  int roiX = 0;
  int roiY = 0;
  int roiW = 0;
  int roiH = 0;
  int levels = 0;
  long long holePixels = 0;
  double elapsedMs = 0.0;
};

InpaintResult RunInpaint(const std::vector<uint8_t> &rgba, int width, int height,
                         const std::vector<uint8_t> &mask,
                         const std::vector<uint8_t> &sourceMask, const Params &params) {
  const auto started = std::chrono::steady_clock::now();

  InpaintResult result;
  result.rgba = rgba;
  result.width = width;
  result.height = height;

  int bx0 = width;
  int by0 = height;
  int bx1 = -1;
  int by1 = -1;
  for (int y = 0; y < height; ++y) {
    for (int x = 0; x < width; ++x) {
      if (!mask[static_cast<size_t>(y) * width + x]) continue;
      ++result.holePixels;
      bx0 = std::min(bx0, x);
      by0 = std::min(by0, y);
      bx1 = std::max(bx1, x);
      by1 = std::max(by1, y);
    }
  }
  if (bx1 < 0) {
    result.elapsedMs =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    return result;
  }

  // 用户指定了参考区域时，ROI 必须把它整个包进来（可能离孔洞较远）
  int sx0 = width;
  int sy0 = height;
  int sx1 = -1;
  int sy1 = -1;
  if (!sourceMask.empty()) {
    for (int y = 0; y < height; ++y) {
      for (int x = 0; x < width; ++x) {
        if (!sourceMask[static_cast<size_t>(y) * width + x]) continue;
        sx0 = std::min(sx0, x);
        sy0 = std::min(sy0, y);
        sx1 = std::max(sx1, x);
        sy1 = std::max(sy1, y);
      }
    }
  }

  const int r = params.patch / 2;

  // ROI 外扩：给 PatchMatch 留出足够的源区域；面积过大时逐步收缩边距
  int margin = std::max(4 * r + 8, static_cast<int>(std::ceil(
                                        0.6 * std::max(bx1 - bx0 + 1, by1 - by0 + 1))));
  margin = std::min(margin, 320);
  while (margin > 8) {
    const long long rw = std::min(width - 1, bx1 + margin) - std::max(0, bx0 - margin) + 1;
    const long long rh = std::min(height - 1, by1 + margin) - std::max(0, by0 - margin) + 1;
    if (rw * rh <= 4000000) break;
    margin = margin * 3 / 4;
  }

  int rx0 = std::max(0, bx0 - margin);
  int ry0 = std::max(0, by0 - margin);
  int rx1 = std::min(width - 1, bx1 + margin);
  int ry1 = std::min(height - 1, by1 + margin);
  if (sx1 >= 0) {
    rx0 = std::min(rx0, sx0);
    ry0 = std::min(ry0, sy0);
    rx1 = std::max(rx1, sx1);
    ry1 = std::max(ry1, sy1);
  }
  const int roiW = rx1 - rx0 + 1;
  const int roiH = ry1 - ry0 + 1;
  result.roiX = rx0;
  result.roiY = ry0;
  result.roiW = roiW;
  result.roiH = roiH;

  // 贴近图像边缘时向外复制 r 像素，保证边缘孔洞也有合法的目标补丁
  const int padL = (rx0 == 0) ? r : 0;
  const int padT = (ry0 == 0) ? r : 0;
  const int padR = (rx1 == width - 1) ? r : 0;
  const int padB = (ry1 == height - 1) ? r : 0;

  Layer base;
  base.w = roiW + padL + padR;
  base.h = roiH + padT + padB;
  base.rgb.assign(static_cast<size_t>(base.w) * base.h * 3, 0);
  base.mask.assign(static_cast<size_t>(base.w) * base.h, 0);
  const bool restricted = !sourceMask.empty();
  if (restricted) base.srcRegion.assign(static_cast<size_t>(base.w) * base.h, 0);

  for (int ly = 0; ly < base.h; ++ly) {
    const int gy = ClampInt(ry0 + ly - padT, 0, height - 1);
    for (int lx = 0; lx < base.w; ++lx) {
      const int gx = ClampInt(rx0 + lx - padL, 0, width - 1);
      const size_t li = static_cast<size_t>(ly) * base.w + lx;
      const size_t gi = static_cast<size_t>(gy) * width + gx;
      const uint8_t *src = &rgba[gi * 4];
      uint8_t *dst = &base.rgb[li * 3];
      dst[0] = src[0];
      dst[1] = src[1];
      dst[2] = src[2];
      const bool inside = lx >= padL && lx < padL + roiW && ly >= padT && ly < padT + roiH;
      if (inside && mask[gi]) base.mask[li] = 1;
      // 图像边缘的 padding 像素同样沿用最近的参考区域标记，保证边缘处也能取到样本
      if (restricted) base.srcRegion[li] = sourceMask[gi] ? 1 : 0;
    }
  }

  std::vector<Layer> pyramid;
  pyramid.push_back(std::move(base));
  while (static_cast<int>(pyramid.size()) < params.maxLevels) {
    const Layer &prev = pyramid.back();
    if (prev.w < 32 || prev.h < 32) break;
    Layer next = Downsample(prev);
    const long long holes = CountHoles(next);
    if (holes == 0) break;
    // 孔洞占比过高时没有足够源区域，停在当前层
    if (holes * 100 > static_cast<long long>(next.w) * next.h * 88) break;
    // 更粗的一层如果连一个合法源补丁都没有，就不能再往下建：
    // 此时遮罩在小图里已经占满可用内部区域（孔洞半径 + 补丁半径超过半宽），
    // 继续建只会得到一个无法初始化的层，直接停在当前层
    BuildAux(next, r);
    if (next.srcList.empty()) break;
    pyramid.push_back(std::move(next));
  }
  result.levels = static_cast<int>(pyramid.size());

  Rng rng(params.seed);
  const int top = static_cast<int>(pyramid.size()) - 1;

  for (int level = top; level >= 0; --level) {
    Layer &layer = pyramid[level];
    BuildAux(layer, r);
    if (layer.srcList.empty()) {
      throw std::runtime_error(layer.srcRegion.empty()
                                   ? "遮罩覆盖范围过大，找不到可用的源区域"
                                   : "参考区域内找不到完整可用的样本，请扩大参考区域（蓝色）");
    }

    if (level == top) {
      DiffuseFill(layer);
      RandomInitNNF(layer, rng);
    } else {
      Layer &coarse = pyramid[level + 1];
      InitHoleFromCoarse(layer, coarse);
      UpsampleNNF(layer, coarse, r, rng);
      coarse = Layer();  // 上一层用完即释放，降低峰值内存
    }

    // 最粗层多迭代几次，细层可以少一些
    const int iterations =
        (level == top) ? params.iterations : std::max(2, params.iterations - 1);
    for (int it = 0; it < iterations; ++it) {
      SearchOnce(layer, r, rng);
      Vote(layer, r, params);
    }
  }

  Layer &fine = pyramid[0];
  std::vector<float> distance;
  if (params.feather > 0) FeatherDistance(fine, distance);

  for (int ly = padT; ly < padT + roiH; ++ly) {
    for (int lx = padL; lx < padL + roiW; ++lx) {
      const size_t li = static_cast<size_t>(ly) * fine.w + lx;
      if (fine.weight[li] <= 0.0f) continue;

      float alpha = 1.0f;
      if (!fine.mask[li]) {
        if (params.feather <= 0) continue;
        alpha = 1.0f - distance[li] / static_cast<float>(params.feather);
        alpha = std::max(0.0f, std::min(1.0f, alpha));
        alpha = alpha * alpha * (3.0f - 2.0f * alpha);  // smoothstep
      }
      if (alpha <= 0.0f) continue;

      const int gx = rx0 + lx - padL;
      const int gy = ry0 + ly - padT;
      uint8_t *dst = &result.rgba[(static_cast<size_t>(gy) * width + gx) * 4];
      const float inv = 1.0f / fine.weight[li];
      for (int c = 0; c < 3; ++c) {
        const float filled = fine.acc[li * 3 + c] * inv;
        const float mixed = dst[c] * (1.0f - alpha) + filled * alpha;
        dst[c] = ClampByte(mixed);
      }
    }
  }

  result.elapsedMs =
      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
  return result;
}

class InpaintWorker : public Napi::AsyncWorker {
 public:
  InpaintWorker(Napi::Env env, std::vector<uint8_t> rgba, int width, int height,
                std::vector<uint8_t> mask, std::vector<uint8_t> sourceMask, Params params,
                Napi::Promise::Deferred deferred)
      : Napi::AsyncWorker(env),
        rgba_(std::move(rgba)),
        width_(width),
        height_(height),
        mask_(std::move(mask)),
        sourceMask_(std::move(sourceMask)),
        params_(params),
        deferred_(deferred) {}

  void Execute() override {
    try {
      result_ = RunInpaint(rgba_, width_, height_, mask_, sourceMask_, params_);
    } catch (const std::exception &e) {
      SetError(e.what());
    } catch (...) {
      SetError("内容识别填充失败：未知错误");
    }
  }

  void OnOK() override {
    Napi::Env env = Env();
    Napi::HandleScope scope(env);

    Napi::Object out = Napi::Object::New(env);
    out.Set("data", Napi::Buffer<uint8_t>::Copy(env, result_.rgba.data(), result_.rgba.size()));
    out.Set("width", Napi::Number::New(env, result_.width));
    out.Set("height", Napi::Number::New(env, result_.height));

    Napi::Object roi = Napi::Object::New(env);
    roi.Set("x", Napi::Number::New(env, result_.roiX));
    roi.Set("y", Napi::Number::New(env, result_.roiY));
    roi.Set("width", Napi::Number::New(env, result_.roiW));
    roi.Set("height", Napi::Number::New(env, result_.roiH));
    out.Set("roi", roi);

    Napi::Object stats = Napi::Object::New(env);
    stats.Set("holePixels", Napi::Number::New(env, static_cast<double>(result_.holePixels)));
    stats.Set("levels", Napi::Number::New(env, result_.levels));
    stats.Set("patch", Napi::Number::New(env, params_.patch));
    stats.Set("iterations", Napi::Number::New(env, params_.iterations));
    stats.Set("sigma", Napi::Number::New(env, params_.sigma));
    stats.Set("colorAdapt", Napi::Boolean::New(env, params_.colorAdapt));
    stats.Set("sourceRestricted", Napi::Boolean::New(env, !sourceMask_.empty()));
    stats.Set("elapsedMs", Napi::Number::New(env, result_.elapsedMs));
    out.Set("stats", stats);

    deferred_.Resolve(out);
  }

  void OnError(const Napi::Error &error) override { deferred_.Reject(error.Value()); }

 private:
  std::vector<uint8_t> rgba_;
  int width_ = 0;
  int height_ = 0;
  std::vector<uint8_t> mask_;
  std::vector<uint8_t> sourceMask_;
  Params params_;
  Napi::Promise::Deferred deferred_;
  InpaintResult result_;
};

int IntOption(const Napi::Object &options, const char *name, int fallback) {
  if (!options.Has(name)) return fallback;
  const Napi::Value value = options.Get(name);
  if (!value.IsNumber()) return fallback;
  return value.As<Napi::Number>().Int32Value();
}

Napi::Value Inpaint(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 4) {
    throw Napi::TypeError::New(
        env, "inpaint(rgba, width, height, mask, options): 需要 4 个参数");
  }
  if (!info[0].IsTypedArray()) {
    throw Napi::TypeError::New(env, "rgba 必须为 Uint8Array 或 Buffer");
  }
  if (!info[1].IsNumber() || !info[2].IsNumber()) {
    throw Napi::TypeError::New(env, "width / height 必须为数字");
  }
  if (!info[3].IsTypedArray()) {
    throw Napi::TypeError::New(env, "mask 必须为 Uint8Array 或 Buffer");
  }

  const Napi::Uint8Array rgba = info[0].As<Napi::Uint8Array>();
  const Napi::Uint8Array mask = info[3].As<Napi::Uint8Array>();
  const int width = info[1].As<Napi::Number>().Int32Value();
  const int height = info[2].As<Napi::Number>().Int32Value();

  if (width <= 0 || height <= 0) {
    throw Napi::RangeError::New(env, "width / height 必须为正整数");
  }

  const size_t pixelCount = static_cast<size_t>(width) * static_cast<size_t>(height);
  const size_t neededRgba = pixelCount * 4;
  if (rgba.ByteLength() < neededRgba) {
    throw Napi::RangeError::New(env, "rgba 长度不足（需要 width*height*4 字节）");
  }
  if (mask.ByteLength() < pixelCount) {
    throw Napi::RangeError::New(env, "mask 长度不足（需要 width*height 字节）");
  }

  Params params;
  std::vector<uint8_t> sourceCopy;
  if (info.Length() > 4 && info[4].IsObject()) {
    const Napi::Object options = info[4].As<Napi::Object>();
    params.patch = IntOption(options, "patch", params.patch);
    params.iterations = IntOption(options, "iterations", params.iterations);
    params.maxLevels = IntOption(options, "maxLevels", params.maxLevels);
    params.feather = IntOption(options, "feather", params.feather);
    if (options.Has("sigma") && options.Get("sigma").IsNumber()) {
      params.sigma = static_cast<float>(options.Get("sigma").As<Napi::Number>().DoubleValue());
    }
    if (options.Has("colorAdapt") && options.Get("colorAdapt").IsBoolean()) {
      params.colorAdapt = options.Get("colorAdapt").As<Napi::Boolean>().Value();
    }
    // 用户涂抹的参考区域（蓝色）：提供后源补丁必须完全落在其中
    if (options.Has("source") && options.Get("source").IsTypedArray()) {
      const Napi::Uint8Array source = options.Get("source").As<Napi::Uint8Array>();
      if (source.ByteLength() < pixelCount) {
        throw Napi::RangeError::New(env, "source 参考遮罩长度不足（需要 width*height 字节）");
      }
      sourceCopy.assign(source.Data(), source.Data() + pixelCount);
    }
    const int seed = IntOption(options, "seed", static_cast<int>(params.seed));
    params.seed = static_cast<uint32_t>(seed);
  }

  params.patch = ClampInt(params.patch, 3, 15);
  if (params.patch % 2 == 0) {
    params.patch = params.patch > 3 ? params.patch - 1 : params.patch + 1;
  }
  params.iterations = ClampInt(params.iterations, 1, 20);
  params.maxLevels = ClampInt(params.maxLevels, 1, 8);
  params.feather = ClampInt(params.feather, 0, 8);
  params.sigma = std::max(1.0f, std::min(255.0f, params.sigma));

  std::vector<uint8_t> rgbaCopy(rgba.Data(), rgba.Data() + neededRgba);
  std::vector<uint8_t> maskCopy(mask.Data(), mask.Data() + pixelCount);

  Napi::Promise::Deferred deferred = Napi::Promise::Deferred::New(env);
  InpaintWorker *worker =
      new InpaintWorker(env, std::move(rgbaCopy), width, height, std::move(maskCopy),
                        std::move(sourceCopy), params, deferred);
  worker->Queue();
  return deferred.Promise();
}

Napi::Value Version(const Napi::CallbackInfo &info) {
  return Napi::String::New(info.Env(), "1.0.0-patchmatch");
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("inpaint", Napi::Function::New(env, Inpaint, "inpaint"));
  exports.Set("version", Napi::Function::New(env, Version, "version"));
  return exports;
}

}  // namespace

NODE_API_MODULE(picsee_inpaint, Init)
