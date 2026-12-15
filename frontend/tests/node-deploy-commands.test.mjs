// Regression tests for Linux SSH 1-shot edge-worker installer & command builders.
// Run with: npm test (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

await test("node-deploy-commands builders quote safely and mask tokens", async () => {
  const srcPath = path.resolve(root, "src/lib/node-deploy-commands.ts");
  const source = fs.readFileSync(srcPath, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
  fs.mkdirSync(probeDir, { recursive: true });
  const outFile = path.resolve(probeDir, "__node_deploy_commands_probe.mjs");
  fs.writeFileSync(outFile, js);
  try {
    const mod = await import(pathToFileURL(outFile).href);

    assert.equal(mod.shellSingleQuote("edge-us-la-01"), "'edge-us-la-01'");
    assert.equal(
      mod.shellSingleQuote("o'brien$(whoami)"),
      "'o'\\''brien$(whoami)'",
      "must safely escape single quotes and neutralize subshells",
    );

    assert.equal(
      mod.getEdgeInstallScriptUrl("https://streamkeeper.dpdns.org///"),
      "https://streamkeeper.dpdns.org/install-edge.sh",
    );

    const token = "tok_abcdefghijklmnopqrstuvwxyz123456";
    const copyCmd = mod.buildLinuxOneShotCommand({
      scriptUrl: "https://streamkeeper.dpdns.org/install-edge.sh",
      masterApiUrl: "https://origin.streamkeeper.dpdns.org/",
      nodeName: "edge-us-la-01",
      region: "default",
      maxSlots: 4,
      workerAuthToken: token,
      maskToken: false,
    });
    assert.match(
      copyCmd,
      /^curl -fsSL 'https:\/\/streamkeeper\.dpdns\.org\/install-edge\.sh' \| \\/,
    );
    assert.match(copyCmd, /MASTER_API_URL='https:\/\/origin\.streamkeeper\.dpdns\.org' \\/);
    assert.match(copyCmd, /NODE_NAME='edge-us-la-01' \\/);
    assert.match(copyCmd, /NODE_REGION='default' \\/);
    assert.match(copyCmd, /MAX_CONCURRENT_SLOTS=4 \\/);
    assert.match(copyCmd, new RegExp(`WORKER_AUTH_TOKEN='${token}' \\\\`));
    assert.match(copyCmd, /\n {2}bash$/);

    const maskedCmd = mod.buildLinuxOneShotCommand({
      scriptUrl: "https://streamkeeper.dpdns.org/install-edge.sh",
      masterApiUrl: "https://origin.streamkeeper.dpdns.org",
      nodeName: "edge-us-la-01",
      region: "us",
      maxSlots: 999,
      workerAuthToken: token,
      maskToken: true,
    });
    assert.equal(maskedCmd.includes(token), false, "masked preview must never expose full token");
    assert.match(maskedCmd, /MAX_CONCURRENT_SLOTS=100 \\/, "slots must clamp to 100");
    assert.match(maskedCmd, /WORKER_AUTH_TOKEN='tok_abcd…123456' \\/);

    const defaultNameCmd = mod.buildLinuxOneShotCommand({
      scriptUrl: "https://streamkeeper.dpdns.org/install-edge.sh",
      masterApiUrl: "https://origin.streamkeeper.dpdns.org",
      nodeName: "   ",
      region: "",
      maxSlots: 0,
      workerAuthToken: "",
    });
    assert.match(defaultNameCmd, /NODE_NAME="edge-ssh-\$\(hostname\)-\$\(date \+%H%M%S\)" \\/);
    assert.match(defaultNameCmd, /NODE_REGION='default' \\/);
    assert.match(defaultNameCmd, /MAX_CONCURRENT_SLOTS=4 \\/);
    assert.equal(defaultNameCmd.includes("WORKER_AUTH_TOKEN="), false);

    const ops = mod.buildLinuxOpsSnippet();
    assert.match(ops, /^sk-edge status/);
    assert.equal(
      /^[^#\n]*stop/m.test(ops),
      false,
      "multi-line ops snippet must never contain an uncommented stop command",
    );

    const opsCmds = mod.buildLinuxOpsCommands();
    assert.match(opsCmds.status, /sk-edge.*status$/);
    assert.match(opsCmds.logs, /sk-edge.*logs$/);
    assert.match(opsCmds.restart, /sk-edge.*restart$/);
    assert.match(opsCmds.stop, /sk-edge.*stop$/);

    const paasCopy = mod.buildPaasEnvSnippet({
      masterApiUrl: "https://origin.streamkeeper.dpdns.org///",
      nodeName: "edge-nf-eu-01",
      region: "default",
      maxSlots: 6,
      workerAuthToken: token,
      claimPollInterval: 12,
      maskToken: false,
    });
    assert.match(paasCopy, /^MASTER_API_URL=https:\/\/origin\.streamkeeper\.dpdns\.org$/m);
    assert.match(paasCopy, /^NODE_NAME=edge-nf-eu-01$/m);
    assert.match(paasCopy, /^MAX_CONCURRENT_SLOTS=6$/m);
    assert.match(paasCopy, new RegExp(`^WORKER_AUTH_TOKEN=${token}$`, "m"));
    assert.match(paasCopy, /^CLAIM_POLL_INTERVAL=12$/m);
    assert.match(paasCopy, /^HEARTBEAT_INTERVAL=10$/m);
    assert.match(paasCopy, /^RECORDER_ENGINE=auto$/m);
    assert.match(paasCopy, /^ENABLE_DISTRIBUTED_EXPORT=false$/m);
    assert.match(paasCopy, /^RUST_LOG=info$/m);
    assert.equal(
      paasCopy.includes("SCRATCH_DIR="),
      false,
      "PaaS Docker env must not override container SCRATCH_DIR",
    );

    const paasAuto = mod.buildPaasEnvSnippet({
      masterApiUrl: "https://origin.streamkeeper.dpdns.org",
      nodeName: "edge-nf-03",
      region: "default",
      maxSlots: 6,
      workerAuthToken: "",
      includeTokenPlaceholder: true,
    });
    assert.match(paasAuto, /^WORKER_AUTH_TOKEN=<ISSUE_TOKEN_ABOVE>$/m);
    assert.match(paasAuto, /^CLAIM_POLL_INTERVAL=auto$/m);

    const paasPlaceholder = mod.buildPaasEnvSnippet({
      masterApiUrl: "https://origin.streamkeeper.dpdns.org",
      nodeName: "edge-nf-03",
      region: "default",
      maxSlots: 6,
      workerAuthToken: "",
      claimPollInterval: 18,
      includeTokenPlaceholder: true,
    });
    assert.match(paasPlaceholder, /^WORKER_AUTH_TOKEN=<ISSUE_TOKEN_ABOVE>$/m);
    assert.match(paasPlaceholder, /^CLAIM_POLL_INTERVAL=18$/m);

    // Auto-stagger & fleet PaaS detection
    const fleet = [
      {
        node_name: "edge-enzonic-us-01",
        hostname: "bfb92b18-99c5",
        created_at: "2026-12-01T00:00:00Z",
      },
      {
        node_name: "edge-nf-01",
        hostname: "northflank-node-abc",
        created_at: "2026-12-02T00:00:00Z",
      },
      {
        node_name: "edge-4550daf0",
        hostname: "northflank-node-2-xyz",
        created_at: "2026-12-03T00:00:00Z",
      },
    ];
    assert.equal(mod.isPaasWorkerNode(fleet[0]), false);
    assert.equal(mod.isPaasWorkerNode(fleet[1]), true);
    assert.equal(mod.isPaasWorkerNode(fleet[2]), true);

    const sug = mod.suggestPaasDefaults(fleet);
    assert.equal(sug.paasCount, 2);
    assert.equal(sug.claimPollInterval, 18);
    assert.equal(sug.suggestedNodeName, "edge-nf-02");
    assert.equal(sug.recommendedMaxSlots, 6);

    // Excluding a freshly issued PaaS node keeps its poll interval stable
    const sugAfterIssue = mod.suggestPaasDefaults(
      [...fleet, { node_name: "edge-nf-02", hostname: null, created_at: "2026-12-04T00:00:00Z" }],
      "edge-nf-02",
    );
    assert.equal(sugAfterIssue.paasCount, 2);
    assert.equal(sugAfterIssue.claimPollInterval, 18);

    assert.equal(mod.computeExistingNodePollInterval(fleet, fleet[0]), 1.5);
    assert.equal(mod.computeExistingNodePollInterval(fleet, fleet[1]), 12);
    assert.equal(mod.computeExistingNodePollInterval(fleet, fleet[2]), 15);

    const paasMasked = mod.buildPaasEnvSnippet({
      masterApiUrl: "https://origin.streamkeeper.dpdns.org",
      nodeName: "edge-nf-eu-01",
      region: "default",
      maxSlots: 6,
      workerAuthToken: token,
      maskToken: true,
    });
    assert.equal(paasMasked.includes(token), false, "masked PaaS env must hide raw token");
    assert.match(paasMasked, /^WORKER_AUTH_TOKEN=tok_abcd…123456$/m);

    const nfTemplate = mod.buildNorthflankAutoDeploySnippet();
    assert.match(nfTemplate, /^# Format: project_id\|service1,service2\|api_token$/m);
    assert.match(
      nfTemplate,
      /^default\|northflank-node,northflank-node-2\|<NORTHFLANK_API_TOKEN>$/m,
    );

    // Smol Machines slug sanitizer, Tier-3 detection, and 1-shot deploy builder
    assert.equal(mod.sanitizeSmolMachineName("edge-13614299"), "edge-13614299");
    assert.equal(mod.sanitizeSmolMachineName("My_Smol Node! #1"), "my-smol-node-1");
    assert.equal(mod.sanitizeSmolMachineName("   "), "streamkeeper-edge");
    assert.equal(mod.sanitizeSmolMachineName("a".repeat(80)).length, 63);

    const smolFleet = [
      ...fleet,
      {
        node_name: "edge-13614299",
        hostname: "machine-10da23304b2a4796acca64ee403287a2",
        created_at: "2026-12-05T00:00:00Z",
      },
      {
        node_name: "edge-smol-01",
        hostname: "machine-abcdef0123456789abcdef0123456789",
        created_at: "2026-12-06T00:00:00Z",
      },
    ];
    assert.equal(mod.isSmolWorkerNode(smolFleet[0]), false);
    assert.equal(mod.isSmolWorkerNode(smolFleet[1]), false);
    assert.equal(
      mod.isSmolWorkerNode(smolFleet[3]),
      true,
      "must detect Smol 32-hex machine hostname",
    );
    assert.equal(mod.isSmolWorkerNode(smolFleet[4]), true, "must detect edge-smol-* naming");
    assert.equal(
      mod.isPaasWorkerNode(smolFleet[4]),
      false,
      "Smol nodes belong to Tier 3 and must not be classified as Tier-2 free PaaS",
    );

    const smolSug = mod.suggestSmolDefaults(smolFleet);
    assert.equal(smolSug.smolCount, 2);
    assert.equal(smolSug.claimPollInterval, 36);
    assert.equal(smolSug.suggestedNodeName, "edge-smol-02");
    assert.equal(smolSug.recommendedMaxSlots, 8);
    assert.equal(mod.computeExistingNodePollInterval(smolFleet, smolFleet[3]), 32);
    assert.equal(mod.computeExistingNodePollInterval(smolFleet, smolFleet[4]), 34);

    const smolCopy = mod.buildSmolOneShotCommand({
      masterApiUrl: "https://origin.streamkeeper.dpdns.org///",
      nodeName: "edge-13614299",
      region: "default",
      maxSlots: 10,
      workerAuthToken: token,
      cpus: 2,
      memoryMib: 2048,
      claimPollInterval: "auto",
      maskToken: false,
    });
    assert.match(smolCopy, /^smol cloud rm --name 'edge-13614299' 2>\/dev\/null \|\| true\n/);
    assert.match(smolCopy, new RegExp(`WORKER_AUTH_TOKEN='${token}' \\\\`));
    assert.match(smolCopy, /--name 'edge-13614299' \\/);
    assert.match(smolCopy, /--cpus 2 \\/);
    assert.match(smolCopy, /--memory 2048 \\/);
    assert.match(smolCopy, /--network \\/);
    assert.match(smolCopy, /--disk-durability deferred \\/);
    assert.match(smolCopy, /-e MASTER_API_URL='https:\/\/origin\.streamkeeper\.dpdns\.org' \\/);
    assert.match(smolCopy, /-e NODE_NAME='edge-13614299' \\/);
    assert.match(smolCopy, /-e NODE_REGION='default' \\/);
    assert.match(smolCopy, /-e MAX_CONCURRENT_SLOTS=10 \\/);
    assert.match(smolCopy, /-e CLAIM_POLL_INTERVAL='auto' \\/);
    assert.match(smolCopy, /-e ENABLE_DISTRIBUTED_EXPORT=false \\/);
    assert.match(smolCopy, /--secret-env WORKER_AUTH_TOKEN=WORKER_AUTH_TOKEN \\/);
    assert.equal(
      smolCopy.includes("-e WORKER_AUTH_TOKEN="),
      false,
      "Smol deploy must inject token via --secret-env rather than plaintext -e",
    );
    assert.match(
      smolCopy,
      /ghcr\.io\/daihoangphuc\/streamkeeper\/streamkeeper-edge-worker:latest$/,
    );

    const smolMasked = mod.buildSmolOneShotCommand({
      masterApiUrl: "https://origin.streamkeeper.dpdns.org",
      nodeName: "edge-smol-01",
      region: "us",
      maxSlots: 8,
      workerAuthToken: token,
      cpus: 99,
      memoryMib: 999999,
      claimPollInterval: 1.5,
      maskToken: true,
    });
    assert.equal(smolMasked.includes(token), false, "masked Smol preview must hide raw token");
    assert.match(smolMasked, /WORKER_AUTH_TOKEN='tok_abcd…123456' \\/);
    assert.match(smolMasked, /--cpus 8 \\/, "Standard plan caps vCPU at 8");
    assert.match(smolMasked, /--memory 16384 \\/, "Standard plan caps memory at 16384 MiB");
    assert.match(smolMasked, /-e CLAIM_POLL_INTERVAL='1\.5' \\/);

    const smolPlaceholder = mod.buildSmolOneShotCommand({
      masterApiUrl: "https://origin.streamkeeper.dpdns.org",
      nodeName: "",
      maxSlots: 8,
      workerAuthToken: "",
      includeTokenPlaceholder: true,
    });
    assert.match(smolPlaceholder, /WORKER_AUTH_TOKEN='<ISSUE_TOKEN_ABOVE>' \\/);
    assert.match(smolPlaceholder, /--name 'edge-smol-01' \\/);

    const smolCli = mod.buildSmolCliInstallSnippet();
    assert.match(smolCli, /smol-machines\/smol\/main\/scripts\/install\.sh/);
    assert.match(smolCli, /smol auth login$/);

    const smolClean = mod.buildSmolHostCleanSnippet("edge-13614299");
    assert.match(
      smolClean,
      /^# Optional: destroy cloud VM first -> smol cloud rm --name 'edge-13614299'/,
    );
    assert.match(smolClean, /smol auth logout 2>\/dev\/null \|\| true/);
    assert.match(smolClean, /--uninstall/);
    assert.match(smolClean, /~\/\.config\/smol ~\/\.config\/smolvm/);
    assert.match(smolClean, /~\/\.local\/share\/smol ~\/\.local\/share\/smolvm/);

    const smolOps = mod.buildSmolOpsCommands("edge-13614299");
    assert.equal(smolOps.list, "smol cloud ls");
    assert.match(smolOps.processes, /smol machine exec --cloud --name 'edge-13614299' -- ps aux/);
    assert.equal(smolOps.stop, "smol cloud stop --name 'edge-13614299'");
    assert.equal(smolOps.start, "smol cloud start --name 'edge-13614299'");
    assert.equal(smolOps.remove, "smol cloud rm --name 'edge-13614299'");

    const smolAutoDefault = mod.buildSmolAutoDeploySnippet({
      nodeName: "edge-smol-01",
      workerAuthToken: token,
      maskToken: false,
    });
    assert.match(smolAutoDefault, /^# Format: node_name\|worker_auth_token\|smol_api_key/m);
    assert.match(smolAutoDefault, new RegExp(`^edge-smol-01\\|${token}\\|<SMOL_API_KEY>$`, "m"));

    const smolAutoMaskedCustom = mod.buildSmolAutoDeploySnippet({
      nodeName: "edge-smol-02",
      workerAuthToken: token,
      masterApiUrl: "https://custom.example.com/",
      region: "us",
      maxSlots: 6,
      cpus: 4,
      memoryMib: 4096,
      maskToken: true,
    });
    assert.equal(smolAutoMaskedCustom.includes(token), false);
    assert.match(
      smolAutoMaskedCustom,
      /^edge-smol-02\|tok_abcd…123456\|<SMOL_API_KEY>\|https:\/\/custom\.example\.com\|us\|6\|4\|4096$/m,
    );
  } finally {
    fs.rmSync(outFile, { force: true });
  }
});

await test("install-edge.sh static asset & modal integration regressions", () => {
  const scriptPath = path.resolve(root, "public/install-edge.sh");
  const rawBytes = fs.readFileSync(scriptPath);
  assert.equal(
    rawBytes.includes(0x0d),
    false,
    "public/install-edge.sh must use pure LF line endings (zero CR bytes)",
  );

  const scriptText = rawBytes.toString("utf8");
  assert.match(scriptText, /^#!\/usr\/bin\/env bash\n/, "must start with bash shebang");
  assert.match(scriptText, /set -euo pipefail/, "must enable strict mode");
  assert.match(
    scriptText,
    /\/home\/container\/streamkeeper/,
    "must prefer Pterodactyl persistent volume",
  );
  assert.match(scriptText, /TracerPid/, "must detect proot TracerPid for safe slot default");
  assert.match(scriptText, /verify_sha256/, "must verify SHA-256 of downloaded worker binary");
  assert.match(
    scriptText,
    /download_worker_from_ghcr/,
    "must pull static worker binary from public GHCR OCI registry by default",
  );
  assert.match(scriptText, /ghcr\.io\/v2\//, "must verify OCI layer SHA-256 from GHCR v2 API");
  assert.match(scriptText, /umask 077/, "must lock down .env permissions before writing token");
  assert.match(scriptText, /ENABLE_DISTRIBUTED_EXPORT="\$\{ENABLE_DISTRIBUTED_EXPORT:-false\}"/);
  assert.match(
    scriptText,
    /trap handle_stop SIGTERM SIGINT/,
    "supervisor must forward SIGTERM cleanly",
  );
  assert.equal(
    /apt-get\s+install/i.test(scriptText),
    false,
    "install-edge.sh must not depend on apt-get",
  );
  assert.match(
    scriptText,
    /trap '' HUP/,
    "run.sh must ignore SIGHUP so closing SSH never stops the worker",
  );
  assert.match(
    scriptText,
    /\$BASE\/sk-edge/,
    "install-edge.sh must install the unified sk-edge management CLI",
  );
  assert.match(
    scriptText,
    /nohup bash "\$BASE\/run\.sh" <\/dev\/null >> "\$LOG_FILE" 2>&1 &/,
    "sk-edge start must log supervisor stderr into edge.log instead of /dev/null",
  );
  assert.equal(
    /\btmux\s+new\b/.test(scriptText),
    false,
    "install-edge.sh must not depend on tmux (avoids tmux 3.3+ proot ACL rejection)",
  );

  const headersText = fs.readFileSync(path.resolve(root, "public/_headers"), "utf8");
  assert.match(
    headersText,
    /\/install-edge\.sh[\s\S]*Cache-Control:\s*public,\s*max-age=300/,
    "public/_headers must configure short cache TTL for /install-edge.sh",
  );

  const setupModalSrc = fs.readFileSync(
    path.resolve(root, "src/components/nodes/node-setup-modal.tsx"),
    "utf8",
  );
  assert.match(setupModalSrc, /value="linux"/, "NodeSetupModal must render Linux SSH 1-shot tab");
  assert.match(
    setupModalSrc,
    /buildLinuxOneShotCommand\(/,
    "NodeSetupModal must build the 1-shot command via node-deploy-commands",
  );
  assert.match(
    setupModalSrc,
    /buildPaasEnvSnippet\(/,
    "NodeSetupModal must build PaaS Runtime Variables via node-deploy-commands",
  );
  assert.match(
    setupModalSrc,
    /suggestPaasDefaults\(/,
    "NodeSetupModal must auto-stagger PaaS CLAIM_POLL_INTERVAL from existing fleet nodes",
  );
  assert.match(
    setupModalSrc,
    /buildNorthflankAutoDeploySnippet\(/,
    "NodeSetupModal must expose ENV_NORTHFLANK auto-redeploy template in PaaS tab",
  );
  assert.match(setupModalSrc, /value="smol"/, "NodeSetupModal must render Smol Machines tab");
  assert.match(
    setupModalSrc,
    /buildSmolOneShotCommand\(/,
    "NodeSetupModal must build Smol Machines 1-shot command via node-deploy-commands",
  );
  assert.match(
    setupModalSrc,
    /suggestSmolDefaults\(/,
    "NodeSetupModal must auto-stagger Smol Machines Tier-3 polling from existing fleet nodes",
  );
  assert.match(
    setupModalSrc,
    /buildSmolHostCleanSnippet\(/,
    "NodeSetupModal must expose full host smol CLI uninstall snippet",
  );
  assert.match(
    setupModalSrc,
    /buildSmolAutoDeploySnippet\(/,
    "NodeSetupModal must expose ENV_SMOL auto-redeploy template in Smol tab",
  );
  const tokenIdx = setupModalSrc.indexOf('id="setup-worker-token"');
  const dockerTabIdx = setupModalSrc.indexOf('<TabsContent value="docker"');
  assert.ok(
    tokenIdx > 0 && dockerTabIdx > tokenIdx,
    "shared WORKER_AUTH_TOKEN provisioning block must appear above TabsContent for all tabs",
  );

  const repoRoot = path.resolve(root, "..");
  const nfExamplePath = path.resolve(repoRoot, "edge-worker/northflank.env.example");
  assert.equal(fs.existsSync(nfExamplePath), true, "edge-worker/northflank.env.example must exist");
  const nfExample = fs.readFileSync(nfExamplePath, "utf8");
  assert.match(nfExample, /ENV_NORTHFLANK/);
  assert.match(nfExample, /default\|northflank-node,northflank-node-2\|<NORTHFLANK_API_TOKEN_1>/);

  const edgeWorkflow = fs.readFileSync(
    path.resolve(repoRoot, ".github/workflows/edge-worker.yml"),
    "utf8",
  );
  assert.match(edgeWorkflow, /ENV_NORTHFLANK:\s*\$\{\{\s*secrets\.ENV_NORTHFLANK\s*\}\}/);
  assert.match(edgeWorkflow, /::add-mask::\$\{API_TOKEN\}/);
  assert.match(
    edgeWorkflow,
    /https:\/\/api\.northflank\.com\/v1\/projects\/\$\{PROJECT_ID\}\/services\/\$\{SID\}\/deployment/,
  );

  const smolExamplePath = path.resolve(repoRoot, "edge-worker/smol.env.example");
  assert.equal(fs.existsSync(smolExamplePath), true, "edge-worker/smol.env.example must exist");
  const smolExample = fs.readFileSync(smolExamplePath, "utf8");
  assert.match(smolExample, /ENV_SMOL/);
  assert.match(smolExample, /edge-smol-01\|<WORKER_AUTH_TOKEN>\|<SMOL_API_KEY>/);
  assert.match(edgeWorkflow, /ENV_SMOL:\s*\$\{\{\s*secrets\.ENV_SMOL\s*\}\}/);
  assert.match(edgeWorkflow, /::add-mask::\$\{SMOL_KEY\}/);
  assert.match(edgeWorkflow, /::add-mask::\$\{WORKER_TOKEN\}/);
  assert.match(edgeWorkflow, /SMOL_CLOUD_TOKEN="\$SMOL_KEY"/);
  assert.match(edgeWorkflow, /--secret-env WORKER_AUTH_TOKEN=WORKER_AUTH_TOKEN/);

  const detailTabsSrc = fs.readFileSync(
    path.resolve(root, "src/components/nodes/node-detail-tabs.tsx"),
    "utf8",
  );
  assert.match(
    detailTabsSrc,
    /linuxOneShotCmd/,
    "NodeSettingsTab must expose 1-shot Linux SSH command alongside Docker command",
  );
  assert.match(
    detailTabsSrc,
    /paasEnvCmd/,
    "NodeSettingsTab must expose unified PaaS Runtime Variables block",
  );
  assert.match(
    detailTabsSrc,
    /smolOneShotCmd/,
    "NodeSettingsTab must expose 1-shot Smol Machines command block",
  );

  const regionBadgeSrc = fs.readFileSync(
    path.resolve(root, "src/components/nodes/region-badge.ts"),
    "utf8",
  );
  assert.match(
    regionBadgeSrc,
    /r === "nl"[\s\S]*NETHERLANDS/,
    "region-badge.ts must map NL to Netherlands flag",
  );

  const nodesRouteSrc = fs.readFileSync(path.resolve(root, "src/routes/nodes.tsx"), "utf8");
  assert.match(
    nodesRouteSrc,
    /activeGeoSet[\s\S]*system_info\?\.geo\?\.country_code/,
    "routes/nodes.tsx Active Regions KPI must count online nodes by Geo-IP country_code",
  );

  const nodeCardSrc = fs.readFileSync(
    path.resolve(root, "src/components/nodes/node-card.tsx"),
    "utf8",
  );
  assert.match(
    nodeCardSrc,
    /quota_cores[\s\S]*vCPU/,
    "NodeCard must render fractional vCPU quotas accurately instead of rounding to 1C",
  );
  assert.match(
    nodeCardSrc,
    /used_mb[\s\S]*MB/,
    "NodeCard must show actual used RAM in MB alongside percentage",
  );
  assert.match(
    nodeCardSrc,
    /node\.scheduler[\s\S]*tier_share_pct/,
    "NodeCard must render weighted scheduler tier and share percentage",
  );

  console.log("node-deploy-commands & install-edge.sh regressions: OK");
});
