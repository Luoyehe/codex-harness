from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import secrets
import socket
import stat
import time
import uuid
from pathlib import Path

from .common import CODEX_VERSION, NODE_VERSION, PNPM_VERSION, DeployError, Layout, atomic_write, canonical, digest, fsync_directory, mkdir, read_json, require, write_json
from .provider import ProviderStore, redacted, validate_catalog, validate_provider
from .mcp_switch_owners import capture_origins, publish as publish_mcp_owners
from .journal import recover_as_owner
from .safe_fs import inspect_tree
from .system import System, run
from .units import main_unit_templates, main_unit_variants, render_units, sudo_rule
from .transactions import require_recovered
from .ownership import require_owned

MUTATIONS = ("restart", "recover", "provider/write", "models/refresh", "execution-mode/write")
MAX_MANAGEMENT_RECEIPTS = 10_000


def validate_request(request: dict) -> tuple[str, dict]:
    require(isinstance(request, dict) and not set(request) - {"method", "params", "operationId"}, "Invalid management envelope")
    method, params = request.get("method"), request.get("params", {})
    require(isinstance(params, dict), "Management params must be an object")
    require(method in ("status", "logs", "provider/read", "execution-mode/read", "operation/read", *MUTATIONS),
            "Management method is not permitted", "method_not_found")
    if method in MUTATIONS:
        operation = request.get("operationId")
        try:
            require(str(uuid.UUID(operation)) == operation, "operationId must be a canonical UUID")
        except (ValueError, TypeError, AttributeError):
            raise DeployError("invalid_input", "operationId must be a canonical UUID")
    if method == "recover":
        require(set(params) == {"confirmStop"} and params["confirmStop"] is True,
                "Force recovery requires explicit confirmation to stop all instance tasks")
    return method, params


class Manager:
    def __init__(self, layout: Layout, system: System | None = None, worker_gid: int | None = None):
        self.layout = layout
        self.system = system or System()
        self.config = read_json(layout.config / "instance.json")
        if worker_gid is None:
            import grp
            worker_gid = grp.getgrnam(layout.prefix + "-worker").gr_gid
        self.providers = ProviderStore(layout, worker_gid)

    @property
    def service_units(self) -> list[str]:
        return [self.layout.unit("gateway"), self.layout.unit("worker")]

    def selected(self, name: str = "current") -> str | None:
        path = self.layout.app / name
        if not path.is_symlink():
            require(not path.exists(), "Release pointer is not a symlink", "corrupt_state")
            return None
        target = os.readlink(path)
        require(bool(re.fullmatch(r"releases/[0-9a-f]{64}", target)), "Invalid release pointer", "corrupt_state")
        return target.split("/")[1]

    def select(self, release: str, name: str = "current") -> None:
        require(bool(re.fullmatch(r"[0-9a-f]{64}", release)), "Invalid release id")
        temp = self.layout.app / (".select-" + secrets.token_hex(8))
        os.symlink("releases/" + release, temp)
        os.replace(temp, self.layout.app / name)
        fsync_directory(self.layout.app)

    def verify_release(self, release: str) -> dict:
        require(bool(re.fullmatch(r"[0-9a-f]{64}", release)), "Invalid release id")
        expected = read_json(self.layout.config / "manifests" / (release + ".json"), 64 * 1024**2)
        actual = inspect_tree(self.layout.app / "releases" / release, root_owned=True)
        require(actual == expected and digest(actual) == release, "Release content or permissions changed", "integrity")
        return {"release": release, "files": len(actual), "integrity": True}

    def release_accounts(self, release: str | None) -> bool:
        """Compatibility declaration from the already verified root-owned release."""
        if release is None:
            return False
        require(bool(re.fullmatch(r"[0-9a-f]{64}", release)), "Invalid release id")
        path = self.layout.app / "releases" / release / "app/package.json"
        if not path.exists() and not path.is_symlink():
            return False
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 1024 * 1024 and
                (info.st_uid == 0 and not info.st_mode & 0o022),
                "Unsafe release compatibility metadata", "integrity")
        value = read_json(path)
        return isinstance(value, dict) and value.get("harnessAuthentication") == "account-v1"

    def builtin_edge(self) -> bool:
        path = self.layout.config / "https.json"
        return path.exists() and read_json(path).get("authentication") == "builtin"

    def require_account_compatibility(self, candidate: str) -> None:
        from .execution_identity import require_application
        require_application(self.layout, candidate, self.config)
        # The selected application's declaration also covers accounts initialized
        # in the browser without a bootstrap file; never open its writable DB as root.
        required = ((self.layout.config / "auth-bootstrap.json").exists() or self.builtin_edge() or
                    self.release_accounts(self.selected()))
        require(not required or self.release_accounts(candidate),
                "This instance uses built-in accounts. A legacy token-only release requires an explicit complete authentication rollback.",
                "authentication_downgrade")

    def require_account_recovery(self, release: str) -> None:
        """A failed candidate must not make token-only recovery an auth bypass."""
        self.verify_release(release)
        current = self.selected()
        if current is not None:
            self.verify_release(current)
        try:
            self.require_account_compatibility(release)
        except DeployError as error:
            if error.code != "authentication_downgrade":
                raise
            raise DeployError("authentication_downgrade",
                              "Legacy authentication recovery is blocked. Services remain stopped; the candidate and transaction are retained. "
                              "Correct any runtime prerequisite, then run repair --target candidate to validate and restart the original account-v1 candidate.") from error

    def initial_installation(self, *, persist: bool = True) -> dict | None:
        path = self.layout.config / "installation.json"
        if path.exists():
            state = read_json(path, 16384)
            require(isinstance(state, dict) and set(state) == {"format", "phase", "release"} and state["format"] == 1 and
                    state["phase"] in ("pending", "healthy", "complete") and
                    ((state["phase"] == "pending" and state["release"] is None) or
                     (state["phase"] != "pending" and isinstance(state["release"], str) and
                      bool(re.fullmatch(r"[0-9a-f]{64}", state["release"])))),
                    "Invalid installation completion record", "corrupt_state")
            return state
        # A pre-marker installation is resumed only with evidence that it has
        # never committed a release. An established instance's disabled units
        # must not be enabled merely because its old installer had no marker.
        releases = []
        for record in (self.layout.state / "transactions").glob("*/state.json"):
            value = read_json(record)
            if value.get("kind") == "release":
                releases.append(value)
        current = self.selected()
        if self.selected("previous") is not None or any(value.get("old") or value.get("phase") == "committed" for value in releases):
            return None
        if current is not None and not any(value.get("candidate") == current and value.get("old") is None and
                                           value.get("phase") in ("prepared", "stopped", "selected", "failed_first_start") for value in releases):
            return None
        state = {"format": 1, "phase": "pending", "release": None}
        if persist:
            write_json(path, state)
        return state

    def complete_initial_installation(self, release: str) -> None:
        state = self.initial_installation()
        if state is None or state["phase"] == "complete":
            return
        # Health and boot enablement are separate durable facts. A failed or
        # interrupted enable is retryable without classifying this healthy
        # release as an unsuccessful first-start candidate.
        state = {"format": 1, "phase": "healthy", "release": release}
        write_json(self.layout.config / "installation.json", state)
        self.system.enable(list(reversed(self.service_units)))
        write_json(self.layout.config / "installation.json", {**state, "phase": "complete"})

    def retire_initial_attempts(self, except_transaction: Path | None = None) -> None:
        # Called only after confirming both service cgroups stopped. Retain the
        # complete attempt records, but do not leave an abandoned first start
        # masquerading as another live transaction during later repair.
        for path in (self.layout.state / "transactions").glob("*/state.json"):
            if path == except_transaction:
                continue
            state = read_json(path)
            if state.get("kind") == "release" and state.get("old") is None and state.get("phase") in ("prepared", "stopped", "selected"):
                write_json(path, {**state, "phase": "failed_first_start"})

    def require_recovered_transactions(self, installation: dict | None) -> None:
        require_recovered(self.layout, installation)

    def require_service_ownership(self, *, allow_absent: bool = False, prior_units: dict | None = None) -> None:
        require_owned(self.layout, self.config, allow_absent=allow_absent, prior_units=prior_units)

    def require_update_ready(self, *, persist: bool = True) -> dict | None:
        self.require_service_ownership()
        installation = self.initial_installation(persist=False)
        self.require_recovered_transactions(installation)
        if persist and installation is not None and not (self.layout.config / "installation.json").exists():
            write_json(self.layout.config / "installation.json", installation)
        return installation

    def refresh_main_units(self, *, preserve_layout: bool = False) -> None:
        """Migrate recognized units after both services have been confirmed stopped."""
        expected = render_units(self.layout, self.config, self.config["codexRelative"])
        changed = []
        from .ownership import regular
        for role, recognized in main_unit_templates(self.layout, self.config).items():
            path = self.layout.units / self.layout.unit(role)
            regular(path, set(recognized))
            actual = path.read_bytes()
            require(actual in recognized, "Service definition changed: " + role, "ownership_conflict")
            target = recognized[actual] if preserve_layout else expected[path.name].encode()
            if actual != target:
                changed.append((path, target))
        for path, target in changed:
            atomic_write(path, target, 0o644)
        # Reload even on a retry after atomic publication succeeded but reload
        # failed. A partial file publication can also be retried safely.
        self.system.reload()

    def restore_previous(self, journal: dict) -> None:
        if "oldPrevious" not in journal:
            # Older journals did not save this pointer. Do not invent a lost
            # rollback target; discard only a self-reference created by failure.
            if self.selected("previous") != journal.get("old"):
                return
            previous = None
        else:
            previous = journal["oldPrevious"]
        if previous is not None:
            self.select(previous, "previous")
        else:
            (self.layout.app / "previous").unlink(missing_ok=True)
            fsync_directory(self.layout.app)

    def healthy(self) -> None:
        from .accounts import instance_proof_key, probe_signature
        signature = probe_signature(instance_proof_key(self), "/health")
        last_error = None
        for _ in range(30):
            try:
                for unit in self.service_units:
                    state = self.system.state(unit)
                    require(state["ActiveState"] == "active" and state["SubState"] == "running" and state["MainPID"] != "0",
                            "Service is not running", "health")
                connection = http.client.HTTPConnection("127.0.0.1", self.config["port"], timeout=2)
                try:
                    connection.request("GET", "/health", headers={"Host": self.config["origin"].split("://", 1)[1], "X-Harness-Local-Probe": signature})
                    response = connection.getresponse()
                    body = response.read(65537)
                    require(response.status == 200 and len(body) <= 65536, "Gateway health failed", "health")
                    result = json.loads(body)
                    require(isinstance(result, dict) and result.get("ok") is True, "Gateway is not ready", "health")
                finally:
                    connection.close()
                worker = http.client.HTTPConnection("localhost", timeout=2)
                try:
                    worker.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    worker.sock.settimeout(2)
                    worker.sock.connect(str(self.layout.run / "worker.sock"))
                    worker.request("GET", "/status")
                    response = worker.getresponse()
                    content = response.read(65537)
                    require(response.status == 200 and len(content) <= 65536, "Worker health failed", "health")
                    value = json.loads(content)
                    require(value.get("ok") is True and value.get("result", {}).get("connected") is True,
                            "Native runtime is not connected", "health")
                    from .execution_identity import managed, state
                    if managed(self.config):
                        require(value["result"].get("executionMode") == state(self.config),
                                "Runtime execution identity does not match its configured policy", "health")
                finally:
                    worker.close()
                if self.builtin_edge() or self.release_accounts(self.selected()):
                    from .accounts import account_request
                    account, _ = account_request(self, "GET", timeout=2)
                    require(account.get("authenticationMode") == "account" and isinstance(account.get("initialized"), bool),
                            "Gateway account authentication is unavailable", "health")
                    if self.builtin_edge() or (self.layout.config / "auth-bootstrap.json").exists():
                        require(account["initialized"] is True, "Administrator account was not initialized", "health")
                return
            except (DeployError, OSError, ValueError) as exc:
                last_error = exc
                time.sleep(1)
        raise DeployError("health", "Service health check failed") from last_error

    def recover_control(self) -> None:
        # Reconfirm immediately before changing the activity barrier. This never
        # changes an unknown operation into an unsent or accepted operation.
        require(all(self.system.state(unit)["stopped"] for unit in self.service_units),
                "Control recovery requires stopped services", "stop_unknown")
        capture_origins(self.layout)
        recover_as_owner(self.layout.state / "gateway/journal.sqlite", self.config["gatewayUid"], self.config["gatewayGid"])

    def status(self) -> dict:
        from .execution_identity import state
        from .shared_auth import status as shared_auth_status
        from .service_proxy import status as proxy_status
        require(type(self.config.get("workerUid")) is int and self.config["workerUid"] > 0 and
                type(self.config.get("workerGid")) is int and self.config["workerGid"] > 0,
                "Invalid fixed native identity", "integrity")
        roles = ["gateway", "worker"]
        if (self.layout.config / "https.json").exists() or (self.layout.config / "https.json").is_symlink():
            roles.append("caddy")
        from .https_health import https_health
        errors = {}
        def inspect(name, fn):
            try:
                return fn()
            except Exception as exc:
                code = exc.code if isinstance(exc, DeployError) else "diagnostic_unavailable"
                errors[name] = code
                return {"available": False, "error": {"code": code, "message": "该诊断项暂不可用，请检查服务器恢复记录。"}}
        value = {"instance": self.layout.instance, "release": inspect("release", self.selected),
                 "previous": inspect("previous", lambda: self.selected("previous")),
                 "executionMode": inspect("executionMode", lambda: state(self.config)),
                 "providerConfigLayer": self.config.get("providerConfigLayer", "legacy"),
                 "sharedChatgptAuth": inspect("sharedChatgptAuth", lambda: shared_auth_status(self.layout, self.config)),
                 "origin": self.config["origin"], "nodeVersion": NODE_VERSION, "pnpmVersion": PNPM_VERSION, "codexVersion": CODEX_VERSION,
                 "services": {role: inspect("service/" + role, lambda role=role: self.system.state(self.layout.unit(role))) for role in roles},
                 "https": inspect("https", lambda: https_health(self, connect_address="127.0.0.1", timeout=3)),
                 "serviceProxy": inspect("serviceProxy", lambda: proxy_status(self))}
        return {**value, "degraded": bool(errors), "diagnosticErrors": errors}


    def verify_https(self, *, probe: bool = True) -> dict:
        from .https_health import https_health
        from .https import browser_origin, caddy_configuration, read_https_metadata, read_pem, tls_ca_path, tls_paths
        from .ownership import regular
        path = self.layout.config / "https.json"
        if path.exists() or path.is_symlink():
            metadata = read_https_metadata(self.layout)
            require(metadata.get("authentication") in (None, "builtin") and self.config["origin"] ==
                    browser_origin(metadata["host"], metadata["httpsPort"], metadata.get("publicOrigin")),
                    "HTTPS origin or authentication differs from the retained configuration", "integrity")
            self.require_service_ownership()
            regular(self.layout.config / "Caddyfile", {caddy_configuration(self.layout, self.config, metadata).encode()})
            from .units import edge_unit_variants, render_edge_units
            unit = self.layout.unit("caddy")
            regular(self.layout.units / unit, edge_unit_variants(render_edge_units(self.layout, builtin=metadata.get("authentication") == "builtin",
                    dns_metadata=metadata if metadata.get("dnsProvider") is not None else None, client_identity=metadata.get("clientIdentity") == 1)[unit].encode()))
            if metadata.get("clientIdentity") == 1:
                token = (self.layout.config / "gateway-token").read_text().strip()
                expected = "HARNESS_EDGE_PROXY_TOKEN=" + hashlib.sha256(("codex-harness-edge-client-v1\0" + token).encode()).hexdigest() + "\n"
                proxy_env = self.layout.config / "edge-proxy.env"
                regular(proxy_env, {expected.encode()})
                require(stat.S_IMODE(proxy_env.stat().st_mode) == 0o600, "Unsafe edge identity credential", "integrity")
            from .dns_tls import validate_dns_selection
            validate_dns_selection(self.layout, metadata)
            if metadata.get("tls") == "provided":
                certificate, private_key = tls_paths(self.layout, metadata)
                for pem, field in ((certificate, "certificateSha256"), (private_key, "privateKeySha256")):
                    info = pem.lstat()
                    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
                            (info.st_uid == 0 and not info.st_mode & 0o022 and
                             (field != "privateKeySha256" or not info.st_mode & 0o007)),
                            "Unsafe retained TLS material", "integrity")
                    require(hashlib.sha256(read_pem(pem, private=field == "privateKeySha256")).hexdigest() == metadata.get(field),
                            "Retained TLS material changed", "integrity")
                tls_ca_path(self.layout, metadata)
            require(metadata.get("phase") == "active", "HTTPS configuration is not committed; run repair", "recovery_required")
            if not probe:
                return {"configured": True, "ready": False, "tlsVerified": False, "instanceVerified": False,
                        "failure": "not_probed", "reason": "Preserving stopped edge service"}
        result = https_health(self, connect_address="127.0.0.1", timeout=5)
        require(result["failure"] == "not_configured" or result["ready"],
                "HTTPS verification failed (" + str(result["failure"]) + "); inspect status and logs --service caddy", "https_health")
        return result

    def verify(self, *, https_probe: bool = True, service_recovery: Path | None = None, maintenance_legacy: bool = False) -> dict:
        from .execution_identity import managed, native_settings, require_application, state
        from .shared_auth import verify as verify_shared_auth
        from .service_proxy import enabled as proxy_enabled, ready as proxy_ready, selection as proxy_selection, verify_selection
        verify_selection(self.layout, self.config)
        shared_auth = verify_shared_auth(self.layout, self.config)
        release = self.selected()
        require(release is not None, "No active release", "not_installed")
        result = self.verify_release(release)
        require_application(self.layout, release, self.config)
        if managed(self.config):
            from .ownership import regular
            regular(self.layout.config / "native.json", {canonical(native_settings(self.layout, self.config)) + b"\n"})
            if state(self.config)["mode"] == "root":
                for directory in (self.layout.state / "worker-root", self.layout.state / "worker-root/codex"):
                    info = directory.lstat()
                    require(stat.S_ISDIR(info.st_mode) and info.st_uid == info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o700,
                            "Root execution home ownership changed", "integrity")
        token = self.layout.config / "gateway-token"
        details = token.lstat()
        require(stat.S_ISREG(details.st_mode) and details.st_uid == 0 and details.st_gid == self.config["gatewayGid"] and
                stat.S_IMODE(details.st_mode) == 0o640, "Administrator token ownership/permissions changed", "integrity")
        from .accounts import verify_bootstrap
        account_bootstrap = verify_bootstrap(self.layout, self.config)
        for role in ("gateway", "worker", "supervisor"):
            path = self.layout.state / role
            details = path.lstat()
            require(stat.S_ISDIR(details.st_mode) and details.st_uid == self.config[role + "Uid"] and
                    stat.S_IMODE(details.st_mode) == (0o700 if role == "gateway" else 0o750), "Service state permissions changed", "integrity")
        inspect_tree(self.layout.control, root_owned=True)
        unit_policy = "current"
        main_roles = {self.layout.unit(role): role for role in ("worker", "gateway")}
        for name, value in render_units(self.layout, self.config, self.config["codexRelative"]).items():
            if (self.layout.units / name).read_bytes() != value.encode():
                if maintenance_legacy and name in main_roles:
                    variants = main_unit_variants(self.layout, self.config)[main_roles[name]]
                    require((self.layout.units / name).read_bytes() in variants, "Unrecognized legacy service definition", "integrity")
                    unit_policy = "retained-legacy"
                    continue
                require(service_recovery is not None and name in main_roles,
                        "Service unit differs from managed configuration", "integrity")
                from .service_lifecycle import verify_retained_definition
                verify_retained_definition(self, service_recovery, main_roles[name])
                unit_policy = "retained-legacy"
        sudo_path = self.layout.root / "etc/sudoers.d" / ("codex-harness-" + self.layout.instance)
        sudo_policies = {sudo_rule(self.layout, config=self.config).encode()}
        if self.config.get("providerConfigLayer") is None:
            sudo_policies.add(sudo_rule(self.layout, workspace=False, config=self.config).encode())
        capability_file = self.layout.control / "capabilities.json"
        capabilities = read_json(capability_file, 4096) if capability_file.exists() else {}
        from .execution_identity import supports_history_control
        if not supports_history_control(capabilities):
            # External recovery of an older selected control generation keeps
            # its exact fixed grammar. A new application is rejected above.
            sudo_policies.add(sudo_rule(self.layout, config=self.config, legacy_thread_history=True).encode())
            if self.config.get("providerConfigLayer") is None:
                sudo_policies.add(sudo_rule(self.layout, config=self.config, workspace=False, legacy_thread_history=True).encode())
        sudo_policy = "current"
        if maintenance_legacy:
            from .units import sudo_variants
            sudo_policies.update(sudo_variants(self.layout, self.config))
        if sudo_path.read_bytes() not in sudo_policies:
            require(service_recovery is not None, "Fixed sudo policy changed", "integrity")
            from .service_lifecycle import verify_retained_definition
            verify_retained_definition(self, service_recovery, "sudo")
            sudo_policy = "retained-legacy"
        settings = self.providers.read()
        from .provider import native_config
        require((self.providers.root / "current/config.toml").read_bytes() == native_config(settings, self.layout),
                "Provider configuration changed", "integrity")
        if settings.get("nativeCatalog"):
            require(read_json(self.providers.root / "current/models.json", 1024 * 1024) == settings["nativeCatalog"],
                    "Native provider catalog changed", "integrity")
        if self.config.get("providerConfigLayer") == "system-v1":
            from .provider_layers import verify_system_layers
            verify_system_layers(self.layout)
        https = self.verify_https(probe=https_probe)
        proxy = {"configured": proxy_selection(self.config) is not None, "enabled": proxy_enabled(self.config), "ready": False}
        if proxy_enabled(self.config) and any(not self.system.state(self.layout.unit(role))["stopped"] for role in ("worker", "gateway")):
            proxy.update(proxy_ready(self))
        roles = ("gateway", "worker", "caddy") if https["configured"] else ("gateway", "worker")
        return {**result, "executionMode": state(self.config), "permissions": True, "managedUnits": True, "unitPolicy": unit_policy,
                "sudoPolicy": sudo_policy, "accountBootstrap": account_bootstrap, "sharedChatgptAuth": shared_auth,
                "providerRevision": settings["revision"], "https": https, "serviceProxy": proxy,
                "services": {role: self.system.state(self.layout.unit(role)) for role in roles}}

    def activate(self, candidate: str, transaction_id: str | None = None) -> dict:
        from .execution_identity import require_application
        installation = self.require_update_ready()
        self.verify_release(candidate)
        require_application(self.layout, candidate, self.config)
        old = self.selected()
        if installation is not None and installation["phase"] == "pending":
            # A pointer retained by an older failed first start is not a
            # rollback target. Its stopped tree and journal remain available.
            old = None
        if old == candidate:
            if installation is not None and installation["phase"] != "complete":
                self.restart()
            return {"release": candidate, "changed": False}
        if old:
            self.verify_release(old)
        self.require_account_compatibility(candidate)
        txid = transaction_id or uuid.uuid4().hex
        tx = self.layout.state / "transactions" / txid
        mkdir(tx, 0o700)
        journal = {"kind": "release", "old": old, "oldPrevious": self.selected("previous"), "candidate": candidate, "phase": "prepared"}
        write_json(tx / "state.json", journal)
        self.system.stop(self.service_units)
        self.recover_control()
        self.refresh_main_units()
        if old is None:
            self.retire_initial_attempts(tx / "state.json")
        journal["phase"] = "stopped"
        write_json(tx / "state.json", journal)
        try:
            self.select(candidate)
            journal["phase"] = "selected"
            write_json(tx / "state.json", journal)
            self.system.start(list(reversed(self.service_units)))
            self.healthy()
            if old:
                self.select(old, "previous")
        except Exception:
            # If stop cannot be established, leave every byte and pointer in place.
            self.system.stop(self.service_units)
            if old:
                self.require_account_recovery(old)
                self.select(old)
                self.restore_previous(journal)
                self.system.start(list(reversed(self.service_units)))
                self.healthy()
                journal["phase"] = "recovered"
            else:
                (self.layout.app / "current").unlink(missing_ok=True)
                fsync_directory(self.layout.app)
                self.restore_previous(journal)
                journal["phase"] = "failed_first_start"
            write_json(tx / "state.json", journal)
            raise
        # Publication may succeed before directory fsync reports an error.
        # Never compensate after publishing a terminal transaction record.
        journal["phase"] = "committed"
        write_json(tx / "state.json", journal)
        # Enable failure must not roll back a healthy release or erase its
        # commit. The installation marker remains retryable until enable wins.
        self.complete_initial_installation(candidate)
        return {"release": candidate, "previous": old, "changed": True}

    def provider_change(self, params: dict, *, catalog: bool = False, prepared: dict | None = None) -> dict:
        self.require_recovered_transactions(None)
        self.require_service_ownership()
        old = self.providers.read()
        require(prepared is None or params.get("expectedRevision") == old["revision"], "Provider changed; read again", "revision_conflict")
        action, value = ("provider", prepared) if prepared is not None else (("provider", validate_catalog(params, old)) if catalog else self.providers.validate_change(params, old))
        if action != "provider":
            from .provider_lifecycle import Profiles
            profiles = Profiles(self.layout)
            if action == "saveProfileName":
                profiles.save(value, old)
            else:
                profiles.remove(value)
            publish_mcp_owners(self.layout, old)
            return self.providers.public(old)
        new = value
        if not catalog and "connections" in new and ("kind" in params):
            from .provider_registry import entries, combine
            from .provider_catalogs import initialize
            rows = entries(new)
            target = params.get("providerId", new.get("defaultProviderId", "default"))
            if target == "new":
                old_ids = {row["id"] for row in entries(old)}
                target = next(row["id"] for row in rows if row["id"] not in old_ids)
            for row in rows:
                if row["id"] == target:
                    row["settings"] = initialize(row["settings"])
            new = combine(new, rows, new["defaultProviderId"])
        if new == old:
            return self.providers.public(old)
        generation = self.providers.prepare(new)
        capture_origins(self.layout)
        tx = self.layout.state / "transactions" / uuid.uuid4().hex
        mkdir(tx, 0o700)
        journal = {"kind": "provider", "old": old["revision"], "candidate": generation, "phase": "prepared"}
        write_json(tx / "state.json", journal)
        # A native launcher may run before health confirms the candidate. Keep
        # both registries (including disabled connections) eligible for rollback.
        publish_mcp_owners(self.layout, old, new)
        # Only worker needs to stop; gateway remains available to return the receipt.
        unit = [self.layout.unit("worker")]
        self.system.stop(unit)
        self.refresh_main_units()
        require(self.providers.read()["revision"] == old["revision"], "Provider changed during preparation", "revision_conflict")
        try:
            self.providers.select(generation)
            journal["phase"] = "selected"
            write_json(tx / "state.json", journal)
            self.system.start(unit)
            # Worker restart can stop Requires-bound gateway; start it explicitly.
            self.system.start([self.layout.unit("gateway")])
            self.healthy()
        except Exception:
            self.system.stop(unit)
            self.providers.select(old["revision"])
            self.system.start(unit)
            self.system.start([self.layout.unit("gateway")])
            self.healthy()
            journal["phase"] = "recovered"
            write_json(tx / "state.json", journal)
            publish_mcp_owners(self.layout, old)
            raise
        journal["phase"] = "committed"
        write_json(tx / "state.json", journal)
        publish_mcp_owners(self.layout, new)
        return self.providers.public(new)

    @staticmethod
    def compact_provider_result(value: dict) -> dict:
        # An acceptance receipt proves publication, not a second catalog export.
        fields = ("kind", "revision", "providerId", "modelProvider", "source", "applied", "requiresConfirmation",
                  "savedProfileId", "deletedProfileId", "restoredProfileId", "defaultProviderId")
        return {key: value[key] for key in fields if key in value}

    def read_receipt(self, path: Path) -> dict:
        # v2.3.3 could persist a duplicated catalog after a successful mutation.
        # Read a bounded legacy record, keep identity/delivery exactly, and
        # compact only the already-completed provider result for transport.
        saved = read_json(path, 16 * 1024 * 1024)
        if saved.get("state") == "completed" and saved.get("method") in ("provider/write", "models/refresh"):
            result = saved.get("result")
            if isinstance(result, dict) and not result.get("requiresConfirmation"):
                saved = {**saved, "result": self.compact_provider_result(result)}
        require(len(canonical(saved)) <= 1024 * 1024 - 1024, "Management receipt exceeds transport budget", "budget")
        return saved

    def refresh_models(self, params: dict) -> dict:
        require(not set(params) - {"expectedRevision", "models", "confirmCapabilities", "providerId", "automatic"}, "Invalid catalog refresh fields")
        current = self.providers.read()
        require(params.get("expectedRevision") == current["revision"], "Provider changed; read again", "revision_conflict")
        if params.get("automatic") is True or "providerId" in params or "models" in params:
            from .provider_registry import selected, replace_settings, provider_id
            from .provider_catalogs import apply_discovery
            row = selected(current, params.get("providerId"))
            if row["settings"]["kind"] in ("chatgpt", "chatgpt-gateway", "bedrock-runtime", "bedrock-mantle"):
                return {**redacted(row["settings"]), "revision": current["revision"], "providerId": row["id"],
                        "modelProvider": provider_id(row), "source": "native", "applied": False, "requiresConfirmation": False}
            if "models" in params:
                require(params.get("confirmCapabilities") is True, "Confirm the model capabilities before applying the catalog", "confirmation_required")
                value = validate_catalog({"expectedRevision": row["settings"]["revision"], "models": params["models"]},
                                         row["settings"], administrator_confirmed=True)
            else:
                value = apply_discovery(row["settings"])
            if value == row["settings"]:
                result = self.providers.public(current)
            else:
                updated = replace_settings(current, row["id"], value)
                result = self.provider_change({"expectedRevision": current["revision"]}, prepared=updated)
            return {**result, **redacted(value), "revision": result["revision"], "providerId": row["id"],
                    "modelProvider": provider_id(row), "source": "provider", "applied": True, "requiresConfirmation": False}
        require("confirmCapabilities" not in params, "Confirmation requires a model catalog")
        if current["kind"] in ("chatgpt", "chatgpt-gateway", "bedrock-runtime", "bedrock-mantle"):
            return {**redacted(current), "source": "native", "applied": False, "requiresConfirmation": False}
        from .provider_catalogs import discover, ZHIPU_SOURCE
        models, source = discover(current)
        require(self.providers.read()["revision"] == current["revision"], "Provider changed during discovery", "revision_conflict")
        return {**redacted(current), "models": models, "source": "provider", "applied": False, "requiresConfirmation": True,
                **({"catalogSource": ZHIPU_SOURCE} if source == "vendor-documentation" else {}),
                "notice": "These model IDs are unverified. Confirm Responses/tool compatibility and reasoning settings before applying."}

    def restart(self) -> dict:
        installation = self.require_update_ready()
        publish_mcp_owners(self.layout)
        self.system.stop(self.service_units)
        self.recover_control()
        self.refresh_main_units()
        if installation is not None and installation["phase"] == "pending":
            self.retire_initial_attempts()
        current = self.selected()
        require(current is not None, "No active release", "not_installed")
        self.verify_release(current)
        self.system.start(list(reversed(self.service_units)))
        self.healthy()
        self.complete_initial_installation(current)
        return {"restarted": True, "release": current}

    def repair_candidate(self, path: Path, state: dict) -> dict:
        require(state.get("kind") == "release", "Candidate recovery applies only to the original pending application release", "recovery_required")
        candidate, old = state.get("candidate"), state.get("old")
        require(isinstance(candidate, str) and (old is None or isinstance(old, str)), "Invalid release recovery record", "corrupt_state")
        self.require_service_ownership()
        self.verify_release(candidate)
        current = self.selected()
        require(current in (candidate, old), "Current release differs from the pending transaction", "recovery_required")
        if current is not None:
            self.verify_release(current)
        if old is not None:
            self.verify_release(old)
        self.require_account_compatibility(candidate)
        self.system.stop(self.service_units)
        self.recover_control()
        self.refresh_main_units()
        self.verify_release(candidate)
        try:
            if self.selected() != candidate:
                self.select(candidate)
            state["phase"] = "selected"
            write_json(path, state)
            self.system.start(list(reversed(self.service_units)))
            self.healthy()
            if old:
                self.select(old, "previous")
        except Exception:
            self.system.stop(self.service_units)
            raise
        state["phase"] = "committed"
        write_json(path, state)
        self.complete_initial_installation(candidate)
        return {"repaired": True, "recoveredTransactions": 1, "target": "candidate", "release": candidate}

    def repair(self, *, target: str = "old") -> dict:
        require(target in ("old", "candidate"), "Invalid recovery target")
        pending = []
        for path in sorted((self.layout.state / "transactions").glob("*/state.json")):
            state = read_json(path)
            if state.get("phase") not in ("committed", "recovered", "failed_first_start"):
                pending.append((path, state))
        require(len(pending) <= 1, "Multiple unfinished transactions require operator inspection", "recovery_required")
        require(not pending or pending[0][1].get("kind") != "service-lifecycle",
                "Service removal or restoration is incomplete; run restore-services", "recovery_required")
        if pending and pending[0][1].get("kind") == "execution-mode":
            from .execution_mode import recover
            return recover(self, *pending[0], candidate=target == "candidate")
        if pending and pending[0][1].get("kind") == "service-proxy":
            from .proxy_transaction import recover
            return recover(self, *pending[0], candidate=target == "candidate")
        if target == "candidate":
            require(len(pending) == 1, "Candidate recovery requires one unfinished application transaction", "recovery_required")
            return self.repair_candidate(*pending[0])
        if pending:
            path, state = pending[0]
            if state.get("kind") == "https":
                from .https import recover_https_transaction
                recover_https_transaction(self, path, state)
                return {"repaired": True, "recoveredTransactions": 1}
            if state.get("kind") == "config-layer":
                from .config_layer import recover_config_layer
                return recover_config_layer(self, path, state)
            self.require_service_ownership()
            self.system.stop(self.service_units)
            self.recover_control()
            self.refresh_main_units()
            if state["kind"] == "release":
                require(state.get("old"), "First install failed; retained candidate needs explicit update", "recovery_required")
                self.require_account_recovery(state["old"])
                self.select(state["old"])
                self.restore_previous(state)
            elif state["kind"] == "provider":
                capture_origins(self.layout)
                self.providers.select(state["old"])
            else:
                raise DeployError("recovery_required", "Unknown transaction type")
            self.system.start(list(reversed(self.service_units)))
            self.healthy()
            state["phase"] = "recovered"
            write_json(path, state)
            if state["kind"] == "provider":
                publish_mcp_owners(self.layout)
        else:
            self.restart()
        return {"repaired": True, "recoveredTransactions": len(pending)}

    def preflight_mutation(self, request: dict) -> dict | None:
        """Read-only admission, shared by the RPC spool and final dispatcher.

        Call under management.lock. Rechecking at execution prevents a staged
        request from relying on stale provider/recovery state. A receipt replay
        returns before staging a new file or launching another root unit.
        """
        method, params = validate_request(request)
        require(method in MUTATIONS, "Expected a management mutation")
        receipts = self.layout.state / "receipts"
        operation = request["operationId"]
        receipt = receipts / (operation + ".json")
        identity = digest({"method": method, "params": params})
        if receipt.exists():
            saved = self.read_receipt(receipt)
            require(saved["requestDigest"] == identity, "Operation ID reused with different input", "operation_conflict")
            if saved["state"] == "completed":
                return {"ok": True, "result": saved["result"]}
            return {"ok": False, "error": saved.get("error", {"code": "unknown", "message": "Management outcome needs inspection", "delivery": "unknown"})}
        # Ordinary management operations cannot consume the one last recovery
        # receipt. Preserve every existing outcome, including a failed or
        # unknown recovery; exhausting this extra slot needs operator upkeep.
        capacity = MAX_MANAGEMENT_RECEIPTS + (1 if method == "recover" else 0)
        require(sum(1 for _ in receipts.glob("*.json")) < capacity,
                "Management receipt retention budget reached; preserve and archive records from the server console", "budget")
        if method in ("restart", "recover", "execution-mode/write"):
            self.require_update_ready(persist=False)
        else:
            self.require_recovered_transactions(None)
            if method == "provider/write" or "models" in params or params.get("automatic") is True or "providerId" in params:
                self.require_service_ownership()
        if method == "execution-mode/write":
            from .execution_mode import validate_write
            from .candidate_archive import require_idle
            from .auth_storage_policy import require_mode_stores
            validate_write(self.config, params)
            require_mode_stores(self.layout, self.config)
            require_idle(self)
        elif method == "provider/write":
            self.providers.validate_change(params, self.providers.read())
        elif method == "models/refresh":
            require(not set(params) - {"expectedRevision", "models", "confirmCapabilities", "providerId", "automatic"}, "Invalid catalog refresh fields")
            current = self.providers.read()
            require(params.get("expectedRevision") == current["revision"], "Provider changed; read again", "revision_conflict")
            if "automatic" in params:
                require(type(params["automatic"]) is bool, "automatic must be a boolean")
            if "providerId" in params:
                from .provider_registry import selected
                selected(current, params["providerId"])
            if "models" in params:
                require(params.get("confirmCapabilities") is True, "Confirm model capabilities before applying", "confirmation_required")
                if "providerId" in params:
                    from .provider_registry import selected
                    target = selected(current, params["providerId"])["settings"]
                else:
                    target = current
                validate_catalog({"expectedRevision": target["revision"], "models": params["models"]}, target)
            else:
                require("confirmCapabilities" not in params, "Confirmation requires a model catalog")
        elif method != "recover":
            require(not params, "restart takes no parameters")
        return None

    def dispatch(self, request: dict) -> dict:
        method, params = validate_request(request)
        receipts = self.layout.state / "receipts"
        mutation = method in MUTATIONS
        if mutation:
            replay = self.preflight_mutation(request)
            if replay is not None:
                return replay
            operation = request["operationId"]
            receipt = receipts / (operation + ".json")
            identity = digest({"method": method, "params": params})
            # Persist only digest and delivery facts, never API keys or provider parameters.
            saved = {"operationId": operation, "method": method, "requestDigest": identity,
                     "gatewayRequestDigest": digest({"method": "system/" + method, "params": params}), "state": "running"}
            mkdir(receipts, 0o700)
            write_json(receipt, saved)
        try:
            if method == "status":
                require(not params, "status takes no parameters")
                value = self.status()
            elif method == "logs":
                require(not set(params) - {"service", "lines"} and params.get("service", "gateway") in ("gateway", "worker", "caddy"), "Invalid logs parameters")
                text = self.system.logs(self.layout.unit(params.get("service", "gateway")), params.get("lines", 100))
                from .diagnostic_secrets import log_result
                value = log_result(self.layout, self.providers.root, text)
            elif method == "provider/read":
                require(not params, "provider/read takes no parameters")
                value = self.providers.public()
            elif method == "execution-mode/read":
                from .execution_identity import state
                require(not params, "execution-mode/read takes no parameters")
                value = state(self.config)
            elif method == "execution-mode/write":
                from .execution_mode import change
                value = change(self, params)
            elif method == "provider/write":
                value = self.provider_change(params)
            elif method == "models/refresh":
                value = self.refresh_models(params)
            elif method == "recover":
                # The same stop-confirmed path preserves unknown receipts and
                # only resets the activity barrier after both cgroups are empty.
                value = self.restart()
            elif method == "operation/read":
                require(set(params) == {"operationId"} and isinstance(params["operationId"], str) and
                        bool(re.fullmatch(r"[0-9a-f-]{36}", params["operationId"])), "Invalid operation lookup")
                path = receipts / (params["operationId"] + ".json")
                value = self.read_receipt(path) if path.exists() else {"operationId": params["operationId"], "state": "not_received"}
            else:
                require(not params, "restart takes no parameters")
                value = self.restart()
            if mutation and method in ("provider/write", "models/refresh") and not (method == "models/refresh" and value.get("requiresConfirmation")):
                value = self.compact_provider_result(value)
            result = {"ok": True, "result": value}
        except DeployError as exc:
            discovery = method == "models/refresh" and "models" not in params and params.get("automatic") is not True and "providerId" not in params
            result = {"ok": False, "error": {"code": exc.code, "message": str(exc), "delivery": "unknown" if mutation and not discovery else "not_sent"}}
        if mutation:
            saved["state"] = "completed" if result["ok"] else "failed"
            saved["result" if result["ok"] else "error"] = result["result" if result["ok"] else "error"]
            require(len(canonical(saved)) <= 1024 * 1024 - 1024, "Management receipt exceeds transport budget", "budget")
            write_json(receipt, saved)
        return result
