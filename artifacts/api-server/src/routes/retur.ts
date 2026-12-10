import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Router, type IRouter, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { parseToken } from "../lib/auth";
import { logger } from "../lib/logger";
import {
  getReturAuthUrl,
  exchangeReturCodeAndSave,
  disconnectReturDrive,
  getReturDriveStatus,
  forceReturTokenRefresh,
  uploadReturDataUrl,
  uploadReturBuffer,
  downloadReturFile,
  deleteReturFile,
  ensureReturFolder,
  ensureChildFolder,
  sanitizeFolderName,
} from "../lib/retur-drive";

const router: IRouter = Router();

// ─── Modul Retur Material (TUG10 + ceklist 2 tahap) ─────────────────────────────
// Retur user  : role master ATAU menuAccess memuat "/retur" / "retur:gudang"
// Gudang      : role master ATAU menuAccess memuat "retur:gudang"
// role guest selalu ditolak.

const DRIVE_NOT_CONNECTED_MSG = "Akun Google Drive Retur belum terhubung. Hubungkan akun Drive di tab Pengaturan.";

interface ReturActor {
  id: number;
  username: string;
  role: string;
  menuAccess: string[];
}

interface UserRow {
  id: number;
  username: string;
  role: string;
  menu_access: string[] | null;
}

async function loadActor(req: Request, res: Response): Promise<ReturActor | null> {
  const auth = req.headers.authorization;
  const token = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  const parsed = parseToken(token);
  if (!parsed) {
    res.status(401).json({ error: "Invalid token" });
    return null;
  }
  const result = await pool.query(
    "SELECT id, username, role, menu_access FROM users WHERE id = $1",
    [parsed.userId],
  );
  if (result.rows.length === 0) {
    res.status(401).json({ error: "User tidak ditemukan" });
    return null;
  }
  const row = result.rows[0] as UserRow; // pg melonggarkan tipe rows; kolom sesuai SELECT
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    menuAccess: Array.isArray(row.menu_access) ? row.menu_access : [],
  };
}

// null = respons sudah dikirim helper
async function requireReturUser(req: Request, res: Response): Promise<ReturActor | null> {
  const actor = await loadActor(req, res);
  if (!actor) return null;
  if (actor.role === "guest") { res.status(403).json({ error: "Akses ditolak" }); return null; }
  const isReturUser =
    actor.role === "master" ||
    actor.menuAccess.includes("/retur") ||
    actor.menuAccess.includes("retur:gudang");
  if (!isReturUser) {
    res.status(403).json({ error: "Akun Anda tidak memiliki akses modul Retur" });
    return null;
  }
  return actor;
}

async function requireGudang(req: Request, res: Response): Promise<ReturActor | null> {
  const actor = await loadActor(req, res);
  if (!actor) return null;
  if (actor.role === "guest") { res.status(403).json({ error: "Akses ditolak" }); return null; }
  if (actor.role !== "master" && !actor.menuAccess.includes("retur:gudang")) {
    res.status(403).json({ error: "Hanya petugas gudang retur yang dapat melakukan ini" });
    return null;
  }
  return actor;
}

async function requireReturMaster(req: Request, res: Response): Promise<ReturActor | null> {
  const actor = await loadActor(req, res);
  if (!actor) return null;
  if (actor.role !== "master") {
    res.status(403).json({ error: "Hanya master yang dapat melakukan ini" });
    return null;
  }
  return actor;
}

function bodyObject(req: Request): Record<string, unknown> {
  const body: Record<string, unknown> =
    req.body && typeof req.body === "object" ? req.body : {};
  return body;
}

// ─── Validasi ───────────────────────────────────────────────────────────────────

function isImageDataUrl(v: unknown): v is string {
  return typeof v === "string" && /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(v);
}

// Jalankan async jobs dengan batas concurrency terpisah — worker idle mengambil job berikut.
// Urutan hasil tetap sesuai urutan input → aman untuk dipetakan ulang.
async function runWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function extFromDataUrl(dataUrl: string): string {
  const mime = dataUrl.slice(5, dataUrl.indexOf(";"));
  const sub = (mime.split("/")[1] || "jpeg").replace(/[^a-z0-9]/gi, "");
  return sub === "jpeg" ? "jpg" : sub;
}

// Opsi bawaan ceklist = 2 pilihan (Baik/Rusak). Kode lama (ada=Lengkap, hilang=Hilang)
// tetap valid & tampil untuk data historis; "baik" = kode baru.
export const DEFAULT_RESULT_OPTIONS = ["Baik", "Rusak"];
const HASIL_CODE_TO_LABEL: Record<string, string> = { ada: "Lengkap", hilang: "Hilang", rusak: "Rusak", baik: "Baik" };
const HASIL_LABEL_TO_CODE: Record<string, string> = { lengkap: "ada", hilang: "hilang", rusak: "rusak", baik: "baik" };


interface ValidItem {
  label: string;
  hasil: string;
  catatan: string | null;
  foto: string;
  fotoIkutPengawas?: boolean; // stage gudang: memakai ulang foto pengawas (tanpa upload duplikat)
  fotoIkutLama?: boolean; // koreksi pengawas: memakai ulang foto pengawas lama dari dokumen yang sama
}

type ItemsResult = { ok: true; items: ValidItem[] } | { ok: false; error: string };

// Config per komponen (label -> opsi hasil + flag wajib foto per tahap). Material tanpa template = map kosong -> semua default.
interface ItemCfg {
  options: string[] | null; // null = default Lengkap/Hilang/Rusak (kode lama dipakai apa adanya)
  tipeInput: "opsi" | "teks"; // "teks" = input bebas (input form), bukan pilihan opsi
  fotoWajibPengawas: boolean;
  fotoWajibGudang: boolean;
}
const DEFAULT_ITEM_CFG: ItemCfg = { options: null, tipeInput: "opsi", fotoWajibPengawas: true, fotoWajibGudang: true };

async function getTemplateConfig(materialId: number): Promise<Map<string, ItemCfg>> {
  const r = await pool.query(
    "SELECT label, options, tipe_input, foto_wajib_pengawas, foto_wajib_gudang FROM retur_template_item WHERE material_id = $1",
    [materialId],
  );
  const map = new Map<string, ItemCfg>();
  for (const row of r.rows as { label: string; options: unknown; tipe_input: string | null; foto_wajib_pengawas: boolean; foto_wajib_gudang: boolean }[]) {
    const opts = Array.isArray(row.options)
      ? (row.options as unknown[]).filter((o): o is string => typeof o === "string" && o.trim() !== "")
      : null;
    // kompatibilitas data lama: opsi tunggal "ISI DI KOLOM CATATAN" = input form
    const legacyTeks = opts !== null && opts.length === 1 && /^isi\s+di\s+kolom\s+catatan$/i.test(opts[0]);
    map.set(row.label, {
      options: legacyTeks ? null : opts && opts.length > 0 ? opts : null,
      tipeInput: row.tipe_input === "teks" || legacyTeks ? "teks" : "opsi",
      fotoWajibPengawas: row.foto_wajib_pengawas !== false,
      fotoWajibGudang: row.foto_wajib_gudang !== false,
    });
  }
  return map;
}

function cfgFor(cfg: Map<string, ItemCfg>, label: string): ItemCfg {
  return cfg.get(label) ?? DEFAULT_ITEM_CFG;
}

// Validasi nilai hasil thd opsi komponen; default = terima label bawaan ATAU kode lama, simpan kode lama.
// tipeInput "teks" = input form bebas (nilai diketik), hanya dibatasi panjang.
function validateHasil(label: string, hasil: string, options: string[] | null, tipeInput: "opsi" | "teks" = "opsi"): { ok: true; value: string } | { ok: false; error: string } {
  if (tipeInput === "teks") {
    if (!hasil) return { ok: false, error: `Nilai untuk item "${label}" wajib diisi` };
    if (hasil.length > 100) return { ok: false, error: `Nilai untuk item "${label}" maksimal 100 karakter` };
    return { ok: true, value: hasil };
  }
  if (options === null) {
    const code = HASIL_LABEL_TO_CODE[hasil.toLowerCase()] ?? hasil;
    // hasOwnProperty (bukan `in`): properti prototype ("constructor"/"toString") bukan kode bawaan.
    if (!Object.prototype.hasOwnProperty.call(HASIL_CODE_TO_LABEL, code)) {
      return { ok: false, error: `Hasil untuk item "${label}" harus salah satu: ${DEFAULT_RESULT_OPTIONS.join(", ")}` };
    }
    return { ok: true, value: code };
  }
  if (!options.includes(hasil)) {
    return { ok: false, error: `Hasil untuk item "${label}" harus salah satu: ${options.join(", ")}` };
  }
  return { ok: true, value: hasil };
}

function validateCekItems(itemsRaw: unknown, cfg: Map<string, ItemCfg>, stage: "pengawas" | "gudang"): ItemsResult {
  if (!Array.isArray(itemsRaw)) return { ok: true, items: [] };
  const items: ValidItem[] = [];
  for (const entry of itemsRaw as unknown[]) {
    if (!entry || typeof entry !== "object") {
      return { ok: false, error: "Item ceklist tidak valid" };
    }
    const it = entry as Record<string, unknown>; // fields parsed via typeof guards below
    const label = typeof it.label === "string" ? it.label.trim() : "";
    if (!label) return { ok: false, error: "Label item ceklist wajib diisi" };
    const hasil = typeof it.hasil === "string" ? it.hasil.trim() : "";
    const c = cfgFor(cfg, label);
    const hv = validateHasil(label, hasil, c.options, c.tipeInput);
    if (!hv.ok) return { ok: false, error: hv.error };
    const foto = isImageDataUrl(it.foto) ? (it.foto as string) : "";
    // Stage gudang boleh memakai ulang foto pengawas (slot terisi tanpa upload duplikat) —
    // tetap valid selama pengawas memang memfoto item ini pada unit yang sama (cek di caller).
    const fotoIkutPengawas = stage === "gudang" && !foto && it.fotoIkutPengawas === true;
    // Koreksi dokumen: foto pengawas lama dipakai ulang bila item tidak mengirim foto baru
    // (FE tidak memiliki bytes foto Drive — server yang mengisi kembali dari baris lama).
    const fotoIkutLama = stage === "pengawas" && !foto && it.fotoIkutLama === true;
    if (!foto && !fotoIkutPengawas && !fotoIkutLama && (stage === "pengawas" ? c.fotoWajibPengawas : c.fotoWajibGudang)) {
      return { ok: false, error: `Foto wajib untuk item "${label}" (format image)` };
    }
    items.push({
      label,
      hasil: hv.value,
      catatan: typeof it.catatan === "string" && it.catatan.trim() ? it.catatan.trim() : null,
      foto,
      ...(fotoIkutPengawas ? { fotoIkutPengawas: true } : {}),
      ...(fotoIkutLama ? { fotoIkutLama: true } : {}),
    });
  }
  return { ok: true, items };
}

// ─── Bentuk respons ─────────────────────────────────────────────────────────────

interface LampiranFile { name: string; fileId: string; webViewLink: string }

interface ReturDetail {
  id: number;
  materialId: number | null; // null pada dokumen intake
  materialName: string | null;
  materialCode: string | null; // kode human-readable material (mis. "MCB 3PH 16A") — untuk judul formulir fase
  status: string;
  jumlahUnit: number | null; // total unit deklaratif dokumen sampling
  lampiran: LampiranFile[]; // dokumen lampiran (mode sampling) — fileId & link Drive
  tug10FileId: string;
  tug10Link: string | null;
  catatan: string | null;
  gudangCatatan: string | null;
  // Legacy: kolom dokumen-level (data lama). Nilai CANONICAL sekarang per material:
  // lihat materials[].nomorInspeksi.
  nomorInspeksi: string | null;
  pengawasId: number;
  pengawasName: string;
  pengawasCompany: string | null; // nama perusahaan vendor pengawas (blok tanda tangan formulir)
  gudangId: number | null;
  gudangName: string | null;
  gudangCompany: string | null;
  formKey: string | null; // template formulir material ini (Cetak Formulir)
  unitCount: number;
  materials: { id: number; name: string; code: string | null; jumlahUnit: number | null; nomorInspeksi: string | null }[]; // multi-material per dokumen
  createdAt: string;
  checkedAt: string | null; // null pada dokumen intake
  parafGudang: boolean; // TUG.10 sudah di-paraf petugas gudang (ciri fisik diterima)
  completedAt: string | null;
  rejectAlasan: string | null; // diverifikasi-DITOLAK untuk koreksi oleh gudang
  rejectedAt: string | null;
  baInspeksi: LampiranFile[]; // PDF BA Inspeksi dari verifikator (tersedia bila TUG DIPARAF)
  units: ReturUnitDetail[];
}

interface ReturUnitDetail {
  id: number;
  label: string;
  materialId: number; // material milik unit ini (multi-material per dokumen)
  materialName: string;
  materialCode: string | null; // kode human-readable material — untuk judul formulir fase
  sn: string | null;
  keputusan: "layak_pakai" | "usul_hapus" | null; // disposisi gudang, diisi saat verifikasi
  formData: Record<string, string> | null; // isian "A. DATA MATERIAL" utk cetak formulir
  formKeputusan: { code: string; meterLayak?: string; meterTidakLayak?: string } | null; // kesimpulan K6/K7/K8
  items: ReturItemDetail[];
}

interface ReturItemDetail {
  stage: string;
  itemLabel: string;
  hasil: string;
  catatan: string | null;
  fotoFileId: string | null;
  fotoLink: string | null;
}

interface DocJoinedRow {
  id: number;
  material_id: number | null; // NULL pada dokumen intake (belum ada material)
  material_name: string | null;
  material_code: string | null;
  status: string;
  tug10_file_id: string;
  tug10_link: string | null;
  catatan: string | null;
  gudang_catatan: string | null;
  nomor_inspeksi: string | null;
  jumlah_unit: number | null;
  lampiran: unknown;
  reject_alasan: string | null;
  rejected_at: Date | null;
  ba_inspeksi: unknown;
  pengawas_id: number;
  pengawas_name: string;
  pengawas_company: string | null;
  gudang_id: number | null;
  gudang_name: string | null;
  gudang_company: string | null;
  form_key: string | null;
  created_at: Date;
  checked_at: Date | null; // NULL pada dokumen intake
  paraf_gudang: boolean;
  completed_at: Date | null;
  unit_count?: number;
  materials?: { id: number; name: string; code: string | null; jumlahUnit: number | null; nomorInspeksi: string | null }[] | null;
  keputusan_values?: string[] | null;
}

interface UnitRow {
  id: number;
  label: string;
  material_id: number;
  material_name: string;
  material_code: string | null;
  sn: string | null;
  keputusan: "layak_pakai" | "usul_hapus" | null; // dicegah CHECK constraint di DB
  form_data: Record<string, string> | null;
  form_keputusan: { code: string; meterLayak?: string; meterTidakLayak?: string } | null;
}

interface ItemCekRow {
  unit_id: number;
  stage: string;
  item_label: string;
  hasil: string;
  catatan: string | null;
  foto_file_id: string | null;
  foto_link: string | null;
}

async function buildReturDetail(dokumenId: number): Promise<ReturDetail | null> {
  const docRes = await pool.query(
    `SELECT d.id, d.material_id, m.name AS material_name, m.code AS material_code, m.form_key, d.status, d.jumlah_unit, d.lampiran,
            d.tug10_file_id, d.tug10_link, d.catatan, d.gudang_catatan, d.nomor_inspeksi,
            d.pengawas_id, p.username AS pengawas_name, p.company_name AS pengawas_company,
            d.gudang_id, g.username AS gudang_name, g.company_name AS gudang_company,
            d.created_at, d.checked_at, d.completed_at, d.paraf_gudang, d.reject_alasan, d.rejected_at, d.ba_inspeksi
     FROM retur_dokumen d
     LEFT JOIN materials m ON m.id = d.material_id
     JOIN users p ON p.id = d.pengawas_id
     LEFT JOIN users g ON g.id = d.gudang_id
     WHERE d.id = $1`,
    [dokumenId],
  );
  if (docRes.rows.length === 0) return null;
  const d = docRes.rows[0] as DocJoinedRow; // kolom sesuai SELECT

  const unitsRes = await pool.query(
    `SELECT u.id, u.label, u.sn, u.keputusan, u.form_data, u.form_keputusan,
            COALESCE(u.material_id, d.material_id) AS material_id, um.name AS material_name, um.code AS material_code
     FROM retur_unit u
     JOIN retur_dokumen d ON d.id = u.dokumen_id
     JOIN materials um ON um.id = COALESCE(u.material_id, d.material_id)
     WHERE u.dokumen_id = $1 ORDER BY u.id`,
    [dokumenId],
  );
  const unitRows = unitsRes.rows as UnitRow[];

  let itemRows: ItemCekRow[] = [];
  if (unitRows.length > 0) {
    const itemsRes = await pool.query(
      `SELECT unit_id, stage, item_label, hasil, catatan, foto_file_id, foto_link
       FROM retur_item_cek WHERE unit_id = ANY($1::int[]) ORDER BY id`,
      [unitRows.map((u) => u.id)],
    );
    itemRows = itemsRes.rows as ItemCekRow[];
  }

  const units: ReturUnitDetail[] = unitRows.map((u) => ({
    id: u.id,
    label: u.label,
    materialId: u.material_id,
    materialName: u.material_name,
    materialCode: u.material_code ?? null,
    sn: u.sn,
    keputusan: u.keputusan,
    formData: u.form_data ?? null,
    formKeputusan: u.form_keputusan ?? null,
    items: itemRows
      .filter((it) => it.unit_id === u.id)
      .map((it) => ({
        stage: it.stage,
        itemLabel: it.item_label,
        hasil: it.hasil,
        catatan: it.catatan,
        fotoFileId: it.foto_file_id,
        fotoLink: it.foto_link,
      })),
  }));

  // Daftar material dokumen (multi-material); fallback utk data lama tanpa junction rows.
  const matsRes = await pool.query(
    `SELECT dm.material_id, m.name, m.code, dm.jumlah_unit, dm.nomor_inspeksi
     FROM retur_dokumen_material dm JOIN materials m ON m.id = dm.material_id
     WHERE dm.dokumen_id = $1 ORDER BY dm.id`,
    [dokumenId],
  );
  const materials = matsRes.rows.length > 0
    ? (matsRes.rows as { material_id: number; name: string; code: string | null; jumlah_unit: number | null; nomor_inspeksi: string | null }[])
        .map((x) => ({ id: x.material_id, name: x.name, code: x.code ?? null, jumlahUnit: x.jumlah_unit, nomorInspeksi: x.nomor_inspeksi ?? null }))
    : d.material_id == null
      ? [] // dokumen intake: memang belum ada material
      : [{ id: d.material_id, name: d.material_name ?? "", code: d.material_code ?? null, jumlahUnit: d.jumlah_unit ?? null, nomorInspeksi: d.nomor_inspeksi ?? null }];

  return {
    id: d.id,
    materialId: d.material_id,
    materialName: d.material_name,
    materialCode: d.material_code ?? null,
    status: d.status,
    jumlahUnit: d.jumlah_unit ?? null,
    lampiran: Array.isArray(d.lampiran) ? (d.lampiran as LampiranFile[]) : [],
    tug10FileId: d.tug10_file_id,
    tug10Link: d.tug10_link,
    catatan: d.catatan,
    gudangCatatan: d.gudang_catatan,
    nomorInspeksi: d.nomor_inspeksi ?? null,
    pengawasId: d.pengawas_id,
    pengawasName: d.pengawas_name,
    pengawasCompany: d.pengawas_company ?? null,
    gudangId: d.gudang_id,
    gudangName: d.gudang_name,
    gudangCompany: d.gudang_company ?? null,
    formKey: d.form_key ?? null,
    unitCount: unitRows.length,
    materials,
    createdAt: new Date(d.created_at).toISOString(),
    checkedAt: d.checked_at ? new Date(d.checked_at).toISOString() : null,
    parafGudang: d.paraf_gudang ?? false,
    completedAt: d.completed_at ? new Date(d.completed_at).toISOString() : null,
    rejectAlasan: d.reject_alasan ?? null,
    rejectedAt: d.rejected_at ? new Date(d.rejected_at).toISOString() : null,
    baInspeksi: Array.isArray(d.ba_inspeksi) ? (d.ba_inspeksi as LampiranFile[]) : [],
    units,
  };
}

// ─── Preset template ────────────────────────────────────────────────────────────

const PRESET_2LINE = [
  "MCB utama (incoming)",
  "MCB line 1",
  "MCB line 2",
  "Busbar tembaga",
  "Bar Netral (N)",
  "Bar Arde/Ground",
  "Sekrup terminal lengkap",
  "Cover/pemisah terminal",
  "Bracket dudukan tiang + clamp",
  "Sticker bahaya listrik & label line",
  "Kabel Netral terpasang",
  "Kabel Arde terpasang",
];

const PRESET_4LINE = [
  "MCB utama (incoming)",
  "MCB line 1",
  "MCB line 2",
  "MCB line 3",
  "MCB line 4",
  "Jumper antar-line utuh",
  "Busbar tembaga",
  "Bar Netral (N)",
  "Bar Arde/Ground",
  "Sekrup terminal lengkap",
  "Cover/pemisah terminal",
  "Bracket dudukan tiang + clamp",
  "Sticker bahaya listrik & label line",
  "Kabel Netral terpasang",
  "Kabel Arde terpasang",
];

const PRESET_UMUM = [
  "Fisik unit utuh (tidak penyok/terbakar)",
  "Nameplate terbaca",
  "Aksesori/komponen internal lengkap",
  "Kabel/terminal lengkap",
];

function presetForMaterialName(name: string): string[] {
  if (/4\s*-?\s*line/i.test(name)) return PRESET_4LINE;
  if (/2\s*-?\s*line/i.test(name)) return PRESET_2LINE;
  return PRESET_UMUM;
}

interface TemplateRow {
  id: number;
  label: string;
  options: unknown;
  tipe_input: string | null;
  foto_wajib_pengawas: boolean;
  foto_wajib_gudang: boolean;
}

function mapTemplateRow(r: TemplateRow) {
  const opts = Array.isArray(r.options)
    ? (r.options as unknown[]).filter((o): o is string => typeof o === "string" && o.trim() !== "")
    : null;
  const legacyTeks = opts !== null && opts.length === 1 && /^isi\s+di\s+kolom\s+catatan$/i.test(opts[0]);
  return {
    id: r.id,
    label: r.label,
    options: legacyTeks ? null : opts && opts.length > 0 ? opts : null,
    tipeInput: ((r.tipe_input === "teks" || legacyTeks) ? "teks" : "opsi") as "teks" | "opsi",
    fotoWajibPengawas: r.foto_wajib_pengawas !== false,
    fotoWajibGudang: r.foto_wajib_gudang !== false,
  };
}

// ═══ ROUTE STATIS DULU — Express 5: sebelum "/retur/:id" ═══════════════════════

// ─── GET /api/retur/google/status — status akun Drive Retur ─────────────────────
router.get("/retur/google/status", async (req, res): Promise<void> => {
  if (!(await requireReturUser(req, res))) return;
  res.json(await getReturDriveStatus());
});

// ─── GET /api/retur/google/auth-url (master) ────────────────────────────────────
router.get("/retur/google/auth-url", async (req, res): Promise<void> => {
  if (!(await requireReturMaster(req, res))) return;
  try {
    res.json({ url: getReturAuthUrl() });
  } catch (err: unknown) {
    logger.error({ err }, "Retur Drive: gagal membuat URL autorisasi");
    res.status(500).json({ error: "Google Drive Retur memerlukan GOOGLE_CLIENT_ID dan GOOGLE_CLIENT_SECRET" });
  }
});

// ─── GET /api/retur/google/callback — redirect Google (tanpa auth) ──────────────
router.get("/retur/google/callback", async (req, res): Promise<void> => {
  const code = typeof req.query.code === "string" ? req.query.code : "";
  if (!code) { res.status(400).json({ error: "Kode autorisasi Google tidak ada" }); return; }
  try {
    await exchangeReturCodeAndSave(code);
    res.redirect("/retur?drive=connected");
  } catch (err: unknown) {
    logger.error({ err }, "Retur Drive: tukar kode gagal");
    res.redirect("/retur?drive=error");
  }
});

// ─── POST /api/retur/google/disconnect (master) ─────────────────────────────────
router.post("/retur/google/disconnect", async (req, res): Promise<void> => {
  if (!(await requireReturMaster(req, res))) return;
  await disconnectReturDrive();
  res.json({ ok: true });
});

// ─── POST /api/retur/google/refresh (master) — paksa refresh access token ───────
router.post("/retur/google/refresh", async (req, res): Promise<void> => {
  if (!(await requireReturMaster(req, res))) return;
  try {
    res.json(await forceReturTokenRefresh());
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Gagal refresh token";
    logger.error({ err }, "Retur Drive: refresh token manual gagal");
    res.status(400).json({ error: msg });
  }
});

// ─── GET /api/retur/template/:materialId — daftar item ceklist ──────────────────
// ─── GET /api/retur/materials — daftar material utk picker retur ───────────────
// Semua kategori (scan/non-scan/retur) — menu retur memang boleh memakai keduanya;
// menu lain memakai /materials yang menyembunyikan kategori 'retur'.
router.get("/retur/materials", async (req, res): Promise<void> => {
  if (!(await requireReturUser(req, res))) return;
  const r = await pool.query("SELECT id, code, name, kategori FROM materials ORDER BY created_at");
  res.json({ materials: r.rows });
});

// ─── GET /api/retur/template-status — material mana yang punya template ────────
// ok = punya baris template ceklist tersimpan ATAU tertaut formulir.
// Dipakai FE (tab Buat) untuk menandai/menonaktifkan material tanpa template di picker.
router.get("/retur/template-status", async (req, res): Promise<void> => {
  if (!(await requireReturUser(req, res))) return;
  const mats = await pool.query("SELECT id, name, form_key FROM materials");
  const items = await pool.query("SELECT DISTINCT material_id FROM retur_template_item");
  const forms = await pool.query("SELECT form_key FROM retur_form_template");
  const itemSet = new Set<number>((items.rows as { material_id: number }[]).map((x) => x.material_id));
  const formSet = new Set<string>((forms.rows as { form_key: string }[]).map((x) => x.form_key));
  res.json({
    status: (mats.rows as { id: number; name: string; form_key: string | null }[]).map((m) => ({
      id: m.id,
      // preset generik TIDAK dihitung sebagai template — sama seperti guard POST /retur.
      ok: itemSet.has(m.id) || (m.form_key ? formSet.has(m.form_key) : false),
    })),
  });
});

router.get("/retur/template/:materialId", async (req, res): Promise<void> => {
  if (!(await requireReturUser(req, res))) return;
  const materialId = Number(req.params.materialId);
  if (!Number.isInteger(materialId)) { res.status(400).json({ error: "materialId tidak valid" }); return; }

  const rows = await pool.query(
    "SELECT id, label, options, tipe_input, foto_wajib_pengawas, foto_wajib_gudang FROM retur_template_item WHERE material_id = $1 ORDER BY urut, id",
    [materialId],
  );
  if (rows.rows.length > 0) {
    res.json({ items: (rows.rows as TemplateRow[]).map(mapTemplateRow) });
    return;
  }

  const mat = await pool.query("SELECT name, code FROM materials WHERE id = $1", [materialId]);
  const matRow = mat.rows[0] as { name: string; code: string | null } | undefined; // kolom sesuai SELECT
  const name = matRow ? matRow.name : "";
  const code = matRow ? matRow.code : null;
  // Material MCB/MCCB tidak punya komponen pemeriksaan — kembalikan daftar kosong.
  if (code && /^\s*(MCB|MCCB)\s+/i.test(code)) { res.json({ items: [] }); return; }
  res.json({
    items: presetForMaterialName(name).map((label) => ({ id: null, label, options: null, tipeInput: "opsi" as const, fotoWajibPengawas: true, fotoWajibGudang: true })),
  });
});

// ─── PUT /api/retur/template/:materialId (gudang) — replace template ────────────
router.put("/retur/template/:materialId", async (req, res): Promise<void> => {
  if (!(await requireGudang(req, res))) return;
  const materialId = Number(req.params.materialId);
  if (!Number.isInteger(materialId)) { res.status(400).json({ error: "materialId tidak valid" }); return; }

  const body = bodyObject(req);
  const itemsRaw = body.items;
  if (!Array.isArray(itemsRaw)) { res.status(400).json({ error: "items harus array" }); return; }
  const cleaned: { label: string; options: string[] | null; tipeInput: "opsi" | "teks"; fwP: boolean; fwG: boolean }[] = [];
  for (const entry of itemsRaw as unknown[]) {
    if (!entry || typeof entry !== "object") { res.status(400).json({ error: "Setiap item harus objek" }); return; }
    const it = entry as Record<string, unknown>; // fields parsed via typeof guards below
    const label = typeof it.label === "string" ? it.label.trim() : "";
    if (!label) { res.status(400).json({ error: "Setiap label harus string tidak kosong" }); return; }
    const tipeInput: "opsi" | "teks" = it.tipeInput === "teks" ? "teks" : "opsi";
    // options: tidak dikirim/kosong = default; kalau isinya == set bawaan -> simpan null.
    let options: string[] | null = null;
    const optionsRaw = it.options;
    if (Array.isArray(optionsRaw) && optionsRaw.length > 0) {
      if (optionsRaw.length > 30) { res.status(400).json({ error: `options untuk item "${label}" maksimal 30` }); return; }
      const opts: string[] = [];
      const seen = new Set<string>();
      for (const o of optionsRaw) {
        if (typeof o !== "string" || !o.trim()) { res.status(400).json({ error: "Setiap opsi harus string tidak kosong" }); return; }
        const t = o.trim();
        if (t.length > 30) { res.status(400).json({ error: "Setiap opsi maksimal 30 karakter" }); return; }
        if (Object.prototype.hasOwnProperty.call(HASIL_CODE_TO_LABEL, t)) { res.status(400).json({ error: `Opsi tidak boleh memakai kode bawaan: "${t}"` }); return; }
        if (seen.has(t.toLowerCase())) { res.status(400).json({ error: `Opsi duplikat: "${t}"` }); return; }
        seen.add(t.toLowerCase());
        opts.push(t);
      }
      const norm = opts.map((o) => HASIL_LABEL_TO_CODE[o.toLowerCase()] ?? o);
      const isDefaultSet = opts.length === DEFAULT_RESULT_OPTIONS.length
        && norm.every((n) => n in HASIL_CODE_TO_LABEL) && new Set(norm).size === norm.length;
      options = isDefaultSet ? null : opts;
    }
    // tipe "teks" = input form bebas; opsi tidak relevan -> paksa null.
    cleaned.push({ label, options: tipeInput === "teks" ? null : options, tipeInput, fwP: it.fotoWajibPengawas !== false, fwG: it.fotoWajibGudang !== false });
  }
  // Label item template harus unik — duplikat membuat retur gagal disimpan (constraint retur_item_cek).
  const seenLabels = new Set<string>();
  const dupLabels = new Set<string>();
  for (const it of cleaned) {
    const key = it.label.toLowerCase();
    if (seenLabels.has(key)) dupLabels.add(it.label);
    seenLabels.add(key);
  }
  if (dupLabels.size > 0) {
    res.status(400).json({ error: `Label item template tidak boleh duplikat: ${[...dupLabels].join(", ")}` });
    return;
  }

  const mat = await pool.query("SELECT id FROM materials WHERE id = $1", [materialId]);
  if (mat.rows.length === 0) { res.status(404).json({ error: "Material tidak ditemukan" }); return; }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM retur_template_item WHERE material_id = $1", [materialId]);
    for (let i = 0; i < cleaned.length; i++) {
      await client.query(
        `INSERT INTO retur_template_item (material_id, label, urut, options, tipe_input, foto_wajib_pengawas, foto_wajib_gudang)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [materialId, cleaned[i].label, i, cleaned[i].options === null ? null : JSON.stringify(cleaned[i].options), cleaned[i].tipeInput, cleaned[i].fwP, cleaned[i].fwG],
      );
    }
    await client.query("COMMIT");
  } catch (err: unknown) {
    await client.query("ROLLBACK");
    logger.error({ err }, "Retur template: simpan gagal");
    res.status(500).json({ error: "Gagal menyimpan template" });
    return;
  } finally {
    client.release();
  }

  const rows = await pool.query(
    "SELECT id, label, options, tipe_input, foto_wajib_pengawas, foto_wajib_gudang FROM retur_template_item WHERE material_id = $1 ORDER BY urut, id",
    [materialId],
  );
  res.json({ items: (rows.rows as TemplateRow[]).map(mapTemplateRow) });
});

// ─── Template Formulir Inspeksi Material Retur (Cetak Formulir 01-A..01-O) ──────
// materials.form_key -> retur_form_template.form_key; definition JSONB didokumentasikan
// di lib/db/src/schema/retur.ts. Renderer xlsx di frontend membaca definition mentah.
async function getFormTemplate(materialId: number): Promise<{ formKey: string; definition: Record<string, unknown> } | null> {
  const r = await pool.query(
    `SELECT f.form_key, f.definition
     FROM materials m JOIN retur_form_template f ON f.form_key = m.form_key
     WHERE m.id = $1`,
    [materialId],
  );
  if (r.rows.length === 0) return null;
  const row = r.rows[0] as { form_key: string; definition: Record<string, unknown> }; // kolom sesuai SELECT
  return { formKey: row.form_key, definition: row.definition ?? {} };
}

// Kunci field "A. DATA MATERIAL" yang valid utk definisi form (satu-satunya yang boleh disimpan).
function formFieldKeys(definition: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  const fields = (definition.fields ?? {}) as Record<string, unknown>;
  for (const side of ["left", "right"]) {
    const arr = Array.isArray(fields[side]) ? (fields[side] as unknown[]) : [];
    for (const item of arr) {
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).key === "string") {
        keys.add((item as Record<string, string>).key);
      }
    }
  }
  return keys;
}

// kWh: definisi tabel JUMLAH dengan kolum <5/>5 Tahun — formData kurang5/lebih5 harus lolos validasi
// allowlist (nilai ini opsional, bukan field A. DATA MATERIAL wajib).
function isKwhJumlahDef(definition: Record<string, unknown>): boolean {
  const sections = Array.isArray(definition.sections) ? (definition.sections as unknown[]) : [];
  for (const sec of sections) {
    if (sec && typeof sec === "object" && (sec as Record<string, unknown>).jumlah === true) {
      const cols = Array.isArray((sec as Record<string, unknown>).jumlahCols) ? ((sec as Record<string, unknown>).jumlahCols as string[]) : [];
      if (cols.some((c) => (c ?? "").toLowerCase().includes("5 tahun"))) return true;
    }
  }
  return false;
}

// ─── GET /api/retur/forms — daftar template formulir ( utk UI assignment master ) ─
router.get("/retur/forms", async (req, res): Promise<void> => {
  if (!(await requireReturMaster(req, res))) return;
  const r = await pool.query("SELECT form_key, name FROM retur_form_template ORDER BY form_key");
  res.json({
    forms: (r.rows as { form_key: string; name: string }[]).map((row) => ({ formKey: row.form_key, name: row.name })),
  });
});

// ─── GET /api/retur/form-def/:materialId — definisi formulir material (null bila belum di-assign)
router.get("/retur/form-def/:materialId", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const materialId = Number(req.params.materialId);
  if (!Number.isInteger(materialId)) { res.status(400).json({ error: "materialId tidak valid" }); return; }
  const tpl = await getFormTemplate(materialId);
  const matRow = await pool.query("SELECT sampling_enabled FROM materials WHERE id = $1", [materialId]);
  res.json({
    formKey: tpl?.formKey ?? null,
    definition: tpl?.definition ?? null,
    samplingEnabled: (matRow.rows[0] as { sampling_enabled?: boolean } | undefined)?.sampling_enabled === true,
  });
});

// ─── PUT /api/retur/form-assign/:materialId (master) — assign/unassign form_key ──
router.put("/retur/form-assign/:materialId", async (req, res): Promise<void> => {
  if (!(await requireReturMaster(req, res))) return;
  const materialId = Number(req.params.materialId);
  if (!Number.isInteger(materialId)) { res.status(400).json({ error: "materialId tidak valid" }); return; }
  const body = bodyObject(req);
  const formKeyRaw = body.formKey;
  if (formKeyRaw !== null && typeof formKeyRaw !== "string") { res.status(400).json({ error: "formKey harus string atau null" }); return; }
  if (typeof formKeyRaw === "string" && formKeyRaw) {
    const exists = await pool.query("SELECT form_key FROM retur_form_template WHERE form_key = $1", [formKeyRaw]);
    if (exists.rows.length === 0) { res.status(400).json({ error: "Template formulir tidak ditemukan" }); return; }
  }
  const upd = await pool.query("UPDATE materials SET form_key = $1 WHERE id = $2 RETURNING id", [formKeyRaw ? formKeyRaw : null, materialId]);
  if (upd.rows.length === 0) { res.status(404).json({ error: "Material tidak ditemukan" }); return; }
  res.json({ ok: true, formKey: formKeyRaw || null });
});

// ─── PUT /api/retur/sampling/:materialId (master) — mode sampling material (input jumlah unit) ──
router.put("/retur/sampling/:materialId", async (req, res): Promise<void> => {
  if (!(await requireReturMaster(req, res))) return;
  const materialId = Number(req.params.materialId);
  if (!Number.isInteger(materialId)) { res.status(400).json({ error: "materialId tidak valid" }); return; }
  const body = bodyObject(req);
  const enabled = body.enabled === true;
  const upd = await pool.query(
    "UPDATE materials SET sampling_enabled = $1 WHERE id = $2 RETURNING id",
    [enabled, materialId],
  );
  if (upd.rows.length === 0) { res.status(404).json({ error: "Material tidak ditemukan" }); return; }
  res.json({ ok: true, samplingEnabled: enabled });
});

// ─── GET /api/retur/notifications — notifikasi unread milik user ────────────────
interface NotifRow {
  id: number;
  dokumen_id: number;
  message: string;
  created_at: Date;
}

router.get("/retur/notifications", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const rows = await pool.query(
    `SELECT id, dokumen_id, message, created_at
     FROM retur_notifikasi
     WHERE user_id = $1 AND read_at IS NULL
     ORDER BY created_at DESC, id DESC`,
    [actor.id],
  );
  const items = rows.rows as NotifRow[];
  const out: { id: number; dokumenId: number | null; message: string; createdAt: string }[] = items.map((n) => ({
    id: n.id,
    dokumenId: n.dokumen_id,
    message: n.message,
    createdAt: new Date(n.created_at).toISOString(),
  }));

  // Pengingat dokumen BELUM LENGKAP (berstatus intake > 24 jam). Ini item TERHITUNG —
  // tidak disimpan di retur_notifikasi dan tidak bisa "tandai dibaca": tetap muncul
  // sampai dokumen diselesaikan (memang itu tujuannya).
  const isGudang = actor.role === "master" || actor.menuAccess.includes("retur:gudang");
  const remindRes = await pool.query(
    `SELECT COUNT(*)::int AS n, MIN(d.created_at) AS oldest_at, MIN(d.catatan) AS contoh
     FROM retur_dokumen d
     WHERE d.status = 'intake' AND d.created_at < NOW() - INTERVAL '24 hours'
       AND ($1 = TRUE OR d.pengawas_id = $2)`,
    [isGudang, actor.id],
  );
  const r = remindRes.rows[0] as { n: number; oldest_at: Date | null; contoh: string | null };
  if (r && r.n > 0) {
    out.unshift({
      id: 0,
      dokumenId: null,
      message: `Dokumen retur belum lengkap: ${r.n} TUG.10 masih berstatus intake (terlama ${r.contoh ?? "?"}) — mohon selesaikan isian formulir di Riwayat.`,
      createdAt: r.oldest_at ? new Date(r.oldest_at).toISOString() : new Date().toISOString(),
    });
  }

  res.json({
    count: out.length,
    items: out,
  });
});

// ─── POST /api/retur/notifications/read — tandai dibaca ─────────────────────────
router.post("/retur/notifications/read", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const body = bodyObject(req);
  const all = body.all === true;
  const idsRaw = body.ids;

  if (all) {
    await pool.query(
      "UPDATE retur_notifikasi SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL",
      [actor.id],
    );
    res.json({ ok: true });
    return;
  }

  if (!Array.isArray(idsRaw) || idsRaw.length === 0) {
    res.json({ ok: true });
    return;
  }
  const ids = (idsRaw as unknown[]).filter((v): v is number => Number.isInteger(v));
  if (ids.length === 0) { res.json({ ok: true }); return; }
  await pool.query(
    "UPDATE retur_notifikasi SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL AND id = ANY($2::int[])",
    [actor.id, ids],
  );
  res.json({ ok: true });
});

// ─── GET /api/retur/file/:fileId — stream bytes foto dari Drive Retur ───────────
router.get("/retur/file/:fileId", async (req, res): Promise<void> => {
  if (!(await requireReturUser(req, res))) return;
  const fileId = req.params.fileId;
  if (!fileId) { res.status(404).json({ error: "File tidak ditemukan" }); return; }
  try {
    const { contentType, buffer } = await downloadReturFile(fileId);
    res.setHeader("Content-Type", contentType);
    res.send(buffer);
  } catch (err: unknown) {
    logger.error({ err, fileId }, "Retur Drive: unduh file gagal");
    res.status(404).json({ error: "File tidak ditemukan" });
  }
});

// ─── POST /api/retur/intake — dokumen intake (foto TUG.10 + nomor saja) ─────────
// Tahap 1 proses dua tahap: vendor/petugas memotret TUG.10 di lapangan, dokumen
// langsung tersimpan (status 'intake') TANPA material/ceklist. Nomor TUG.10 wajib
// dan unik — QR stiker menautkan barang fisik ke nomor ini.
router.post("/retur/intake", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;

  // Mode pengisian per user (Pengaturan → Mode Pengisian): 'form' memblokir jalur intake.
  const modeRes = await pool.query("SELECT retur_mode FROM users WHERE id = $1", [actor.id]);
  if ((modeRes.rows[0]?.retur_mode as string | undefined) === "form") {
    res.status(403).json({ error: "Akun Anda diatur wajib mengisi formulir retur lengkap — jalur intake tidak tersedia. Ubah melalui Pengaturan Retur bila perlu." });
    return;
  }

  const body = bodyObject(req);
  const tug10Photo = body.tug10Photo;
  const catatan = typeof body.catatan === "string" ? body.catatan.trim() : "";
  if (!isImageDataUrl(tug10Photo)) { res.status(400).json({ error: "Foto TUG10 wajib diunggah (format image)" }); return; }
  if (!catatan) { res.status(400).json({ error: "Nomor Pengembalian (TUG 10) wajib diisi" }); return; }
  if (catatan.length > 200) { res.status(400).json({ error: "Nomor TUG.10 maksimal 200 karakter" }); return; }

  // Guard nomor dobel — QR/stiker menautkan fisik ke nomor ini, jadi duplikat diblokir.
  const dupRes = await pool.query(
    `SELECT id FROM retur_dokumen WHERE LOWER(TRIM(catatan)) = LOWER($1) ORDER BY id DESC LIMIT 1`,
    [catatan],
  );
  if (dupRes.rows.length > 0) {
    res.status(409).json({ error: `Nomor TUG.10 "${catatan}" sudah terdaftar pada dokumen #${dupRes.rows[0].id}`, existingId: dupRes.rows[0].id });
    return;
  }

  const drive = await getReturDriveStatus();
  if (!drive.connected) { res.status(400).json({ error: DRIVE_NOT_CONNECTED_MSG }); return; }

  let docFolderId = "";
  let tug10File: DriveFile;
  try {
    const root = await ensureReturFolder();
    docFolderId = await ensureChildFolder(`TUG-${formatFolderStamp(new Date())}-${sanitizeFolderName(catatan)}`, root);
    tug10File = await uploadReturDataUrl(tug10Photo, `TUG10.${extFromDataUrl(tug10Photo)}`, docFolderId);
  } catch (err: unknown) {
    logger.error({ err }, "Retur intake: upload TUG10 ke Drive gagal");
    res.status(502).json({ error: "Gagal mengunggah foto ke Google Drive" });
    return;
  }

  const client = await pool.connect();
  let dokumenId = 0;
  try {
    await client.query("BEGIN");
    const docRes = await client.query(
      `INSERT INTO retur_dokumen (material_id, tug10_file_id, tug10_link, folder_file_id, catatan, pengawas_id, status)
       VALUES (NULL, $1, $2, $3, $4, $5, 'intake') RETURNING id`,
      [tug10File.fileId, tug10File.webViewLink || null, docFolderId, catatan, actor.id],
    );
    dokumenId = (docRes.rows[0] as { id: number }).id;
    // Kabari gudang/master: ada TUG.10 masuk yang belum dilangkapi.
    await client.query(
      `INSERT INTO retur_notifikasi (user_id, dokumen_id, message)
       SELECT u.id, $1, $2
       FROM users u
       WHERE (u.role = 'master' OR u.menu_access @> '["retur:gudang"]'::jsonb)
         AND u.id <> $3`,
      [dokumenId, `TUG.10 "${catatan}" diterima dari ${actor.username} — isian formulir retur belum diisi.`, actor.id],
    );
    await client.query("COMMIT");
  } catch (err: unknown) {
    await client.query("ROLLBACK");
    logger.error({ err }, "Retur intake: simpan dokumen gagal");
    res.status(500).json({ error: "Gagal menyimpan dokumen intake" });
    return;
  } finally {
    client.release();
  }

  logger.info({ docId: dokumenId, actor: actor.username }, "Retur: dokumen intake dibuat");
  const detail = await buildReturDetail(dokumenId);
  res.status(201).json(detail);
});

// ─── POST /api/retur — buat dokumen retur (pengawas selesai ceklist) ────────────
interface ValidUnit {
  label: string;
  items: ValidItem[];
  formData: Record<string, string> | null; // isian "A. DATA MATERIAL" utk Cetak Formulir
}

interface DriveFile {
  fileId: string;
  webViewLink: string;
}

// Stempel nama folder Drive dokumen: yyyyMMdd-HHmm (waktu server) — urut & terbaca manusia.
const formatFolderStamp = (d: Date): string =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;

router.post("/retur", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  await submitReturContent(req, res, actor, null);
});

// ─── PUT /api/retur/:id/lengkapi — lengkapi dokumen intake ──────────────────────
// Payload identik dengan POST /retur (materials + units + form). Foto TUG.10 TIDAK
// dikirim ulang (foto intake dipertahankan). Hanya pemilik dokumen atau master.
router.put("/retur/:id/lengkapi", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }
  const docRes = await pool.query("SELECT id, status, pengawas_id FROM retur_dokumen WHERE id = $1", [id]);
  if (docRes.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const dRow = docRes.rows[0] as { id: number; status: string; pengawas_id: number };
  if (dRow.status !== "intake" && dRow.status !== "checked_supervisor") { res.status(400).json({ error: "Dokumen tidak dapat diubah — hanya dokumen intake atau yang belum diverifikasi gudang" }); return; }
  if (actor.role !== "master" && dRow.pengawas_id !== actor.id) { res.status(403).json({ error: "Hanya pembuat dokumen atau master yang dapat melengkapi dokumen" }); return; }
  await submitReturContent(req, res, actor, dRow.id, dRow.status === "checked_supervisor");
});

// Validasi isi + upload Drive + simpan — dipakai create normil dan lengkapi.
// existingDocId = null → dokumen baru; angka → melengkapi dokumen intake
// (tidak membuat dokumen/foto/folder dokumen baru; status intake → checked_supervisor).
async function submitReturContent(req: Request, res: Response, actor: ReturActor, existingDocId: number | null, isRevision = false): Promise<void> {
  const body = bodyObject(req);
  const tug10Photo = body.tug10Photo;
  const tug10PhotoStr = isImageDataUrl(tug10Photo) ? tug10Photo : "";
  const catatan = body.catatan;
  const lampiranRaw = body.lampiran;

  if (!tug10PhotoStr && existingDocId === null) { res.status(400).json({ error: "Foto TUG10 wajib diunggah (format image)" }); return; }
  if (typeof catatan !== "string" || !catatan.trim()) { res.status(400).json({ error: "Nomor Pengembalian (TUG 10) wajib diisi" }); return; }

  // Dua bentuk payload: multi-material { materials: [{materialId, units, jumlahUnit?}] }
  // atau legacy satu material { materialId, units, jumlahUnit } di level atas.
  const groupsRaw = Array.isArray(body.materials)
    ? (body.materials as unknown[])
    : [{ materialId: body.materialId, units: body.units, jumlahUnit: body.jumlahUnit }];
  if (groupsRaw.length === 0) { res.status(400).json({ error: "Minimal satu material dalam satu dokumen" }); return; }

  interface GroupValid { materialId: number; materialName: string; sampling: boolean; jumlahUnit: number | null; units: ValidUnit[] }
  const groups: GroupValid[] = [];
  const seenMat = new Set<number>();
  // Koreksi (existingDocId != null): peta foto pengawas lama per unit+item. FE koreksi
  // tidak punya bytes foto Drive, jadi item tanpa foto baru memakai ulang foto lama.
  const reuseFotoLama = new Map<string, { fileId: string; link: string | null }>();
  if (existingDocId !== null) {
    const oldPw = await pool.query(
      `SELECT u.label AS unit_label, i.item_label, i.foto_file_id, i.foto_link
       FROM retur_item_cek i JOIN retur_unit u ON u.id = i.unit_id
       WHERE u.dokumen_id = $1 AND i.stage = 'pengawas' AND i.foto_file_id IS NOT NULL`,
      [existingDocId],
    );
    for (const r of oldPw.rows as { unit_label: string; item_label: string; foto_file_id: string; foto_link: string | null }[]) {
      reuseFotoLama.set(`${r.unit_label}\u0000${r.item_label}`, { fileId: r.foto_file_id, link: r.foto_link });
    }
  }
  for (let gi = 0; gi < groupsRaw.length; gi++) {
    if (!groupsRaw[gi] || typeof groupsRaw[gi] !== "object") { res.status(400).json({ error: `Material ${gi + 1} tidak valid` }); return; }
    const g = groupsRaw[gi] as Record<string, unknown>;
    const materialId = g.materialId;
    if (!Number.isInteger(materialId)) { res.status(400).json({ error: `Material ${gi + 1}: materialId tidak valid` }); return; }
    if (seenMat.has(materialId as number)) { res.status(400).json({ error: `Material ${gi + 1}: material sama tidak boleh didaftarkan dua kali dalam satu dokumen` }); return; }
    seenMat.add(materialId as number);
    const unitsRaw = g.units;
    if (!Array.isArray(unitsRaw) || unitsRaw.length === 0) { res.status(400).json({ error: `Material ${gi + 1}: minimal 1 unit harus diisi` }); return; }

    const mat = await pool.query("SELECT id, name, code, sampling_enabled FROM materials WHERE id = $1", [materialId]);
    if (mat.rows.length === 0) { res.status(400).json({ error: `Material ${gi + 1} tidak ditemukan` }); return; }
    const matRow = mat.rows[0] as { id: number; name: string; code: string | null; sampling_enabled: boolean }; // kolom sesuai SELECT
    const materialName = matRow.name;
    const isMcbMaterial = /^\s*(MCB|MCCB)\s+/i.test(matRow.code ?? "");

    // Mode sampling: total unit deklaratif per material; unit terisi = sampel perwakilan.
    let jumlahUnit: number | null = null;
    if (matRow.sampling_enabled) {
      const jumlahUnitRaw = g.jumlahUnit;
      // Mode sampling: jumlah unit deklaratif WAJIB — tanpa ini dokumen sampling tampak seperti dokumen normal.
      if (jumlahUnitRaw === undefined || jumlahUnitRaw === null) {
        res.status(400).json({ error: `Jumlah unit wajib diisi untuk material mode sampling (${materialName})` }); return;
      }
      if (!Number.isInteger(jumlahUnitRaw) || (jumlahUnitRaw as number) < 1) {
        res.status(400).json({ error: `Jumlah unit "${materialName}" harus bilangan bulat >= 1` }); return;
      }
      jumlahUnit = jumlahUnitRaw as number;
    }

    const cfg = await getTemplateConfig(materialId as number); // sudah lolos guard Number.isInteger
    const formTpl = await getFormTemplate(materialId as number); // null = material tanpa template formulir
    // Template dengan label duplikat membuat dokumen gagal disimpan (constraint retur_item_cek).
    if (cfg.size > 0) {
      const dupRows = await pool.query(
        "SELECT label, count(*) AS n FROM retur_template_item WHERE material_id = $1 GROUP BY label HAVING count(*) > 1",
        [materialId],
      );
      if (dupRows.rows.length > 0) {
        const dupLabels = dupRows.rows.map((r) => r.label as string).join(", ");
        res.status(400).json({ error: `Material "${materialName}" — template ceklist memiliki label duplikat: ${dupLabels}. Hubungi admin untuk memperbaiki template sebelum membuat retur` });
        return;
      }
    }
    // Material tanpa template tersimpan DAN tanpa formulir tertaut akan menghasilkan
    // dokumen retur tanpa data berarti — tolak sejak awal (bug dokumen #34/#36).
    // Catatan: presetForMaterialName adalah fallback generik, BUKAN konfigurasi template.
    if (cfg.size === 0 && !formTpl) {
      res.status(400).json({ error: `Material "${materialName}" belum punya template ceklist/formulir — hubungi admin untuk mengatur template sebelum membuat retur` });
      return;
    }
    // Item ceklist yang diharapkan = baris template tersimpan; jika belum ada, preset generik.
    const expectedLabels = isMcbMaterial ? [] : (cfg.size > 0 ? [...cfg.keys()] : presetForMaterialName(materialName));
    const defFieldKeys = formTpl ? formFieldKeys(formTpl.definition) : new Set<string>();
    // kWh jumlah: key kurang5/lebih5 disimpan di formData tapi TIDAK wajib — allowlist aja, mandatory tetap def-only.
    const allowedFormKeys = new Set(defFieldKeys);
    if (formTpl && isKwhJumlahDef(formTpl.definition)) {
      allowedFormKeys.add("kurang5");
      allowedFormKeys.add("lebih5");
    }
    const mandatoryKeys = defFieldKeys;
    const fieldLabelByKey = new Map<string, string>();
    if (formTpl) {
      const flds = (formTpl.definition.fields ?? {}) as Record<string, unknown>;
      for (const side of ["left", "right"]) {
        const arr = Array.isArray(flds[side]) ? (flds[side] as unknown[]) : [];
        for (const item of arr) {
          if (item && typeof item === "object") {
            const o = item as Record<string, unknown>;
            if (typeof o.key === "string") fieldLabelByKey.set(o.key, typeof o.label === "string" ? o.label : o.key);
          }
        }
      }
    }
    const units: ValidUnit[] = [];
    for (let i = 0; i < unitsRaw.length; i++) {
      const entry = unitsRaw[i];
      if (!entry || typeof entry !== "object") { res.status(400).json({ error: `Unit ${i + 1} tidak valid` }); return; }
      const u = entry as Record<string, unknown>; // fields parsed via typeof guards below
      const label = typeof u.label === "string" && u.label.trim() ? u.label.trim() : `Unit ${i + 1}`;
      // Koreksi: tandai item tanpa foto baru yang punya foto lama pada unit+item yang sama.
      if (existingDocId !== null) {
        const ul = typeof u.label === "string" && u.label.trim() ? u.label.trim() : "";
        for (const itRaw of (Array.isArray(u.items) ? (u.items as Record<string, unknown>[]) : [])) {
          if (!itRaw || typeof itRaw !== "object" || itRaw.foto) continue;
          const lab = typeof itRaw.label === "string" ? itRaw.label.trim() : "";
          if (lab && reuseFotoLama.has(`${ul}\u0000${lab}`)) itRaw.fotoIkutLama = true;
        }
      }
      const v = validateCekItems(u.items, cfg, "pengawas");
      if (!v.ok) { res.status(400).json({ error: `Material "${materialName}" unit "${label}": ${v.error}` }); return; }
      // Server WAJIBKAN seluruh item template terisi — dulu items [] lolos begitu saja.
      const gotLabels = new Set(v.items.map((x) => x.label));
      const missingLabels = expectedLabels.filter((l) => !gotLabels.has(l));
      if (missingLabels.length > 0) {
        res.status(400).json({ error: `Material "${materialName}" unit "${label}": ceklist belum lengkap — belum diisi: ${missingLabels.join(", ")}` });
        return;
      }
      // formData: hanya key milik definisi form material; string kosong dibuang.
      let unitFormData: Record<string, string> | null = null;
      if (formTpl) {
        const fd: Record<string, string> = {};
        const raw = u.formData;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
            if (!allowedFormKeys.has(k)) continue;
            if (typeof val !== "string" || !val.trim()) continue;
            if (val.trim().length > 200) { res.status(400).json({ error: `Unit "${label}": field "${k}" maksimal 200 karakter` }); return; }
            fd[k] = val.trim();
          }
        }
        // Field "A. DATA MATERIAL" mandatory untuk material dengan template formulir.
        const missingForm = [...mandatoryKeys].filter((k) => !fd[k]);
        if (missingForm.length > 0) {
          res.status(400).json({ error: `Material "${materialName}" unit "${label}": isian data material wajib diisi — belum: ${missingForm.map((k) => fieldLabelByKey.get(k) ?? k).join(", ")}` });
          return;
        }
        unitFormData = Object.keys(fd).length > 0 ? fd : null;
      }
      units.push({ label, items: v.items, formData: unitFormData });
    }
    groups.push({ materialId: materialId as number, materialName, sampling: matRow.sampling_enabled, jumlahUnit, units });
  }
  const anySampling = groups.some((g) => g.sampling);
  const totalUnits = groups.reduce((a, g) => a + g.units.length, 0);
  const materialNames = groups.map((g) => g.materialName);

  // Lampiran (hanya bila ada material sampling): gambar/PDF <=8MB, maks 10 file — diunggah ke folder dokumen di Drive.
  type LampiranInput = { name: string; dataUrl: string };
  const lampiranInputs: LampiranInput[] = [];
  const lampiranPassthrough: LampiranFile[] = [];
  // Payload mengirim lampiran: [] secara eksplisit = user menghapus semua lampiran di form.
  let lampiranCleared = false;
  if (anySampling && Array.isArray(lampiranRaw)) {
    if (lampiranRaw.length === 0) lampiranCleared = true;
    if (lampiranRaw.length > 20) { res.status(400).json({ error: "Maksimal 20 dokumen lampiran" }); return; }
    for (const lfRaw of lampiranRaw) {
      const lf = lfRaw as Record<string, unknown>;
      // Passthrough: entri lampiran yang SUDAH tersimpan di Drive (dikirim kembali oleh form
      // koreksi agar tidak hilang saat menambah lampiran baru) — dipertahankan apa adanya.
      if (typeof lf.fileId === "string" && lf.fileId.trim() && typeof lf.dataUrl !== "string") {
        const pn = typeof lf.name === "string" && lf.name.trim() ? lf.name.trim().slice(0, 120) : "lampiran";
        lampiranPassthrough.push({ name: pn, fileId: lf.fileId.trim(), webViewLink: typeof lf.webViewLink === "string" ? lf.webViewLink : "" });
        continue;
      }
      const dataUrl = typeof lf.dataUrl === "string" ? lf.dataUrl : "";
      const name = typeof lf.name === "string" && lf.name.trim() ? lf.name.trim().slice(0, 120) : "lampiran";
      if (!/^data:(image\/[a-z0-9.+-]+|application\/pdf|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|application\/vnd\.ms-excel);base64,/i.test(dataUrl) && !/\.(xlsx|xls)$/i.test(name)) {
        res.status(400).json({ error: `Lampiran "${name}": hanya gambar, PDF, atau Excel` }); return;
      }
      if (dataUrl.length > 11_000_000) { res.status(400).json({ error: `Lampiran "${name}": maksimal ±8 MB` }); return; }
      lampiranInputs.push({ name, dataUrl });
    }
  }

  const drive = await getReturDriveStatus();
  if (!drive.connected) { res.status(400).json({ error: DRIVE_NOT_CONNECTED_MSG }); return; }

  // Foto ditata per folder: Retur/RETUR-<tanggal>-<material>/Unit <n> - <label>/.
  // Dokumen multi-material: folder "<material> Unit <n> - <label>" per unit.
  // Gagal upload → 502; tidak ada baris DB yang ditulis sebelum upload selesai.
  const stamp = Date.now();
  let docFolderId = "";
  let tug10File: DriveFile;
  let lampiranFiles: LampiranFile[] = [];
  let unitFiles: (DriveFile | null)[][][] = [];  // [group][unit][item]
  let unitFolderIds: string[][] = [];            // [group][unit]
  try {
    if (existingDocId === null) {
      const root = await ensureReturFolder();
      const docFolderName = groups.length === 1
        ? `RETUR-${formatFolderStamp(new Date())}-${sanitizeFolderName(materialNames[0])}`
        : `RETUR-${formatFolderStamp(new Date())}-${sanitizeFolderName(materialNames[0])}+${groups.length}Material`;
      docFolderId = await ensureChildFolder(docFolderName, root);
      tug10File = await uploadReturDataUrl(tug10PhotoStr, `TUG10.${extFromDataUrl(tug10PhotoStr)}`, docFolderId);
    } else {
      // Lengkapi: pakai folder dokumen & foto TUG.10 peninggalan intake — tidak upload ulang.
      const ex = await pool.query(
        "SELECT folder_file_id, tug10_file_id, tug10_link FROM retur_dokumen WHERE id = $1",
        [existingDocId],
      );
      const exRow = ex.rows[0] as { folder_file_id: string | null; tug10_file_id: string | null; tug10_link: string | null };
      if (!exRow.tug10_file_id) { res.status(409).json({ error: "Dokumen intake tidak memiliki foto TUG10" }); return; }
      docFolderId = exRow.folder_file_id ?? (await ensureReturFolder());
      tug10File = { fileId: exRow.tug10_file_id, webViewLink: exRow.tug10_link ?? "" };
    }
    if (lampiranInputs.length > 0) {
      // Ada lampiran baru di payload -> yang baru di-upload + passthrough yang lama.
      lampiranFiles = await Promise.all(lampiranInputs.map(async (lf, li) => {
        const ext = lf.dataUrl.startsWith("data:application/pdf") ? "pdf"
          : lf.dataUrl.startsWith("data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") ? "xlsx"
          : lf.dataUrl.startsWith("data:application/vnd.ms-excel") ? "xls"
          : /\.(xlsx|xls)$/i.test(lf.name) ? (lf.name.toLowerCase().endsWith(".xls") ? "xls" : "xlsx")
          : extFromDataUrl(lf.dataUrl);
        const up = await uploadReturDataUrl(lf.dataUrl, `Lampiran-${li + 1}-${sanitizeFolderName(lf.name)}.${ext}`, docFolderId);
        return { name: lf.name, fileId: up.fileId, webViewLink: up.webViewLink };
      }));
      lampiranFiles = [...lampiranPassthrough, ...lampiranFiles];
    } else if (lampiranPassthrough.length > 0) {
      lampiranFiles = [...lampiranPassthrough];
    } else if (existingDocId !== null && !lampiranCleared) {
      // Koreksi TANPA lampiran baru: pertahankan lampiran yang sudah ada di dokumen.
      const exl = await pool.query("SELECT lampiran FROM retur_dokumen WHERE id = $1", [existingDocId]);
      const exLamp = exl.rows[0]?.lampiran;
      lampiranFiles = Array.isArray(exLamp) ? (exLamp as LampiranFile[]) : [];
    }
    // 1) Buat folder unit SECARA PARALEL (batas concurrency) — sebelumnya satu per satu.
    const folderJobs: { gi: number; ui: number; name: string }[] = [];
    groups.forEach((g, gi) => {
      g.units.forEach((unit, ui) => {
        folderJobs.push({
          gi,
          ui,
          name: groups.length === 1
            ? `Unit ${ui + 1} - ${sanitizeFolderName(unit.label)}`
            : `${sanitizeFolderName(g.materialName)} Unit ${ui + 1} - ${sanitizeFolderName(unit.label)}`,
        });
      });
    });
    const folderIds = await runWithConcurrency(folderJobs, 8, async (job) => await ensureChildFolder(job.name, docFolderId));
    unitFolderIds = groups.map(() => []);
    folderJobs.forEach((job, k) => { unitFolderIds[job.gi][job.ui] = folderIds[k]; });

    // 2) Upload foto — SECARA PARALEL + deduplikasi per folder (foto identik 1 upload, dipakai bersama item).
    const photoJobs: { gi: number; ui: number; ii: number; foto: string; folderId: string }[] = [];
    groups.forEach((g, gi) => {
      g.units.forEach((unit, ui) => {
        unit.items.forEach((it, ii) => {
          if (it.foto) photoJobs.push({ gi, ui, ii, foto: it.foto, folderId: unitFolderIds[gi][ui] });
        });
      });
    });
    const uniquePhotos = new Map<string, { foto: string; folderId: string; jobs: { gi: number; ui: number; ii: number }[] }>();
    for (const job of photoJobs) {
      const key = `${job.folderId}|${job.foto}`;
      const existing = uniquePhotos.get(key);
      if (existing) existing.jobs.push({ gi: job.gi, ui: job.ui, ii: job.ii });
      else uniquePhotos.set(key, { foto: job.foto, folderId: job.folderId, jobs: [{ gi: job.gi, ui: job.ui, ii: job.ii }] });
    }
    const uniqueList = [...uniquePhotos.values()];
    const photoResults = await runWithConcurrency(uniqueList, 6, async (u) => {
      const first = u.jobs[0];
      return uploadReturDataUrl(u.foto, `U${first.gi + 1}-${first.ui + 1}-I${first.ii + 1}-${stamp}.${extFromDataUrl(u.foto)}`, u.folderId);
    });
    unitFiles = groups.map((g, gi) => g.units.map((unit, ui) => unit.items.map(() => null)));
    uniqueList.forEach((u, i) => {
      const f = photoResults[i];
      for (const j of u.jobs) unitFiles[j.gi][j.ui][j.ii] = f;
    });
  } catch (err: unknown) {
    logger.error({ err }, "Retur: upload foto ke Drive gagal");
    res.status(502).json({ error: "Gagal upload foto ke Google Drive" });
    return;
  }

  const client = await pool.connect();
  let dokumenId = 0;
  try {
    await client.query("BEGIN");
    if (existingDocId === null) {
      const docRes = await client.query(
        `INSERT INTO retur_dokumen (material_id, tug10_file_id, tug10_link, folder_file_id, catatan, pengawas_id, jumlah_unit, lampiran)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING id`,
        [
          groups[0].materialId,
          tug10File.fileId,
          tug10File.webViewLink || null,
          docFolderId,
          typeof catatan === "string" && catatan.trim() ? catatan.trim() : null,
          actor.id,
          groups.length === 1 ? groups[0].jumlahUnit : null, // multi: jumlah_unit per material ada di junction
          JSON.stringify(lampiranFiles),
        ],
      );
      const docRow = docRes.rows[0] as { id: number }; // RETURNING id
      dokumenId = docRow.id;
    } else {
      // Lengkapi: baris dokumen intake SUDAH ada — status bertransisi, bukan insert baru.
      const upd = await client.query(
        `UPDATE retur_dokumen
            SET status = 'checked_supervisor', checked_at = NOW(), jumlah_unit = $1, lampiran = $2::jsonb,
                reject_alasan = NULL, rejected_at = NULL
          WHERE id = $3 AND status IN ('intake', 'checked_supervisor')
          RETURNING id`,
        [groups.length === 1 ? groups[0].jumlahUnit : null, JSON.stringify(lampiranFiles), existingDocId],
      );
      if (upd.rows.length === 0) {
        await client.query("ROLLBACK"); // race: status sudah berubah oleh proses lain
        res.status(409).json({ error: "Dokumen tidak dapat diubah lagi — muat ulang halaman" });
        return;
      }
      dokumenId = (upd.rows[0] as { id: number }).id;
      // Koreksi: hapus unit & ceklist lama dulu — tanpa ini, save berikutnya MENAMBAH
      // unit baru di atas yang lama sehingga jumlah unit membengkak. Foto lama di Drive dibiarkan
      // (reuse map sudah dibangun sebelum transaksi).
      await client.query("DELETE FROM retur_item_cek WHERE unit_id IN (SELECT id FROM retur_unit WHERE dokumen_id = $1)", [dokumenId]);
      await client.query("DELETE FROM retur_unit WHERE dokumen_id = $1", [dokumenId]);
      await client.query("DELETE FROM retur_dokumen_material WHERE dokumen_id = $1 AND material_id <> ALL($2::int[])", [dokumenId, groups.map((g) => g.materialId)]);
    }

    // Daftar material dokumen + jumlah_unit sampling per material.
    for (const g of groups) {
      await client.query(
        `INSERT INTO retur_dokumen_material (dokumen_id, material_id, jumlah_unit) VALUES ($1, $2, $3)
         ON CONFLICT (dokumen_id, material_id) DO UPDATE SET jumlah_unit = EXCLUDED.jumlah_unit`,
        [dokumenId, g.materialId, g.jumlahUnit],
      );
    }

    for (let gi = 0; gi < groups.length; gi++) {
      for (let ui = 0; ui < groups[gi].units.length; ui++) {
        const unit = groups[gi].units[ui];
        const unitRes = await client.query(
          "INSERT INTO retur_unit (dokumen_id, material_id, label, folder_file_id, form_data) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id",
          [dokumenId, groups[gi].materialId, unit.label, unitFolderIds[gi][ui], unit.formData ? JSON.stringify(unit.formData) : null],
        );
        const unitRow = unitRes.rows[0] as { id: number }; // RETURNING id
        const unitId = unitRow.id;
        for (let ii = 0; ii < unit.items.length; ii++) {
          const it = unit.items[ii];
          const reuse = it.fotoIkutLama ? reuseFotoLama.get(`${unit.label}\u0000${it.label}`) : undefined;
          const f = unitFiles[gi][ui][ii] ?? (reuse ? { fileId: reuse.fileId, webViewLink: reuse.link ?? undefined } : undefined);
          await client.query(
            `INSERT INTO retur_item_cek (unit_id, stage, item_label, hasil, catatan, foto_file_id, foto_link)
             VALUES ($1, 'pengawas', $2, $3, $4, $5, $6)`,
            [unitId, it.label, it.hasil, it.catatan, f?.fileId ?? null, f?.webViewLink ?? null],
          );
        }
      }
    }

    const message = isRevision
      ? `Revisi Retur ${materialNames.join(", ")} (${totalUnits} unit) oleh ${actor.username} — menunggu verifikasi gudang.`
      : `Retur ${materialNames.join(", ")} (${totalUnits} unit) oleh ${actor.username} selesai diceklist — menunggu verifikasi gudang.`;
    await client.query(
      `INSERT INTO retur_notifikasi (user_id, dokumen_id, message)
       SELECT u.id, $1, $2
       FROM users u
       WHERE (u.role = 'master' OR u.menu_access @> '["retur:gudang"]'::jsonb)
         AND u.id <> $3`,
      [dokumenId, message, actor.id],
    );
    await client.query("COMMIT");
  } catch (err: unknown) {
    await client.query("ROLLBACK");
    logger.error({ err }, "Retur: simpan dokumen gagal");
    res.status(500).json({ error: "Gagal menyimpan dokumen retur" });
    return;
  } finally {
    client.release();
  }

  // Dokumen tersimpan → draft user ini tidak relevan lagi di perangkat mana pun.
  await pool.query("DELETE FROM retur_draft WHERE user_id = $1", [actor.id]);

  const detail = await buildReturDetail(dokumenId);
  res.status(existingDocId === null ? 201 : 200).json(detail);
}

// ─── Draft "Buat Retur" lintas perangkat ──────────────────────────────────────
// FE menyimpan draft di IndexedDB (offline-first) dan menyinkronkan salinan ke sini
// supaya device lain bisa memuat draft yang sama. payload = struktur ReturDraft FE.
// mergePhotos=true ("lite push"): foto/lampiran dikirim kosong dan diisi kembali dari
// salinan tersimpan — FE hanya mengirim lite bila susunan foto TIDAK berubah
// (photoSignature cocok), jadi posisi merge selalu aman.
const DRAFT_MAX_BYTES = 60_000_000;
const DRAFT_MAX_AGE_DAYS = 14;

function draftShapeOk(p: unknown): p is Record<string, unknown> {
  return !!p && typeof p === "object" && !Array.isArray(p) && Array.isArray((p as Record<string, unknown>).groups);
}

function mergeDraftPhotos(incoming: Record<string, unknown>, stored: unknown): void {
  if (!stored || typeof stored !== "object") return;
  const s = stored as Record<string, unknown>;
  if (!incoming.tug10 && typeof s.tug10 === "string") incoming.tug10 = s.tug10;
  const sg0 = s.groups;
  const ig0 = incoming.groups;
  if (!Array.isArray(sg0) || !Array.isArray(ig0)) return;
  for (let gi = 0; gi < ig0.length; gi++) {
    const ig = ig0[gi] as Record<string, unknown> | null;
    const sg = gi < sg0.length ? (sg0[gi] as Record<string, unknown> | null) : null;
    if (!ig || !sg || typeof ig !== "object" || typeof sg !== "object") continue;
    const il = Array.isArray(ig.lampiranFiles) ? (ig.lampiranFiles as Record<string, unknown>[]) : [];
    const sl = Array.isArray(sg.lampiranFiles) ? (sg.lampiranFiles as Record<string, unknown>[]) : [];
    for (let li = 0; li < il.length; li++) {
      const item = il[li];
      const src = li < sl.length ? sl[li] : undefined;
      if (item && !item.dataUrl && src && typeof src.dataUrl === "string") item.dataUrl = src.dataUrl;
    }
    const iu = Array.isArray(ig.units) ? (ig.units as Record<string, unknown>[]) : [];
    const su = Array.isArray(sg.units) ? (sg.units as Record<string, unknown>[]) : [];
    for (let ui = 0; ui < iu.length; ui++) {
      const iUnit = iu[ui];
      const sUnit = ui < su.length ? (su[ui] as Record<string, unknown> | null) : null;
      if (!iUnit || !sUnit || typeof iUnit !== "object" || typeof sUnit !== "object") continue;
      const ii = Array.isArray(iUnit.items) ? (iUnit.items as Record<string, unknown>[]) : [];
      const si = Array.isArray(sUnit.items) ? (sUnit.items as Record<string, unknown>[]) : [];
      for (let k = 0; k < ii.length; k++) {
        const it = ii[k];
        const src = k < si.length ? si[k] : undefined;
        if (it && !it.foto && src && typeof src.foto === "string") it.foto = src.foto;
      }
    }
  }
}

// GET /api/retur/draft — salinan draft user ini (null bila tidak ada / sudah basi).
router.get("/retur/draft", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  // Draft basi dibuang saat disentuh — tanpa cron.
  await pool.query(
    "DELETE FROM retur_draft WHERE user_id = $1 AND updated_at < NOW() - ($2 || ' days')::interval",
    [actor.id, String(DRAFT_MAX_AGE_DAYS)],
  );
  const r = await pool.query("SELECT payload, updated_at FROM retur_draft WHERE user_id = $1", [actor.id]);
  if (r.rows.length === 0) { res.json({ payload: null }); return; }
  res.json({ payload: r.rows[0].payload, updatedAt: r.rows[0].updated_at });
});

// PUT /api/retur/draft — simpan/perbarui draft (last-write-wins antar perangkat).
router.put("/retur/draft", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const body = bodyObject(req);
  const payload = body.payload;
  if (!draftShapeOk(payload)) { res.status(400).json({ error: "Payload draft tidak valid" }); return; }
  if (JSON.stringify(payload).length > DRAFT_MAX_BYTES) { res.status(413).json({ error: "Draft terlalu besar untuk disinkronkan" }); return; }
  if (body.mergePhotos === true) {
    const prev = await pool.query("SELECT payload FROM retur_draft WHERE user_id = $1", [actor.id]);
    if (prev.rows.length > 0) mergeDraftPhotos(payload, prev.rows[0].payload);
  }
  // Serialize SETELAH merge — lite push harus menyimpan foto hasil merge, bukan yang kosong.
  const serialized = JSON.stringify(payload);
  const r = await pool.query(
    `INSERT INTO retur_draft (user_id, payload, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (user_id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
     RETURNING updated_at`,
    [actor.id, serialized],
  );
  res.json({ ok: true, updatedAt: r.rows[0].updated_at });
});

// DELETE /api/retur/draft — buang draft (tombol "Buang draft & kosongkan").
router.delete("/retur/draft", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  await pool.query("DELETE FROM retur_draft WHERE user_id = $1", [actor.id]);
  res.json({ ok: true });
});

// ─── GET /api/retur — daftar dokumen (gudang: semua; selain gudang: milik sendiri)
router.get("/retur", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const isGudang = actor.role === "master" || actor.menuAccess.includes("retur:gudang");

  const qRaw = req.query.q;
  const statusRaw = req.query.status;
  const keputusanRawQ = req.query.keputusan;
  const pengawasRaw = req.query.pengawas;
  const q = typeof qRaw === "string" ? qRaw.trim() : "";
  const statusF = statusRaw === "intake" || statusRaw === "checked_supervisor" || statusRaw === "completed" ? statusRaw : "";
  const keputusanF = keputusanRawQ === "layak_pakai" || keputusanRawQ === "usul_hapus" ? keputusanRawQ : "";
  const pengawasF = Number.isInteger(Number(pengawasRaw)) && Number(pengawasRaw) > 0 ? Number(pengawasRaw) : 0;

  const conds: string[] = [];
  const args: (string | number)[] = [];
  if (!isGudang) { args.push(actor.id); conds.push(`d.pengawas_id = $${args.length}`); }
  if (statusF) { args.push(statusF); conds.push(`d.status = $${args.length}`); }
  if (pengawasF && isGudang) { args.push(pengawasF); conds.push(`d.pengawas_id = $${args.length}`); }
  if (q) {
    // Pencarian partial & toleran spasi/tanda hubung: mengetik sebagian nomor TUG (mis. 4 digit
    // terakhir) atau kode material tetap menemukan dokumen. Nomor dinormalisasi (spasi & '-' dibuang)
    // di kedua sisi sehingga "5533-0261-2037-210" == "553302612037210" == "2037210".
    const norm = q.replace(/[\s\-]+/g, "");
    args.push(`%${norm}%`);
    let orCond = `(REPLACE(REPLACE(m.name, ' ', ''), '-', '') ILIKE $${args.length}
      OR REPLACE(REPLACE(m.code, ' ', ''), '-', '') ILIKE $${args.length}
      OR REPLACE(REPLACE(coalesce(d.catatan, ''), ' ', ''), '-', '') ILIKE $${args.length}
      OR REPLACE(REPLACE(coalesce(d.nomor_inspeksi, ''), ' ', ''), '-', '') ILIKE $${args.length}
      OR EXISTS (SELECT 1 FROM retur_dokumen_material dq JOIN materials m3 ON m3.id = dq.material_id
                 WHERE dq.dokumen_id = d.id AND (REPLACE(REPLACE(m3.name, ' ', ''), '-', '') ILIKE $${args.length} OR REPLACE(REPLACE(m3.code, ' ', ''), '-', '') ILIKE $${args.length})))`;
    if (/^\d+$/.test(norm)) {
      // q angka: juga cocokkan ID dokumen dengan awalan (bagian dari OR, BUKAN AND terpisah).
      args.push(`${norm}`);
      orCond += ` OR d.id::text LIKE $${args.length} || '%'`;
    }
    conds.push(`(${orCond})`);
  }
  if (keputusanF) { args.push(keputusanF); conds.push(`EXISTS (SELECT 1 FROM retur_unit fu WHERE fu.dokumen_id = d.id AND fu.keputusan = $${args.length})`); }

  const result = await pool.query(
    `SELECT d.id, d.material_id, m.name AS material_name, m.code AS material_code, d.status, d.jumlah_unit, d.lampiran,
            d.tug10_file_id, d.tug10_link, d.catatan, d.gudang_catatan, d.nomor_inspeksi,
            d.pengawas_id, p.username AS pengawas_name,
            d.gudang_id, g.username AS gudang_name,
            (SELECT COUNT(*)::int FROM retur_unit u WHERE u.dokumen_id = d.id) AS unit_count,
            (SELECT json_agg(json_build_object('id', m2.id, 'name', m2.name, 'code', m2.code, 'jumlahUnit', dm.jumlah_unit, 'nomorInspeksi', dm.nomor_inspeksi) ORDER BY dm.id)
             FROM retur_dokumen_material dm JOIN materials m2 ON m2.id = dm.material_id
             WHERE dm.dokumen_id = d.id) AS materials,
            (SELECT array_agg(DISTINCT u.keputusan) FROM retur_unit u
              WHERE u.dokumen_id = d.id AND u.keputusan IS NOT NULL) AS keputusan_values,
            d.created_at, d.checked_at, d.completed_at, d.paraf_gudang, d.reject_alasan, d.rejected_at, d.ba_inspeksi
     FROM retur_dokumen d
     LEFT JOIN materials m ON m.id = d.material_id
     JOIN users p ON p.id = d.pengawas_id
     LEFT JOIN users g ON g.id = d.gudang_id
     ${conds.length ? `WHERE ${conds.join(" AND ")}` : ""}
     ORDER BY d.created_at DESC, d.id DESC`,
    args,
  );
  const rows = result.rows as DocJoinedRow[]; // kolom sesuai SELECT
  res.json(
    rows.map((d) => ({
      id: d.id,
      materialId: d.material_id,
      materialName: d.material_name,
      materialCode: d.material_code ?? null,
      status: d.status,
      jumlahUnit: d.jumlah_unit ?? null,
      lampiran: Array.isArray(d.lampiran) ? (d.lampiran as LampiranFile[]) : [],
      tug10FileId: d.tug10_file_id,
      tug10Link: d.tug10_link,
      catatan: d.catatan,
      gudangCatatan: d.gudang_catatan,
      nomorInspeksi: d.nomor_inspeksi ?? null,
      pengawasId: d.pengawas_id,
      pengawasName: d.pengawas_name,
      gudangId: d.gudang_id,
      gudangName: d.gudang_name,
      unitCount: d.unit_count ?? 0,
      materials: Array.isArray(d.materials) && d.materials.length > 0
        ? (d.materials as { id: number; name: string; code: string | null; jumlahUnit: number | null; nomorInspeksi: string | null }[])
        : d.material_id == null
          ? [] // dokumen intake: belum ada material
          : [{ id: d.material_id, name: d.material_name ?? "", code: d.material_code ?? null, jumlahUnit: d.jumlah_unit ?? null, nomorInspeksi: d.nomor_inspeksi ?? null }],
      keputusan: Array.isArray(d.keputusan_values) ? (d.keputusan_values.length === 1 ? d.keputusan_values[0] : d.keputusan_values.length > 1 ? "campur" : null) : null,
      createdAt: new Date(d.created_at).toISOString(),
      checkedAt: d.checked_at ? new Date(d.checked_at).toISOString() : null,
      parafGudang: d.paraf_gudang ?? false,
      completedAt: d.completed_at ? new Date(d.completed_at).toISOString() : null,
      rejectAlasan: d.reject_alasan ?? null,
      rejectedAt: d.rejected_at ? new Date(d.rejected_at).toISOString() : null,
      baInspeksi: Array.isArray(d.ba_inspeksi) ? (d.ba_inspeksi as LampiranFile[]) : [],
    })),
  );
});

// ── Nomor Inspeksi PER MATERIAL — hanya master, diisi dari Riwayat setelah verifikasi ──
// Payload baru: { materials: [{ materialId, nomorInspeksi }] }.
// Payload lama { nomorInspeksi } diterima utk kompat: nilai diterapkan ke SEMUA material dokumen.
router.put("/retur/:id/inspeksi", async (req: Request, res: Response) => {
  const actor = await requireReturMaster(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID dokumen tidak valid" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const docRes = await pool.query("SELECT status FROM retur_dokumen WHERE id = $1", [id]);
  if (docRes.rows.length === 0) { res.status(404).json({ error: "Dokumen tidak ditemukan" }); return; }
  if ((docRes.rows[0] as { status: string }).status !== "completed") {
    res.status(400).json({ error: "Nomor inspeksi hanya dapat diisi setelah verifikasi selesai" });
    return;
  }

  // Material dokumen (junction rows; fallback ke material dokumen utk data lama).
  const matsRes = await pool.query(
    `SELECT dm.material_id, m.name
     FROM retur_dokumen_material dm JOIN materials m ON m.id = dm.material_id
     WHERE dm.dokumen_id = $1 ORDER BY dm.id`,
    [id],
  );
  const docMats = (matsRes.rows as { material_id: number; name: string }[]).map((x) => ({ id: x.material_id, name: x.name }));
  if (docMats.length === 0) {
    const legacy = await pool.query("SELECT material_id, name FROM materials m JOIN retur_dokumen d ON d.material_id = m.id WHERE d.id = $1", [id]);
    if (legacy.rows.length === 0) { res.status(404).json({ error: "Dokumen tidak ditemukan" }); return; }
    const { material_id, name } = legacy.rows[0] as { material_id: number; name: string };
    docMats.push({ id: material_id, name });
  }
  const docMatIds = new Set(docMats.map((m) => m.id));

  // Normalisasi payload -> daftar { materialId, nomorInspeksi }.
  let targets: { materialId: number; nomorInspeksi: string | null }[];
  const legacyRaw = typeof body.nomorInspeksi === "string" ? body.nomorInspeksi.trim() : "";
  if (Array.isArray(body.materials)) {
    targets = [];
    const seen = new Set<number>();
    for (const rawItem of body.materials as unknown[]) {
      const item = (rawItem ?? {}) as Record<string, unknown>;
      const mid = Number(item.materialId);
      if (!Number.isInteger(mid)) { res.status(400).json({ error: "materialId tidak valid" }); return; }
      if (!docMatIds.has(mid)) { res.status(400).json({ error: `Material #${mid} bukan milik dokumen ini` }); return; }
      if (seen.has(mid)) { res.status(400).json({ error: `Material #${mid} dobel dalam payload` }); return; }
      seen.add(mid);
      const raw = typeof item.nomorInspeksi === "string" ? item.nomorInspeksi.trim() : "";
      if (raw.length > 100) { res.status(400).json({ error: "Nomor inspeksi maksimal 100 karakter" }); return; }
      targets.push({ materialId: mid, nomorInspeksi: raw || null });
    }
  } else {
    // Payload lama { nomorInspeksi }: diterapkan ke semua material dokumen.
    if (legacyRaw.length > 100) { res.status(400).json({ error: "Nomor inspeksi maksimal 100 karakter" }); return; }
    targets = docMats.map((m) => ({ materialId: m.id, nomorInspeksi: legacyRaw || null }));
  }

  for (const t of targets) {
    const has = await pool.query(
      "SELECT id FROM retur_dokumen_material WHERE dokumen_id = $1 AND material_id = $2",
      [id, t.materialId],
    );
    if (has.rows.length > 0) {
      await pool.query(
        "UPDATE retur_dokumen_material SET nomor_inspeksi = $3 WHERE dokumen_id = $1 AND material_id = $2",
        [id, t.materialId, t.nomorInspeksi],
      );
    } else {
      // Data lama tanpa junction row: buat junction row on-demand (tanpa jumlah_unit).
      await pool.query(
        "INSERT INTO retur_dokumen_material (dokumen_id, material_id, nomor_inspeksi) VALUES ($1, $2, $3) ON CONFLICT (dokumen_id, material_id) DO UPDATE SET nomor_inspeksi = $3",
        [id, t.materialId, t.nomorInspeksi],
      );
    }
  }

  // Query ulang nilai final semua material dokumen.
  const finalRes = await pool.query(
    `SELECT dm.material_id, m.name, dm.nomor_inspeksi
     FROM retur_dokumen_material dm JOIN materials m ON m.id = dm.material_id
     WHERE dm.dokumen_id = $1 ORDER BY dm.id`,
    [id],
  );
  const finalMaterials = finalRes.rows.length > 0
    ? (finalRes.rows as { material_id: number; name: string; nomor_inspeksi: string | null }[]).map((x) => ({ materialId: x.material_id, name: x.name, nomorInspeksi: x.nomor_inspeksi ?? null }))
    : docMats.map((m) => ({ materialId: m.id, name: m.name, nomorInspeksi: null as string | null }));

  res.json({ ok: true, materials: finalMaterials });
});

// ═══ ROUTE DYNAMIC — setelah statis; :id dijaga numerik ════════════════════════

// ─── PUT /api/retur/:id/tug10 — unggah ulang foto TUG10 (tandatangan lengkap) ───
// Master boleh semua; selain master hanya pembuat dokumen. File lama di Drive
// dihapus (best-effort) supaya folder dokumen rapi dengan satu TUG10 terbaru.
router.put("/retur/:id/tug10", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }

  const body = bodyObject(req);
  const tug10 = body.tug10;
  if (!isImageDataUrl(tug10)) { res.status(400).json({ error: "Foto TUG10 harus berformat gambar" }); return; }
  if (typeof tug10 === "string" && tug10.length > 11_000_000) { res.status(400).json({ error: "Foto TUG10 maksimal ±8 MB" }); return; }

  const doc = await pool.query(
    "SELECT id, tug10_file_id, folder_file_id, pengawas_id FROM retur_dokumen WHERE id = $1",
    [id]
  );
  if (doc.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const docRow = doc.rows[0] as { id: number; tug10_file_id: string | null; folder_file_id: string | null; pengawas_id: number };
  if (actor.role !== "master" && docRow.pengawas_id !== actor.id) {
    res.status(403).json({ error: "Hanya pembuat dokumen atau master yang dapat mengganti foto TUG10" }); return;
  }

  const drive = await getReturDriveStatus();
  if (!drive.connected) { res.status(400).json({ error: DRIVE_NOT_CONNECTED_MSG }); return; }

  // Folder tujuan: folder dokumen (struktur baru) atau folder root Retur (dokumen lama tanpa folder).
  const folderId = docRow.folder_file_id ?? (await ensureReturFolder());
  const ext = extFromDataUrl(tug10);
  let up: { fileId: string; webViewLink: string };
  try {
    up = await uploadReturDataUrl(tug10, `TUG10-dok${id}-${Date.now()}.${ext}`, folderId);
  } catch (err) {
    logger.error({ err, docId: id }, "Retur: upload TUG10 ulang gagal");
    res.status(502).json({ error: "Gagal mengunggah foto TUG10 ke Google Drive" }); return;
  }

  try {
    await pool.query(
      "UPDATE retur_dokumen SET tug10_file_id = $1, tug10_link = $2 WHERE id = $3",
      [up.fileId, up.webViewLink, id]
    );
  } catch (err) {
    logger.error({ err, docId: id }, "Retur: gagal simpan TUG10 baru ke DB");
    res.status(500).json({ error: "Gagal menyimpan foto TUG10" }); return;
  }

  // Hapus file TUG10 lama dari Drive (best-effort) — kegagalan tidak membatalkan.
  if (docRow.tug10_file_id && docRow.tug10_file_id !== up.fileId) {
    try { await deleteReturFile(docRow.tug10_file_id); }
    catch (err) { logger.warn({ err, fileId: docRow.tug10_file_id, docId: id }, "Retur: gagal hapus file TUG10 lama (best-effort)"); }
  }

  logger.info({ docId: id, actor: actor.username, newFileId: up.fileId }, "Retur: TUG10 diunggah ulang");
  res.json({ ok: true, id, tug10FileId: up.fileId, tug10Link: up.webViewLink });
});

// ─── PUT /api/retur/:id/paraf — tandai/batalkan paraf petugas gudang ────────────
// "TUG.10 sudah di-paraf" = ciri fisik material sudah diterima & dicek petugas.
// Ini PENANDA (penghitung & penenang proses), bukan gerbang — alur tetap jalan tanpa ini.
router.put("/retur/:id/paraf", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }
  const on = bodyObject(req).on === true;
  const upd = await pool.query(
    "UPDATE retur_dokumen SET paraf_gudang = $1 WHERE id = $2 RETURNING id, paraf_gudang",
    [on, id],
  );
  if (upd.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  res.json({ ok: true, id, parafGudang: (upd.rows[0] as { paraf_gudang: boolean }).paraf_gudang });
});

// ─── POST /api/retur/:id/ba-inspeksi (gudang/master) — unggah PDF Berita Acara Inspeksi ──
// Verifikator dapat mengunggah KAPAN SAJA (tidak menunggu paraf). Multi-file diperbolehkan
// (tiap material punya BA sendiri). File di-append ke kolom ba_inspeksi; pengunduh (pengawas)
// baru boleh mengunduh setelah TUG DIPARAF (gerbang di sisi FE).
router.post("/retur/:id/ba-inspeksi", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }
  const filesRaw = bodyObject(req).files;
  if (!Array.isArray(filesRaw) || filesRaw.length === 0) { res.status(400).json({ error: "Pilih minimal satu file PDF" }); return; }
  // Tanpa batas jumlah file per unggahan (permintaan Jack 2026-12-10).
  const inputs: { name: string; dataUrl: string }[] = [];
  for (const raw of filesRaw) {
    const lf = raw as Record<string, unknown>;
    const name = typeof lf.name === "string" && lf.name.trim() ? lf.name.trim().slice(0, 120) : "BA-Inspeksi.pdf";
    const dataUrl = typeof lf.dataUrl === "string" ? lf.dataUrl : "";
    if (!/^data:application\/pdf;base64,/i.test(dataUrl)) { res.status(400).json({ error: `File "${name}" harus PDF` }); return; }
    // Tanpa batas ukuran per file (permintaan Jack 2026-12-10) — plafon praktis hanya limit body express (500mb).
    inputs.push({ name, dataUrl });
  }
  const doc = await pool.query("SELECT id, folder_file_id, pengawas_id, ba_inspeksi FROM retur_dokumen WHERE id = $1", [id]);
  if (doc.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const row = doc.rows[0] as { id: number; folder_file_id: string | null; pengawas_id: number; ba_inspeksi: unknown };
  const drive = await getReturDriveStatus();
  if (!drive.connected) { res.status(400).json({ error: DRIVE_NOT_CONNECTED_MSG }); return; }
  const folderId = row.folder_file_id ?? (await ensureReturFolder());
  const uploaded: LampiranFile[] = [];
  try {
    for (const inp of inputs) {
      const up = await uploadReturDataUrl(inp.dataUrl, `BA-Inspeksi-${sanitizeFolderName(inp.name)}-${Date.now()}`, folderId);
      uploaded.push({ name: inp.name, fileId: up.fileId, webViewLink: up.webViewLink });
    }
  } catch (err) {
    logger.error({ err, docId: id }, "Retur: upload BA Inspeksi gagal");
    res.status(502).json({ error: "Gagal mengunggah BA Inspeksi ke Google Drive" }); return;
  }
  const prev = Array.isArray(row.ba_inspeksi) ? (row.ba_inspeksi as LampiranFile[]) : [];
  const merged = [...prev, ...uploaded];
  await pool.query("UPDATE retur_dokumen SET ba_inspeksi = $1::jsonb WHERE id = $2", [JSON.stringify(merged), id]);
  const message = `BA Inspeksi diunggah oleh ${actor.username} untuk Retur #${id} (${uploaded.length} file).`;
  await pool.query(
    `INSERT INTO retur_notifikasi (user_id, dokumen_id, message)
     SELECT u.id, $1, $2 FROM users u
     WHERE (u.id = $3 OR ((u.role = 'master' OR u.menu_access @> '["retur:gudang"]'::jsonb) AND u.id <> $4))
     GROUP BY u.id`,
    [id, message, row.pengawas_id, actor.id],
  );
  logger.info({ docId: id, actor: actor.username, count: uploaded.length }, "Retur: BA Inspeksi diunggah");
  res.json({ ok: true, id, baInspeksi: merged });
});

// ─── Chunked (resumable) upload BA Inspeksi file besar ────────────────────────────
// File ≤70MB diunggah sekali jalan (POST /ba-inspeksi). File >70MB otomatis dipecah FE
// menjadi chunk ≤40MB (body base64 <100MB = limit per-request Cloudflare proxy),
// dirakit lalu dikirim ke Drive. Chunk disimpan sementara di disk root (~/.retur-ba-tmp;
// /tmp STB adalah tmpfs = RAM) dan dihapus setelah finalize / disapu berkala.
const BA_TMP_ROOT = path.join(os.homedir(), ".retur-ba-tmp");
const BA_CHUNK_MAX = 60_000_000;   // maks byte per chunk
const BA_TOTAL_MAX = 400_000_000;  // maks ukuran file total (RAM STB ±1GB)
let baLastSweep = 0;

function validUploadId(s: unknown): s is string {
  return typeof s === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(s);
}

async function sweepBaTmp(): Promise<void> {
  const now = Date.now();
  if (now - baLastSweep < 10 * 60_000) return;
  baLastSweep = now;
  try {
    const entries = await fs.readdir(BA_TMP_ROOT).catch(() => [] as string[]);
    for (const e of entries) {
      const st = await fs.stat(path.join(BA_TMP_ROOT, e)).catch(() => null);
      if (st && now - st.mtimeMs > 12 * 3_600_000) {
        await fs.rm(path.join(BA_TMP_ROOT, e), { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch { /* best-effort */ }
}

router.post("/retur/:id/ba-inspeksi/chunk", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }
  const b = bodyObject(req) as Record<string, unknown>;
  const { uploadId, index, total, dataUrl } = b;
  if (!validUploadId(uploadId)) { res.status(400).json({ error: "uploadId tidak valid" }); return; }
  if (!Number.isInteger(index) || !Number.isInteger(total) || (total as number) < 1 || (total as number) > 32
    || (index as number) < 0 || (index as number) >= (total as number)) {
    res.status(400).json({ error: "index/total tidak valid" }); return;
  }
  if (typeof dataUrl !== "string" || !/^data:application\/pdf;base64,/i.test(dataUrl)) {
    res.status(400).json({ error: "Chunk harus PDF base64" }); return;
  }
  const buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  if (buf.length === 0 || buf.length > BA_CHUNK_MAX) {
    res.status(400).json({ error: `Ukuran chunk tidak valid (maks ${Math.round(BA_CHUNK_MAX / 1_000_000)} MB)` }); return;
  }
  await fs.mkdir(BA_TMP_ROOT, { recursive: true });
  await sweepBaTmp();
  const dir = path.join(BA_TMP_ROOT, uploadId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `part-${String(index).padStart(3, "0")}`), buf);
  logger.info({ docId: id, uploadId, index, total, bytes: buf.length }, "Retur: chunk BA diterima");
  res.json({ ok: true, index, bytes: buf.length });
});

router.post("/retur/:id/ba-inspeksi/finalize", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  const b = bodyObject(req) as Record<string, unknown>;
  const { uploadId, total } = b;
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 120) : `BA-Inspeksi-${id}.pdf`;
  if (!Number.isInteger(id) || !validUploadId(uploadId) || !Number.isInteger(total) || (total as number) < 1) {
    res.status(400).json({ error: "Parameter finalize tidak valid" }); return;
  }
  const dir = path.join(BA_TMP_ROOT, uploadId);
  const parts: Buffer[] = [];
  let totalBytes = 0;
  for (let i = 0; i < (total as number); i++) {
    const buf = await fs.readFile(path.join(dir, `part-${String(i).padStart(3, "0")}`)).catch(() => null);
    if (!buf) {
      res.status(409).json({ error: `Chunk ${i + 1}/${total} belum diterima — unggah ulang file-nya` }); return;
    }
    parts.push(buf); totalBytes += buf.length;
  }
  if (totalBytes > BA_TOTAL_MAX) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    res.status(400).json({ error: `File terlalu besar (maks ${Math.round(BA_TOTAL_MAX / 1_000_000)} MB)` }); return;
  }
  const doc = await pool.query("SELECT id, folder_file_id, pengawas_id, ba_inspeksi FROM retur_dokumen WHERE id = $1", [id]);
  if (doc.rows.length === 0) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return;
  }
  const row = doc.rows[0] as { id: number; folder_file_id: string | null; pengawas_id: number; ba_inspeksi: unknown };
  const driveStatus = await getReturDriveStatus();
  if (!driveStatus.connected) { res.status(400).json({ error: DRIVE_NOT_CONNECTED_MSG }); return; }
  const folderId = row.folder_file_id ?? (await ensureReturFolder());
  let uploaded: LampiranFile;
  try {
    const up = await uploadReturBuffer(Buffer.concat(parts), `BA-Inspeksi-${sanitizeFolderName(name)}-${Date.now()}`, folderId, "application/pdf");
    uploaded = { name, fileId: up.fileId, webViewLink: up.webViewLink };
  } catch (err) {
    logger.error({ err, docId: id }, "Retur: finalize upload BA gagal");
    res.status(502).json({ error: "Gagal mengunggah BA Inspeksi ke Google Drive" }); return;
  }
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  const prev = Array.isArray(row.ba_inspeksi) ? (row.ba_inspeksi as LampiranFile[]) : [];
  const merged = [...prev, uploaded];
  await pool.query("UPDATE retur_dokumen SET ba_inspeksi = $1::jsonb WHERE id = $2", [JSON.stringify(merged), id]);
  const message = `BA Inspeksi diunggah oleh ${actor.username} untuk Retur #${id} (file besar).`;
  await pool.query(
    `INSERT INTO retur_notifikasi (user_id, dokumen_id, message)
     SELECT u.id, $1, $2 FROM users u
     WHERE (u.id = $3 OR ((u.role = 'master' OR u.menu_access @> '["retur:gudang"]'::jsonb) AND u.id <> $4))
     GROUP BY u.id`,
    [id, message, row.pengawas_id, actor.id],
  );
  logger.info({ docId: id, actor: actor.username, bytes: totalBytes }, "Retur: BA Inspeksi (chunked) diunggah");
  res.json({ ok: true, id, baInspeksi: merged });
});

// ─── GET /api/retur/:id/ba-inspeksi/download?fileId= — stream PDF BA Inspeksi ──────
// Bytes di-stream lewat API (service account Drive) supaya pengunduh TIDAK diarahkan
// ke akun Google. Gerbang server-side: hanya gudang/pengawas pemilik, dokumen harus
// TUG DIPARAF, dan fileId harus ada di daftar ba_inspeksi dokumen ini.
router.get("/retur/:id/ba-inspeksi/download", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  const fileId = typeof req.query.fileId === "string" ? req.query.fileId.trim() : "";
  if (!Number.isInteger(id) || !fileId) { res.status(400).json({ error: "Parameter tidak valid" }); return; }
  const doc = await pool.query(
    "SELECT pengawas_id, paraf_gudang, ba_inspeksi FROM retur_dokumen WHERE id = $1",
    [id],
  );
  if (doc.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const row = doc.rows[0] as { pengawas_id: number; paraf_gudang: unknown; ba_inspeksi: unknown };
  const isGudang = actor.role === "master" || actor.menuAccess.includes("retur:gudang");
  if (!isGudang && row.pengawas_id !== actor.id) { res.status(403).json({ error: "Anda tidak berhak mengunduh dokumen ini" }); return; }
  if (!row.paraf_gudang) { res.status(403).json({ error: "Unduh BA Inspeksi hanya setelah TUG DIPARAF" }); return; }
  const list = Array.isArray(row.ba_inspeksi) ? (row.ba_inspeksi as LampiranFile[]) : [];
  const entry = list.find((f) => f.fileId === fileId);
  if (!entry) { res.status(404).json({ error: "File BA Inspeksi tidak ditemukan pada dokumen ini" }); return; }
  try {
    const { contentType, buffer } = await downloadReturFile(fileId);
    const safeName = (entry.name || `BA-Inspeksi-${id}.pdf`).replace(/["\\]/g, "_");
    res.setHeader("Content-Type", contentType || "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename=\"${safeName}\"`);
    res.send(buffer);
  } catch (err: unknown) {
    logger.error({ err, docId: id, fileId }, "Retur: stream BA Inspeksi gagal");
    res.status(502).json({ error: "Gagal mengambil file BA Inspeksi dari Google Drive" });
  }
});

// ─── GET /api/retur/mode-self — mode pengisian utk pemanggil (intake|form) ───────
router.get("/retur/mode-self", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const row = await pool.query("SELECT retur_mode FROM users WHERE id = $1", [actor.id]);
  res.json({ mode: (row.rows[0]?.retur_mode as string) ?? "intake" });
});

// ─── GET /api/retur/pengaturan/modes (gudang/master) — daftar user retur + mode ───
router.get("/retur/pengaturan/modes", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const result = await pool.query(
    `SELECT id, username, role, retur_mode FROM users
     WHERE role = 'master' OR menu_access @> '["/retur"]'::jsonb OR menu_access @> '["retur:gudang"]'::jsonb
     ORDER BY username`,
  );
  res.json(result.rows as { id: number; username: string; role: string; retur_mode: string }[]);
});

// ─── PUT /api/retur/pengaturan/modes/:userId (gudang/master) — atur mode satu user ─
router.put("/retur/pengaturan/modes/:userId", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const userId = Number(req.params.userId);
  const mode = bodyObject(req).mode;
  if (!Number.isInteger(userId) || (mode !== "intake" && mode !== "form")) {
    res.status(400).json({ error: "Parameter tidak valid (mode harus 'intake' atau 'form')" });
    return;
  }
  if (userId === actor.id) { res.status(400).json({ error: "Tidak dapat mengubah mode sendiri" }); return; }
  const upd = await pool.query(
    `UPDATE users SET retur_mode = $1 WHERE id = $2 AND (role = 'master' OR menu_access @> '["/retur"]'::jsonb OR menu_access @> '["retur:gudang"]'::jsonb) RETURNING id`,
    [mode, userId],
  );
  if (upd.rows.length === 0) { res.status(404).json({ error: "User tidak ditemukan atau tidak memiliki akses retur" }); return; }
  logger.info({ userId, mode, actor: actor.username }, "Retur: mode pengisian user diubah");
  res.json({ ok: true, userId, mode });
});

// ─── GET /api/retur/pengawas (gudang/master) — daftar pengawas utk filter riwayat ──
router.get("/retur/pengawas", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const result = await pool.query(
    `SELECT DISTINCT d.pengawas_id AS id, p.username
     FROM retur_dokumen d JOIN users p ON p.id = d.pengawas_id
     ORDER BY p.username`,
  );
  res.json(result.rows as { id: number; username: string }[]);
});

// ─── GET /api/retur/:id — detail penuh (gudang ATAU pengawas pemilik) ───────────
router.get("/retur/:id", async (req, res): Promise<void> => {
  const actor = await requireReturUser(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }

  const owner = await pool.query("SELECT pengawas_id FROM retur_dokumen WHERE id = $1", [id]);
  if (owner.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const ownerRow = owner.rows[0] as { pengawas_id: number }; // kolom sesuai SELECT
  const isGudang = actor.role === "master" || actor.menuAccess.includes("retur:gudang");
  const isOwner = ownerRow.pengawas_id === actor.id;
  if (!isGudang && !isOwner) { res.status(403).json({ error: "Anda tidak berhak melihat dokumen ini" }); return; }

  const detail = await buildReturDetail(id);
  if (!detail) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  res.json(detail);
});

// ─── DELETE /api/retur/:id (gudang/master) — hapus dokumen + unit + ceklist + notifikasi ─
router.delete("/retur/:id", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }

  const doc = await pool.query("SELECT tug10_file_id, folder_file_id FROM retur_dokumen WHERE id = $1", [id]);
  if (doc.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const docRow = doc.rows[0] as { tug10_file_id: string | null; folder_file_id: string | null }; // kolom sesuai SELECT

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM retur_notifikasi WHERE dokumen_id = $1", [id]);
    await client.query("DELETE FROM retur_item_cek WHERE unit_id IN (SELECT id FROM retur_unit WHERE dokumen_id = $1)", [id]);
    await client.query("DELETE FROM retur_unit WHERE dokumen_id = $1", [id]);
    await client.query("DELETE FROM retur_dokumen WHERE id = $1", [id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, docId: id }, "Retur: gagal hapus dokumen");
    res.status(500).json({ error: "Gagal menghapus dokumen" });
    return;
  } finally {
    client.release();
  }

  // Drive ikut dihapus; best-effort — kegagalan Drive tidak membatalkan penghapusan
  // DB. Dokumen baru: cukup hapus folder dokumennya, Drive otomatis membuang seluruh
  // isi (TUG10 + subfolder unit). Dokumen lama (pra struktur folder): hapus per file.
  if (docRow.folder_file_id) {
    try {
      await deleteReturFile(docRow.folder_file_id);
    } catch (err) {
      logger.warn({ err, fileId: docRow.folder_file_id, docId: id }, "Retur: gagal hapus folder Drive (dokumen sudah dihapus dari DB)");
    }
  } else {
    const fotos = await pool.query(
      "SELECT foto_file_id FROM retur_item_cek WHERE unit_id IN (SELECT id FROM retur_unit WHERE dokumen_id = $1)",
      [id]
    );
    const fotoRows = fotos.rows as { foto_file_id: string | null }[];
    const fileIds = [docRow.tug10_file_id, ...fotoRows.map((r) => r.foto_file_id)]
      .filter((f): f is string => typeof f === "string" && f.length > 0);
    for (const fileId of fileIds) {
      try {
        await deleteReturFile(fileId);
      } catch (err) {
        logger.warn({ err, fileId, docId: id }, "Retur: gagal hapus file Drive (dokumen sudah dihapus dari DB)");
      }
    }
  }

  logger.info({ docId: id, actor: actor.username }, "Retur: dokumen dihapus oleh master");
  res.json({ ok: true, id });
});

// ─── POST /api/retur/:id/tolak-verifikasi (gudang) — penolakan verifikasi ───────
// mode "hapus" (default, kompatibel dgn pemanggil lama): dokumen DIHAPUS (sama seperti
//   hapus manual) dengan WAJIB alasan; notifikasi ke pengawas + gudang; aset Drive dihapus.
// mode "koreksi": dokumen TETAP ADA berstatus checked_supervisor, flag reject_alasan +
//   rejected_at di-set (badge "Perlu Koreksi" di riwayat; bersih saat pengawas save ulang),
//   notifikasi ke pengawas + gudang. Tidak ada aset yang dihapus.
router.post("/retur/:id/tolak-verifikasi", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }
  const bodyTolak = bodyObject(req);
  const alasanRaw = bodyTolak.alasan;
  const alasan = typeof alasanRaw === "string" ? alasanRaw.trim() : "";
  if (!alasan) { res.status(400).json({ error: "Alasan penolakan wajib diisi" }); return; }
  if (alasan.length > 500) { res.status(400).json({ error: "Alasan maksimal 500 karakter" }); return; }
  const modeRaw = bodyTolak.mode;
  const mode: "koreksi" | "hapus" = modeRaw === "koreksi" ? "koreksi" : "hapus";

  const doc = await pool.query("SELECT status, pengawas_id, tug10_file_id, folder_file_id FROM retur_dokumen WHERE id = $1", [id]);
  if (doc.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const docRow = doc.rows[0] as { status: string; pengawas_id: number; tug10_file_id: string | null; folder_file_id: string | null }; // kolom sesuai SELECT
  if (docRow.status !== "checked_supervisor") { res.status(400).json({ error: "Dokumen sudah selesai diverifikasi — tidak bisa ditolak" }); return; }

  const message = mode === "koreksi"
    ? `Retur #${id} DITOLAK untuk KOREKSI oleh petugas gudang ${actor.username} — alasan: ${alasan}. Dokumen tetap ada di Riwayat — perbaiki lalu simpan ulang.`
    : `Retur #${id} DITOLAK oleh petugas gudang ${actor.username} — alasan: ${alasan}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (mode === "koreksi") {
      await client.query("UPDATE retur_dokumen SET reject_alasan = $1, rejected_at = NOW() WHERE id = $2 AND status = 'checked_supervisor'", [alasan, id]);
      if ((await client.query("SELECT 1 FROM retur_dokumen WHERE id = $1 AND reject_alasan IS NOT NULL", [id])).rows.length === 0) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Dokumen tidak dapat ditolak untuk koreksi — muat ulang halaman" });
        return;
      }
    } else {
      await client.query("DELETE FROM retur_notifikasi WHERE dokumen_id = $1", [id]);
      await client.query("DELETE FROM retur_item_cek WHERE unit_id IN (SELECT id FROM retur_unit WHERE dokumen_id = $1)", [id]);
      await client.query("DELETE FROM retur_unit WHERE dokumen_id = $1", [id]);
      await client.query("DELETE FROM retur_dokumen WHERE id = $1", [id]);
    }
    await client.query(
      `INSERT INTO retur_notifikasi (user_id, dokumen_id, message)
       SELECT u.id, $4, $1
       FROM users u
       WHERE (u.id = $2 OR ((u.role = 'master' OR u.menu_access @> '["retur:gudang"]'::jsonb) AND u.id <> $3))
       GROUP BY u.id`,
      [message, docRow.pengawas_id, actor.id, mode === "koreksi" ? id : null],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, docId: id }, "Retur: gagal menolak verifikasi");
    res.status(500).json({ error: "Gagal menolak verifikasi" });
    return;
  } finally {
    client.release();
  }

  // Aset Drive ikut dihapus (best-effort) HANYA utk mode hapus, mengikuti pola DELETE manual.
  if (mode === "hapus" && docRow.folder_file_id) {
    try {
      await deleteReturFile(docRow.folder_file_id);
    } catch (err) {
      logger.warn({ err, fileId: docRow.folder_file_id, docId: id }, "Retur: gagal hapus folder Drive (dokumen sudah dihapus dari DB)");
    }
  }

  logger.info({ docId: id, actor: actor.username, alasan, mode }, `Retur: verifikasi ditolak gudang (mode=${mode}) — notifikasi alasan terkirim`);
  res.json({ ok: true, id, mode });
});

// ─── POST /api/retur/:id/verify (gudang) — verifikasi + SN + ceklist gudang ─────
interface VerifyUnit {
  unitId: number;
  sn: string;
  keputusan: "layak_pakai" | "usul_hapus"; // disposisi wajib dari petugas gudang
  formKeputusan: { code: string; meterLayak?: string; meterTidakLayak?: string } | null; // kesimpulan K6/K7/K8 utk formulir
  items: ValidItem[];
}

// Nilai kesimpulan meter ("... meter") utk form kabel/konduktor — panjang, opsional.
function meterField(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim().slice(0, 20);
  return t || undefined;
}

router.post("/retur/:id/verify", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "ID tidak valid" }); return; }

  const doc = await pool.query("SELECT id, status, folder_file_id, material_id FROM retur_dokumen WHERE id = $1", [id]);
  if (doc.rows.length === 0) { res.status(404).json({ error: "Dokumen retur tidak ditemukan" }); return; }
  const docRow = doc.rows[0] as { id: number; status: string; folder_file_id: string | null; material_id: number }; // kolom sesuai SELECT
  if (docRow.status !== "checked_supervisor") {
    res.status(400).json({ error: "Dokumen sudah selesai diverifikasi" });
    return;
  }

  const body = bodyObject(req);
  const gudangCatatan = body.gudangCatatan;
  const unitsRaw = body.units;
  if (!Array.isArray(unitsRaw)) { res.status(400).json({ error: "units harus array" }); return; }

  const docUnitsRes = await pool.query(
    `SELECT u.id, u.label, u.folder_file_id, COALESCE(u.material_id, d.material_id) AS material_id
     FROM retur_unit u JOIN retur_dokumen d ON d.id = u.dokumen_id
     WHERE u.dokumen_id = $1 ORDER BY u.id`,
    [id],
  );
  const docUnits = docUnitsRes.rows as { id: number; label: string; folder_file_id: string | null; material_id: number }[];
  const docUnitIds = new Set<number>(docUnits.map((u) => u.id));
  const unitMatById = new Map<number, number>(docUnits.map((u) => [u.id, u.material_id]));

  // Multi-material: config template & opsi kesimpulan per material milik unit (di-cache).
  const cfgCache = new Map<number, Awaited<ReturnType<typeof getTemplateConfig>>>();
  const optsCache = new Map<number, { code: string; label?: string }[]>();
  const cfgForMat = async (mid: number) => {
    if (!cfgCache.has(mid)) cfgCache.set(mid, await getTemplateConfig(mid));
    return cfgCache.get(mid)!;
  };
  const optsForMat = async (mid: number) => {
    if (!optsCache.has(mid)) {
      const t = await getFormTemplate(mid);
      optsCache.set(mid, t && Array.isArray((t.definition.kesimpulan as Record<string, unknown> | undefined)?.options)
        ? ((t.definition.kesimpulan as { options: { code: string; label?: string }[] }).options)
        : []);
    }
    return optsCache.get(mid)!;
  };
  // Peta: unit -> label item yang punya foto dari tahap pengawas (dasar aturan "ikuti pengawas"),
  // sekaligus referensi filenya: foto gudang default MENYALIN referensi foto pengawas
  // (tanpa upload duplikat) — diganti hanya bila petugas gudang unggah foto baru.
  const pwFotoRes = await pool.query(
    `SELECT unit_id, item_label, foto_file_id, foto_link FROM retur_item_cek
     WHERE stage = 'pengawas' AND foto_file_id IS NOT NULL AND unit_id = ANY($1::int[])`,
    [Array.from(docUnitIds)],
  );
  const pwFotoByUnit = new Map<number, Set<string>>();
  const pwFotoRef = new Map<string, { fileId: string; link: string | null }>();
  for (const row of pwFotoRes.rows as { unit_id: number; item_label: string; foto_file_id: string; foto_link: string | null }[]) {
    if (!pwFotoByUnit.has(row.unit_id)) pwFotoByUnit.set(row.unit_id, new Set());
    pwFotoByUnit.get(row.unit_id)!.add(row.item_label);
    pwFotoRef.set(`${row.unit_id}|${row.item_label}`, { fileId: row.foto_file_id, link: row.foto_link });
  }

  const verifyUnits: VerifyUnit[] = [];
  const payloadUnitIds = new Set<number>();
  for (const entry of unitsRaw as unknown[]) {
    if (!entry || typeof entry !== "object") { res.status(400).json({ error: "Unit verifikasi tidak valid" }); return; }
    const u = entry as Record<string, unknown>; // fields parsed via typeof guards below
    const unitId = typeof u.unitId === "number" ? u.unitId : NaN;
    if (!Number.isInteger(unitId) || !docUnitIds.has(unitId)) {
      res.status(400).json({ error: "Unit bukan milik dokumen ini" });
      return;
    }
    if (payloadUnitIds.has(unitId)) {
      res.status(400).json({ error: "Unit ganda dalam payload" });
      return;
    }
    payloadUnitIds.add(unitId);
    // Nomor Inspeksi TIDAK lagi diisi pada tahap ini — kini per dokumen oleh master dari
    // Riwayat setelah verifikasi selesai. Kolom sn hanya menampung data lama; unit baru → NULL.
    const sn = typeof u.sn === "string" ? u.sn.trim() : "";
    const keputusanRaw = u.keputusan;
    if (keputusanRaw !== "layak_pakai" && keputusanRaw !== "usul_hapus") {
      res.status(400).json({ error: `Unit "${docUnits.find((du) => du.id === unitId)?.label}" wajib diputuskan: pilih "Layak Pakai (Standby)" atau "Tidak Layak Pakai (Usul Hapus)"` });
      return;
    }
    // Wajib foto gudang MENGIKUTI pengawas: hanya item yang difoto pengawas pada unit ini
    // yang menuntut foto gudang; flag template tetap harus on juga (AND).
    const unitMatId = unitMatById.get(unitId) ?? docRow.material_id;
    const unitCfg = new Map(await cfgForMat(unitMatId));
    for (const [label, c] of unitCfg) {
      if (c.fotoWajibGudang && !(pwFotoByUnit.get(unitId)?.has(label))) {
        unitCfg.set(label, { ...c, fotoWajibGudang: false });
      }
    }
    const v = validateCekItems(u.items, unitCfg, "gudang");
    if (!v.ok) { res.status(400).json({ error: `Unit "${docUnits.find((du) => du.id === unitId)?.label}": ${v.error}` }); return; }
    // Kesimpulan formulir: wajib bila material punya template form dgn opsi kesimpulan.
    let formKeputusan: VerifyUnit["formKeputusan"] = null;
    const kesimpulanOpts = await optsForMat(unitMatId);
    if (kesimpulanOpts.length > 0) {
      const fk = u.formKeputusan as Record<string, unknown> | null | undefined;
      const code = typeof fk?.code === "string" ? fk.code : "";
      if (!kesimpulanOpts.some((o) => o.code === code)) {
        res.status(400).json({ error: `Unit "${docUnits.find((du) => du.id === unitId)?.label}": kesimpulan formulir (K6/K7/K8) wajib dipilih` });
        return;
      }
      formKeputusan = { code, meterLayak: meterField(fk?.meterLayak), meterTidakLayak: meterField(fk?.meterTidakLayak) };
    }
    verifyUnits.push({ unitId, sn, keputusan: keputusanRaw, formKeputusan, items: v.items });
  }

  // SETIAP unit dokumen wajib hadir di payload
  for (const du of docUnits) {
    if (!payloadUnitIds.has(du.id)) {
      res.status(400).json({ error: `Unit "${du.label}" belum diverifikasi` });
      return;
    }
  }

  // SN duplikat: duplikat internal payload + precheck terhadap dokumen lain
  const snList = verifyUnits.map((u) => u.sn).filter(Boolean);
  const seenSn = new Set<string>();
  for (const sn of snList) {
    if (seenSn.has(sn)) { res.status(409).json({ error: `Nomor Inspeksi sudah digunakan: ${sn}` }); return; }
    seenSn.add(sn);
  }
  const snDup = await pool.query(
    "SELECT sn FROM retur_unit WHERE sn = ANY($1::text[]) AND dokumen_id <> $2 ORDER BY id LIMIT 1",
    [snList, id],
  );
  if (snDup.rows.length > 0) {
    const dupRow = snDup.rows[0] as { sn: string }; // kolom sesuai SELECT
    res.status(409).json({ error: `Nomor Inspeksi sudah digunakan: ${dupRow.sn}` });
    return;
  }

  const drive = await getReturDriveStatus();
  if (!drive.connected) { res.status(400).json({ error: DRIVE_NOT_CONNECTED_MSG }); return; }

  // Foto gudang masuk ke folder unit yang sama dg foto pengawas (dibuat di verify
  // pertama bila dokumen lama belum punya struktur folder).
  const stamp = Date.now();
  const unitFiles: (DriveFile | null)[][] = [];
  let docFolder = docRow.folder_file_id;
  let docFolderCreated: string | null = null; // persistensi folder_file_id ditunda ke transaksi utama
  const unitFolderUpdates: { unitId: number; folderId: string }[] = [];
  try {
    const root = await ensureReturFolder();
    if (!docFolder) {
      docFolder = await ensureChildFolder(`RETUR-DOK-${id}`, root);
      docFolderCreated = docFolder;
    }
    for (let ui = 0; ui < verifyUnits.length; ui++) {
      const duIndex = docUnits.findIndex((du) => du.id === verifyUnits[ui].unitId);
      const du = docUnits[duIndex];
      let unitFolder = du.folder_file_id;
      if (!unitFolder) {
        unitFolder = await ensureChildFolder(`Unit ${duIndex + 1} - ${sanitizeFolderName(du.label)}`, docFolder);
        unitFolderUpdates.push({ unitId: du.id, folderId: unitFolder });
      }
      const files: (DriveFile | null)[] = [];
      for (let ii = 0; ii < verifyUnits[ui].items.length; ii++) {
        const it = verifyUnits[ui].items[ii];
        files.push(it.foto
          ? await uploadReturDataUrl(it.foto, `GUDANG-U${duIndex + 1}-I${ii + 1}-${stamp}.${extFromDataUrl(it.foto)}`, unitFolder)
          : null);
      }
      unitFiles.push(files);
    }
  } catch (err: unknown) {
    logger.error({ err }, "Retur verify: upload foto ke Drive gagal");
    res.status(502).json({ error: "Gagal upload foto ke Google Drive" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Persist folder_file_id DALAM transaksi: rollback = DB tidak menunjuk folder setengah jadi.
    if (docFolderCreated) {
      await client.query("UPDATE retur_dokumen SET folder_file_id = $1 WHERE id = $2", [docFolderCreated, id]);
    }
    for (const uf of unitFolderUpdates) {
      await client.query("UPDATE retur_unit SET folder_file_id = $1 WHERE id = $2", [uf.folderId, uf.unitId]);
    }
    for (let ui = 0; ui < verifyUnits.length; ui++) {
      await client.query(
        "UPDATE retur_unit SET sn = $1, keputusan = $2, form_keputusan = $5::jsonb WHERE id = $3 AND dokumen_id = $4",
        [verifyUnits[ui].sn || null, verifyUnits[ui].keputusan, verifyUnits[ui].unitId, id, verifyUnits[ui].formKeputusan ? JSON.stringify(verifyUnits[ui].formKeputusan) : null],
      );
      for (let ii = 0; ii < verifyUnits[ui].items.length; ii++) {
        const it = verifyUnits[ui].items[ii];
        // Foto "ikut pengawas": pakai ulang referensi file pengawas tanpa upload duplikat.
        const pwRef = it.fotoIkutPengawas ? pwFotoRef.get(`${verifyUnits[ui].unitId}|${it.label}`) : undefined;
        const gwFileId = unitFiles[ui][ii]?.fileId ?? pwRef?.fileId ?? null;
        const gwLink = unitFiles[ui][ii]?.webViewLink ?? pwRef?.link ?? null;
        await client.query(
          `INSERT INTO retur_item_cek (unit_id, stage, item_label, hasil, catatan, foto_file_id, foto_link)
           VALUES ($1, 'gudang', $2, $3, $4, $5, $6)`,
          [verifyUnits[ui].unitId, it.label, it.hasil, it.catatan, gwFileId, gwLink],
        );
      }
    }
    await client.query(
      `UPDATE retur_dokumen
       SET status = 'completed', gudang_id = $2, gudang_catatan = $3, completed_at = NOW()
       WHERE id = $1`,
      [id, actor.id, typeof gudangCatatan === "string" && gudangCatatan.trim() ? gudangCatatan.trim() : null],
    );
    await client.query(
      "UPDATE retur_notifikasi SET read_at = NOW() WHERE dokumen_id = $1 AND read_at IS NULL",
      [id],
    );
    await client.query("COMMIT");
  } catch (err: unknown) {
    await client.query("ROLLBACK");
    const errCode = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
    if (errCode === "23505" && err && typeof err === "object" && "constraint" in err && err.constraint === "retur_item_cek_unit_stage_label_uidx") {
      res.status(400).json({ error: "Ada item ganda pada daftar hasil per unit" }); return;
    }
    if (errCode === "23505") {
      const dup = await pool.query(
        "SELECT sn FROM retur_unit WHERE sn = ANY($1::text[]) AND dokumen_id <> $2 ORDER BY id LIMIT 1",
        [snList, id],
      );
      const dupRow = dup.rows[0] as { sn: string } | undefined; // kolom sesuai SELECT
      res.status(409).json({ error: `Nomor Inspeksi sudah digunakan: ${dupRow ? dupRow.sn : snList[0]}` });
      return;
    }
    logger.error({ err }, "Retur verify: simpan gagal");
    res.status(500).json({ error: "Gagal menyimpan verifikasi retur" });
    return;
  } finally {
    client.release();
  }

  const detail = await buildReturDetail(id);
  res.json(detail);
});

// ─── PUT /api/retur/:id/verify-items (gudang/master) — koreksi hasil cek gudang pada dokumen selesai ──
router.put("/retur/:id/verify-items", async (req, res): Promise<void> => {
  const actor = await requireGudang(req, res);
  if (!actor) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { res.status(400).json({ error: "id tidak valid" }); return; }

  const docRes = await pool.query("SELECT id, status, material_id, pengawas_id FROM retur_dokumen WHERE id = $1", [id]);
  const docRow = docRes.rows[0] as { id: number; status: string; material_id: number; pengawas_id: number | null } | undefined; // kolom sesuai SELECT
  if (!docRow) { res.status(404).json({ error: "Dokumen tidak ditemukan" }); return; }
  if (docRow.status !== "completed") { res.status(400).json({ error: "Dokumen belum selesai — gunakan menu Verifikasi" }); return; }

  const body = bodyObject(req);
  const unitsRaw = body.units;
  if (!Array.isArray(unitsRaw)) { res.status(400).json({ error: "units harus array" }); return; }

  const unitRes = await pool.query("SELECT id FROM retur_unit WHERE dokumen_id = $1", [id]);
  const docUnitIds = new Set<number>((unitRes.rows as { id: number }[]).map((u) => u.id));

  const cfg = await getTemplateConfig(docRow.material_id);

  // stage default 'gudang' (kompatibel); verifikator juga boleh mengoreksi isian pengawas.
  interface Edit { unitId: number; stage: "pengawas" | "gudang"; label: string; hasil: string | null; catatan: string | null }
  const edits: Edit[] = [];
  for (const entry of unitsRaw as unknown[]) {
    if (!entry || typeof entry !== "object") { res.status(400).json({ error: "Unit tidak valid" }); return; }
    const u = entry as Record<string, unknown>; // fields parsed via typeof guards below
    const unitId = typeof u.unitId === "number" ? u.unitId : NaN;
    if (!Number.isInteger(unitId) || !docUnitIds.has(unitId)) { res.status(400).json({ error: "Unit bukan milik dokumen ini" }); return; }
    const itemsRaw = u.items;
    if (!Array.isArray(itemsRaw)) { res.status(400).json({ error: "items harus array" }); return; }
    for (const eRaw of itemsRaw as unknown[]) {
      if (!eRaw || typeof eRaw !== "object") { res.status(400).json({ error: "Item tidak valid" }); return; }
      const e = eRaw as Record<string, unknown>;
      const label = typeof e.itemLabel === "string" ? e.itemLabel.trim() : "";
      if (!label) { res.status(400).json({ error: "itemLabel wajib diisi" }); return; }
      const stage: "pengawas" | "gudang" = e.stage === "pengawas" ? "pengawas" : "gudang";
      const hasil = typeof e.hasil === "string" ? e.hasil.trim() : "";
      const catatan = typeof e.catatan === "string" && e.catatan.trim() ? e.catatan.trim() : null;
      if (!hasil) { edits.push({ unitId, stage, label, hasil: null, catatan: null }); continue; } // hasil kosong = kosongkan baris tsb
      const hv = validateHasil(label, hasil, cfgFor(cfg, label).options, cfgFor(cfg, label).tipeInput);
      if (!hv.ok) { res.status(400).json({ error: hv.error }); return; }
      edits.push({ unitId, stage, label, hasil: hv.value, catatan });
    }
  }

  // Koreksi jumlah unit per material (opsional).
  const matEdits: { materialId: number; jumlahUnit: number | null }[] = [];
  if (Array.isArray(body.materials)) {
    const ownedRes = await pool.query("SELECT material_id FROM retur_dokumen_material WHERE dokumen_id = $1", [id]);
    const owned = new Set<number>((ownedRes.rows as { material_id: number }[]).map((r) => r.material_id));
    for (const m of body.materials as unknown[]) {
      if (!m || typeof m !== "object") { res.status(400).json({ error: "materials tidak valid" }); return; }
      const mm = m as Record<string, unknown>;
      const materialId = typeof mm.materialId === "number" ? mm.materialId : NaN;
      if (!owned.has(materialId)) { res.status(400).json({ error: "Material bukan milik dokumen ini" }); return; }
      let ju: number | null = null;
      if (mm.jumlahUnit !== null && mm.jumlahUnit !== undefined) {
        const n = typeof mm.jumlahUnit === "number" ? mm.jumlahUnit : Number(mm.jumlahUnit);
        if (!Number.isInteger(n) || n < 1) { res.status(400).json({ error: "jumlahUnit harus bilangan bulat >= 1" }); return; }
        ju = n;
      }
      matEdits.push({ materialId, jumlahUnit: ju });
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const ed of edits) {
      if (ed.hasil === null) {
        await client.query("DELETE FROM retur_item_cek WHERE unit_id = $1 AND stage = $2 AND item_label = $3", [ed.unitId, ed.stage, ed.label]);
        continue;
      }
      const up = await client.query(
        "UPDATE retur_item_cek SET hasil = $1, catatan = $2 WHERE unit_id = $3 AND stage = $4 AND item_label = $5",
        [ed.hasil, ed.catatan, ed.unitId, ed.stage, ed.label],
      );
      if (up.rowCount === 0) {
        await client.query(
          `INSERT INTO retur_item_cek (unit_id, stage, item_label, hasil, catatan, foto_file_id, foto_link)
           VALUES ($1, $2, $3, $4, $5, NULL, NULL)`,
          [ed.unitId, ed.stage, ed.label, ed.hasil, ed.catatan],
        );
      }
    }
    for (const me of matEdits) {
      await client.query("UPDATE retur_dokumen_material SET jumlah_unit = $1 WHERE dokumen_id = $2 AND material_id = $3", [me.jumlahUnit, id, me.materialId]);
      await client.query("UPDATE retur_dokumen SET jumlah_unit = $1 WHERE id = $2 AND material_id = $3", [me.jumlahUnit, id, me.materialId]);
    }
    await client.query("COMMIT");
  } catch (err: unknown) {
    await client.query("ROLLBACK");
    logger.error({ err }, "Retur verify-items: koreksi gagal");
    res.status(500).json({ error: "Gagal mengoreksi hasil verifikasi" });
    return;
  } finally {
    client.release();
  }

  // Beri tahu pengawas pemilik dokumen bahwa verifikator mengoreksi dokumennya.
  if (docRow.pengawas_id) {
    try {
      await pool.query(
        "INSERT INTO retur_notifikasi (user_id, dokumen_id, message) VALUES ($1, $2, $3)",
        [docRow.pengawas_id, id, `Koreksi Retur #${id} oleh ${actor.username} — hasil & data dokumen diperbarui verifikator.`],
      );
    } catch { /* notifikasi best-effort */ }
  }

  const detail = await buildReturDetail(id);
  res.json(detail);
});
export default router;
