/**
 * 预置头像（8 款，emoji + 渐变底色，由 avatarSeed 选取）。
 * 一阶段无头像上传/存储；后续接真实头像 URL 时替换渲染即可。
 */
const AVATARS: Array<{ emoji: string; bg: string }> = [
  { emoji: "🐯", bg: "linear-gradient(135deg,#f7b733,#fc4a1a)" },
  { emoji: "🐼", bg: "linear-gradient(135deg,#43cea2,#185a9d)" },
  { emoji: "🦊", bg: "linear-gradient(135deg,#ff9966,#ff5e62)" },
  { emoji: "🐻", bg: "linear-gradient(135deg,#614385,#516395)" },
  { emoji: "🐨", bg: "linear-gradient(135deg,#36d1dc,#5b86e5)" },
  { emoji: "🦁", bg: "linear-gradient(135deg,#f83600,#f9d423)" },
  { emoji: "🐧", bg: "linear-gradient(135deg,#4776e6,#8e54e9)" },
  { emoji: "🐙", bg: "linear-gradient(135deg,#11998e,#38ef7d)" },
];

export function Avatar({ seed, size = 26 }: { seed?: number; size?: number }) {
  const a = AVATARS[(seed ?? 0) % AVATARS.length]!;
  return (
    <span
      className="avatar"
      style={{ background: a.bg, width: size, height: size, fontSize: size * 0.62, lineHeight: `${size}px` }}
      aria-hidden
    >
      {a.emoji}
    </span>
  );
}
