import { useAuth } from "@/lib/auth";
import { Link, useLocation } from "wouter";
import { useEffect, useState } from "react";
import { LayoutDashboard, ScanLine, History, Database, LogOut, UserCircle, DatabaseBackup, RefreshCw, PackagePlus, PackageMinus, Eye, QrCode, PackageOpen, Wallet, ClipboardCheck, PackageX, Bell } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { fmtTanggal, isReturUser, returApi, type ReturNotifikasi } from "@/components/retur/shared";

interface LayoutProps {
  children: React.ReactNode;
}

// Define all available menus
const ALL_MENUS = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/scan", label: "Scan Material", icon: ScanLine },
  { href: "/material-masuk", label: "Material Masuk", icon: PackagePlus },
  { href: "/material-keluar", label: "Material Keluar", icon: PackageMinus },
  { href: "/riwayat", label: "Riwayat", icon: History },
  { href: "/barcode-tools", label: "Barcode Tools", icon: QrCode },
  { href: "/material-bekas", label: "Material Bekas", icon: PackageOpen },
  { href: "/retur", label: "Material Retur", icon: PackageX },
  { href: "/kas-gudang", label: "Kas Gudang", icon: Wallet },
  { href: "/absensi", label: "Absensi", icon: ClipboardCheck },
  { href: "/master", label: "Master", icon: Database },
  { href: "/master?tab=backup", label: "Backup & Restore", icon: DatabaseBackup },
];

// Lonceng notifikasi retur — poll GET /api/retur/notifications tiap 45 detik,
// hanya untuk retur user; klik item → tab verifikasi dokumen terkait.
interface NotifResponse {
  count: number;
  items: ReturNotifikasi[];
}

function ReturNotifications() {
  const { user } = useAuth();
  const [, setLocation] = useLocation();
  const [items, setItems] = useState<ReturNotifikasi[]>([]);
  const [count, setCount] = useState(0);

  const visible = isReturUser(user);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    const load = () => {
      returApi<NotifResponse>("/notifications")
        .then((d) => { if (alive) { setCount(d.count ?? 0); setItems(d.items ?? []); } })
        .catch(() => { /* server offline / sesi berakhir: coba lagi pada poll berikutnya */ });
    };
    load();
    const timer = setInterval(load, 45000);
    window.addEventListener("retur-notifications-changed", load);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("retur-notifications-changed", load);
    };
  }, [visible]);

  if (!visible) return null;

  const markRead = async (ids?: number[]) => {
    try {
      await returApi("/notifications/read", { method: "POST", body: JSON.stringify(ids ? { ids } : { all: true }) });
      setCount(0);
      setItems([]);
    } catch { /* biarkan tersinkron pada poll berikutnya */ }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="relative h-9 w-9 px-0 hover:bg-sidebar-accent/20" aria-label="Notifikasi Retur">
          <Bell className="w-5 h-5" />
          {count > 0 && (
            <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 rounded-full bg-red-600 text-white text-[10px] font-bold flex items-center justify-center">
              {count > 9 ? "9+" : count}
            </span>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel className="text-sm font-semibold">Notifikasi Material Retur</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {items.length === 0 ? (
          <div className="px-2 py-3 text-xs text-muted-foreground">Belum ada notifikasi.</div>
        ) : (
          items.map((n) => (
            <DropdownMenuItem
              key={n.id}
              className="flex flex-col items-start gap-0.5 py-2 cursor-pointer whitespace-normal"
              onClick={() => { markRead([n.id]); if (n.dokumenId != null) setLocation(`/retur?tab=verifikasi&dok=${n.dokumenId}`); }}
            >
              <span className="text-xs leading-snug">{n.message}</span>
              <span className="text-[10px] text-muted-foreground">{fmtTanggal(n.createdAt)} · {n.dokumenId != null ? `dokumen #${n.dokumenId}` : "dokumen dihapus"}</span>
            </DropdownMenuItem>
          ))
        )}
        {items.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-xs cursor-pointer" onClick={() => markRead()}>
              Tandai semua terbaca
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Layout({ children }: LayoutProps) {
  const { user, logout } = useAuth();
  const [location] = useLocation();

  const isGuest = user?.role === "guest";
  const isAdmin = user?.role === "master";

  // Filter menus based on role and menuAccess
  const menuItems = isGuest
    ? ALL_MENUS.filter(m => ["/dashboard", "/riwayat"].includes(m.href))
    : ALL_MENUS.filter(menu => {
        // Kas Gudang: role bendahara, ATAU user dgn akses eksplisit
        // ("/kas-gudang" = kas default saja; "kas:all" = semua jenis kas).
        if (menu.href === "/kas-gudang") {
          const acc = (user?.menuAccess as string[]) || [];
          return user?.role === "bendahara" || acc.includes("/kas-gudang") || acc.includes("kas:all");
        }
        // Retur: kapabilitas "retur:gudang" saja tetap memberi akses menu /retur
        if (menu.href === "/retur") {
          const acc = (user?.menuAccess as string[]) || [];
          return acc.includes("/retur") || acc.includes("retur:gudang");
        }
        // Master sees all menus
        if (isAdmin) return true;
        // For regular users, check menuAccess
        const userMenuAccess = (user?.menuAccess as string[]) || [];
        // If menuAccess is empty, user has access to all non-admin menus
        if (userMenuAccess.length === 0) {
          return !["/master", "/master?tab=backup"].includes(menu.href);
        }
        // Otherwise filter by menuAccess
        return userMenuAccess.includes(menu.href);
      });

  const AccountMenu = () => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="flex items-center gap-2 h-9 px-3 hover:bg-sidebar-accent/20">
          <UserCircle className="w-5 h-5" />
          <span className="text-sm font-semibold max-w-[120px] truncate hidden sm:inline">{user?.username}</span>
          <RefreshCw className="w-3.5 h-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel className="flex flex-col gap-0.5">
          <span className="font-semibold">{user?.username}</span>
          <span className="text-xs text-muted-foreground capitalize font-normal">{user?.role}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="text-destructive focus:text-destructive focus:bg-destructive/10 cursor-pointer"
          onClick={logout}
        >
          <LogOut className="w-4 h-4 mr-2" />
          Ganti Akun / Keluar
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="flex h-[100dvh] bg-background overflow-hidden">
      {/* Sidebar */}
      <aside className="w-64 bg-sidebar text-sidebar-foreground border-r flex flex-col hidden md:flex">
        <div className="p-4 border-b border-sidebar-border bg-sidebar-primary text-sidebar-primary-foreground flex items-center gap-3">
          <div className="bg-white text-sidebar-primary p-1.5 rounded text-xl font-bold font-mono">SGP</div>
          <div>
            <h1 className="font-bold leading-tight">Sistem Gudang </h1>
            <p className="text-xs opacity-80 uppercase tracking-widest">pemaron</p>
          </div>
        </div>
        {isGuest && (
          <div className="px-3 py-2 bg-amber-500/20 border-b border-amber-500/30 flex items-center gap-2">
            <Eye className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="text-xs text-amber-300 font-medium">Mode Tamu — Baca Saja</span>
          </div>
        )}
        <nav className="flex-1 overflow-y-auto p-4 space-y-1">
          {menuItems.map((item) => {
            // "/" (Dashboard) harus dicek exact — startsWith("/") cocok ke semua rute
            const isActive = item.href === "/" ? location === "/" : location === item.href || location.startsWith(`${item.href}/`);
            return (
              <Link 
                key={item.href} 
                href={item.href}
                className={`flex items-center gap-3 px-3 py-2.5 rounded-md transition-colors text-sm font-medium ${
                  isActive 
                    ? "bg-sidebar-primary text-sidebar-primary-foreground" 
                    : "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                }`}
              >
                <item.icon className="w-5 h-5" />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="p-4 border-t border-sidebar-border">
          <div className="flex items-center gap-3 mb-4">
            {isGuest
              ? <Eye className="w-8 h-8 text-amber-400/70" />
              : <UserCircle className="w-8 h-8 text-sidebar-accent-foreground opacity-70" />
            }
            <div>
              <p className="text-sm font-semibold">{user?.username}</p>
              <p className="text-xs text-sidebar-accent-foreground capitalize opacity-70">
                {isGuest ? "tamu" : user?.role}
              </p>
            </div>
          </div>
          <Button
            variant={isGuest ? "outline" : "destructive"}
            className={`w-full justify-start text-sm ${isGuest ? "border-amber-500/40 text-amber-400 hover:bg-amber-500/10 hover:text-amber-300" : ""}`}
            onClick={logout}
          >
            <LogOut className="w-4 h-4 mr-2" />
            {isGuest ? "Keluar dari Mode Tamu" : "Keluar"}
          </Button>
        </div>
      </aside>
      {/* Main Content */}
      <main className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {/* Mobile Header */}
        <header className="md:hidden bg-sidebar text-sidebar-foreground border-b p-3 flex justify-between items-center">
          <div className="flex items-center gap-2">
            <div className="bg-sidebar-primary text-sidebar-primary-foreground p-1 rounded font-bold font-mono text-sm">
              SGP
            </div>
            <span className="font-bold text-sm">SISTEM GUDANG PEMARON</span>
          </div>
          <div className="flex items-center gap-1">
            <ReturNotifications />
            <AccountMenu />
          </div>
        </header>

        {/* Desktop Top Bar */}
        <header className="hidden md:flex items-center justify-end px-6 py-2 border-b bg-card/50">
          <div className="flex items-center gap-1">
            <ReturNotifications />
            <AccountMenu />
          </div>
        </header>
        
        {/* Mobile Nav */}
        <div className="md:hidden flex overflow-x-auto border-b bg-card">
          {menuItems.map((item) => {
            // "/" (Dashboard) harus dicek exact — startsWith("/") cocok ke semua rute
            const isActive = item.href === "/" ? location === "/" : location === item.href || location.startsWith(`${item.href}/`);
            return (
              <Link 
                key={item.href} 
                href={item.href}
                className={`flex items-center gap-2 px-4 py-3 whitespace-nowrap text-sm font-medium border-b-2 transition-colors ${
                  isActive 
                    ? "border-primary text-primary-foreground bg-primary/10" 
                    : "border-transparent text-muted-foreground hover:text-foreground hover:bg-accent/5"
                }`}
              >
                <item.icon className="w-4 h-4" />
                {item.label}
              </Link>
            );
          })}
        </div>

        <div className="flex-1 overflow-y-auto p-4 md:p-6 lg:p-8">
          <div className="mx-auto max-w-6xl">
            {children}
          </div>
        </div>
      </main>
    </div>
  );
}
