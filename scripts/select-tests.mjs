import { withTestReport } from './test-retention.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRelative } from './release-audit.mjs';
import { evidencePath } from './snapshot.mjs';
import { isolatedTestEnvironment, isolateTestProcess } from './test-environment.mjs';
import { goTestFile, goTestPattern, runGoTests } from './go-tests.mjs';
import { javascriptTestPattern as testPattern, pythonTestPattern as pythonPattern, validateTestPath } from './test-paths.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const nativeTestFiles = [
  'tests/runtime/native-smoke.test.ts', 'tests/runtime/gateway-native.test.ts', 'tests/runtime/approval-native.test.ts',
  'tests/runtime/workflows-native.test.ts', 'tests/runtime/extensions-native.test.ts', 'tests/runtime/mcp-native.test.ts',
  'tests/runtime/organization-native.test.ts', 'tests/runtime/automation-native.test.ts', 'tests/runtime/process-native.test.ts',
  'tests/runtime/input-native.test.ts', 'tests/runtime/remote-native.test.ts', 'tests/runtime/guardian-native.test.ts',
  'tests/runtime/gateway-oauth-native.test.ts', 'tests/runtime/cli-diagnostics-native.test.ts', 'tests/runtime/provider-switch-native.test.ts', 'tests/runtime/thread-list-native.test.ts',
  'tests/runtime/visual-routing-native.test.ts', 'tests/runtime/queue-handoff-native.test.ts',
];
const nativeNames = new Set(nativeTestFiles);
const dnsCaddyPythonTests = ['tests/deploy/test_dns_caddy_build.py', 'tests/deploy/root/test_dns_caddy_build.py'];
const builtinMcpTests = ['tests/tooling/builtin-mcp.test.ts', 'tests/tooling/vision-compat.test.ts', 'tests/deploy/test_provider_registry.py', 'tests/deploy/root/test_provider_extended.py'];
const toolchainPythonTests = ['tests/deploy/test_toolchain.py', 'tests/deploy/root/test_toolchain.py', 'tests/deploy/root/test_tree_durability.py'];
const codeqlGoInputs = ['scripts/build-codeql-go.mjs', 'scripts/prepare-ci-go.py', '.github/workflows/security.yml'];
const codeqlGoTest = 'tests/tooling/codeql-go.test.ts';
const patchFile = 'patches/picomatch@4.0.7.patch';
const patchProofInputs = new Set([patchFile, 'deploy/dependency_patch.py', 'deploy/dependency_patch_contract.py', 'scripts/picomatch-patch-proof.mjs', 'scripts/dependency-audit.mjs', '.github/workflows/security.yml']);
const patchTests = ['tests/tooling/picomatch-patch.test.ts', 'tests/tooling/dependency-audit.test.ts', 'tests/deploy/test_dependency_lock.py', 'tests/deploy/test_dependency_patch.py', 'tests/deploy/test_deployment.py', 'tests/deploy/test_source_pack.py'];
const recoveryCoverageSources = new Set(['deploy/https.py', 'deploy/units.py', 'deploy/dns_archive.py', 'deploy/dns_caddy_build.py',
  'deploy/sudo_publish.py', 'deploy/service_proxy.py', 'deploy/diagnostic_secrets.py', 'harness.sh']);
const deploymentRecoveryTest = 'tests/deploy/root/test_v240_deploy_recovery.py';
const systemMcpTest = 'tests/deploy/root/test_mcp_native_configuration.py';
const overrideTests = ['tests/deploy/test_mcp_enabled_override.py', systemMcpTest, 'tests/runtime/mcp-configuration.test.ts', 'tests/runtime/mcp-native.test.ts'];
// Editing an existing private server crosses the browser, runtime, and installed
// or local control helper. Domain-only selection misses the other consumers.
const mcpEditSources = new Set([
  'web/components/McpConfiguration.tsx', 'src/runtime/mcp-configuration.ts', 'src/runtime/extensions.ts',
  'src/runtime/mcp-configuration-identity.ts', 'src/runtime/redaction.ts', 'src/runtime/service.ts',
  'src/runtime/workspace.ts', 'src/runtime/thread-history-compatibility.ts', 'deploy/workspace.py',
  'deploy/thread_history.py', 'deploy/native_toml.py', 'deploy/mcp_user_toml.py',
  'deploy/mcp_user_config.py', 'deploy/mcp_enabled_override.py',
]);
const mcpEditTests = ['web/tests/mcp-ui.test.tsx', 'tests/runtime/mcp-configuration.test.ts',
  'tests/runtime/extensions.test.ts', 'tests/runtime/extensions-native.test.ts', 'tests/deploy/test_mcp_user_config.py',
  'tests/deploy/test_mcp_user_toml.py', systemMcpTest];
const nativeHistoryConsumers = ['tests/deploy/test_thread_history.py', 'tests/runtime/attachments.test.ts',
  'tests/runtime/queue-handoff-store.test.ts', 'tests/runtime/queue-handoff-native.test.ts', 'tests/runtime/provider-switch-native.test.ts',
  'tests/runtime/workflows-native.test.ts', 'tests/runtime/visual-routing-native.test.ts'];
const deploymentPairs = [
  ['tests/deploy/root/test_config_layer.py', 'tests/deploy/root/test_execution_mode.py', 'tests/deploy/root/test_proxy_transaction.py'],
  [...dnsCaddyPythonTests, goTestFile],
  // Tree durability composes the ordinary toolchain archive fixture.
  toolchainPythonTests,
  ['tests/deploy/test_directory_durability.py', 'tests/deploy/root/test_directory_durability.py'],
  ['tests/deploy/test_edge_diagnostics.py', 'tests/deploy/root/test_edge_diagnostics.py'],
  ['tests/deploy/test_initialization_resume.py', 'tests/deploy/root/test_initialization_resume.py'],
  ['tests/deploy/test_service_lifecycle.py', 'tests/deploy/root/test_service_lifecycle.py'],
  ['tests/deploy/test_candidate_archive.py', 'tests/deploy/root/test_candidate_archive.py'],
  ['tests/deploy/test_project_creation.py', 'tests/deploy/root/test_project_identity.py'],
  // Both root suites reuse LoopbackPeer from the ordinary proxy-core fixture.
  ['tests/deploy/test_proxy_core.py', 'tests/deploy/root/test_proxy_core.py', 'tests/deploy/test_proxy_transaction.py', 'tests/deploy/root/test_proxy_transaction.py'],
  ['tests/deploy/test_control_update.py', 'tests/deploy/root/test_control_update.py'],
  ['tests/deploy/test_https.py', 'tests/deploy/root/test_https.py'],
  // Account recovery composes InstallationRecoveryTests.setUp() and restores real root readers.
  ['tests/deploy/test_install_recovery.py', 'tests/deploy/root/test_release_reuse.py', 'tests/deploy/root/test_account_recovery.py'],
  ['tests/deploy/test_management_boundaries.py', 'tests/deploy/root/test_management_boundaries.py'],
  ['tests/deploy/test_request_spool.py', 'tests/deploy/root/test_request_spool.py'],
  ['tests/deploy/test_provider_layers.py', 'tests/deploy/test_provider_gateway.py', 'tests/deploy/test_provider_bedrock.py', 'tests/deploy/root/test_provider_layers.py', 'tests/deploy/root/test_config_layer.py', 'tests/deploy/root/test_provider_extended.py'],
  ['tests/deploy/test_workspace.py', 'tests/deploy/test_workspace_recovery.py', 'tests/deploy/test_workspace_worktrees.py', 'tests/deploy/test_workspace_resources.py', 'tests/deploy/test_workspace_commit.py', 'tests/deploy/test_workspace_index.py', 'tests/deploy/test_workspace_search.py', 'tests/deploy/test_repository_identity.py'],
];
const auditMetadata = new Set([patchFile, 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'vitest.config.ts', 'tsconfig.server.json', 'tsconfig.tests.json', 'web/tsconfig.json', 'web/vite.config.ts']);
const protocolGeneration = new Set(['reference/select-protocol.py', 'reference/PROVENANCE.json']);
const documentation = new Set(['README.md', 'LICENSE', 'NOTICE.md', 'AGENTS.md', 'ARCHITECTURE.md', 'FEATURES.md', 'PROBLEM-ACCEPTANCE.md', 'deploy/README.md', 'deploy/RECOVERY.md', 'tests/runtime/README.md', 'scripts/RELEASE-PREFLIGHT.md', 'reference/PROTOCOL-CONTRACT.md']);

const workerSocketTests = ['tests/runtime/server.test.ts', 'tests/runtime/gateway-native.test.ts',
  'tests/runtime/automation-native.test.ts', 'tests/gateway/worker-client.test.ts'];
const sharedConsumers = new Map([
  ['src/shared/worker-socket.ts', workerSocketTests],
  ['tests/fixtures/worker-socket.ts', workerSocketTests],
  ['tests/runtime/posix-process-fixture.mjs', ['tests/runtime/posix-native.test.ts']],
  ['tests/runtime/process-controller-fixture.ts', ['tests/runtime/cli-diagnostics.test.ts', 'tests/runtime/cli-terminals.test.ts', 'tests/runtime/processes.test.ts']],
  ['tests/runtime/history-window-fixture.ts', ['tests/runtime/history-references.test.ts', 'web/tests/conversation-recovery.test.tsx']],
  ['src/shared/activity-scope.ts', ['tests/runtime/predictions.test.ts', 'tests/gateway/dispatch.test.ts', 'web/tests/events.test.tsx']],
  ['src/shared/form-formats.ts', ['web/tests/prompts.test.tsx', 'web/tests/prompt-fields.test.tsx', 'tests/runtime/service.test.ts', 'tests/runtime/mcp-schema.test.ts']],
  ['src/core/attachment-media.ts', ['web/tests/attachments.test.tsx', 'tests/runtime/attachments.test.ts', 'tests/runtime/visual-routing-native.test.ts',
    'tests/runtime/workflows-native.test.ts', 'tests/runtime/queue-handoff-native.test.ts']],
  ['src/shared/plugin-timeouts.ts', ['tests/runtime/native.test.ts', 'tests/runtime/extensions.test.ts', 'tests/runtime/extensions-native.test.ts',
    'web/tests/operations.test.ts', 'web/tests/extensions.test.tsx']],
  ['src/shared/mcp-timeouts.ts', ['tests/runtime/mcp.test.ts', 'tests/runtime/mcp-native.test.ts', 'tests/runtime/native.test.ts',
    'tests/gateway/worker-client.test.ts', 'web/tests/operations.test.ts']],
]);

export function testInventory(base = root) {
  const names = [];
  function visit(folder) {
    if (!existsSync(path.join(base, folder))) return;
    for (const entry of readdirSync(path.join(base, folder), { withFileTypes: true })) {
      const name = `${folder}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error('Symlink test inventory is unsupported');
      if (entry.isDirectory() && !['node_modules', 'dist', '.work', 'coverage', '__pycache__'].includes(entry.name)) visit(name);
      else if (entry.isFile() && (testPattern.test(name) || pythonPattern.test(name) || goTestPattern.test(name))) names.push(validateTestPath(name));
    }
  }
  visit('tests'); visit('web'); visit('deploy/caddy_dns_source'); return names.sort();
}

let deploymentDependents;
function importedTestDependents(source) {
  if (!deploymentDependents) {
    const env = isolatedTestEnvironment(root);
    const binary = env.HARNESS_TEST_PYTHON || 'python3';
    const child = spawnSync(binary, [path.join(root, 'scripts/deploy-test-imports.py'), root], { cwd: root, env, encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
    if (child.error || child.status !== 0) throw new Error('Could not determine deployment test imports');
    deploymentDependents = JSON.parse(child.stdout);
  }
  const seen = new Set([source]);
  for (const dependency of seen) {
    for (const dependent of deploymentDependents[dependency] ?? []) seen.add(dependent);
  }
  return [...seen];
}
export function selectTests(changed, available) {
  const plan = { status: 'selected', changed: [], groups: { unit: [], deploy: [], 'deploy-root': [], native: [], go: [] }, mappings: [], requiresFullAudit: /** @type {{path:string, reason:string}[]} */ ([]), noBehaviorChange: [], checks: ['typecheck', 'build', 'source-security'] };
  const inventory = new Set(available.map(validateRelative));
  const selected = new Set();
  const domain = prefix => [...inventory].filter(name => name.startsWith(prefix));
  function add(name, candidates, reason) {
    const found = [...new Set(candidates)].filter(candidate => inventory.has(candidate));
    if (!found.length) plan.requiresFullAudit.push({ path: name, reason: 'missing-test-coverage' });
    else { found.forEach(file => selected.add(file)); plan.mappings.push({ path: name, reason, tests: found.sort() }); }
  }
  for (const name of [...new Set(changed.map(validateRelative))].sort()) {
    plan.changed.push(name);
    if (auditMetadata.has(name)) plan.requiresFullAudit.push({ path: name, reason: 'shared-build-or-dependency-metadata' });
    // A change to the projection can remove any runtime schema or browser type.
    else if (protocolGeneration.has(name)) plan.requiresFullAudit.push({ path: name, reason: 'shared-protocol-generation' });
    else if (['scripts/check-builtin-mcp.mjs', 'reference/BUILTIN-MCP-CONTRACT.json', 'tests/deploy/vision_stdio_probe.mjs'].includes(name)) {
      for (const required of builtinMcpTests) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-builtin-mcp-coverage' });
      add(name, builtinMcpTests, 'builtin-mcp-contract-renderer-and-offline-vision-compatibility');
    }
    else if (testPattern.test(name) || pythonPattern.test(name) || goTestPattern.test(name)) {
      if (inventory.has(name)) {
        let dependents = [];
        if (pythonPattern.test(name)) {
          try { dependents = importedTestDependents(name); }
          catch { plan.requiresFullAudit.push({ path: name, reason: 'deployment-test-imports-unavailable' }); }
        }
        const related = [...new Set([name, ...dependents, ...deploymentPairs.filter(group => group.includes(name)).flat()])];
        for (const required of related) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-deployment-identity-coverage' });
        add(name, related, 'changed-test');
      }
      // Deleting a test must not silently remove its coverage obligation.
      else plan.requiresFullAudit.push({ path: name, reason: 'deleted-test-requires-coverage-review' });
    } else if (name === 'tests/fixtures/mcp-system-native.mjs') {
      add(name, [systemMcpTest], 'isolated-linux-system-mcp');
    } else if (name === 'tests/fixtures/native-env.ts') {
      const consumers = [...nativeTestFiles, systemMcpTest];
      for (const required of consumers) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-required-native-regression' });
      add(name, consumers, 'shared-native-test-environment');
    } else if (name.startsWith('tests/fixtures/visual-media/')) {
      add(name, ['tests/runtime/visual-routing-native.test.ts'], 'real-vision-format-fixture');
    } else if (sharedConsumers.has(name)) {
      const consumers = sharedConsumers.get(name);
      for (const test of consumers) if (!inventory.has(test)) plan.requiresFullAudit.push({ path: test, reason: 'missing-shared-consumer' });
      add(name, consumers, 'shared-browser-and-runtime-contract');
    } else if (name.startsWith('src/core/')) add(name, [...domain('tests/core/'), ...domain('tests/gateway/'), ...domain('tests/runtime/')], 'shared-server-core');
    else if (name.startsWith('src/gateway/')) add(name, [...domain('tests/gateway/'), 'tests/runtime/gateway-native.test.ts', ...(name.endsWith('/manager-client.ts') ? domain('tests/deploy/') : [])], 'gateway-boundary');
    else if (name.startsWith('src/runtime/') || name.startsWith('protocol/')) add(name, [...domain('tests/runtime/'), ...domain('tests/gateway/')], 'runtime-protocol-boundary');
    else if (name.startsWith('deploy/') || name === 'harness.sh') {
      if (documentation.has(name)) plan.noBehaviorChange.push({ path: name, reason: 'documentation-only' });
      else {
        add(name, domain('tests/deploy/'), 'deployment-python');
        if (['deploy/build.py', 'deploy/system.py'].includes(name)) {
          for (const required of toolchainPythonTests) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-deployment-identity-coverage' });
        }
        if (name.startsWith('deploy/caddy_dns_source/') || name === 'deploy/dns_caddy_build.py') {
          for (const required of dnsCaddyPythonTests) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-deployment-identity-coverage' });
          add(name, [goTestFile], 'sealed-dns-go-test-build-and-probe');
        }
      }
    } else if (name.startsWith('tests/deploy/')) {
      // Privileged integration helpers have no safe automatic local substitute.
      plan.requiresFullAudit.push({ path: name, reason: 'deployment-integration-helper-needs-isolated-review' });
    } else if (name.startsWith('web/')) add(name, domain('web/'), 'browser-behavior-and-shared-ui');
    else if (name.startsWith('tests/runtime/') && !documentation.has(name)) add(name, [...domain('tests/runtime/'), ...domain('tests/gateway/')], 'runtime-fixture');
    else if (['scripts/release-audit.mjs', 'scripts/git-object-reader.mjs'].includes(name)) add(name, ['tests/tooling/release-audit.test.ts', 'tests/tooling/select-tests.test.ts', 'tests/tooling/run-tests.test.ts'], 'release-scanner-and-dependent-gates');
    else if (name === 'scripts/reviewed-history.mjs') add(name, ['tests/tooling/release-audit.test.ts', 'tests/tooling/reviewed-history.test.ts', 'tests/tooling/select-tests.test.ts', 'tests/tooling/ci-checks.test.ts'], 'immutable-historical-pattern-review');
    else if (['scripts/select-tests.mjs', 'scripts/deploy-test-imports.py', 'scripts/test-paths.mjs'].includes(name)) add(name, ['tests/tooling/select-tests.test.ts', 'tests/tooling/run-tests.test.ts', 'tests/tooling/test-environment.test.ts', 'tests/tooling/go-tests.test.ts'], 'affected-test-selection-and-runner');
    else if (['scripts/go-tests.mjs', 'scripts/prepare-ci-go.py'].includes(name)) add(name, [goTestFile, 'tests/deploy/test_prepare_ci_go.py', 'tests/tooling/go-tests.test.ts', 'tests/tooling/select-tests.test.ts', 'tests/tooling/run-tests.test.ts', 'tests/tooling/ci-checks.test.ts', 'tests/tooling/test-environment.test.ts'], 'go-preparation-offline-execution-and-coverage');
    else if (name === 'scripts/release-preflight.mjs') add(name, ['tests/tooling/release-preflight.test.ts', 'tests/tooling/ci-checks.test.ts', 'tests/tooling/select-tests.test.ts'], 'release-preflight-without-test-execution');
    else if (['scripts/publish-release.mjs', '.github/workflows/release.yml'].includes(name)) add(name, ['tests/tooling/publish-release.test.ts', 'tests/tooling/release-preflight.test.ts', 'tests/tooling/select-tests.test.ts'], 'exact-commit-release-publication');
    else if (['scripts/audit-rounds.mjs', 'scripts/run-tests.mjs', 'scripts/test-environment.mjs', 'scripts/release-authorization.mjs', 'scripts/python-tests.py', 'scripts/ci-checks.mjs', 'scripts/ci-job-status.mjs', 'scripts/build-server.mjs', 'scripts/prepare-ci-native.mjs'].includes(name)) add(name, ['tests/tooling/run-tests.test.ts', 'tests/tooling/test-environment.test.ts', 'tests/tooling/ci-checks.test.ts', 'tests/tooling/release-preflight.test.ts', 'tests/tooling/prepare-ci-native.test.ts', 'tests/tooling/go-tests.test.ts', goTestFile], 'test-execution-and-release-gates');
    else if (['scripts/prepare-ci-pnpm.mjs', 'scripts/test-retention.mjs', 'scripts/build-codeql-go.mjs'].includes(name)) add(name, ['tests/tooling/audit-remediation.test.ts', 'tests/tooling/go-tests.test.ts', 'tests/tooling/test-environment.test.ts', 'tests/tooling/release-preflight.test.ts'], 'audited-toolchain-boundaries');
    else if (name === 'scripts/snapshot.mjs') add(name, ['tests/tooling/audit-remediation.test.ts', 'tests/tooling/run-tests.test.ts', 'tests/tooling/select-tests.test.ts', 'tests/tooling/release-preflight.test.ts'], 'source-snapshot-and-evidence-classification');
    else if (['.github/workflows/affected.yml', '.github/workflows/security.yml', '.github/workflows/compatibility.yml', 'scripts/compatibility-watch.mjs'].includes(name)) add(name, ['tests/tooling/select-tests.test.ts', 'tests/tooling/ci-checks.test.ts', 'tests/tooling/release-preflight.test.ts', 'tests/tooling/compatibility-watch.test.ts', 'tests/tooling/release-audit.test.ts', goTestFile, ...domain('tests/deploy/')], 'ci-orchestration-and-deployment-identities');
    else if (name === '.gitignore' || name === '.gitattributes') add(name, ['tests/tooling/release-audit.test.ts', 'tests/tooling/select-tests.test.ts', 'tests/tooling/run-tests.test.ts'], 'source-inventory-policy');
    else if (documentation.has(name) || evidencePath(name)) plan.noBehaviorChange.push({ path: name, reason: 'documentation-or-audit-evidence-only' });
    else if (!patchProofInputs.has(name)) plan.requiresFullAudit.push({ path: name, reason: 'unknown-change-mapping' });
  }
  for (const name of plan.changed.filter(name => ['scripts/audit-rounds.mjs', 'scripts/release-authorization.mjs', 'scripts/check-builtin-mcp.mjs', 'reference/BUILTIN-MCP-CONTRACT.json'].includes(name))) {
    const required = ['tests/tooling/run-tests.test.ts', 'tests/tooling/test-environment.test.ts', 'tests/tooling/ci-checks.test.ts', 'tests/tooling/release-preflight.test.ts', 'tests/tooling/publish-release.test.ts'];
    for (const test of required) if (!inventory.has(test)) plan.requiresFullAudit.push({ path: test, reason: 'missing-release-authority-regression' });
    add(name, required, 'source-bound-release-authority');
  }
  for (const name of plan.changed) {
    const checks = ['src/core/ledger.ts', 'src/core/automations.ts'].includes(name) ? ['tests/deploy/test_journal_schema.py', 'tests/deploy/root/test_journal_recovery.py'] :
      recoveryCoverageSources.has(name) ? [deploymentRecoveryTest] :
      name === 'deploy/workspace_store.py' ? ['tests/deploy/test_workspace_ack.py'] :
      ['deploy/mcp_enabled_override.py', 'deploy/mcp_switch_owners.py', 'src/runtime/mcp-configuration.ts', 'src/runtime/service.ts'].includes(name) ? overrideTests :
      ['deploy/thread_history.py', 'src/runtime/thread-history-compatibility.ts', 'src/runtime/queue-reply-identity.ts',
       'src/runtime/queue-image-bindings.ts'].includes(name) ? nativeHistoryConsumers :
      ['src/runtime/history-window.ts', 'src/runtime/history.ts', 'src/runtime/media-history.ts'].includes(name) ? ['web/tests/conversation-recovery.test.tsx', 'web/tests/timeline-history.test.tsx', 'web/tests/turn-footer.test.tsx'] :
      name === 'src/runtime/native-media-event.ts' ? [...nativeHistoryConsumers, 'web/tests/conversation-recovery.test.tsx'] :
      name === 'scripts/prepare-ci-native.mjs' ? [systemMcpTest] :
      name === 'deploy/build_tool.mjs' ? ['tests/tooling/audit-remediation.test.ts', 'tests/runtime/entrypoint.test.ts', 'tests/deploy/test_control_update.py'] : [];
    if (!checks.length) continue;
    for (const required of checks) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-deployment-identity-coverage' });
    add(name, checks, 'deployment-repair-regression');
  }
  for (const name of plan.changed.filter(name => ['src/core/automations.ts', 'src/gateway/automation-scheduler.ts', 'src/runtime/service.ts'].includes(name))) {
    const consumers = ['tests/gateway/automation-scheduler.test.ts', 'tests/runtime/service.test.ts', 'tests/runtime/automation-native.test.ts',
      'tests/runtime/approval-native.test.ts', 'web/tests/automations.test.tsx', 'web/tests/prompts.test.tsx'];
    for (const test of consumers) if (!inventory.has(test)) plan.requiresFullAudit.push({ path: test, reason: 'missing-automation-approval-consumer' });
    add(name, consumers, 'scheduled-run-lifecycle-and-approval');
  }
  for (const name of plan.changed.filter(name => mcpEditSources.has(name) || name.startsWith('deploy/_tomli/'))) {
    for (const test of mcpEditTests) if (!inventory.has(test)) plan.requiresFullAudit.push({ path: test, reason: 'missing-mcp-edit-consumer' });
    add(name, mcpEditTests, 'user-mcp-edit-and-native-readback');
  }
  for (const name of plan.changed.filter(name => codeqlGoInputs.includes(name))) {
    if (!inventory.has(codeqlGoTest)) plan.requiresFullAudit.push({ path: codeqlGoTest, reason: 'missing-codeql-entry-regression' });
    add(name, [codeqlGoTest], 'codeql-tracing-entry-and-workflow-order');
  }
  for (const name of plan.changed.filter(name => patchProofInputs.has(name))) {
    for (const required of patchTests) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-patch-regression' });
    add(name, patchTests, 'local-dependency-patch-and-installation');
  }
  for (const name of [...selected].sort()) {
    if (nativeNames.has(name)) plan.groups.native.push(name);
    else if (goTestPattern.test(name)) plan.groups.go.push(name);
    else if (pythonPattern.test(name)) plan.groups[name.startsWith('tests/deploy/root/') ? 'deploy-root' : 'deploy'].push(name);
    else plan.groups.unit.push(name);
  }
  // The declared runtime boundary includes real-CLI coverage. Its removal cannot
  // quietly reduce a later runtime change to mock-only verification.
  if (plan.changed.some(name => /^(?:src\/(?:core|runtime)\/|protocol\/)/.test(name))) {
    for (const required of nativeNames) if (!inventory.has(required)) plan.requiresFullAudit.push({ path: required, reason: 'missing-required-native-regression' });
  } else if (plan.changed.some(name => name.startsWith('src/gateway/')) && !inventory.has('tests/runtime/gateway-native.test.ts')) plan.requiresFullAudit.push({ path: 'tests/runtime/gateway-native.test.ts', reason: 'missing-required-native-regression' });
  if (plan.changed.some(name => name.startsWith('deploy/caddy_dns_source/') || ['deploy/dns_caddy_build.py', 'scripts/go-tests.mjs', 'scripts/prepare-ci-go.py', 'scripts/run-tests.mjs', 'scripts/ci-checks.mjs', '.github/workflows/affected.yml'].includes(name)) && !inventory.has(goTestFile)) plan.requiresFullAudit.push({ path: goTestFile, reason: 'missing-required-go-regression' });
  if (!plan.changed.length) plan.requiresFullAudit.push({ path: '.', reason: 'empty-change-set' });
  const jsInventory = [...inventory].filter(name => testPattern.test(name));
  if ((selected.size > 0 && selected.size === inventory.size) || (jsInventory.length && jsInventory.every(name => selected.has(name)))) plan.requiresFullAudit.push({ path: '.', reason: 'selection-covers-full-inventory' });
  if (plan.requiresFullAudit.length) plan.status = 'requires-full-audit';
  else if (!selected.size) plan.status = 'no-behavior-change';
  return plan;
}

export function gitChanges(base, head, cwd = root) {
  // Never interpret user-controlled revisions as options or read an ancestor repo.
  if (![base, head].every(value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value) && !/^0+$/.test(value))) throw new Error('Explicit nonzero base and head commit IDs are required');
  const run = args => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  if (realpathSync(run(['rev-parse', '--show-toplevel']).trim()) !== realpathSync(cwd)) throw new Error('Change selection must run at its own repository root');
  // No rename detection: renamed files appear as both old deletion and new addition.
  return run(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=ACDMRTUXB', base, head, '--']).split('\0').filter(Boolean).map(validateRelative);
}

export function nativePrerequisite(base = root, explicit = process.env.HARNESS_TEST_CODEX_BIN, inherited = process.env) {
  if (!explicit) return { status: 'skipped', reason: 'independent-official-cli-path-not-provided', requiredVersion: '0.169.0' };
  const runtime = path.resolve(base, 'reference/runtime');
  const candidate = path.resolve(explicit);
  if (!path.isAbsolute(explicit) || !candidate.startsWith(runtime + path.sep)) return { status: 'failed', reason: 'native-binary-must-belong-to-independent-runtime' };
  if (!existsSync(candidate)) return { status: 'skipped', reason: 'independent-official-cli-not-installed', requiredVersion: '0.169.0' };
  if (!lstatSync(candidate).isFile() || !realpathSync(candidate).startsWith(realpathSync(runtime) + path.sep)) return { status: 'failed', reason: 'invalid-native-binary-path' };
  // Provenance is the independently installed official package, not a PATH shim.
  let directory = path.dirname(candidate); let official = false;
  while (directory.startsWith(runtime + path.sep)) {
    const manifest = path.join(directory, 'package.json');
    if (existsSync(manifest)) {
      try { const value = JSON.parse(readFileSync(manifest, 'utf8')); if (value.name === '@openai/codex' && /^0\.169\.0(?:-(?:linux|darwin)-(?:x64|arm64)(?:-musl)?)?$/.test(value.version)) official = true; } catch { return { status: 'failed', reason: 'unreadable-native-package-metadata' }; }
    }
    directory = path.dirname(directory);
  }
  if (!official) return { status: 'failed', reason: 'official-0.169.0-package-metadata-not-found' };
  const homes = path.join(base, '.work/native-version'); mkdirSync(homes, { recursive: true }); const isolated = mkdtempSync(path.join(homes, 'check-'));
  const home = path.join(isolated, 'home'); const temporary = path.join(isolated, 'tmp'); mkdirSync(home); mkdirSync(temporary);
  const env = { HOME: home, CODEX_HOME: path.join(home, 'codex'), TMPDIR: temporary };
  if (inherited.PATH) env.PATH = inherited.PATH;
  const checked = spawnSync(candidate, ['--version'], { cwd: base, env, encoding: 'utf8', timeout: 15000, maxBuffer: 4096 });
  if (checked.error || checked.status !== 0 || checked.stdout.trim() !== 'codex-cli 0.169.0') return { status: 'failed', reason: 'native-version-check-failed' };
  return { status: 'ready', version: '0.169.0', binary: candidate };
}

export function pythonPrerequisite(env = isolatedTestEnvironment(root)) {
  const binary = env.HARNESS_TEST_PYTHON || 'python3';
  const checked = spawnSync(binary, ['--version'], { env, encoding: 'utf8', timeout: 15000, maxBuffer: 4096 });
  if (checked.error || checked.status !== 0) return { status: 'skipped', reason: 'python-interpreter-unavailable' };
  const version = `${checked.stdout ?? ''}${checked.stderr ?? ''}`.trim();
  if (!/^Python 3\.(?:1[1-9]|[2-9][0-9])\.\d+$/.test(version)) return { status: 'failed', reason: 'python-3.11-or-later-required' };
  return { status: 'ready', binary, version };
}

export function runPythonTests(files, base = root, env = isolatedTestEnvironment(base)) {
  const prerequisite = pythonPrerequisite(env);
  if (prerequisite.status !== 'ready') return { ...prerequisite, exitCode: prerequisite.status === 'skipped' ? 3 : 1, tests: files };
  if (!files.length) return { status: 'failed', exitCode: 1, reason: 'empty-python-selection', tests: [] };
  return withTestReport(base, 'python', output => {
    const child = spawnSync(prerequisite.binary, ['-B', path.join(root, 'scripts/python-tests.py'), output, ...files], { cwd: base, env, stdio: 'inherit', shell: false });
    const code = child.status ?? 1;
    try {
      const report = JSON.parse(readFileSync(output, 'utf8'));
      if (report.exitCode !== code || JSON.stringify(report.files) !== JSON.stringify(files) || !Array.isArray(report.cases) || !report.cases.length || new Set(report.cases.map(item => item.id)).size !== report.cases.length || files.some(file => !report.cases.some(item => item.file === file))) throw Error('Invalid per-case Python evidence');
      return { status: code === 0 ? 'passed' : code === 3 ? 'skipped' : 'failed', exitCode: code === 0 ? 0 : code === 3 ? 3 : 1, tests: files, cases: report.cases };
    } catch { return { status: 'failed', exitCode: 1, tests: files, reason: 'missing-or-invalid-python-evidence' }; }
  });
}

export function runSelection(plan, group = 'all', base = root) {
  if (plan.status === 'requires-full-audit') return { status: 'requires-full-audit', exitCode: 2, results: [] };
  if (plan.status === 'no-behavior-change') return { status: 'no-behavior-change', exitCode: 0, results: [], note: 'No tests were run; this is not a test pass.' };
  const groups = group === 'all' ? ['unit', 'deploy', 'deploy-root', 'native', 'go'] : [group];
  if (groups.some(name => !['unit', 'deploy', 'deploy-root', 'native', 'go'].includes(name))) throw new Error('Unknown test group');
  const results = []; let exitCode = 0; const env = isolatedTestEnvironment(base);
  for (const kind of groups) {
    const files = plan.groups[kind];
    if (!files.length) { results.push({ group: kind, status: 'not-affected', tests: [] }); continue; }
    if (kind === 'go') {
      const result = runGoTests(files, base, env); results.push({ group: kind, ...result });
      if (result.exitCode && exitCode !== 1) exitCode = result.exitCode;
      continue;
    }
    if (kind === 'deploy' || kind === 'deploy-root') {
      const result = runPythonTests(files, base, env); results.push({ group: kind, ...result });
      if (result.exitCode && exitCode !== 1) exitCode = result.exitCode;
      continue;
    }
    if (kind === 'native') {
      const prerequisite = nativePrerequisite(base, env.HARNESS_TEST_CODEX_BIN, env);
      if (prerequisite.status !== 'ready') { results.push({ group: kind, ...prerequisite, tests: files }); exitCode = prerequisite.status === 'skipped' && exitCode !== 1 ? 3 : 1; continue; }
      env.HARNESS_TEST_CODEX_BIN = prerequisite.binary;
    }
    const child = spawnSync(process.execPath, [path.join(base, 'scripts/run-tests.mjs'), '--targeted', ...files], { cwd: base, env, stdio: 'inherit', shell: false });
    const code = child.status ?? 1;
    results.push({ group: kind, status: code === 0 ? 'passed' : code === 3 ? 'skipped' : 'failed', tests: files });
    if (code && exitCode !== 1) exitCode = code === 3 ? 3 : 1;
  }
  return { status: results.every(result => result.status === 'not-affected') ? 'not-affected' : exitCode === 0 ? 'passed' : exitCode === 3 ? 'skipped' : 'failed', exitCode, results };
}

export function selectionFailure(error, stage) {
  const reason = error?.message === 'Invalid repository-relative path' ? 'invalid-relative-path'
    : error?.code === 'ENOENT' ? 'missing-path-or-executable'
    : ['EACCES', 'EPERM'].includes(error?.code) ? 'permission-denied'
    : typeof error?.status === 'number' ? 'git-or-command-failed' : 'invalid-selection-input';
  return { status: 'requires-full-audit', stage, reason };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let stage = 'arguments';
  try {
    isolateTestProcess(root);
    const args = process.argv.slice(2); let changed; let run; let base; let head;
    for (let index = 0; index < args.length; index++) {
      if (args[index] === '--base') base = args[++index];
      else if (args[index] === '--head') head = args[++index];
      else if (args[index] === '--run') run = args[++index];
      else if (args[index] === '--changed') { changed = args.slice(index + 1); break; }
      else throw new Error('Unknown selection argument');
    }
    if (changed && (base || head)) throw new Error('Choose an explicit change list or base/head, not both');
    stage = 'changed-files'; const names = changed ?? gitChanges(base, head);
    stage = 'test-inventory'; const inventory = testInventory();
    stage = 'selection'; const plan = selectTests(names, inventory);
    process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
    if (plan.status === 'requires-full-audit') process.exitCode = 2;
    else if (run) { const result = runSelection(plan, run); process.stdout.write(JSON.stringify(result, null, 2) + '\n'); process.exitCode = result.exitCode; }
  } catch (error) {
    process.stderr.write(JSON.stringify(selectionFailure(error, stage)) + '\n'); process.exitCode = 2;
  }
}
