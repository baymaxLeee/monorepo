import { backgroundAnsi, type Component, foregroundAnsi, mixColors, rgbColor, type TUI } from "#tui";

import { theme } from "../theme/theme.ts";

const WIDE_GREETING = [
  "█ █ █▀▀ █   █   █▀█   ▀█▀   ▄▀▄ █▄ ▄█",
  "█▀█ █▀  █   █   █ █    █    █▀█ █ ▀ █",
  "▀ ▀ ▀▀▀ ▀▀▀ ▀▀▀ ▀▀▀   ▀▀▀   ▀ ▀ ▀   ▀",
];
const WIDE_WORDMARK = [
  "███████▄  ▄██████▄  ███   ███  ███▄   ▄███  ▄██████▄  ███   ███",
  "███  ███  ███  ███   ███ ███   █████ █████  ███  ███   ▀██▄██▀ ",
  "███████▄  ████████    ▀███▀    ███ ▀█▀ ███  ████████     ███   ",
  "███  ███  ███  ███     ███     ███     ███  ███  ███   ▄██▀██▄ ",
  "███████▀  ███  ███     ███     ███     ███  ███  ███  ███   ███",
];
const WORDMARK = [
  "██▀▀█▄ ▄█▀▀█▄ ██  ██ ██▄ ▄██ ▄█▀▀█▄ ██  ██",
  "██▄▄█▀ ██▄▄██  ▀██▀  ██▀█▀██ ██▄▄██  ▀██▀ ",
  "██  ██ ██  ██   ██   ██   ██ ██  ██ ▄█▀▀█▄",
  "▀▀▀▀▀  ▀▀  ▀▀   ▀▀   ▀▀   ▀▀ ▀▀  ▀▀ ▀▀  ▀▀",
];
const COMPACT_WORDMARK = ["█▀▄ ▄▀▄ █ █ █▄ ▄█ ▄▀▄ █ █", "█▀▄ █▀█  █  █ ▀ █ █▀█ ▄▀▄", "▀▀  ▀ ▀  ▀  ▀   ▀ ▀ ▀ ▀ ▀"];
const GREETING = ["HELLO I AM"];
const FRAME_MS = 1000 / 60;
const DURATION_SECONDS = 2.2;
const RESET = "\x1b[0m";

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Quintic smoothstep. */
function smooth(value: number): number {
  const t = clamp01(value);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

// Each half block is one square pixel. Sample the rounded surfaces at three times that
// resolution so the eyes, fingertips and face line stay visible as the head tilts.
const SAMPLES = 3;
const AREA = SAMPLES * SAMPLES;
const SHADES = 32;

function portrait(size: number, time: number): Uint16Array {
  const side = size * SAMPLES;
  const scale = side / 100;
  const pixels = new Uint8Array(side * side);
  const light = theme.appearance === "light";
  const enter = smooth(time / 0.72);
  const nod = Math.sin(Math.PI * smooth((time - 0.42) / 0.92));
  const offset = 24 * (1 - enter) - 1.6 * nod;

  // Orthographic view. Paint back to front, lighting each ellipsoid by its surface normal.
  const oval = (x: number, y: number, rx: number, ry: number, tilt = 0, shade = 0) => {
    const cos = Math.cos(tilt);
    const sin = Math.sin(tilt);
    const cx = x + offset;
    const radius = Math.max(rx, ry);
    const x0 = Math.max(0, Math.floor((cx - radius) * scale));
    const x1 = Math.min(side, Math.ceil((cx + radius) * scale));
    const y0 = Math.max(0, Math.floor((y - radius) * scale));
    const y1 = Math.min(side, Math.ceil((y + radius) * scale));
    for (let row = y0; row < y1; row++) {
      const dy = (row + 0.5) / scale - y;
      for (let col = x0; col < x1; col++) {
        const dx = (col + 0.5) / scale - cx;
        const u = (dx * cos + dy * sin) / rx;
        const v = (dy * cos - dx * sin) / ry;
        const z2 = 1 - u * u - v * v;
        if (z2 <= 0) continue;
        const nx = u * cos - v * sin;
        const ny = u * sin + v * cos;
        const z = Math.sqrt(z2);
        const diffuse = 0.26 * nx - 0.48 * ny + 0.74 * z;
        const rim = (light ? 0.56 : 0.27) * (1 - z) ** 3;
        pixels[row * side + col] = 1 + Math.round((SHADES - 2) * clamp01(0.59 + 0.48 * diffuse - rim - shade));
      }
    }
  };

  // Torso and chest port.
  oval(110, 96, 70, 82, 0.18, 0.06);
  oval(94, 41, 7.5, 5.8, -0.32, 0.32);
  oval(94, 40.5, 6.7, 5.1, -0.32, 0.07);
  const tilt = -0.23 - 0.34 * enter - 0.14 * nod;
  const headX = 46 + 8 * (1 - enter);
  const headY = 30 + 2.5 * nod;
  oval(headX, headY, 27, 20, tilt);
  const blink = Math.sin(Math.PI * smooth((time - 1.22) / 0.21));
  const eyeY = headY - 0.5;
  oval(headX, eyeY, 14, 1.2, tilt, 1);
  for (const sign of [-1, 1]) {
    oval(headX + sign * 11 * Math.cos(tilt), eyeY + sign * 11 * Math.sin(tilt), 3.7, 3.7 - 2.6 * blink, tilt, 1);
  }

  // Forearm lifts at the elbow. The palm, thumb and fingers rotate about the wrist.
  const lift = smooth((time - 0.1) / 0.76);
  const wave = clamp01((time - 0.57) / 1.48);
  const swing = Math.sin(4 * Math.PI * wave) * Math.sin(Math.PI * wave);
  const arm = -0.36 + 1.1 * lift + 0.045 * swing;
  const elbowX = 68,
    elbowY = 122;
  const wristX = elbowX - 52 * Math.cos(arm);
  const wristY = elbowY - 52 * Math.sin(arm);
  oval((elbowX + wristX) / 2, (elbowY + wristY) / 2, 37, 15, arm, 0.08);
  const angle = -0.37 - 0.42 * (1 - lift) + 0.41 * swing;
  const hand = (x: number, y: number, rx: number, ry: number, roll: number, shade: number) =>
    oval(
      wristX + x * Math.cos(angle) - y * Math.sin(angle),
      wristY + y * Math.cos(angle) + x * Math.sin(angle),
      rx,
      ry,
      angle + roll,
      shade,
    );
  hand(-9, -16, 4.4, 10, -0.13, 0.14);
  hand(0, -19, 4.8, 11, 0, 0.08);
  hand(9, -16, 4.5, 10, 0.14, 0.06);
  hand(0, -5, 13.8, 13.5, 0, 0.02);
  hand(12, -7, 5.2, 10, 0.5, 0.03);

  // Store the shade and uncovered sample count together. Partially covered pixels
  // blend with the terminal's own background instead of popping on and off.
  const result = new Uint16Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0;
      let count = 0;
      for (let j = 0; j < SAMPLES; j++) {
        const start = (y * SAMPLES + j) * side + x * SAMPLES;
        for (let i = 0; i < SAMPLES; i++) {
          const shade = pixels[start + i]!;
          if (shade) count++;
          sum += shade;
        }
      }
      if (count) result[y * size + x] = (AREA - count) * SHADES + Math.round(sum / count);
    }
  }
  return result;
}

// Some terminal fonts leave spacing below block glyphs. Fill solid cells with a
// matching background and invert an upper half to paint through the bottom edge.
function lettering(text: string, token: "accent" | "text"): string {
  if (!text) return "";
  if (text === GREETING[0]) return theme.fg(token, theme.bold(text));
  const fill = backgroundAnsi(theme.colors[token], theme.getColorMode());
  return theme.fg(
    token,
    text
      .replace(/█+/g, (run) => fill + run + "\x1b[49m")
      .replace(/▄+/g, (run) => theme.inverse("▀".repeat(run.length))),
  );
}

export class WelcomeAnimation implements Component {
  private readonly startTime = performance.now();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly ansiCache = new Map<number, string>();
  private still?: { width: number; rows: number; lines: readonly string[] };

  constructor(private readonly tui: TUI) {
    this.timer = setInterval(() => {
      if (this.elapsed() >= DURATION_SECONDS) this.finish();
      else this.tui.requestRender();
    }, FRAME_MS);
    this.timer.unref?.();
  }

  get playing(): boolean {
    return this.timer !== undefined;
  }

  private elapsed(): number {
    return (performance.now() - this.startTime) / 1000;
  }

  finish(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.tui.requestRender();
  }

  invalidate(): void {
    this.ansiCache.clear();
    this.still = undefined;
  }

  private ansi(key: number, isBackground: boolean): string {
    const cacheKey = key * 2 + (isBackground ? 1 : 0);
    let value = this.ansiCache.get(cacheKey);
    if (value === undefined) {
      const t = ((key % SHADES) - 1) / (SHADES - 2);
      const neutral = mixColors(rgbColor(0, 0, 0), rgbColor(255, 255, 255), t, "srgb");
      const shade = mixColors(theme.colors.muted, theme.colors.accent, 0.4, "srgb");
      const surface = mixColors(neutral, shade, 0.13 + 0.1 * Math.sin(Math.PI * t), "srgb");
      const uncovered = Math.floor(key / SHADES);
      const color = uncovered ? mixColors(surface, theme.defaultBackground, uncovered / AREA, "srgb") : surface;
      const mode = theme.getColorMode();
      value = isBackground ? backgroundAnsi(color, mode) : foregroundAnsi(color, mode);
      this.ansiCache.set(cacheKey, value);
    }
    return value;
  }

  render(width: number): readonly string[] {
    // Size against the terminal, not the fluctuating viewport height as a draft wraps.
    // Leave six rows for the dock and five for the header hints and spacing.
    const rows = Math.min(36, this.tui.terminal.rows - 11, Math.floor((width - 2) / 4.6));
    if (rows < 7) return [];
    if (this.still?.width === width && this.still.rows === rows) return this.still.lines;
    const size = rows * 2;
    const time = this.timer ? this.elapsed() : DURATION_SECONDS;
    const pixels = portrait(size, time);
    const title = [WIDE_WORDMARK, WORDMARK, COMPACT_WORDMARK].find(
      (mark) => (mark !== WIDE_WORDMARK || rows >= 16) && mark[0]!.length + size + 5 <= width,
    ) ?? ["BAYMAX"];
    const greeting = title === WIDE_WORDMARK ? WIDE_GREETING : GREETING;
    const textWidth = Math.max(greeting[0]!.length, title[0]!.length);
    const gap = Math.min(Math.round(width * 0.08), width - size - textWidth - 2);
    const left = " ".repeat(Math.floor((width - textWidth - gap - size) / 2));
    const top = Math.floor((rows - title.length - greeting.length) / 2);
    const lines: string[] = [];
    for (let row = 0; row < rows; row++) {
      const word = title[row - top - greeting.length];
      const text = word ?? greeting[row - top] ?? "";
      let line = left + lettering(text, word ? "accent" : "text") + " ".repeat(textWidth + gap - text.length);
      let fg = 0;
      let bg = 0;
      for (let col = 0; col < size; col++) {
        const i = 2 * row * size + col;
        const upper = pixels[i]!;
        const lower = pixels[i + size]!;
        const nextFg = upper || lower;
        const nextBg = upper && lower;
        if (bg !== nextBg) line += nextBg ? this.ansi(nextBg, true) : "\x1b[49m";
        if (nextFg && fg !== nextFg) line += this.ansi(nextFg, false);
        line += !upper ? (lower ? theme.inverse("▀") : " ") : upper === lower ? "█" : "▀";
        fg = nextFg;
        bg = nextBg;
      }
      lines.push(line + RESET);
    }
    if (!this.timer) this.still = { width, rows, lines };
    return lines;
  }
}
