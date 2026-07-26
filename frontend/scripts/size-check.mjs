#!/usr/bin/env node
/*
 * Bao cao kich thuoc bundle sau build. KHONG them dependency nao (chi dung
 * node:fs / node:zlib co san), nen khong anh huong RAM production.
 *
 *   npm run build && npm run size:check
 *
 * "Initial load" duoc lay CHINH XAC tu dist/index.html: entry script +
 * cac file <link rel="modulepreload"> + stylesheet. Do la dung nhung gi trinh
 * duyet phai tai o lan vao trang dau tien. Moi chunk khac (hls, forms, tung
 * route...) chi tai khi nguoi dung thuc su di toi do -> tinh la "lazy".
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs"
import { gzipSync, brotliCompressSync, constants } from "node:zlib"
import { join } from "node:path"

const DIST = "dist"
const INITIAL_BUDGET_KB = 220 // gzip, tong initial JS + CSS

if (!existsSync(DIST)) {
  console.error(`[size-check] Khong tim thay thu muc ${DIST}/. Hay chay \`npm run build\` truoc.`)
  process.exit(1)
}

// Chuan hoa dau phan cach de chay dung tren ca Windows va Linux.
const norm = (p) => p.split(/[\\/]/).join("/")

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

/*
 * Doc dist/index.html de biet dau la initial load thuc su.
 * Vite chi sinh <script type="module"> + <link rel="modulepreload"> cho entry
 * va cac import TINH cua no. Chunk import dong (route, hls.js, dialog...) khong
 * xuat hien o day -> chinh xac la phan lazy.
 */
function readInitialSet() {
  const htmlPath = join(DIST, "index.html")
  if (!existsSync(htmlPath)) return null
  const html = readFileSync(htmlPath, "utf8")
  const set = new Set()
  const patterns = [
    /<script[^>]+type="module"[^>]+src="([^"]+)"/g,
    /<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g,
    /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g,
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(html)) !== null) {
      set.add(m[1].replace(/^\/+/, "")) // "/assets/x.js" -> "assets/x.js"
    }
  }
  return set.size > 0 ? set : null
}

const initialSet = readInitialSet()
if (!initialSet) {
  console.warn(
    "  [luu y] Khong doc duoc index.html -> khong xac dinh duoc initial load,\n" +
      "  chi bao cao kich thuoc tung file.\n",
  )
}

const kb = (n) => (n / 1024).toFixed(1).padStart(8)
const distPrefix = norm(DIST) + "/"

const files = walk(DIST)
  .filter((f) => /\.(js|mjs|css)$/.test(f))
  .map((f) => {
    const buf = readFileSync(f)
    const rel = norm(f).replace(distPrefix, "")
    return {
      file: rel,
      initial: initialSet ? initialSet.has(rel) : null,
      raw: buf.length,
      gzip: gzipSync(buf, { level: 9 }).length,
      brotli: brotliCompressSync(buf, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
      }).length,
    }
  })
  .sort((a, b) => b.gzip - a.gzip)

console.log("\n  raw(KB)  gzip(KB)   br(KB)  khi-nao-tai  file")
console.log("  " + "-".repeat(74))

let initialGzip = 0
for (const f of files) {
  if (f.initial) initialGzip += f.gzip
  const when = f.initial === null ? "   ?   " : f.initial ? "INITIAL" : " lazy  "
  console.log(`${kb(f.raw)} ${kb(f.gzip)} ${kb(f.brotli)}    ${when}     ${f.file}`)
}

const totalGzip = files.reduce((s, f) => s + f.gzip, 0)
const totalBr = files.reduce((s, f) => s + f.brotli, 0)
const initialCount = files.filter((f) => f.initial).length

console.log("  " + "-".repeat(74))
console.log(`  Tong tat ca chunk:      gzip ${(totalGzip / 1024).toFixed(1)} KB / br ${(totalBr / 1024).toFixed(1)} KB  (${files.length} file)`)

if (!initialSet) {
  console.log("")
  process.exit(0)
}

const initialBr = files.filter((f) => f.initial).reduce((s, f) => s + f.brotli, 0)
console.log(
  `  Initial load:           gzip ${(initialGzip / 1024).toFixed(1)} KB / br ${(initialBr / 1024).toFixed(1)} KB  (${initialCount} file, budget ${INITIAL_BUDGET_KB} KB gzip)`,
)

if (initialGzip / 1024 > INITIAL_BUDGET_KB) {
  console.warn(`\n  [CANH BAO] Initial bundle vuot budget ${INITIAL_BUDGET_KB} KB gzip.`)
  console.warn(`  Kiem tra dependency moi, hoac mot chunk lazy bi keo vao initial load\n` +
    `  (thuong do import tinh o file route/layout dung chung).\n`)
  process.exitCode = 0 // chi canh bao, khong lam fail build
} else {
  console.log(`\n  [OK] Initial bundle nam trong budget.\n`)
}
