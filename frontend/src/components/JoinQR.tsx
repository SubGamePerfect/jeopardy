import { QRCodeSVG } from "qrcode.react";

// Pinned to the top-left corner of the room-code card; the parent must be `relative`.
export function JoinQR({ roomCode }: { roomCode: string }) {
  const joinUrl = `${window.location.origin}/play?room=${encodeURIComponent(roomCode)}`;
  return (
    <div className="absolute -top-14 -left-28 z-20 -rotate-12">
      <div className="absolute -inset-1 bg-linear-to-r from-secondary via-gold to-tertiary rounded-2xl blur opacity-30" />
      <div className="relative bg-[#22103a] border border-outline-variant/20 rounded-2xl p-3 flex flex-col items-center gap-2 neon-border-glow">
        {/* Dark modules on a light tile keep the code scannable in theme colors. */}
        <div className="rounded-xl bg-gold p-1.5 shadow-[0_0_24px_rgba(255,254,172,0.25)]">
          <QRCodeSVG
            value={joinUrl}
            size={112}
            level="M"
            marginSize={1}
            fgColor="#150629"
            bgColor="#fffeac"
            title={`Join room ${roomCode}`}
          />
        </div>
        <span className="font-display text-[10px] font-black uppercase tracking-[0.3em] text-secondary">
          Scan to join
        </span>
      </div>
    </div>
  );
}
