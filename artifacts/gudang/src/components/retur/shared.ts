// Shared types, auth fetch helper, dan utilitas untuk modul Retur Material.
import { useEffect, useState } from "react";
// Endpoint: prefix /api/retur, auth Bearer (key localStorage "token", sama dgn lib/auth.tsx).

export interface ReturTemplateItem {
  id: number | null;
  label: string;
  options: string[] | null; // null = opsi bawaan
  tipeInput?: "opsi" | "teks"; // "teks" = input form bebas, bukan pilihan opsi
  fotoWajibPengawas: boolean;
  fotoWajibGudang: boolean;
}

export interface LampiranFile { name: string; fileId: string; webViewLink: string }

// Material utk picker retur: SEMUA kategori termasuk 'retur' (material khusus retur,
// yang disembunyikan /materials dari material master/scan).
export interface ReturMaterial { id: number; code?: string; name: string }
export function useReturMaterials() {
  const [data, setData] = useState<ReturMaterial[] | undefined>(undefined);
  useEffect(() => {
    let live = true;
    returApi<{ materials: { id: number; code: string | null; name: string }[] }>("/materials")
      .then((d) => { if (live) setData(d.materials.map((m) => ({ id: m.id, code: m.code ?? undefined, name: m.name }))); })
      .catch(() => { if (live) setData([]); });
    return () => { live = false; };
  }, []);
  return { data };
}

// Material dalam satu dokumen retur (multi-material); jumlahUnit = deklaratif sampling per material.
// nomorInspeksi = nomor inspeksi per material (diisi master dari Riwayat setelah verifikasi).
export interface ReturDocMaterial { id: number; name: string; code?: string | null; jumlahUnit: number | null; nomorInspeksi?: string | null }

export interface ReturDokumen {
  id: number;
  materialId: number | null; // null pada dokumen intake (belum ada material)
  materialName: string | null;
  materialCode?: string | null; // kode material human-readable (mis. "MCB 3PH 16A") — untuk judul formulir fase
  materials?: ReturDocMaterial[]; // daftar material dokumen (multi-material)
  status: "intake" | "checked_supervisor" | "completed"; // intake = baru foto TUG.10+nomor, belum ada isian
  jumlahUnit: number | null; // mode sampling: total unit deklaratif; unit terisi = sampel
  lampiran: LampiranFile[]; // dokumen lampiran (hanya terisi utk material sampling)
  tug10FileId: string;
  tug10Link: string | null;
  catatan: string | null;
  gudangCatatan: string | null;
  // Legacy kolom dokumen-level (data lama). Nilai CANONICAL sekarang per material: lihat materials[].nomorInspeksi.
  nomorInspeksi?: string | null;
  pengawasId: number;
  pengawasName: string | null;
  pengawasCompany: string | null;
  gudangId: number | null;
  gudangName: string | null;
  gudangCompany: string | null;
  formKey: string | null;
  unitCount: number;
  keputusan: Keputusan | "campur" | null; // ringkasan dokumen: nilai seragam semua unit, 'campur', atau null
  createdAt: string;
  checkedAt: string | null; // null pada dokumen intake
  rejectAlasan?: string | null; // diverifikasi-DITOLAK untuk koreksi oleh gudang
  rejectedAt?: string | null;
  baInspeksi?: LampiranFile[]; // PDF BA Inspeksi dari verifikator; unduh hanya boleh bila parafGudang
  parafGudang?: boolean; // TUG.10 sudah di-paraf petugas gudang (ciri fisik diterima)
  completedAt: string | null;
}

export interface ReturItemCek {
  stage: "pengawas" | "gudang";
  itemLabel: string;
  hasil: string; // kode bawaan 'ada'/'hilang'/'rusak' atau string opsi kustom
  catatan: string | null;
  fotoFileId: string | null; // null = komponen tidak wajib foto
  fotoLink: string | null;
}

export interface ReturUnitDetail {
  id: number;
  label: string;
  materialId?: number; // material milik unit ini (multi-material per dokumen)
  materialName?: string;
  materialCode?: string | null; // kode human-readable (untuk judul formulir fase)
  sn: string | null;
  keputusan: Keputusan | null; // disposisi gudang per unit; null = belum diverifikasi
  formData?: Record<string, string> | null; // isian "A. DATA MATERIAL" utk Cetak Formulir
  formKeputusan?: FormKeputusan | null; // kesimpulan K6/K7/K8 per unit (diisi gudang)
  items: ReturItemCek[];
}

export interface ReturDetail extends ReturDokumen {
  units: ReturUnitDetail[];
  materials?: { id: number; name: string; code: string | null; jumlahUnit: number | null; nomorInspeksi?: string | null }[];
}

// ─── Template Formulir Inspeksi (Cetak Formulir 01-A..01-O) ─────────────────────
// Bentuk definition = persis yang di-seed scripts/seed-retur-forms.mjs ke DB.
export interface FormFieldDef { key: string; label: string; hint?: string; options?: string[] } // options = dropdown (opsi tetap) di tab Buat
export interface FormRowDef {
  no?: string; label: string; persyaratan?: string; ket?: string;
  section?: string; level?: number; parent?: boolean; textValue?: string; satuan?: string;
}
export interface FormSectionDef {
  kode: string; judul: string; colL: string; colR: string; nilaiSatuan?: boolean;
  // Mode tabel ringkas "JUMLAH PEMERIKSAAN" (revisi form kWh/MCB): satu tabel, kolom
  // jumlahCols, baris jumlahRows (label arus fixed; kosong = 1 baris kosong untuk
  // user isi tangan). Tidak ada row checklist item per seksi.
  jumlah?: boolean;
  jumlahCols?: string[];
  jumlahRows?: string[];
}
export interface FormKesimpulanOption { code: string; label: string; meterKey?: string }
export interface FormKesimpulanDef { mode: "coret" | "meter"; options: FormKesimpulanOption[] }
export interface FormDefinition {
  formCode: string;
  title: string;
  intro: string;
  header: { line1: string; line2: string; line3: string };
  signature: { left: string; right: string };
  fields: { left: FormFieldDef[]; right: FormFieldDef[] };
  sections: FormSectionDef[];
  rows: FormRowDef[];
  kesimpulan?: FormKesimpulanDef | null;
  legend?: { mark: string; label: string }[];
  coretNote?: string;
  note?: string;
}
export interface FormKeputusan { code: string; meterLayak?: string; meterTidakLayak?: string }

export interface ReturNotifikasi {
  id: number;
  dokumenId: number | null; // null = dokumen sudah dihapus (mis. penolakan verifikasi)
  message: string;
  createdAt: string;
}

export type Hasil = "ada" | "hilang" | "rusak" | "baik";

export const HASIL_LABEL: Record<Hasil, string> = {
  ada: "Lengkap",
  hilang: "Hilang",
  rusak: "Rusak",
  baik: "Baik",
};

export const HASIL_BADGE: Record<Hasil, string> = {
  ada: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
  baik: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
  hilang: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  rusak: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
};

// Opsi hasil bawaan (2 pilihan); tiap komponen bisa punya opsi kustom (GET /template/:id -> items[].options).
export const DEFAULT_RESULT_OPTIONS = ["Baik", "Rusak"];

// Kode bawaan dipetakan ke labelnya; opsi kustom tampil apa adanya.
export function hasilDisplay(h: string): string {
  return HASIL_LABEL[h as Hasil] ?? h;
}

export function hasilBadgeClass(h: string): string {
  return HASIL_BADGE[h as Hasil] ?? "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300";
}

// Disposisi gudang per unit (wajib dipilih saat verifikasi). 'campur' = ringkasan dokumen
// ber-keputusan beda antar unit — hanya muncul di level dokumen, bukan per unit.
export type Keputusan = "layak_pakai" | "usul_hapus";

export const KEPUTUSAN_LABEL: Record<Keputusan | "campur", string> = {
  layak_pakai: "Layak Pakai (Standby)",
  usul_hapus: "Tidak Layak Pakai (Usul Hapus)",
  campur: "Campur (lihat unit)",
};

export const KEPUTUSAN_BADGE: Record<Keputusan | "campur", string> = {
  layak_pakai: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400",
  usul_hapus: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
  campur: "bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400",
};

// "Retur user": role master ATAU menuAccess mengandung "/retur"/"retur:gudang"
// ATAU menuAccess kosong (user reguler punya semua menu non-admin).
export function isReturUser(user: { role?: string; menuAccess?: unknown } | null | undefined): boolean {
  if (!user) return false;
  if (user.role === "guest") return false;
  if (user.role === "master") return true;
  const ma = menuAccessList(user);
  if (ma.length === 0) return true;
  return ma.includes("/retur") || ma.includes("retur:gudang");
}

// Halaman awal user yang DIASSIGN khusus untuk Retur: non-master, menuAccess eksplisit
// memuat "/retur"/"retur:gudang", dan Dashboard tidak diberikan eksplisit.
// (menuAccess kosong = user reguler semua menu -> tetap Dashboard seperti biasa.)
export function shouldLandOnRetur(user: { role?: string; menuAccess?: unknown } | null | undefined): boolean {
  if (!user) return false;
  if (user.role === "master" || user.role === "guest") return false;
  const ma = menuAccessList(user);
  if (ma.length === 0) return false;
  return (ma.includes("/retur") || ma.includes("retur:gudang")) && !ma.includes("/dashboard");
}

// "Gudang retur": role master ATAU menuAccess mengandung "retur:gudang".
// MenuAccess KOSONG bukan petugas gudang (verifikasi/riwayat khusus penugasan eksplisit).
export function isReturGudang(user: { role?: string; menuAccess?: unknown } | null | undefined): boolean {
  if (!user) return false;
  if (user.role === "guest") return false;
  if (user.role === "master") return true;
  const ma = menuAccessList(user);
  return ma.includes("retur:gudang");
}

const menuAccessList = (user: { menuAccess?: unknown }): string[] =>
  Array.isArray(user.menuAccess) ? user.menuAccess.filter((x): x is string => typeof x === "string") : [];

// Material non-scan (kolom `kategori` dikirim API materials; orval tipe belum memuatnya).
export function isNonScanMaterial(m: unknown): boolean {
  return typeof m === "object" && m !== null && "kategori" in m && m.kategori === "non-scan";
}

export function authHeaders(): Record<string, string> {
  const token = localStorage.getItem("token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Fetch JSON manual dgn Bearer; error server selalu { error: "..." } bahasa Indonesia.
export async function returApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/retur${path}`, {
    ...init,
    headers: { ...authHeaders(), "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data && typeof data.error === "string" ? data.error : `Permintaan gagal (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

// Bytes foto dari Drive Retur via server (retur user).
// endpoint default = proxy Retur; modul lain (mis. Kas) mengirim proxy miliknya sendiri.
export async function fetchReturFile(fileId: string, endpoint = "/api/retur/file"): Promise<{ bytes: ArrayBuffer; contentType: string }> {
  const res = await fetch(`${endpoint}/${encodeURIComponent(fileId)}`, { headers: authHeaders() });
  if (!res.ok) throw new Error("File tidak ditemukan");
  const bytes = await res.arrayBuffer();
  return { bytes, contentType: res.headers.get("content-type") || "image/jpeg" };
}

// Notifikasi bell di layout ikut refresh saat ada aksi retur (verifikasi selesai, dll).
export function notifyReturChanged(): void {
  window.dispatchEvent(new Event("retur-notifications-changed"));
}

// Baca file jadi dataURL lalu kompres (pola compressImage kas-gudang.tsx:
// max sisi 1280px, JPEG q0.72 — cukup terbaca utk arsip, ringan utk upload Drive).
export const compressImage = (dataUrl: string): Promise<string> => {
  const { promise, resolve } = Promise.withResolvers<string>();
  const img = new Image();
  img.onload = () => {
    const MAX = 1280;
    let w = img.naturalWidth, h = img.naturalHeight;
    if (Math.max(w, h) > MAX) { const s = MAX / Math.max(w, h); w = Math.round(w * s); h = Math.round(h * s); }
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) { resolve(dataUrl); return; }
    // Latar putih: PNG transparan jangan dikonversi jadi hitam.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    // GUARD (incident doc #127): beberapa sumber gagal di-render canvas (hasilnya datar
    // — hitam saja, putih saja, atau warna solid uniform). Deteksi via probe 16x16:
    // variance ~0 = render gagal -> buang hasil canvas, simpan file ASLI.
    const probe = document.createElement("canvas");
    probe.width = 16; probe.height = 16;
    const pctx = probe.getContext("2d");
    if (pctx) {
      pctx.drawImage(canvas, 0, 0, 16, 16);
      const pd = pctx.getImageData(0, 0, 16, 16).data;
      let sum = 0, sumSq = 0, n = 0;
      for (let i = 0; i < pd.length; i += 4) {
        const l = pd[i] + pd[i + 1] + pd[i + 2];
        sum += l; sumSq += l * l; n++;
      }
      const mean = sum / n;
      const variance = sumSq / n - mean * mean;
      if (variance < 100) { resolve(dataUrl); return; } // flat = render gagal
    }
    const out = canvas.toDataURL("image/jpeg", 0.72);
    resolve(out.length < dataUrl.length ? out : dataUrl);
  };
  img.onerror = () => resolve(dataUrl);
  img.src = dataUrl;
  return promise;
};

// Baca file jadi dataURL lalu kompres (max sisi 1280px, JPEG q0.72 — cukup terbaca utk
// arsip, ringan utk upload Drive). Decode via createImageBitmap (path modern, tahan terhadap
// foto besar / ICC profile yang pada beberapa browser gagal di-render lewat <img> — incident
// doc #127: hasil canvas datar hitam/putih). Fallback ke path <img> lalu ke bytes asli.
export const readFileCompressed = async (file: File): Promise<string> => {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("Gagal membaca file gambar"));
    r.readAsDataURL(file);
  });
  const MAX = 1280;
  const finishFromCanvas = (canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D | null): string => {
    if (!ctx) return dataUrl;
    // GUARD: hasil datar (hitam/putih/solid uniform) = render gagal -> pakai file asli.
    const probe = document.createElement("canvas");
    probe.width = 16; probe.height = 16;
    const pctx = probe.getContext("2d");
    if (pctx) {
      pctx.drawImage(canvas, 0, 0, 16, 16);
      const pd = pctx.getImageData(0, 0, 16, 16).data;
      let sum = 0, sumSq = 0, n = 0;
      for (let i = 0; i < pd.length; i += 4) {
        const l = pd[i] + pd[i + 1] + pd[i + 2];
        sum += l; sumSq += l * l; n++;
      }
      const variance = sumSq / n - (sum / n) * (sum / n);
      if (variance < 100) return dataUrl;
    }
    const out = canvas.toDataURL("image/jpeg", 0.72);
    return out.length < dataUrl.length ? out : dataUrl;
  };
  const drawTo = (src: CanvasImageSource, w0: number, h0: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null } => {
    let w = w0, h = h0;
    if (Math.max(w, h) > MAX) { const s = MAX / Math.max(w, h); w = Math.round(w * s); h = Math.round(h * s); }
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (ctx) { ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h); ctx.drawImage(src, 0, 0, w, h); }
    return { canvas, ctx };
  };
  try {
    const bmp = await createImageBitmap(file, { colorSpaceConversion: "default" });
    const { canvas, ctx } = drawTo(bmp, bmp.width, bmp.height);
    bmp.close();
    return finishFromCanvas(canvas, ctx);
  } catch {
    // createImageBitmap tidak tersedia/gagal -> path <img> lama (dengan guard yang sama);
    // bila masih gagal, bytes asli yang dipakai.
    return await compressImage(dataUrl);
  }
};

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke tertunda — revoke terlalu cepat membatalkan download di browser.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function fmtTanggal(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "-" : d.toLocaleString("id-ID", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}
