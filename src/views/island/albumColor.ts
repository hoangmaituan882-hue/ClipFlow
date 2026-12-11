// 从专辑封面 Data URL 提取适合纯黑胶囊的高可读点缀色（16×16 离屏采样，零依赖）。
// 过滤过暗/过亮/灰暗像素，挑出饱和度最高的代表色并提亮到适合深底展示的明度。

const DEFAULT_ACCENT = '#ff4560';

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

export function extractAlbumAccent(dataUrl: string | null): Promise<string> {
  if (!dataUrl || typeof document === 'undefined') return Promise.resolve(DEFAULT_ACCENT);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 16;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          resolve(DEFAULT_ACCENT);
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        let bestScore = -1;
        let bestH = 350;
        let bestS = 0.85;
        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3] ?? 0;
          if (a < 180) continue;
          const [h, s, l] = rgbToHsl(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0);
          if (s < 0.24 || l < 0.14 || l > 0.88) continue;
          // 越鲜明且明度接近中间的颜色得分越高
          const score = s * (1 - Math.abs(l - 0.52) * 1.1);
          if (score > bestScore) {
            bestScore = score;
            bestH = h;
            bestS = s;
          }
        }
        if (bestScore < 0.18) {
          resolve(DEFAULT_ACCENT);
          return;
        }
        const sat = Math.round(Math.max(66, Math.min(92, bestS * 100)));
        resolve(`hsl(${Math.round(bestH)} ${sat}% 63%)`);
      } catch {
        resolve(DEFAULT_ACCENT);
      }
    };
    img.onerror = () => resolve(DEFAULT_ACCENT);
    img.src = dataUrl;
  });
}
