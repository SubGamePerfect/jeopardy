import { QRCodeSVG } from "qrcode.react";

export function JoinQR({ roomCode }: { roomCode: string }) {
  const joinUrl = `${window.location.origin}/play?room=${encodeURIComponent(roomCode)}`;
  return (
    <div className="fixed bottom-8 right-8 z-20 rotate-3">
      <div className="absolute -inset-1 bg-linear-to-r from-secondary via-gold to-tertiary rounded-2xl blur opacity-30" />
      <div className="relative bg-[#22103a] border border-outline-variant/20 rounded-2xl p-4 flex flex-col items-center gap-3 neon-border-glow">
        <span className="font-display text-xs font-black uppercase tracking-[0.3em] text-secondary">
          Scan to join
        </span>
        {/* Dark modules on a light tile keep the code scannable in theme colors. */}
        <div className="rounded-xl bg-gold p-2 shadow-[0_0_24px_rgba(255,254,172,0.25)]">
          <QRCodeSVG
            value={joinUrl}
            size={128}
            level="M"
            marginSize={1}
            fgColor="#150629"
            bgColor="#fffeac"
            title={`Join room ${roomCode}`}
          />
        </div>
        <p className="text-center text-[11px] leading-tight text-on-surface-variant">
          or go to
          <br />
          <span className="font-bold text-gold">{window.location.host}/tv</span>
        </p>
      </div>
    </div>
  );
}
