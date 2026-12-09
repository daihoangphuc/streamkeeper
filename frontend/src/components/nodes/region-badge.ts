export function getRegionBadge(region?: string | null): { flag: string; label: string } {
  if (!region) return { flag: "🌐", label: "GLOBAL" };
  const r = region.toLowerCase().trim();
  if (r === "fr" || r === "fra" || r === "france" || r === "paris")
    return { flag: "🇫🇷", label: "FRANCE" };
  if (r === "us" || r === "usa" || r === "united states") return { flag: "🇺🇸", label: "USA" };
  if (r === "nl" || r === "nld" || r === "netherlands" || r === "amsterdam")
    return { flag: "🇳🇱", label: "NETHERLANDS" };
  if (r === "de" || r === "deu" || r === "germany" || r === "frankfurt")
    return { flag: "🇩🇪", label: "GERMANY" };
  if (r === "gb" || r === "uk" || r === "gbr" || r === "united kingdom" || r === "london")
    return { flag: "🇬🇧", label: "UK" };
  if (r === "sg" || r === "sgp" || r === "singapore") return { flag: "🇸🇬", label: "SINGAPORE" };
  if (r === "vn" || r === "vnm" || r === "vietnam") return { flag: "🇻🇳", label: "VIETNAM" };
  if (r === "jp" || r === "jpn" || r === "japan" || r === "tokyo")
    return { flag: "🇯🇵", label: "JAPAN" };
  if (r === "kr" || r === "kor" || r === "south korea" || r === "seoul")
    return { flag: "🇰🇷", label: "KOREA" };
  if (r === "hk" || r === "hkg" || r === "hong kong") return { flag: "🇭🇰", label: "HONG KONG" };
  if (r === "tw" || r === "twn" || r === "taiwan") return { flag: "🇹🇼", label: "TAIWAN" };
  if (r === "ca" || r === "can" || r === "canada") return { flag: "🇨🇦", label: "CANADA" };
  if (r === "au" || r === "aus" || r === "australia") return { flag: "🇦🇺", label: "AUSTRALIA" };
  if (r === "in" || r === "ind" || r === "india") return { flag: "🇮🇳", label: "INDIA" };
  if (r === "fi" || r === "fin" || r === "finland") return { flag: "🇫🇮", label: "FINLAND" };
  if (r === "se" || r === "swe" || r === "sweden") return { flag: "🇸🇪", label: "SWEDEN" };
  if (r === "pl" || r === "pol" || r === "poland") return { flag: "🇵🇱", label: "POLAND" };
  if (r === "ie" || r === "irl" || r === "ireland") return { flag: "🇮🇪", label: "IRELAND" };
  if (r === "ch" || r === "che" || r === "switzerland") return { flag: "🇨🇭", label: "SWITZERLAND" };
  if (r === "br" || r === "bra" || r === "brazil") return { flag: "🇧🇷", label: "BRAZIL" };
  if (r === "th" || r === "tha" || r === "thailand") return { flag: "🇹🇭", label: "THAILAND" };
  if (r === "id" || r === "idn" || r === "indonesia") return { flag: "🇮🇩", label: "INDONESIA" };
  if (r === "my" || r === "mys" || r === "malaysia") return { flag: "🇲🇾", label: "MALAYSIA" };
  if (r === "eu" || r === "europe") return { flag: "🇪🇺", label: "EUROPE" };
  return { flag: "🌐", label: r.toUpperCase() };
}
