/** Pixels of the unread badge for the Windows taskbar overlay (16 × 16 logical px). */

const LOGICAL_SIZE = 16;
const BACKGROUND = "#c42b1c";
const FOREGROUND = "#ffffff";

/** Exact up to 99; three digits do not fit the overlay. */
export function badgeLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export interface BadgeImage {
  rgba: number[];
  size: number;
}

export function drawBadge(count: number, scale = window.devicePixelRatio || 1): BadgeImage {
  const size = Math.min(64, Math.max(LOGICAL_SIZE, Math.round(LOGICAL_SIZE * scale)));
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D canvas for the taskbar badge");

  const label = badgeLabel(count);
  // Height of the badge and of the digits as a share of the overlay.
  const [height, font] = label.length === 1 ? [1, 0.8] : label.length === 2 ? [1, 0.72] : [0.8, 0.6];

  const h = Math.round(size * height);
  ctx.fillStyle = BACKGROUND;
  ctx.beginPath();
  ctx.roundRect(0, size - h, size, h, label.length === 3 ? h * 0.35 : h / 2);
  ctx.fill();

  ctx.fillStyle = FOREGROUND;
  ctx.font = `700 ${Math.round(size * font)}px "Segoe UI", Arial, sans-serif`;
  if (label.length > 1) ctx.letterSpacing = `${-size * 0.03}px`;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const m = ctx.measureText(label);
  const inkWidth = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
  const inkHeight = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  // Squeeze the text rather than let it touch the edge.
  const squeeze = Math.min(1, (size * 0.88) / inkWidth);
  const y = Math.round(size - h / 2 + inkHeight / 2 - m.actualBoundingBoxDescent);
  ctx.translate((size - inkWidth * squeeze) / 2, y);
  ctx.scale(squeeze, 1);
  ctx.fillText(label, m.actualBoundingBoxLeft, 0);

  return { rgba: Array.from(ctx.getImageData(0, 0, size, size).data), size };
}
