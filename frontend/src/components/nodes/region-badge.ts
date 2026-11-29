export function getRegionBadge(region?: string | null): { flag: string; label: string } {
  if (!region) return { flag: "🌐", label: "GLOBAL" };
  const r = region.toLowerCase().trim();
  if (r === "fr" || r === "fra" || r === "france" || r === "paris")
    return { flag: "🇫🇷", label: "FRANCE" };
  if (r === "us" || r === "usa" || r === "united states") return { flag: "🇺🇸", label: "USA" };
  if (r === "sg" || r === "sgp" || r === "singapore") return { flag: "🇸🇬", label: "SINGAPORE" };
  if (r === "vn" || r === "vnm" || r === "vietnam") return { flag: "🇻🇳", label: "VIETNAM" };
  if (r === "jp" || r === "jpn" || r === "japan") return { flag: "🇯🇵", label: "JAPAN" };
  if (r === "eu" || r === "europe" || r === "de") return { flag: "🇪🇺", label: "EUROPE" };
  return { flag: "🌐", label: r.toUpperCase() };
}
