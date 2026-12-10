// Tab RIWAYAT: gudang = semua dokumen selesai + Export Excel/PDF/koreksi/hapus.
// Pengawas/vendor non-gudang = HANYA dokumen miliknya sendiri (backend otomatis memfilter
// pengawas_id), termasuk yang masih menunggu verifikasi, dengan aksi terbatas Cetak Formulir.
// sepenuhnya CLIENT-SIDE (exceljs + jspdf). Bytes foto diambil via GET /api/retur/file/:fileId.
// Master dapat mengoreksi hasil verifikasi (PUT /api/retur/:id/verify-items) dan menghapus
// dokumen (DELETE /api/retur/:id) — tombol aksi per baris + dialog konfirmasi hapus.
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { useLocation, useSearch } from "wouter";
import * as exceljsNs from "exceljs";
// d.ts exceljs memakai named exports tetapi Vite pre-bundel build UMD-nya, jadi anggota
// modul bisa berada di bawah `default`; bundel boundary ini diberi tipe sekali di sini.
type ExcelJsModule = typeof exceljsNs & { default?: typeof exceljsNs };
const exceljsModule = exceljsNs as ExcelJsModule;
const ExcelJS = exceljsModule.default ?? exceljsModule;
import { jsPDF } from "jspdf";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction,
} from "@/components/ui/alert-dialog";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { useAuth } from "@/lib/auth";
import { Ban, Camera, CheckCircle2, ClipboardList, Download, Eye, FileSpreadsheet, FileText, FileUp, ImagePlus, Loader2, Paperclip, Pencil, Printer, QrCode, Search, Stamp, Trash2 } from "lucide-react";
import { DriveImg } from "./drive-img";
import { buildFormWorkbook, buildMultiFormWorkbook, formFilename, type FormWorkbookEntry } from "./form-xlsx";
import { generateTugStikerHtml, printTugStiker } from "@/lib/print-label";
import type { FormDefinition } from "./shared";
import {
  hasilDisplay, ReturDetail, ReturDokumen, ReturTemplateItem,
  KEPUTUSAN_BADGE, KEPUTUSAN_LABEL, Keputusan,
  authHeaders, downloadBlob, fetchReturFile, fmtTanggal, isReturGudang, notifyReturChanged, readFileCompressed, returApi,
} from "./shared";

interface DocFiles {
  detail: ReturDetail;
  files: Map<string, { bytes: ArrayBuffer; contentType: string }>;
}

const fileExt = (contentType: string): "png" | "jpeg" => (contentType.includes("png") ? "png" : "jpeg");

// Tanggal lokal utk stiker QR: dd/mm/yyyy tercetak + YYYY-MM-DD di payload QR.
const tglLokal = (iso: string): { ddmmYYYY: string; isoDate: string } => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return { ddmmYYYY: `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`, isoDate: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` };
};

const bytesToBase64 = (bytes: ArrayBuffer): string => {
  const view = new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < view.length; i += 8192) bin += String.fromCharCode(...view.subarray(i, i + 8192));
  return btoa(bin);
};

// Petakan key form_data ke label manusia (dari definisi form); fallback = key mentah.
const formFieldLabel = (def: FormDefinition | null, key: string): string => {
  if (!def) return key;
  const all = [...(def.fields.left ?? []), ...(def.fields.right ?? [])];
  const f = all.find((x) => x.key === key);
  return f?.label ?? key;
};

export function RiwayatTab() {
  const [editDoc, setEditDoc] = useState<ReturDokumen | null>(null);
  const { toast } = useToast();
  const [docs, setDocs] = useState<ReturDokumen[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [listError, setListError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<"excel" | "pdf" | "form" | null>(null);
  const [q, setQ] = useState("");
  const [keputusanF, setKeputusanF] = useState<"semua" | Keputusan>("semua");
  // Filter pengawas (khusus view gudang): 0 = semua. Daftar sumber diambil sekali dari API.
  const [pengawasF, setPengawasF] = useState<number>(0);
  const [pengawasList, setPengawasList] = useState<{ id: number; username: string }[]>([]);
  const { user } = useAuth();
  const gudangView = isReturGudang(user);
  // Koreksi & Hapus mengikuti gerbang backend requireGudang: master ATAU menuAccess "retur:gudang".
  const canDelete = gudangView;
  const [toDelete, setToDelete] = useState<ReturDokumen | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toReject, setToReject] = useState<ReturDokumen | null>(null);
  const [rejectAlasan, setRejectAlasan] = useState("");
  const [rejecting, setRejecting] = useState(false);
  // Nomor Inspeksi PER MATERIAL — hanya master, diisi setelah verifikasi selesai.
  const isMaster = user?.role === "master";
  // Unggah ulang foto TUG10 (tandatangan lengkap) — pembuat dokumen atau master.
  const tug10ReuploadTarget = useRef<number | null>(null);
  const tug10ReuploadCamRef = useRef<HTMLInputElement | null>(null); // ambil langsung dari kamera device
  // BA Inspeksi: verifikator upload PDF kapan saja; pengawas unduh hanya bila TUG DIPARAF.
  const baFileRef = useRef<HTMLInputElement | null>(null);
  const [baBusy, setBaBusy] = useState(false);
  const [baProgress, setBaProgress] = useState<string | null>(null);
  const tug10ReuploadInputRef = useRef<HTMLInputElement | null>(null);
  const [tug10Busy, setTug10Busy] = useState<number | null>(null);
  // Lihat angka/isian yang diinput di form (form_data per unit) — dialog on-demand.
  const [viewDoc, setViewDoc] = useState<ReturDokumen | null>(null);
  const [viewData, setViewData] = useState<{ detail: ReturDetail | null; def: FormDefinition | null } | null>(null);
  const [viewLoading, setViewLoading] = useState(false);
  const [toInspeksi, setToInspeksi] = useState<ReturDokumen | null>(null);
  const [inspeksiValues, setInspeksiValues] = useState<Record<number, string>>({});
  const [savingInspeksi, setSavingInspeksi] = useState(false);
  // Filter status utk alur dua-tahap: 'intake' = dokumen baru foto TUG.10 + nomor (belum dilengkapi).
  // Default tetap seperti dulu (gudang = selesai; pengawas = semua miliknya — intake ikut tampil).
  // Tautan /retur?tab=riwayat&status=intake (habis simpan intake di tab Buat) menyiapkan filter ini.
  const locationQuery = useSearch();
  const [, setLocation] = useLocation();
  const [statusF, setStatusF] = useState<"" | "intake">(() =>
    new URLSearchParams(locationQuery).get("status") === "intake" ? "intake" : "",
  );
  const [stikerDoc, setStikerDoc] = useState<ReturDokumen | null>(null);

  const openInspeksi = (d: ReturDokumen) => {
    // Inisialisasi nilai dari setiap material dokumen (fallback data lama tanpa junction rows).
    const mats = d.materials ?? (d.materialId != null ? [{ id: d.materialId, name: d.materialName ?? "-", jumlahUnit: null, nomorInspeksi: d.nomorInspeksi ?? null }] : []);
    const vals: Record<number, string> = {};
    for (const m of mats) vals[m.id] = m.nomorInspeksi ?? "";
    setInspeksiValues(vals);
    setToInspeksi(d);
  };

  // Filter server-side; q didebounce 300 ms. Gudang hanya melihat dokumen selesai;
// vendor/pengawas melihat semua dokumen miliknya (pending+selesai) supaya formulir
// bisa langsung dicetak setelah dokumen disimpan.
  const handleReject = async (mode: "koreksi" | "hapus") => {
    if (!toReject || !rejectAlasan.trim()) return;
    setRejecting(true);
    try {
      await returApi(`/${toReject.id}/tolak-verifikasi`, { method: "POST", body: JSON.stringify({ alasan: rejectAlasan.trim(), mode }) });
      toast(mode === "koreksi"
        ? { title: "Ditolak untuk koreksi", description: `Dokumen #${toReject.id} dikembalikan ke pengawas untuk diperbaiki; alasan dikirim sebagai notifikasi.` }
        : { title: "Verifikasi ditolak", description: `Dokumen #${toReject.id} dihapus; alasan dikirim ke notifikasi pengawas & gudang.` });
      setToReject(null); setRejectAlasan("");
      notifyReturChanged(); loadDocs();
    } catch (e) {
      toast({ title: "Gagal menolak verifikasi", description: (e as Error).message, variant: "destructive" });
    } finally { setRejecting(false); }
  };

  const handleSaveInspeksi = async () => {
    if (!toInspeksi) return;
    setSavingInspeksi(true);
    try {
      const mats = toInspeksi.materials ?? (toInspeksi.materialId != null ? [{ id: toInspeksi.materialId, name: toInspeksi.materialName ?? "-", jumlahUnit: null, nomorInspeksi: toInspeksi.nomorInspeksi ?? null }] : []);
      const payload = {
        materials: mats.map((m) => ({ materialId: m.id, nomorInspeksi: (inspeksiValues[m.id] ?? "").trim() })),
      };
      await returApi(`/${toInspeksi.id}/inspeksi`, { method: "PUT", body: JSON.stringify(payload) });
      const hasAny = mats.some((m) => (inspeksiValues[m.id] ?? "").trim());
      toast({ title: hasAny ? "Nomor inspeksi tersimpan" : "Nomor inspeksi dikosongkan", description: `Dokumen #${toInspeksi.id}.` });
      setToInspeksi(null); setInspeksiValues({});
      loadDocs();
    } catch (e) {
      toast({ title: "Gagal menyimpan nomor inspeksi", description: (e as Error).message, variant: "destructive" });
    } finally { setSavingInspeksi(false); }
  };

  // Toggle "TUG.10 sudah diparaf petugas gudang" — penanda material sudah dicek & difoto,
  // dan pengawas vendor diminta segera melengkapi isian form retur.
  const toggleParaf = async (d: ReturDokumen) => {
    try {
      const r = await returApi<{ ok: boolean; parafGudang: boolean }>(`/${d.id}/paraf`, {
        method: "PUT",
        body: JSON.stringify({ on: !d.parafGudang }),
      });
      setDocs((prev) => prev.map((x) => (x.id === d.id ? { ...x, parafGudang: r.parafGudang } : x)));
      toast({
        title: r.parafGudang ? `TUG.10 dokumen #${d.id} ditandai DIPARAF` : `Tanda paraf dokumen #${d.id} dihapus`,
        description: r.parafGudang ? "Notifikasi terkirim ke pengawas: mohon lengkapi isian form." : undefined,
      });
    } catch (e) {
      toast({ title: "Gagal mengubah status paraf", description: (e as Error).message, variant: "destructive" });
    }
  };

  useEffect(() => {
    if (!gudangView) return;
    returApi<{ id: number; username: string }[]>(`/pengawas`)
      .then((l) => setPengawasList(l))
      .catch(() => { /* filter tetap tersedia tanpa daftar — biarkan senyap */ });
  }, [gudangView]);

  const loadDocs = useCallback(() => {
    const params = new URLSearchParams();
    if (statusF === "intake") params.set("status", "intake");
    else if (gudangView) params.set("status", "completed");
    if (q.trim()) params.set("q", q.trim());
    if (keputusanF !== "semua") params.set("keputusan", keputusanF);
    if (pengawasF) params.set("pengawas", String(pengawasF));
    returApi<ReturDokumen[]>(`?${params.toString()}`)
      .then((d) => {
        setDocs(d);
        setListError(null);
        // Checkbox: hanya id yang masih tampil di daftar yang tetap terpilih (mencegah "terpilih" hantu).
        setSelected((prev) => new Set([...prev].filter((id) => d.some((x) => x.id === id))));
      })
      .catch((e) => {
        setListError((e as Error).message);
        toast({ title: "Gagal memuat riwayat", description: (e as Error).message, variant: "destructive" });
      })
      .finally(() => setLoading(false));
  }, [q, keputusanF, pengawasF, gudangView, statusF, toast]);

  useEffect(() => {
    const t = setTimeout(loadDocs, 300);
    return () => clearTimeout(t);
  }, [loadDocs]);

  // Unggah ulang foto TUG10 — file dipilih → kompres → PUT /retur/:id/tug10 → refresh list.
  const onTug10ReuploadFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    const docId = tug10ReuploadTarget.current;
    if (!file || docId === null) return;
    setTug10Busy(docId);
    try {
      const dataUrl = await readFileCompressed(file);
      // PENTING: returApi sudah mem-prefix "/api/retur" — path TIDAK boleh mulai "/retur/"
      // (double prefix => /api/retur/retur/... => 404 "Permintaan gagal (404)").
      await returApi<{ ok: boolean; tug10FileId: string; tug10Link: string | null }>(`/${docId}/tug10`, {
        method: "PUT",
        body: JSON.stringify({ tug10: dataUrl }),
      });
      loadDocs();
      toast({ title: `TUG10 dokumen #${docId} diganti`, description: "Berkas kini memakai foto TUG10 terbaru (tandatangan lengkap)." });
    } catch (err) {
      toast({ title: "Gagal mengganti foto TUG10", description: (err as Error).message, variant: "destructive" });
    } finally {
      setTug10Busy(null);
    }
  };

  // Pembuat dokumen (view pengawas = semua miliknya) ATAU master boleh unggah ulang TUG10.
  const canReuploadTug10 = (d: ReturDokumen): boolean =>
    !gudangView || isMaster || d.pengawasId === user?.id;

  // Buka dialog isian form: ambil detail (form_data per unit) + definisi form (label).
  // CATATAN: returApi sudah me-prefix "/api/retur", jadi path TIDAK boleh mulai dgn "/retur".
  const onViewForm = async (d: ReturDokumen) => {
    setViewDoc(d);
    setViewData(null);
    setViewLoading(true);
    try {
      const detail = await returApi<ReturDetail>(`/${d.id}`);
      let def: FormDefinition | null = null;
      try {
        const fd = await returApi<{ formKey: string | null; definition: FormDefinition | null; samplingEnabled: boolean }>(`/form-def/${d.materialId}`);
        def = fd.definition ?? null;
      } catch { def = null; }
      setViewData({ detail, def });
    } catch (err) {
      toast({ title: "Gagal memuat isian form", description: (err as Error).message, variant: "destructive" });
      setViewDoc(null);
    } finally {
      setViewLoading(false);
    }
  };

  const toggle = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleDelete = async () => {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await returApi(`/${toDelete.id}`, { method: "DELETE" });
      toast({ title: `Dokumen #${toDelete.id} dihapus`, description: "Data DB dan foto di Google Drive ikut dihapus." });
      setToDelete(null);
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(toDelete.id);
        return next;
      });
      notifyReturChanged();
      loadDocs();
    } catch (e) {
      toast({ title: "Gagal menghapus dokumen", description: (e as Error).message, variant: "destructive" });
    } finally {
      setDeleting(false);
    }
  };
  const toggleAll = () => {
    setSelected((prev) => prev.size === docs.length ? new Set<number>() : new Set(docs.map((d) => d.id)));
  };

  const gather = async (ids: number[]): Promise<DocFiles[]> => {
    const out: DocFiles[] = [];
    for (const id of ids) {
      const detail = await returApi<ReturDetail>(`/${id}`);
      const fileIds = new Set<string>([
        detail.tug10FileId,
        ...detail.units.flatMap((u) => u.items.map((i) => i.fotoFileId)),
      ].filter((x): x is string => x !== null));
      const files = new Map<string, { bytes: ArrayBuffer; contentType: string }>();
      await Promise.all([...fileIds].map(async (fid) => {
        try {
          files.set(fid, await fetchReturFile(fid));
        } catch {
          // foto gagal diunduh dari Drive — diekspor dengan catatan, bukan menggagalkan seluruh dokumen
        }
      }));
      out.push({ detail, files });
    }
    return out;
  };

  const exportNames = (ids: number[], ext: string) =>
    ids.length === 1 ? `retur-${ids[0]}.${ext}` : `retur-${ids.length}-dokumen.${ext}`;

  const exportExcel = async () => {
    const ids = docs.filter((d) => selected.has(d.id)).map((d) => d.id);
    if (ids.length === 0) { toast({ title: "Pilih minimal satu dokumen", variant: "destructive" }); return; }
    setExporting("excel");
    try {
      const items = await gather(ids);
      const wb = new ExcelJS.Workbook();
      wb.creator = "Gudang Pemaron";
      for (const { detail, files } of items) {
        const ws = wb.addWorksheet(`Retur ${detail.id}`);
        ws.columns = [{ width: 40 }, { width: 18 }, { width: 34 }, { width: 18 }, { width: 34 }];
        let r = 1;
        ws.getCell(r, 1).value = `RETUR MATERIAL #${detail.id}`;
        ws.getCell(r, 1).font = { bold: true, size: 14 };
        r += 2;
        const info: [string, string][] = [
          ["Tanggal", fmtTanggal(detail.createdAt)],
          ["Material", (detail.materials?.length ?? 0) > 1 ? (detail.materials as { name: string }[]).map((m) => m.name).join(", ") : (detail.materialName ?? "-")],
          ["Pengawas", detail.pengawasName ?? "-"],
          ["Gudang", detail.gudangName ?? "-"],
          ["Status", "Selesai diverifikasi"],
          ...(detail.materials ?? []).map((m) => [`Nomor Inspeksi — ${m.name}`, m.nomorInspeksi ?? "(belum diisi)"] as [string, string]),
          ["Catatan", detail.catatan ?? "-"],
          ["Catatan Gudang", detail.gudangCatatan ?? "-"],
        ];
        if (detail.jumlahUnit && detail.jumlahUnit !== detail.units.length) {
          info.splice(4, 0, ["Jumlah Unit", `${detail.jumlahUnit} unit — diperiksa ${detail.units.length} unit contoh (sampling)`]);
        }
        if (detail.lampiran?.length) {
          info.push(["Lampiran", detail.lampiran.map((l) => l.name).join(", ")]);
        }
        for (const [k, v] of info) {
          ws.getCell(r, 1).value = k;
          ws.getCell(r, 1).font = { bold: true };
          ws.getCell(r, 2).value = v;
          r += 1;
        }
        r += 2;
        for (const u of detail.units) {
          ws.getCell(r, 1).value = `Unit ${u.label}${u.sn ? ` — No. Inspeksi unit (data lama): ${u.sn}` : ""} — Keputusan: ${u.keputusan ? KEPUTUSAN_LABEL[u.keputusan] : "-"}`;
          ws.getCell(r, 1).font = { bold: true };
          r += 1;
          const header = ws.getRow(r);
          header.values = ["Komponen", "Hasil Pengawas", "Catatan Pengawas", "Hasil Gudang", "Catatan Gudang"];
          header.font = { bold: true };
          header.eachCell((c) => {
            c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8E8E8" } };
          });
          r += 1;
          const labels: string[] = [];
          for (const it of u.items) if (!labels.includes(it.itemLabel)) labels.push(it.itemLabel);
          for (const label of labels) {
            const pw = u.items.find((i) => i.stage === "pengawas" && i.itemLabel === label);
            const gw = u.items.find((i) => i.stage === "gudang" && i.itemLabel === label);
            ws.getRow(r).values = [
              label,
              pw ? hasilDisplay(pw.hasil) : "-",
              pw?.catatan ?? "",
              gw ? hasilDisplay(gw.hasil) : "-",
              gw?.catatan ?? "",
            ];
            r += 1;
          }
          r += 1;
          // Foto: 2 per baris grid; 150x110px ≈ 6 baris tinggi sel.
          let col = 1;
          for (const it of u.items) {
            if (!it.fotoFileId) continue; // komponen tanpa kewajiban foto: tidak ada yang diekspor
            ws.getCell(r, col).value = `${it.stage} — ${it.itemLabel}`;
            ws.getCell(r, col).font = { size: 9, italic: true };
            const f = files.get(it.fotoFileId);
            if (f) {
              const imageId = wb.addImage({ base64: bytesToBase64(f.bytes), extension: fileExt(f.contentType) });
              ws.addImage(imageId, { tl: { col: col - 1, row: r }, ext: { width: 150, height: 110 } });
            } else {
              ws.getCell(r + 1, col).value = "(foto gagal diunduh)";
            }
            if (col === 1) {
              col = 4;
            } else {
              col = 1;
              r += 7;
            }
          }
          if (col === 4) r += 7;
          r += 2;
        }
      }
      const buf = await wb.xlsx.writeBuffer();
      downloadBlob(
        new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
        exportNames(ids, "xlsx"),
      );
      toast({ title: `Excel ${ids.length} dokumen terunduh` });
    } catch (e) {
      toast({ title: "Gagal membuat Excel", description: (e as Error).message, variant: "destructive" });
    } finally {
      setExporting(null);
    }
  };

  const exportPdf = async () => {
    const ids = docs.filter((d) => selected.has(d.id)).map((d) => d.id);
    if (ids.length === 0) { toast({ title: "Pilih minimal satu dokumen", variant: "destructive" }); return; }
    setExporting("pdf");
    try {
      const items = await gather(ids);
      const doc = new jsPDF({ unit: "mm", format: "a4" });
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const margin = 12;
      let y = margin;
      const ensure = (h: number) => {
        if (y + h > pageH - margin) { doc.addPage(); y = margin; }
      };

      for (let di = 0; di < items.length; di++) {
        const { detail, files } = items[di];
        if (di > 0) { doc.addPage(); y = margin; }

        doc.setFont("helvetica", "bold"); doc.setFontSize(14);
        doc.text(`RETUR MATERIAL #${detail.id}`, margin, y); y += 7;
        doc.setFontSize(9); doc.setFont("helvetica", "normal");
        const info: [string, string][] = [
          ["Tanggal", fmtTanggal(detail.createdAt)],
          ["Material", (detail.materials?.length ?? 0) > 1 ? (detail.materials as { name: string }[]).map((m) => m.name).join(", ") : (detail.materialName ?? "-")],
          ["Status", "Selesai diverifikasi"],
          ...(detail.materials ?? []).map((m) => [`Nomor Inspeksi — ${m.name}`, m.nomorInspeksi ?? "(belum diisi)"] as [string, string]),
          ["Pengawas", detail.pengawasName ?? "-"],
          ["Gudang", detail.gudangName ?? "-"],
        ];
        if (detail.jumlahUnit && detail.jumlahUnit !== detail.units.length) {
          info.push(["Jumlah Unit", `${detail.jumlahUnit} unit — diperiksa ${detail.units.length} unit contoh (sampling)`]);
        }
        if (detail.lampiran?.length) {
          info.push(["Lampiran", detail.lampiran.map((l) => l.name).join(", ")]);
        }
        for (const [k, v] of info) {
          ensure(5);
          doc.setFont("helvetica", "bold"); doc.text(`${k}:`, margin, y);
          doc.setFont("helvetica", "normal"); doc.text(v, margin + 32, y);
          y += 5;
        }
        for (const [k, v] of [["Catatan", detail.catatan ?? "-"], ["Catatan Gudang", detail.gudangCatatan ?? "-"]] as [string, string][]) {
          doc.setFont("helvetica", "bold"); doc.text(`${k}:`, margin, y); y += 4.5;
          doc.setFont("helvetica", "normal"); doc.setFontSize(8);
          for (const ln of doc.splitTextToSize(v, pageW - 2 * margin)) {
            ensure(4.5);
            doc.text(ln, margin, y); y += 4;
          }
          doc.setFontSize(9);
          y += 1.5;
        }

        const tug10 = files.get(detail.tug10FileId);
        if (tug10) {
          const dim = await measureImage(tug10.bytes);
          let w = Math.min(170, pageW - 2 * margin);
          let h = (w * dim.h) / dim.w;
          if (h > 110) { h = 110; w = (h * dim.w) / dim.h; }
          ensure(h + 4);
          doc.addImage(new Uint8Array(tug10.bytes), fileExt(tug10.contentType).toUpperCase(), (pageW - w) / 2, y, w, h);
          y += h + 6;
        } else {
          doc.setFontSize(8); doc.text("(foto TUG10 gagal diunduh)", margin, y); y += 6;
        }

        for (const u of detail.units) {
          ensure(14);
          doc.setFont("helvetica", "bold"); doc.setFontSize(11);
          doc.text(`Unit ${u.label}${u.sn ? ` — No. Inspeksi unit (data lama): ${u.sn}` : ""} — Keputusan: ${u.keputusan ? KEPUTUSAN_LABEL[u.keputusan] : "-"}`, margin, y); y += 5;
          doc.setFontSize(8);
          const colW = [52, 24, 40, 24, 46];
          const colX = [margin];
          for (let i = 1; i < colW.length; i++) colX.push(colX[i - 1] + colW[i - 1]);
          const headers = ["Komponen", "Hasil Pengawas", "Catatan", "Hasil Gudang", "Catatan"];
          const drawRow = (cells: string[], bold: boolean) => {
            const split = cells.map((c, i) => doc.splitTextToSize(c, colW[i] - 2));
            const lines = Math.max(...split.map((s) => s.length), 1);
            ensure(lines * 4 + 2);
            doc.setFont("helvetica", bold ? "bold" : "normal");
            split.forEach((s, i) => doc.text(s, colX[i], y));
            y += lines * 4 + 1;
            doc.setLineWidth(0.1); doc.line(margin, y - 1.5, pageW - margin, y - 1.5);
          };
          drawRow(headers, true);
          const labels: string[] = [];
          for (const it of u.items) if (!labels.includes(it.itemLabel)) labels.push(it.itemLabel);
          for (const label of labels) {
            const pw = u.items.find((i) => i.stage === "pengawas" && i.itemLabel === label);
            const gw = u.items.find((i) => i.stage === "gudang" && i.itemLabel === label);
            drawRow([
              label,
              pw ? hasilDisplay(pw.hasil) : "-",
              pw?.catatan ?? "",
              gw ? hasilDisplay(gw.hasil) : "-",
              gw?.catatan ?? "",
            ], false);
          }
          y += 2;
          // Foto grid 2 kolom ±45mm, tiap foto berlabel stage+item.
          const photos = u.items.filter((it) => it.fotoFileId !== null).map((it) => ({ label: `${it.stage} — ${it.itemLabel}`, fileId: it.fotoFileId as string }));
          for (let p = 0; p < photos.length; p += 2) {
            const pair = photos.slice(p, p + 2);
            const dims = await Promise.all(pair.map((ph) => {
              const f = files.get(ph.fileId);
              return f ? measureImage(f.bytes) : null;
            }));
            const heights = dims.map((d) => (d ? Math.min(45, (45 * d.h) / d.w) : 8));
            ensure(8 + Math.max(...heights) + 2);
            pair.forEach((ph, i) => {
              const x = margin + i * 50;
              doc.setFont("helvetica", "italic"); doc.setFontSize(7);
              doc.text(ph.label, x, y);
              const f = files.get(ph.fileId);
              if (f && dims[i]) {
                const h = heights[i];
                doc.addImage(new Uint8Array(f.bytes), fileExt(f.contentType).toUpperCase(), x, y + 1.5, 45, h);
              } else {
                doc.text("(gagal)", x, y + 5);
              }
            });
            y += 1.5 + Math.max(...heights) + 2.5;
          }
          y += 3;
        }
      }

      downloadBlob(doc.output("blob"), exportNames(ids, "pdf"));
      toast({ title: `PDF ${ids.length} dokumen terunduh` });
    } catch (e) {
      toast({ title: "Gagal membuat PDF", description: (e as Error).message, variant: "destructive" });
    } finally {
      setExporting(null);
    }
  };

  // Cetak Formulir: .xlsx per dokumen, 1 sheet per unit, layout = contoh Formulir 01-A..01-O
  // dengan hasil ceklist & data material terisi. Material tanpa assignment formulir dilewati dgn toast.
  const printFormulir = async () => {
    const ids = docs.filter((d) => selected.has(d.id)).map((d) => d.id);
    if (ids.length === 0) { toast({ title: "Pilih minimal satu dokumen", variant: "destructive" }); return; }
    setExporting("form");
    try {
      const entries: FormWorkbookEntry[] = [];
      const skipped: string[] = [];
      for (const id of ids) {
        const detail = await returApi<ReturDetail>(`/${id}`);
        // Multi-material: ambil definisi formulir tiap material yang punya unit di dokumen ini.
        const matIds = Array.from(new Set(detail.units.map((u) => u.materialId ?? detail.materialId).filter((x): x is number => x != null)));
        const defsByMaterial: Record<number, FormDefinition> = {};
        for (const mid of matIds) {
          try {
            const fd = await returApi<{ formKey: string | null; definition: FormDefinition | null }>(`/form-def/${mid}`);
            if (fd.formKey && fd.definition) defsByMaterial[mid] = fd.definition;
          } catch { /* material tanpa assignment formulir */ }
        }
        const def = matIds.map((m) => defsByMaterial[m]).find((x) => x) ?? null;
        if (!def) { skipped.push(`#${id} (${detail.materials?.map((m) => m.name).join(", ") ?? (detail.materialName ?? "-")})`); continue; }
        entries.push({ def, detail, defsByMaterial });
      }
      if (entries.length === 1) {
        const { def, detail, defsByMaterial } = entries[0];
        const wb = buildFormWorkbook(def, detail, defsByMaterial);
        const buf = await wb.xlsx.writeBuffer();
        downloadBlob(
          new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
          formFilename(detail),
        );
      } else if (entries.length > 1) {
        // Banyak dokumen terpilih: SATU file Excel berisi sheet per material/dokumen.
        const wb = buildMultiFormWorkbook(entries);
        const buf = await wb.xlsx.writeBuffer();
        const tgl = new Date().toISOString().slice(0, 10);
        downloadBlob(
          new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
          `Formulir-Inspeksi-${entries.length}Dok-${tgl}.xlsx`,
        );
      }
      const ok = entries.length;
      if (ok > 0) toast({ title: `${ok} formulir inspeksi terunduh${ok > 1 ? " dalam 1 file Excel (sheet per material)" : ""}` });
      if (skipped.length > 0) {
        toast({ title: "Beberapa dokumen dilewati", description: `Belum ada template formulir: ${skipped.join("; ")} — assign material ke formulir di tab Pengaturan.`, variant: "destructive" });
      }
    } catch (e) {
      toast({ title: "Gagal mencetak formulir", description: (e as Error).message, variant: "destructive" });
    } finally {
      setExporting(null);
    }
  };

  // ── BA INSPEKSI: verifikator (gudang) upload PDF kapan saja; pengawas unduh hanya bila TUG DIPARAF ──
  const uploadBaInspeksi = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    const ids = docs.filter((d) => selected.has(d.id)).map((d) => d.id);
    if (ids.length === 0) return;
    const pdfs = files.filter((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name));
    if (pdfs.length === 0) { toast({ title: "Pilih file PDF", description: "BA Inspeksi harus berformat PDF.", variant: "destructive" }); return; }
    // Tanpa batas jumlah file. File ≤70MB sekali jalan; >70MB OTOMATIS chunked (resumable)
    // agar tiap request <100MB (limit Cloudflare proxy; base64 menggembungkan +33%).
    const BA_SMALL_MAX = 70 * 1024 * 1024;
    const BA_CHUNK_SIZE = 40 * 1024 * 1024;
    const readFileDataUrl = (blob: Blob): Promise<string> => new Promise((resolve, reject) => {
      const rd = new FileReader();
      rd.onload = () => resolve(String(rd.result));
      rd.onerror = () => reject(new Error("Gagal membaca file"));
      rd.readAsDataURL(blob);
    });
    const uploadBaChunked = async (f: File, docId: number) => {
      const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      const total = Math.ceil(f.size / BA_CHUNK_SIZE);
      for (let i = 0; i < total; i++) {
        const slice = f.slice(i * BA_CHUNK_SIZE, Math.min((i + 1) * BA_CHUNK_SIZE, f.size), "application/pdf");
        const dataUrl = await readFileDataUrl(slice);
        setBaProgress(`Mengunggah ${f.name} — bagian ${i + 1}/${total}`);
        await returApi(`/${docId}/ba-inspeksi/chunk`, {
          method: "POST",
          body: JSON.stringify({ uploadId, index: i, total, name: f.name, size: slice.size, dataUrl }),
        });
      }
      setBaProgress(`Menyelesaikan ${f.name} (rakit + kirim ke Drive)...`);
      await returApi(`/${docId}/ba-inspeksi/finalize`, { method: "POST", body: JSON.stringify({ uploadId, name: f.name, total }) });
    };
    const small = pdfs.filter((f) => f.size <= BA_SMALL_MAX);
    const large = pdfs.filter((f) => f.size > BA_SMALL_MAX);
    const payload = await Promise.all(small.map(async (f) => ({ name: f.name, dataUrl: await readFileDataUrl(f) })));
    setBaBusy(true);
    setBaProgress(null);
    let ok = 0;
    for (const id of ids) {
      try {
        if (payload.length > 0) {
          await returApi(`/${id}/ba-inspeksi`, { method: "POST", body: JSON.stringify({ files: payload }) });
        }
        for (const f of large) await uploadBaChunked(f, id);
        ok++;
      } catch (err) {
        toast({ title: `Gagal upload BA ke dokumen #${id}`, description: (err as Error).message, variant: "destructive" });
      }
    }
    setBaBusy(false);
    setBaProgress(null);
    if (ok > 0) {
      toast({ title: `BA Inspeksi terunggah ke ${ok} dokumen`, description: pdfs.length > 1 ? `${pdfs.length} file per dokumen.` : undefined });
      notifyReturChanged(); loadDocs();
    }
  };
  const downloadBaInspeksi = () => {
    const chosen = docs.filter((d) => selected.has(d.id));
    const eligible = chosen.filter((d) => d.parafGudang && (d.baInspeksi?.length ?? 0) > 0);
    if (eligible.length === 0) {
      toast({ title: "Belum ada BA Inspeksi yang bisa diunduh",
        description: "Dokumen harus sudah ditandai TUG DIPARAF dan BA sudah diunggah verifikator.", variant: "destructive" });
      return;
    }
    let n = 0;
    let gagal = 0;
    for (const d of eligible) {
      for (const f of d.baInspeksi ?? []) {
        // Stream lewat API kami (bukan link drive.google.com) — tanpa login Google,
        // dan nama file asli dipaksa lewat Content-Disposition server.
        void (async () => {
          try {
            const resp = await fetch(`/api/retur/${d.id}/ba-inspeksi/download?fileId=${encodeURIComponent(f.fileId)}`, {
              headers: authHeaders(),
            });
            if (!resp.ok) { gagal++; return; }
            const blob = await resp.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = f.name || `BA-Inspeksi-${d.id}.pdf`;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 30_000);
          } catch { gagal++; }
        })();
        n++;
      }
    }
    toast({ title: `Mengunduh ${n} BA Inspeksi dari ${eligible.length} dokumen` });
  };

  return (
    <>
    <input ref={baFileRef} type="file" accept="application/pdf,.pdf" multiple className="hidden" onChange={uploadBaInspeksi} />
    {baProgress && (
      <p className="text-xs text-muted-foreground flex items-center gap-2 mb-2">
        <Loader2 className="h-3 w-3 animate-spin" /> {baProgress}
      </p>
    )}
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <CardTitle className="text-base flex items-center gap-2"><CheckCircle2 className="h-4 w-4 shrink-0" /> {gudangView ? `Dokumen selesai (${docs.length})` : `Dokumen retur saya (${docs.length})`}</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          {gudangView && (
            <>
              <Button size="sm" variant="outline" onClick={() => baFileRef.current?.click()}
                disabled={baBusy || exporting !== null || selected.size === 0} title="Unggah PDF Berita Acara Inspeksi ke dokumen terpilih (boleh banyak file, satu per material)">
                {baBusy ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <FileUp className="h-4 w-4 mr-2" />}
                Upload BA Inspeksi
              </Button>
              <Button size="sm" variant="outline" onClick={exportExcel} disabled={exporting !== null || selected.size === 0}>
                {exporting === "excel" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <FileSpreadsheet className="h-4 w-4 mr-2" />}
                Export Excel
              </Button>
              <Button size="sm" variant="outline" onClick={exportPdf} disabled={exporting !== null || selected.size === 0}>
                {exporting === "pdf" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <FileText className="h-4 w-4 mr-2" />}
                Export PDF
              </Button>
            </>
          )}
          <Button size="sm" variant="secondary" onClick={printFormulir} disabled={exporting !== null || selected.size === 0}>
            {exporting === "form" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Printer className="h-4 w-4 mr-2" />}
            Cetak Formulir
          </Button>
          <Button size="sm" variant="outline" onClick={downloadBaInspeksi} disabled={selected.size === 0} title="Unduh BA Inspeksi dokumen terpilih — hanya untuk dokumen TUG DIPARAF yang BA-nya sudah diunggah">
            <Download className="h-4 w-4 mr-2" />
            Unduh BA Inspeksi
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <div className="relative w-full sm:w-auto">
            <Search className="h-4 w-4 absolute left-2.5 top-2.5 text-muted-foreground pointer-events-none" />
            <Input className="h-8 w-[calc(100%-2px)] sm:w-64 pl-8 text-sm" placeholder="Cari material / no. TUG / inspeksi..." value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {gudangView && (
            <Select value={keputusanF} onValueChange={(v) => setKeputusanF(v as "semua" | Keputusan)} >
              <SelectTrigger className="h-8 w-full md:w-52 text-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="semua">Semua keputusan</SelectItem>
                <SelectItem value="layak_pakai">Layak Pakai (Standby)</SelectItem>
                <SelectItem value="usul_hapus">Tidak Layak Pakai (Usul Hapus)</SelectItem>
              </SelectContent>
            </Select>
          )}
          <Select value={statusF || "all"} onValueChange={(v) => setStatusF(v === "intake" ? "intake" : "")}>
            <SelectTrigger className="h-8 w-full md:w-52 text-sm"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{gudangView ? "Semua dokumen selesai" : "Semua dokumen saya"}</SelectItem>
              <SelectItem value="intake">Intake — belum lengkap</SelectItem>
            </SelectContent>
          </Select>
          {gudangView && (
            <Select value={String(pengawasF)} onValueChange={(v) => setPengawasF(Number(v))}>
              <SelectTrigger className="h-8 w-full md:w-52 text-sm"><SelectValue placeholder="Semua pengawas" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="0">Semua pengawas</SelectItem>
                {pengawasList.map((p) => (
                  <SelectItem key={p.id} value={String(p.id)}>{p.username}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {(q.trim() !== "" || keputusanF !== "semua" || statusF !== "" || pengawasF !== 0) && (
            <Button size="sm" variant="ghost" onClick={() => { setQ(""); setKeputusanF("semua"); setStatusF(""); setPengawasF(0); }}>Reset filter</Button>
          )}
        </div>
        {listError && docs.length > 0 && (
          <p className="text-xs text-destructive mb-2">Gagal memuat data terbaru — tabel masih menampilkan data sebelumnya. ({listError})</p>
        )}
        {loading ? (
          <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Memuat...</p>
        ) : docs.length === 0 ? (
          listError ? (
            <p className="text-sm text-destructive">
              Gagal memuat riwayat: {listError}{" "}
              <button className="underline" onClick={loadDocs}>Coba lagi</button>
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">{q.trim() !== "" || keputusanF !== "semua" || statusF !== "" || pengawasF !== 0 ? "Tidak ada dokumen yang cocok dengan filter." : gudangView ? "Belum ada dokumen retur yang selesai diverifikasi." : 'Belum ada dokumen retur. Buat dokumen pada tab "Buat Retur" — setelah tersimpan, formulir inspeksi bisa dicetak di sini.'}</p>
          )
        ) : (
          <Table className="min-w-[860px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <Checkbox checked={selected.size === docs.length && docs.length > 0} onCheckedChange={toggleAll} aria-label="Pilih semua" />
                </TableHead>
                <TableHead>#</TableHead>
                <TableHead>No. Pengembalian</TableHead>
                <TableHead>Material</TableHead>
                <TableHead className="hidden md:table-cell">Pengawas</TableHead>
                <TableHead className="hidden md:table-cell">Gudang</TableHead>
                <TableHead>Unit</TableHead>
                {gudangView ? <TableHead>Keputusan</TableHead> : <TableHead>Status</TableHead>}
                <TableHead>Selesai</TableHead>
                <TableHead>TUG10</TableHead>
                {canDelete && <TableHead className="w-16">Aksi</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {docs.map((d) => (
                <TableRow key={d.id}>
                  <TableCell>
                    <Checkbox checked={selected.has(d.id)} onCheckedChange={() => toggle(d.id)} aria-label={`Pilih dokumen ${d.id}`} />
                  </TableCell>
                  <TableCell className="font-mono">{d.id}</TableCell>
                  <TableCell className="font-mono text-xs" title={d.catatan || undefined}>
                    {d.catatan || "-"}
                    {d.status === "intake" && (isMaster || d.pengawasId === user?.id) && (
                      <div>
                        <Button size="sm" className="mt-1 h-7 gap-1 text-xs" onClick={() => setLocation(`/retur?tab=buat&dok=${d.id}`)}
                          title="Isi material, unit, dan hasil ceklist untuk dokumen intake ini">
                          <Pencil className="h-3.5 w-3.5" /> Lengkapi Dokumen
                        </Button>
                      </div>
                    )}
                    {d.status === "checked_supervisor" && (isMaster || d.pengawasId === user?.id) && (
                      <div>
                        <Button size="sm" variant="outline" className="mt-1 h-7 gap-1 text-xs" onClick={() => setLocation(`/retur?tab=buat&dok=${d.id}`)}
                          title="Koreksi isian sebelum dokumen diverifikasi gudang">
                          <Pencil className="h-3.5 w-3.5" /> Koreksi
                        </Button>
                      </div>
                    )}
                  </TableCell>
                  <TableCell title={(d.materials ?? []).map((m) => m.name).join(", ")}>{(d.materials?.length ?? 0) > 1 ? `${d.materials![0].name} +${d.materials!.length - 1}` : (d.materialName || <span className="text-xs text-muted-foreground">— belum ada material —</span>)}</TableCell>
                  <TableCell className="hidden md:table-cell">{d.pengawasName ?? "-"}</TableCell>
                  <TableCell className="hidden md:table-cell">{d.gudangName ?? "-"}</TableCell>
                  <TableCell>
                    {d.jumlahUnit && d.jumlahUnit > d.unitCount ? `${d.jumlahUnit} unit (${d.unitCount} sampel)` : d.unitCount}
                    {d.lampiran && d.lampiran.length > 0 && (
                      <a href={d.lampiran[0].webViewLink} target="_blank" rel="noreferrer"
                        title={d.lampiran.length > 1 ? `${d.lampiran.length} lampiran: ${d.lampiran.map((l) => l.name).join(", ")} (klik membuka yang pertama)` : d.lampiran[0].name}
                        className="inline-flex items-center gap-1 ml-2 text-muted-foreground hover:text-foreground">
                        <Paperclip className="h-3.5 w-3.5" />{d.lampiran.length}
                      </a>
                    )}
                  </TableCell>
                  <TableCell>
                    {d.status === "intake"
                      ? <Badge className="bg-amber-100 text-amber-800" title="Baru foto TUG.10 + nomor — isian form belum diisi">Intake — belum lengkap</Badge>
                      : !gudangView
                        ? (d.status === "completed"
                          ? <Badge className="bg-emerald-100 text-emerald-800">Selesai diverifikasi</Badge>
                          : <Badge className="bg-amber-100 text-amber-800">Menunggu verifikasi gudang</Badge>)
                        : d.keputusan
                          ? <Badge className={KEPUTUSAN_BADGE[d.keputusan]}>{KEPUTUSAN_LABEL[d.keputusan]}</Badge>
                          : <span className="text-xs text-muted-foreground">-</span>}
                    {d.status === "checked_supervisor" && d.rejectAlasan && (
                      <div>
                        <Badge className="mt-1 bg-red-100 text-red-800 border border-red-300" title={`Ditolak untuk koreksi oleh gudang: ${d.rejectAlasan}`}>PERLU KOREKSI</Badge>
                      </div>
                    )}
                    {d.parafGudang && (
                      <div>
                        <Badge className="mt-1 bg-emerald-600 text-white hover:bg-emerald-600 border-0" title="TUG.10 sudah diparaf petugas gudang — material sudah dicek dan difoto">TUG DIPARAF</Badge>
                      </div>
                    )}
                    {(d.baInspeksi?.length ?? 0) > 0 && (
                      <div>
                        <Badge className="mt-1 bg-blue-600 text-white hover:bg-blue-600 border-0 text-[10px] px-1.5 py-0" title={`${(d.baInspeksi?.length ?? 0)} file BA Inspeksi sudah diunggah verifikator`}>BA INSPEKSI TERUPLOAD</Badge>
                      </div>
                    )}
                    {d.parafGudang && (d.baInspeksi?.length ?? 0) === 0 && (
                      <div>
                        <Badge className="mt-1 bg-gray-100 text-gray-600 hover:bg-gray-100 border border-gray-300 text-[10px] px-1.5 py-0" title="TUG sudah diparaf tetapi BA Inspeksi belum diunggah oleh verifikator">BA INSPEKSI BELUM</Badge>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {fmtTanggal(d.completedAt)}
                    {isMaster && d.status === "completed" && (d.materials ?? []).some((m) => !m.nomorInspeksi) && (
                      <div>
                        <Badge className="mt-1 bg-amber-100 text-amber-800" title="Klik tombol Nomor Inspeksi pada kolom Aksi untuk mengisi">
                          belum ada No. Inspeksi
                        </Badge>
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {/* Thumbnail proporsional TANPA letterbox: tinggi tetap h-20, lebar ikut
                          rasio asli foto (w-auto). Foto TUG10 riil = portrait (960x1280) — kotak
                          tetap + object-contain menyisakan padding abu → terlihat "mengecil". */}
                      <DriveImg fileId={d.tug10FileId} alt={`TUG10 #${d.id}`} className="h-20 w-16" imgClassName="h-20 w-auto max-w-40 object-scale-down" />
                      {canReuploadTug10(d) && (
                        <>
                        <Button
                          size="sm" variant="ghost" className="h-7 w-7 shrink-0"
                          disabled={tug10Busy === d.id}
                          onClick={() => { tug10ReuploadTarget.current = d.id; tug10ReuploadCamRef.current?.click(); }}
                          aria-label={`Ambil foto TUG10 dokumen ${d.id} dari kamera`}
                          title="Ambil foto TUG10 langsung dari kamera (tandatangan lengkap)"
                        >
                          {tug10Busy === d.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Camera className="h-3.5 w-3.5" />}
                        </Button>
                        <Button
                          size="sm" variant="ghost" className="h-7 w-7 shrink-0"
                          disabled={tug10Busy === d.id}
                          onClick={() => { tug10ReuploadTarget.current = d.id; tug10ReuploadInputRef.current?.click(); }}
                          aria-label={`Unggah ulang foto TUG10 dokumen ${d.id} dari galeri`}
                          title="Pilih foto TUG10 dari galeri device"
                        >
                          <ImagePlus className="h-3.5 w-3.5" />
                        </Button>
                        </>
                      )}
                      <Button
                        size="sm" variant="ghost" className="h-7 w-7 shrink-0"
                        onClick={() => void onViewForm(d)}
                        aria-label={`Lihat isian form dokumen ${d.id}`}
                        title="Lihat angka/isian yang diinput di form"
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        size="sm" variant="ghost" className="h-7 w-7 shrink-0" disabled={!d.catatan}
                        onClick={() => setStikerDoc(d)}
                        aria-label={`Cetak stiker QR dokumen ${d.id}`}
                        title="Cetak stiker QR TUG.10 (60×30 mm — printer SATO)"
                      >
                        <QrCode className="h-3.5 w-3.5" />
                      </Button>
                      {canDelete && (
                        <Button
                          size="sm" variant={d.parafGudang ? "secondary" : "ghost"} className="h-7 w-7 shrink-0"
                          onClick={() => void toggleParaf(d)}
                          aria-label={`Paraf TUG.10 dokumen ${d.id}`}
                          title={d.parafGudang ? "Hapus tanda paraf TUG.10" : "Tandai TUG.10 sudah diparaf petugas gudang (material sudah dicek & difoto)"}
                        >
                          <Stamp className={`h-3.5 w-3.5 ${d.parafGudang ? "text-emerald-600" : ""}`} />
                        </Button>
                      )}
                    </div>
                  </TableCell>
                  {canDelete && (
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <Button size="sm" variant="ghost" onClick={() => setEditDoc(d)} aria-label={`Koreksi hasil verifikasi dokumen ${d.id}`}>
                          <Pencil className="h-4 w-4" />
                        </Button>
                        {isMaster && d.status === "completed" && (
                          <Button size="sm" variant="ghost" onClick={() => openInspeksi(d)} aria-label={`Nomor Inspeksi dokumen ${d.id}`}>
                            <ClipboardList className="h-4 w-4" />
                          </Button>
                        )}
                        {d.status !== "completed" && (
                          <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive"
                            onClick={() => setToReject(d)} aria-label={`Tolak verifikasi dokumen ${d.id}`}>
                            <Ban className="h-4 w-4" />
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive"
                          onClick={() => setToDelete(d)} aria-label={`Hapus dokumen ${d.id}`}>
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {selected.size > 0 && (
          <p className="text-xs text-muted-foreground mt-3 flex items-center gap-1">
            <Download className="h-3 w-3" /> {selected.size} dokumen terpilih — filename: <code>{exportNames(docs.filter((d) => selected.has(d.id)).map((d) => d.id), "pdf|xlsx")}</code>
          </p>
        )}
      </CardContent>
    </Card>
    <AlertDialog open={toDelete !== null} onOpenChange={(open) => { if (!open) setToDelete(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Hapus dokumen retur #{toDelete?.id}?</AlertDialogTitle>
          <AlertDialogDescription>
            Dokumen <b>{(toDelete?.materials?.length ?? 0) > 1 ? (toDelete?.materials as { name: string }[]).map((m) => m.name).join(", ") : toDelete?.materialName}</b> beserta unit, hasil ceklist, dan notifikasinya akan
            dihapus permanen dari database. Foto TUG10 dan foto ceklist di Google Drive juga ikut dihapus.
            Tindakan ini tidak bisa dibatalkan.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Batal</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={handleDelete}>
            {deleting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}Hapus
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <AlertDialog open={toReject !== null} onOpenChange={(open) => { if (!open) { setToReject(null); setRejectAlasan(""); } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Tolak verifikasi dokumen #{toReject?.id}?</AlertDialogTitle>
          <AlertDialogDescription>
            Pilih cara menolak: <b>Tolak untuk Koreksi</b> mengembalikan dokumen ke pengawas untuk
            diperbaiki (dokumen tetap ada di Riwayat); <b>Tolak &amp; Hapus</b> menghapus permanen
            dokumen ini (unit, ceklist, foto, data material, file Drive). Alasan di bawah wajib diisi
            dan dikirim sebagai notifikasi ke pengawas pembuat dokumen dan petugas gudang.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Label className="text-xs font-medium">Alasan penolakan (wajib)</Label>
        <Textarea rows={3} value={rejectAlasan} onChange={(e) => setRejectAlasan(e.target.value)}
          placeholder="Contoh: material tidak sesuai fisik, foto tidak jelas, dokumen salah input..." maxLength={500} />
        <AlertDialogFooter>
          <AlertDialogCancel>Batal</AlertDialogCancel>
          <AlertDialogAction className="bg-amber-600 text-white hover:bg-amber-700"
            disabled={!rejectAlasan.trim() || rejecting} onClick={() => handleReject("koreksi")}>
            {rejecting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}Tolak untuk Koreksi
          </AlertDialogAction>
          <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={!rejectAlasan.trim() || rejecting} onClick={() => handleReject("hapus")}>
            {rejecting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}Tolak &amp; Hapus
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <AlertDialog open={toInspeksi !== null} onOpenChange={(open) => { if (!open) { setToInspeksi(null); setInspeksiValues({}); } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Nomor Inspeksi dokumen #{toInspeksi?.id}</AlertDialogTitle>
          <AlertDialogDescription>
            Nomor inspeksi per material — hanya admin yang mengisi, setelah verifikasi selesai.
            Nilai ini yang tampil pada hasil Export Excel/PDF (Cetak Formulir tidak menampilkan nomor inspeksi).
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3">
          {(toInspeksi?.materials ?? [{ id: toInspeksi?.materialId ?? 0, name: toInspeksi?.materialName ?? "", jumlahUnit: null, nomorInspeksi: toInspeksi?.nomorInspeksi ?? null }]).map((m) => (
            <div key={m.id} className="space-y-1">
              <Label className="text-xs font-medium">{m.name}</Label>
              <Input value={inspeksiValues[m.id] ?? ""} onChange={(e) => setInspeksiValues((v) => ({ ...v, [m.id]: e.target.value }))}
                placeholder="mis. INS/2026/00123" maxLength={100} />
            </div>
          ))}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Batal</AlertDialogCancel>
          <AlertDialogAction disabled={savingInspeksi} onClick={(e) => { e.preventDefault(); void handleSaveInspeksi(); }}>
            {savingInspeksi ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}Simpan
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <EditVerifyDialog
      doc={editDoc}
      onClose={(saved) => { setEditDoc(null); if (saved) { notifyReturChanged(); loadDocs(); } }}
    />
    {/* Input tersembunyi — unggah ulang foto TUG10: langsung dari kamera (capture) atau galeri. */}
    <input
      ref={tug10ReuploadCamRef}
      type="file"
      accept="image/*"
      capture="environment"
      className="hidden"
      onChange={(e) => void onTug10ReuploadFile(e)}
    />
    <input
      ref={tug10ReuploadInputRef}
      type="file"
      accept="image/*"
      className="hidden"
      onChange={(e) => void onTug10ReuploadFile(e)}
    />
    {/* Dialog isian form — angka/isian yang diinput di form, per unit. */}
    <Dialog open={!!viewDoc} onOpenChange={(o) => { if (!o) { setViewDoc(null); setViewData(null); } }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-sm">Isian Form — Dokumen #{viewDoc?.id}</DialogTitle>
          <DialogDescription>{viewDoc?.materialName}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between rounded-md bg-muted/50 px-3 py-2 text-sm">
          <span className="text-muted-foreground">Nomor Pengembalian</span>
          <span className="font-mono font-semibold">{viewDoc?.catatan || "-"}</span>
        </div>
        {viewLoading ? (
          <div className="flex items-center justify-center py-10"><Loader2 className="h-5 w-5 animate-spin" /></div>
        ) : viewData?.detail ? (
          (() => {
            const unitsWithForm = viewData.detail.units.filter((u) => u.formData && Object.keys(u.formData).length > 0);
            return unitsWithForm.length === 0 ? (
              <p className="text-sm text-muted-foreground">Tidak ada isian form pada dokumen ini.</p>
            ) : (
              <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
                {unitsWithForm.map((u) => (
                  <div key={u.id} className="rounded-md border p-3">
                    <p className="mb-2 text-xs font-semibold">{u.label}{u.materialName ? ` — ${u.materialName}` : ""}{u.sn ? ` (SN: ${u.sn})` : ""}</p>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
                      {Object.entries(u.formData!).map(([k, v]) => (
                        <div key={k} className="contents">
                          <dt className="text-muted-foreground">{formFieldLabel(viewData.def, k)}</dt>
                          <dd className="font-medium">{v || "-"}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                ))}
              </div>
            );
          })()
        ) : (
          <p className="text-sm text-muted-foreground">Tidak ada data.</p>
        )}
      </DialogContent>
    </Dialog>
    <TugStikerDialog doc={stikerDoc} onClose={() => setStikerDoc(null)} />
    </>
  );
}

// ─── Dialog cetak stiker QR TUG.10 (60×30 mm — kertas & printer SATO sama dgn Label Sato) ─
// QR = "TUG10:<nomor>&TGL:<YYYY-MM-DD>"; nomor juga bisa dicari via kolom pencarian Riwayat.
function TugStikerDialog({ doc, onClose }: { doc: ReturDokumen | null; onClose: () => void }) {
  const { toast } = useToast();
  const [html, setHtml] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const stikerData = (d: ReturDokumen) => {
    const t = tglLokal(d.createdAt);
    return { nomor: d.catatan ?? "", vendorName: d.pengawasCompany ?? "-", tanggal: t.ddmmYYYY, tglIso: t.isoDate };
  };

  useEffect(() => {
    if (!doc || !doc.catatan) { setHtml(null); return; }
    let alive = true;
    setBusy(true);
    void generateTugStikerHtml(stikerData(doc), true)
      .then((h) => { if (alive) setHtml(h); })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [doc]);

  const cetak = async () => {
    if (!doc?.catatan) return;
    try {
      await printTugStiker(stikerData(doc));
      toast({ title: "Dialog cetak stiker dibuka", description: "Pilih printer SATO CL4NX — kertas 60×30 mm, satu stiker per dokumen." });
    } catch (e) {
      toast({ title: "Gagal membuka dialog cetak", description: (e as Error).message, variant: "destructive" });
    }
  };

  return (
    <Dialog open={doc !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm">Stiker QR TUG.10 — Dokumen #{doc?.id}</DialogTitle>
          <DialogDescription>
            Tempel di material setelah dicetak. Scan QR menampilkan nomor TUG; nomor yang sama bisa
            dicari lewat kolom pencarian tab ini.
          </DialogDescription>
        </DialogHeader>
        {!doc?.catatan ? (
          <p className="text-sm text-muted-foreground">Dokumen ini belum punya nomor TUG.10 — cetak stiker tersedia setelah nomor diisi.</p>
        ) : (
          <>
            <div className="flex flex-col items-center gap-2">
              {busy || !html ? (
                <div className="flex items-center justify-center h-[130px]"><Loader2 className="h-5 w-5 animate-spin" /></div>
              ) : (
                // Pratinjau skala 3.5× (halaman 210×105 px) — hasil cetak asli 60×30 mm.
                <iframe title="Pratinjau stiker QR" srcDoc={html} className="border rounded bg-white" width={220} height={115} />
              )}
              <p className="font-mono text-xs break-all text-center">{doc.catatan}</p>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>Tutup</Button>
              <Button onClick={() => void cetak()} disabled={busy}>
                <Printer className="h-4 w-4 mr-2" /> Cetak Stiker
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ─── Dialog koreksi hasil verifikasi gudang oleh master (PUT /retur/:id/verify-items) ──
interface EditItemForm { hasil: string; catatan: string }
type StageKey = "pengawas" | "gudang";

function EditVerifyDialog({ doc, onClose }: { doc: ReturDokumen | null; onClose: (saved: boolean) => void }) {
  const { toast } = useToast();
  const [detail, setDetail] = useState<ReturDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // opsi per label dari template saat ini; null/absen = bawaan (pilihan = kode ada/hilang/rusak).
  const [cfgByLabel, setCfgByLabel] = useState<Record<string, { options: string[] | null; tipeInput: "opsi" | "teks" }>>({});
  const [forms, setForms] = useState<Record<number, Record<string, Record<StageKey, EditItemForm>>>>({});
  const [jumlah, setJumlah] = useState<Record<number, string>>({});

  useEffect(() => {
    if (!doc) { setDetail(null); return; }
    let alive = true;
    setLoading(true);
    (async () => {
      const d = await returApi<ReturDetail>(`/${doc.id}`);
      let cfg: Record<string, { options: string[] | null; tipeInput: "opsi" | "teks" }> = {};
      try {
        const t = await returApi<{ items: ReturTemplateItem[] }>(`/template/${doc.materialId}`);
        cfg = Object.fromEntries((t.items ?? []).map((i) => [i.label, { options: i.options, tipeInput: i.tipeInput ?? "opsi" }]));
      } catch { /* material tanpa template = opsi bawaan */ }
      if (!alive) return;
      const fs: Record<number, Record<string, Record<StageKey, EditItemForm>>> = {};
      for (const u of d.units) {
        const labels: string[] = [];
        for (const it of u.items) if (!labels.includes(it.itemLabel)) labels.push(it.itemLabel);
        const pick = (stage: StageKey, l: string) => u.items.find((it) => it.stage === stage && it.itemLabel === l);
        fs[u.id] = Object.fromEntries(labels.map((l) => [l, {
          pengawas: { hasil: pick("pengawas", l)?.hasil ?? "", catatan: pick("pengawas", l)?.catatan ?? "" },
          gudang: { hasil: pick("gudang", l)?.hasil ?? "", catatan: pick("gudang", l)?.catatan ?? "" },
        }]));
      }
      const jm: Record<number, string> = {};
      for (const m of d.materials ?? []) jm[m.id] = m.jumlahUnit != null ? String(m.jumlahUnit) : "";
      setDetail(d);
      setCfgByLabel(cfg);
      setForms(fs);
      setJumlah(jm);
    })()
      .catch((e) => { if (alive) toast({ title: "Gagal memuat dokumen", description: (e as Error).message, variant: "destructive" }); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [doc, toast]);

  const choicesFor = (label: string): { value: string; display: string }[] => {
    const opts = cfgByLabel[label]?.options ?? null;
    if (opts) return opts.map((o) => ({ value: o, display: o }));
    return [
      { value: "ada", display: "Lengkap" },
      { value: "hilang", display: "Hilang" },
      { value: "rusak", display: "Rusak" },
    ];
  };

  const setF = (unitId: number, label: string, stage: StageKey, p: Partial<EditItemForm>) =>
    setForms((prev) => ({ ...prev, [unitId]: { ...prev[unitId], [label]: { ...prev[unitId][label], [stage]: { ...prev[unitId][label][stage], ...p } } } }));

  const save = async () => {
    if (!detail) return;
    setSaving(true);
    try {
      await returApi(`/${detail.id}/verify-items`, {
        method: "PUT",
        body: JSON.stringify({
          units: detail.units.map((u) => ({
            unitId: u.id,
            items: Object.entries(forms[u.id] ?? {}).flatMap(([itemLabel, f]) =>
              (["pengawas", "gudang"] as StageKey[]).map((stage) => ({ itemLabel, stage, hasil: f[stage].hasil, catatan: f[stage].catatan }))),
          })),
          materials: (detail.materials ?? []).map((m) => ({ materialId: m.id, jumlahUnit: jumlah[m.id] ? Number(jumlah[m.id]) : null })),
        }),
      });
      toast({ title: `Dokumen #${detail.id} dikoreksi` });
      onClose(true);
    } catch (e) {
      toast({ title: "Gagal mengoreksi hasil", description: (e as Error).message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={doc !== null} onOpenChange={(open) => { if (!open) onClose(false); }}>
      <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-base">Koreksi dokumen — dokumen #{doc?.id}</DialogTitle>
          <DialogDescription className="text-xs">
            {doc?.materialName} — ubah hasil &amp; catatan pengawas maupun gudang, dan jumlah unit. Mengosongkan hasil menghapus baris tsb. Foto, unit, dan disposisi tidak diubah.
          </DialogDescription>
        </DialogHeader>
        {loading || !detail ? (
          <p className="text-sm text-muted-foreground flex items-center gap-2 py-6"><Loader2 className="h-4 w-4 animate-spin" /> Memuat dokumen...</p>
        ) : (
          <div className="space-y-4">
            {(detail.materials ?? []).length > 0 && (
              <div className="space-y-2">
                <div className="text-sm font-medium">Jumlah unit per material</div>
                {(detail.materials ?? []).map((m) => (
                  <div key={m.id} className="flex items-center gap-2 text-xs">
                    <span className="min-w-48">{m.name}{m.code ? ` (${m.code})` : ""}</span>
                    <Input className="h-8 w-24 text-xs" type="number" min={1} placeholder="—" value={jumlah[m.id] ?? ""}
                      onChange={(e) => setJumlah((p) => ({ ...p, [m.id]: e.target.value }))} />
                  </div>
                ))}
              </div>
            )}
            {detail.units.map((u) => (
              <div key={u.id} className="space-y-2">
                <div className="text-sm font-medium">{u.label}{u.sn ? <> — No. Inspeksi <span className="font-mono">{u.sn}</span></> : null}</div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">Komponen</TableHead>
                      <TableHead className="text-xs w-64">Hasil pengawas</TableHead>
                      <TableHead className="text-xs w-64">Hasil gudang</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {Object.entries(forms[u.id] ?? {}).map(([label, f]) => (
                      <TableRow key={label}>
                        <TableCell className="text-xs">{label}</TableCell>
                        {(["pengawas", "gudang"] as StageKey[]).map((stage) => (
                          <TableCell key={stage}>
                            <div className="flex flex-col gap-1">
                              {cfgByLabel[label]?.tipeInput === "teks" ? (
                                <Input className="h-8 text-xs" placeholder="Ketik hasil..." value={f[stage].hasil}
                                  onChange={(e) => setF(u.id, label, stage, { hasil: e.target.value })} />
                              ) : (
                                <Select value={f[stage].hasil || "skip"} onValueChange={(v) => setF(u.id, label, stage, { hasil: v === "skip" ? "" : v })}>
                                  <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="skip">Kosongkan</SelectItem>
                                    {choicesFor(label).map((c) => <SelectItem key={c.value} value={c.value}>{c.display}</SelectItem>)}
                                  </SelectContent>
                                </Select>
                              )}
                              <Input className="h-8 text-xs" placeholder="Catatan" value={f[stage].catatan}
                                onChange={(e) => setF(u.id, label, stage, { catatan: e.target.value })} />
                            </div>
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onClose(false)}>Batal</Button>
          <Button size="sm" onClick={save} disabled={loading || saving || !detail}>
            {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null} Simpan koreksi
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Ukuran natural bytes gambar utk menghitung rasio aspek saat menyisip ke PDF.
const measureImage = (bytes: ArrayBuffer): Promise<{ w: number; h: number }> => {
  const { promise, resolve, reject } = Promise.withResolvers<{ w: number; h: number }>();
  const url = URL.createObjectURL(new Blob([bytes]));
  const img = new Image();
  img.onload = () => { URL.revokeObjectURL(url); resolve({ w: img.naturalWidth || 800, h: img.naturalHeight || 600 }); };
  img.onerror = () => { URL.revokeObjectURL(url); resolve({ w: 800, h: 600 }); };
  img.src = url;
  return promise;
};
