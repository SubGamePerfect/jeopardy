import { QRCodeSVG } from "qrcode.react";

const QR_SIZE = 120;
const LOGO_SIZE = 30;
// Transparent placeholder: the library only clears ("excavates") the centre modules; the styled logo is overlaid.
const CLEAR_PIXEL = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

// All-caps URL keeps the QR in alphanumeric mode, which needs fewer modules.
export function joinQrUrl(roomCode: string) {
  return `${window.location.origin}/J/${roomCode}`.toUpperCase();
}

// Pinned to the top-left corner of the room-code card; the parent must be `relative`.
export function JoinQR({ roomCode }: { roomCode: string }) {
  return (
    <div className="absolute -top-24 -left-32 z-20 -rotate-12">
      <div className="absolute -inset-1 bg-linear-to-r from-secondary via-gold to-tertiary rounded-2xl blur opacity-30" />
      <div className="relative bg-[#22103a] border border-outline-variant/20 rounded-2xl p-3 flex flex-col items-center gap-2 neon-border-glow">
        {/* Dark modules on a light tile keep the code scannable in theme colors. */}
        <div className="relative rounded-xl bg-gold p-1.5 shadow-[0_0_24px_rgba(255,254,172,0.25)]">
          <QRCodeSVG
            value={joinQrUrl(roomCode)}
            size={QR_SIZE}
            level="Q"
            marginSize={1}
            fgColor="#150629"
            bgColor="#fffeac"
            title={`Join room ${roomCode}`}
            imageSettings={{ src: CLEAR_PIXEL, width: LOGO_SIZE, height: LOGO_SIZE, excavate: true }}
          />
          <div
            aria-hidden
            className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex items-center justify-center rounded-md bg-navy font-display font-black italic text-gold text-sm leading-none tracking-tighter"
            style={{ width: LOGO_SIZE - 4, height: LOGO_SIZE - 4 }}
          >
            J!
          </div>
        </div>
        <span className="font-display text-[10px] font-black uppercase tracking-[0.3em] text-secondary">
          Scan to join
        </span>
      </div>
    </div>
  );
}
