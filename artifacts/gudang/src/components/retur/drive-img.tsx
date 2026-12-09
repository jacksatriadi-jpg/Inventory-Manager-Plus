// DriveImg: tampilkan foto yang tersimpan di Google Drive Retur.
// Bytes diambil via GET /api/retur/file/:fileId (Bearer), disimpan sebagai
// object URL dalam cache Map level-modul agar thumbnail yang sama tidak diunduh dua kali.
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Loader2, ImageOff, ZoomIn, ZoomOut, Maximize } from "lucide-react";
import { fetchReturFile } from "./shared";

const objectUrlCache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();

function getObjectUrl(fileId: string, endpoint = "/api/retur/file"): Promise<string> {
  const cached = objectUrlCache.get(fileId);
  if (cached) return Promise.resolve(cached);
  const pending = inflight.get(fileId);
  if (pending) return pending;
  const task = fetchReturFile(fileId, endpoint)
    .then(({ bytes, contentType }) => {
      const url = URL.createObjectURL(new Blob([bytes], { type: contentType }));
      objectUrlCache.set(fileId, url);
      inflight.delete(fileId);
      return url;
    })
    .catch((e) => {
      inflight.delete(fileId);
      throw e;
    });
  inflight.set(fileId, task);
  return task;
}

export function DriveImg({ fileId, alt, className, imgClassName, endpoint }: { fileId: string; alt?: string; className?: string; imgClassName?: string; endpoint?: string }) {
  const [url, setUrl] = useState<string | null>(() => objectUrlCache.get(fileId) ?? null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  // Magnify utk SEMUA foto yang dibuka (viewr di DriveImg): skala 1 = pas dialog;
  // >1 = lebar dikalikan, wadah overflow-auto => gulir utk geser. Reset saat dialog ditutup.
  const [scale, setScale] = useState(1);
  const clampZoom = (v: number) => Math.min(6, Math.max(1, Math.round(v * 100) / 100));

  useEffect(() => {
    if (url || failed) return;
    let alive = true;
    getObjectUrl(fileId, endpoint ?? "/api/retur/file")
      .then((u) => { if (alive) setUrl(u); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [fileId, url, failed]);

  if (failed) {
    return (
      <div className={`${className ?? "h-14 w-14"} flex items-center justify-center rounded border border-dashed border-muted-foreground/40 text-muted-foreground`}>
        <ImageOff className="h-4 w-4" />
      </div>
    );
  }
  if (!url) {
    return (
      <div className={`${className ?? "h-14 w-14"} flex items-center justify-center rounded border bg-muted`}>
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    );
  }
  return (
    <>
      <button type="button" onClick={() => { setScale(1); setOpen(true); }} title="Klik untuk memperbesar" className="block">
        <img src={url} alt={alt ?? "Foto retur"} className={`${imgClassName ?? `${className ?? "h-14 w-14"} object-cover`} rounded border cursor-zoom-in`} />
      </button>
      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setScale(1); }}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="text-sm">{alt ?? "Foto retur"}</DialogTitle>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" disabled={scale <= 1} onClick={() => setScale(clampZoom(scale / 1.4))} aria-label="Perkecil foto">
              <ZoomOut className="h-4 w-4" />
            </Button>
            <Button size="sm" variant="outline" disabled={scale >= 6} onClick={() => setScale(clampZoom(scale * 1.4))} aria-label="Perbesar foto">
              <ZoomIn className="h-4 w-4" />
            </Button>
            <Button size="sm" variant="ghost" disabled={scale === 1} onClick={() => setScale(1)} aria-label="Reset zoom">
              <Maximize className="h-4 w-4" /> Sesuaikan
            </Button>
            <span className="text-xs text-muted-foreground tabular-nums">{Math.round(scale * 100)}%</span>
          </div>
          {/* dvh bukan vh: di Chrome mobile vh = viewport tanpa address bar sehingga konten
              lebih tinggi dari layar yang terlihat dan bagian bawah foto terpotong (Jack, 2026-12-09). */}
          <div className="max-h-[60dvh] overflow-auto rounded border bg-muted/30">
            <img
              src={url} alt={alt ?? "Foto retur"}
              onClick={() => setScale(scale > 1 ? 1 : 2.5)}
              className={`block max-w-none ${scale > 1 ? "cursor-zoom-out" : "w-full max-h-[60dvh] object-contain cursor-zoom-in"}`}
              style={scale > 1 ? { width: `${scale * 100}%` } : undefined}
            />
          </div>
          <p className="text-xs text-muted-foreground">Klik foto / tombol + utk memperbesar, lalu gulir utk menggeser.</p>
        </DialogContent>
      </Dialog>
    </>
  );
}
