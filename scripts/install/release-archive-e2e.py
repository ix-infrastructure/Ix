#!/usr/bin/env python3
# Copyright 2026 Ix Infrastructure Inc.
"""Exercise a real release archive through install, upgrade and uninstall.

The script is hermetic: it starts a local HTTPS CONNECT proxy, routes the exact
GitHub release/API/verifier paths to the supplied archives, and executes the
real install.sh / install.ps1, the packaged CLI's `ix upgrade`, and the real
uninstaller. No installer or download tool is replaced. Backend installation
is deliberately skipped with IX_SKIP_BACKEND=1: the uninstall checks prove no
backend/Compose artifact was created, not that a Docker-backed backend was torn
down.

Linux/macOS run install.sh. Windows runs install.ps1 in Windows PowerShell.
The local CA is trusted through CURL_CA_BUNDLE/NODE_EXTRA_CA_CERTS on POSIX and
through the CurrentUser Root store on Windows (curl.exe uses Schannel there).

If --next-archive is omitted, a version-bumped copy of --archive is synthesized
so the upgrade path has a second archive. Pass --next-archive to test two real
builds instead. Every platform must record REQUIRED_CHECKS; a skipped platform
branch (for example a failed junction creation) fails the run instead of
reducing the check count.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import platform
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import threading
import traceback
import zipfile
from pathlib import Path, PurePath
from urllib.parse import urlsplit

REPO = Path(__file__).resolve().parents[2]
VERIFIER = REPO / "ix-cli" / "runtime" / "archive-safety.mjs"

# Every platform must record these checks. A platform branch that silently
# skips one (for example because junction creation failed) fails the run.
REQUIRED_CHECKS = {
    "archive_sidecar_A",
    "archive_sidecar_B",
    "install_exit",
    "install_cli_launcher",
    "install_bin_launcher",
    "install_version",
    "install_payload_version",
    "install_skill_runtime",
    "install_skill_payload",
    "install_backend_skipped",
    "packaged_ix_install_dry_run",
    "upgrade_exit",
    "upgrade_version",
    "upgrade_payload_version",
    "upgrade_replaced_package",
    "upgrade_removed_old_marker",
    "upgrade_preserved_user_data",
    "upgrade_kept_skill_runtime",
    "upgrade_kept_launcher",
    "uninstall_exit",
    "uninstall_removed_launcher",
    "uninstall_removed_cli",
    "uninstall_preserved_user_data",
    "uninstall_leftovers",
    "uninstall_no_backend_artifact",
    "uninstall_no_compose_artifact",
    "hostile_link_created",
    "hostile_ix_home_rejected",
    "hostile_ix_home_untouched",
    "tampered_archive_rejected",
    "tampered_archive_checksum_mismatch",
    "tampered_archive_no_cli",
    "traversal_archive_rejected",
    "traversal_archive_no_escape",
    "traversal_archive_no_cli",
}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def relative_posix_path(path: PurePath, root: PurePath) -> str:
    """Return a stable archive-report path on both POSIX and Windows."""
    return path.relative_to(root).as_posix()


def sidecar(path: Path) -> None:
    out = path.with_name(path.name + ".sha256")
    out.write_text(f"{sha256(path)}  {path.name}\n", encoding="utf-8")


def bump(version: str) -> str:
    core, sep, pre = version.partition("-")
    parts = core.split(".")
    if len(parts) != 3 or not all(p.isdigit() for p in parts):
        raise SystemExit(f"cannot derive a next version from {version!r}; pass --next-version")
    parts[2] = str(int(parts[2]) + 1)
    return ".".join(parts) + (sep + pre if sep else "")


def strip_root(name: str, old_root: str, new_root: str) -> str:
    if name == old_root:
        return new_root
    if name.startswith(old_root + "/"):
        return new_root + name[len(old_root):]
    return name


def rewrite_package(data: bytes, version: str) -> bytes:
    obj = json.loads(data.decode("utf-8"))
    obj["version"] = version
    return (json.dumps(obj, indent=2) + "\n").encode("utf-8")


def synthesize(src: Path, dst: Path, old_version: str, new_version: str, target: str) -> None:
    old_root = f"ix-{old_version}-{target}"
    new_root = f"ix-{new_version}-{target}"
    dst.parent.mkdir(parents=True, exist_ok=True)
    if src.name.endswith(".zip"):
        with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                name = strip_root(info.filename, old_root, new_root)
                if info.is_dir():
                    # writestr(name, b"") deflates the empty payload into a
                    # two-byte block, which the archive verifier correctly
                    # rejects as a directory entry with data. Keep directories
                    # stored, empty and mode-preserving.
                    info.filename = name
                    info.compress_type = zipfile.ZIP_STORED
                    zout.writestr(info, b"")
                    continue
                data = zin.read(info)
                if name == f"{new_root}/cli/package.json":
                    data = rewrite_package(data, new_version)
                zout.writestr(name, data)
    else:
        with tarfile.open(src, "r:gz") as tin, tarfile.open(dst, "w:gz") as tout:
            for member in tin:
                member.name = strip_root(member.name, old_root, new_root)
                if member.name == f"{new_root}/cli/package.json":
                    data = tin.extractfile(member)
                    if data is None:
                        raise SystemExit("archive package.json is not a regular file")
                    payload = rewrite_package(data.read(), new_version)
                    member.size = len(payload)
                    tout.addfile(member, io.BytesIO(payload))
                else:
                    data = tin.extractfile(member)
                    tout.addfile(member, data)
    sidecar(dst)


class Mirror:
    def __init__(self, workdir: Path, archives: dict[str, Path], latest: str):
        self.workdir = workdir
        self.archives = archives
        self.latest = latest
        self.tls = workdir / "tls"
        self.tls.mkdir(parents=True, exist_ok=True)
        self.log = workdir / "mirror-requests.log"
        self.log.write_text("", encoding="utf-8")
        self._stop = threading.Event()
        self.ctx = self._make_tls()
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(64)
        self.port = self.sock.getsockname()[1]
        self.thread = threading.Thread(target=self._serve, daemon=True)

    def _openssl(self) -> str:
        found = shutil.which("openssl")
        if found:
            return found
        fallback = Path(r"C:\Program Files\Git\usr\bin\openssl.exe")
        if fallback.is_file():
            return str(fallback)
        raise SystemExit("openssl is required to create the local test CA")

    def _make_tls(self) -> ssl.SSLContext:
        openssl = self._openssl()
        ca_key, ca_pem = self.tls / "ca.key", self.tls / "ca.pem"
        srv_key, srv_csr, srv_pem = self.tls / "server.key", self.tls / "server.csr", self.tls / "server.pem"
        ext = self.tls / "server.ext"
        ca_cnf = self.tls / "ca.cnf"
        req_cnf = self.tls / "req.cnf"
        ext.write_text(
            "subjectAltName=DNS:github.com,DNS:api.github.com,DNS:raw.githubusercontent.com\n"
            "extendedKeyUsage=serverAuth\nkeyUsage=digitalSignature,keyEncipherment\n",
            encoding="utf-8",
        )
        ca_cnf.write_text(
            "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n"
            "[dn]\nCN=Ix Local Test CA\n"
            "[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
            encoding="utf-8",
        )
        req_cnf.write_text(
            "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=github.com\n", encoding="utf-8"
        )

        def run(args: list[str]) -> None:
            subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                           timeout=120)

        # Config-file extensions instead of -addext: macOS ships LibreSSL, which
        # does not accept the OpenSSL 1.1.1+ flag on every supported release.
        run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
             "-keyout", str(ca_key), "-out", str(ca_pem), "-config", str(ca_cnf)])
        run([openssl, "req", "-newkey", "rsa:2048", "-nodes", "-keyout", str(srv_key),
             "-out", str(srv_csr), "-config", str(req_cnf)])
        run([openssl, "x509", "-req", "-in", str(srv_csr), "-CA", str(ca_pem), "-CAkey", str(ca_key),
             "-CAcreateserial", "-out", str(srv_pem), "-days", "2", "-extfile", str(ext)])
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(str(srv_pem), str(srv_key))
        ctx.set_alpn_protocols(["http/1.1"])
        return ctx

    def start(self) -> None:
        self.thread.start()

    def close(self) -> None:
        self._stop.set()
        try:
            self.sock.close()
        except OSError:
            pass

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    @staticmethod
    def _read_headers(sock) -> bytes:
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = sock.recv(65536)
            if not chunk:
                return data
            data += chunk
        return data

    def _route(self, host: str, path: str) -> tuple[int, str, bytes]:
        path = urlsplit(path).path
        if host == "api.github.com":
            if path == "/repos/ix-infrastructure/Ix/releases/latest":
                return 200, "application/json", json.dumps({"tag_name": f"v{self.latest}"}).encode()
            return 404, "application/json", b"{}"
        if host == "raw.githubusercontent.com":
            if path.endswith("/ix-cli/runtime/archive-safety.mjs"):
                return 200, "text/javascript", VERIFIER.read_bytes()
            return 404, "text/plain", b"not found\n"
        if host == "github.com":
            m = re.match(r"^/ix-infrastructure/Ix/releases/download/v([^/]+)/ix-\1-([a-z0-9-]+)\.(?:tar\.gz|zip)(\.sha256)?$", path)
            if m:
                version, target, want_sum = m.group(1), m.group(2), bool(m.group(3))
                archive = self.archives.get(version)
                if archive and archive.is_file():
                    if want_sum:
                        sum_path = archive.with_name(archive.name + ".sha256")
                        if sum_path.is_file():
                            return 200, "text/plain", sum_path.read_bytes()
                        return 404, "text/plain", b"not found\n"
                    ctype = "application/zip" if archive.name.endswith(".zip") else "application/gzip"
                    return 200, ctype, archive.read_bytes()
            return 404, "text/plain", b"not found\n"
        return 404, "text/plain", b"unknown host\n"

    def _handle(self, conn: socket.socket) -> None:
        try:
            conn.settimeout(30)
            head = self._read_headers(conn)
            if not head:
                return
            line = head.split(b"\r\n", 1)[0].decode("latin1").split()
            if len(line) < 2 or line[0] != "CONNECT":
                conn.sendall(b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n")
                return
            conn.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            tls = self.ctx.wrap_socket(conn, server_side=True)
            request = self._read_headers(tls)
            if not request:
                return
            headers = request.decode("latin1").split("\r\n")
            req = headers[0].split()
            if len(req) < 2:
                return
            host = line[1].rsplit(":", 1)[0]
            for h in headers[1:]:
                if h.lower().startswith("host:"):
                    host = h.split(":", 1)[1].strip().split(":")[0]
                    break
            status, ctype, body = self._route(host, req[1])
            with self.log.open("a", encoding="utf-8") as log:
                log.write(f"{req[0]} {host}{urlsplit(req[1]).path} -> {status} ({len(body)} bytes)\n")
            reason = {200: "OK", 404: "Not Found", 405: "Method Not Allowed"}.get(status, "Error")
            tls.sendall(
                f"HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\n"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body
            )
            tls.close()
        except Exception:
            with self.log.open("a", encoding="utf-8") as log:
                log.write("ERROR\n" + traceback.format_exc() + "\n")
        finally:
            try:
                conn.close()
            except OSError:
                pass


class Harness:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.is_windows = os.name == "nt"
        self.work = Path(args.workdir).resolve() if args.workdir else Path(tempfile.mkdtemp(prefix="ix-archive-e2e-"))
        self.work.mkdir(parents=True, exist_ok=True)
        self.home = self.work / "home"
        self.ix_home = self.work / "ix-home"
        self.home.mkdir(parents=True, exist_ok=True)
        if self.is_windows:
            # Windows curl uses schannel, which aborts the handshake for a
            # throwaway test CA it cannot revocation-check. This rc file sits in
            # the harness's isolated HOME, so only the harness's children skip
            # the check and the product's own TLS defaults stay untouched.
            (self.home / "_curlrc").write_text("ssl-no-revoke\n", encoding="utf-8")
            # The Windows installer refuses an IX_HOME whose inherited ACL lets
            # another local account write. RUNNER_TEMP can inherit such an ACE,
            # so establish the same user-only boundary the installer expects.
            self.ix_home.mkdir(parents=True, exist_ok=True)
            user = os.environ.get("USERNAME", "")
            if user:
                subprocess.run(
                    ["icacls", str(self.ix_home), "/inheritance:r", "/grant:r", f"{user}:(OI)(CI)F"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=60,
                )
        self.results: list[dict[str, object]] = []
        self.required_checks = set(REQUIRED_CHECKS)
        if not self.is_windows:
            self.required_checks.update({"install_path_block", "uninstall_path_block"})
        else:
            self.required_checks.update({"install_path_block_windows", "uninstall_path_block_windows"})
        self.mirror: Mirror | None = None
        self.archives: dict[str, Path] = {}
        self.version = args.version
        self.next_version = args.next_version or bump(args.version)
        self.ca_thumbprint: str | None = None
        self.launcher_path: Path | None = None

    def record(self, name: str, ok: bool, detail: str = "") -> None:
        self.results.append({"name": name, "ok": bool(ok), "detail": detail})
        print(f"{'PASS' if ok else 'FAIL'} {name}" + (f" ({detail})" if detail else ""), flush=True)
        if not ok:
            self.finish(1)

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        self.record(name, ok, detail)

    def finish(self, code: int) -> None:
        if code == 0:
            recorded = {str(result["name"]) for result in self.results}
            missing = sorted(self.required_checks - recorded)
            if missing:
                self.results.append({
                    "name": "harness_required_checks",
                    "ok": False,
                    "detail": "missing: " + ", ".join(missing),
                })
                print("FAIL harness_required_checks (missing: " + ", ".join(missing) + ")")
                code = 1
        report = {
            "platform": self.args.platform,
            "archive": Path(self.args.archive).name,
            "archiveSha256": sha256(Path(self.args.archive)),
            "version": self.version,
            "nextVersion": self.next_version,
            "results": self.results,
        }
        (self.work / "report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        if self.mirror:
            self.mirror.close()
        self.remove_ca()
        print(f"report: {self.work / 'report.json'}")
        raise SystemExit(code)

    def remove_ca(self) -> None:
        if not self.ca_thumbprint or not self.is_windows:
            return
        subprocess.run(
            ["certutil", "-delstore", "Root", self.ca_thumbprint],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=60,
        )

    def env(self) -> dict[str, str]:
        env = os.environ.copy()
        env.update({
            "HOME": str(self.home),
            "USERPROFILE": str(self.home),
            "IX_HOME": str(self.ix_home),
            "IX_SKIP_BACKEND": "1",
            "IX_SOURCE_REF": "main",
            "IX_VERSION": self.version,
            "HTTPS_PROXY": f"http://127.0.0.1:{self.mirror.port}",
            "HTTP_PROXY": f"http://127.0.0.1:{self.mirror.port}",
            "NO_PROXY": "",
            "CURL_CA_BUNDLE": str(self.mirror.tls / "ca.pem"),
            "CURL_HOME": str(self.home),
            "NODE_EXTRA_CA_CERTS": str(self.mirror.tls / "ca.pem"),
            "NODE_OPTIONS": "--use-env-proxy",
        })
        return env

    def phase(self, name: str) -> None:
        (self.work / "phase.txt").write_text(name + "\n", encoding="utf-8")
        print(f"phase: {name}", flush=True)

    def run(self, cmd: list[str], log: str, env: dict[str, str] | None = None) -> int:
        path = self.work / log
        with path.open("w", encoding="utf-8", errors="replace") as f:
            f.write("$ " + " ".join(cmd) + "\n")
            f.flush()
            try:
                proc = subprocess.run(cmd, env=env or self.env(), stdout=f,
                                      stderr=subprocess.STDOUT, timeout=900)
                code = proc.returncode
            except subprocess.TimeoutExpired:
                f.write("\n[timeout after 900s]\n")
                code = 124
            f.write(f"\n[exit {code}]\n")
        return code

    def launcher(self) -> Path:
        if self.launcher_path is not None:
            return self.launcher_path
        return self.ix_home / "bin" / "ix.cmd" if self.is_windows else self.home / ".local" / "bin" / "ix"

    def detect_launcher(self) -> Path:
        """Use the installer's chosen IX_BIN, which is /usr/local/bin on a
        writable macOS host and ~/.local/bin elsewhere."""
        log = self.work / "install.log"
        if log.is_file():
            for line in reversed(log.read_text(encoding="utf-8", errors="replace").splitlines()):
                match = re.search(r"Installed:\s+(.+?)\s*$", line)
                if match:
                    candidate = Path(match.group(1))
                    if candidate.name in ("ix", "ix.cmd"):
                        self.launcher_path = candidate
                        return candidate
        self.launcher_path = self.launcher()
        return self.launcher_path

    def cli(self, *args: str) -> list[str]:
        launcher = str(self.launcher())
        return ["cmd", "/c", launcher, *args] if self.is_windows else [launcher, *args]

    def installer(self) -> list[str]:
        script = REPO / "scripts" / "install"
        if self.is_windows:
            return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script / "install.ps1")]
        return ["sh", str(script / "install.sh")]

    def uninstaller(self) -> list[str]:
        script = REPO / "scripts" / "install"
        if self.is_windows:
            return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script / "uninstall.ps1")]
        return ["sh", str(script / "uninstall.sh")]

    def setup_mirror(self, archive: Path, next_archive: Path) -> None:
        self.phase("setup_mirror")
        self.archives = {self.version: archive, self.next_version: next_archive}
        self.mirror = Mirror(self.work, self.archives, self.next_version)
        self.mirror.start()
        if self.is_windows:
            ca = self.mirror.tls / "ca.pem"
            # A user-store Root install can open a confirmation dialog that
            # blocks a non-interactive runner forever. The machine store is
            # silent on an elevated runner; every attempt is bounded, so a
            # trust failure is recorded instead of waiting.
            try:
                proc = subprocess.run(
                    ["certutil", "-addstore", "-f", "Root", str(ca)],
                    capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL,
                )
            except subprocess.TimeoutExpired:
                proc = None
            if proc is None or proc.returncode != 0:
                detail = "certutil timed out" if proc is None else (proc.stderr.strip() or proc.stdout.strip())
                self.record("trust_local_ca", False, detail)
            try:
                out = subprocess.run(
                    [self.mirror._openssl(), "x509", "-in", str(ca), "-noout", "-fingerprint", "-sha1"],
                    capture_output=True, text=True, timeout=30,
                )
            except subprocess.TimeoutExpired:
                out = None
            m = re.search(r"=([0-9A-F:]{59})", out.stdout) if out is not None else None
            if m:
                self.ca_thumbprint = m.group(1)

    def run_lifecycle(self, archive: Path, next_archive: Path) -> None:
        self.setup_mirror(archive, next_archive)
        self.phase("install")
        env = self.env()
        payload = self.ix_home / "cli" / "cli"

        self.check("install_exit", self.run(self.installer(), "install.log", env) == 0)
        launcher = self.detect_launcher()
        payload_launcher = self.ix_home / "cli" / ("ix.cmd" if self.is_windows else "ix")
        self.check("install_cli_launcher", payload_launcher.is_file())
        self.check("install_bin_launcher", launcher.is_file())
        version = subprocess.run(self.cli("--version"), env=env, capture_output=True, text=True)
        self.check("install_version", version.returncode == 0 and version.stdout.strip() == self.version,
                   version.stdout.strip())
        package = payload / "package.json"
        self.check("install_payload_version",
                   package.is_file() and json.loads(package.read_text(encoding="utf-8"))["version"] == self.version)
        self.check("install_skill_runtime", (payload / "runtime" / "install-skill.mjs").is_file())
        self.check("install_skill_payload", (payload / "skills" / "ix" / "SKILL.md").is_file())
        self.check("install_backend_skipped", not (self.ix_home / "backend").exists(),
                   "IX_SKIP_BACKEND=1")
        rc_files = [rc for rc in (self.home / ".profile", self.home / ".bashrc", self.home / ".zshrc") if rc.exists()]
        if self.is_windows:
            user_path = subprocess.run(
                ["powershell.exe", "-NoProfile", "-Command",
                 "[Environment]::GetEnvironmentVariable('Path','User')"],
                capture_output=True, text=True,
            )
            expected_bin = str(self.ix_home / "bin").lower()
            self.check("install_path_block_windows",
                       user_path.returncode == 0 and expected_bin in user_path.stdout.lower(),
                       user_path.stdout.strip()[:200])
        else:
            rc_with_block = [
                rc.name for rc in rc_files
                if "# Added by Ix installer" in rc.read_text(encoding="utf-8", errors="replace")
                and 'export PATH="$HOME/.local/bin:$PATH"' in rc.read_text(encoding="utf-8", errors="replace")
            ]
            uses_local_bin = launcher.parent == self.home / ".local" / "bin"
            self.check("install_path_block",
                       (bool(rc_files) and bool(rc_with_block)) if uses_local_bin else not rc_with_block,
                       ",".join(rc_with_block) if uses_local_bin else f"{launcher} is already on PATH; no rc block needed")
        dry = subprocess.run(self.cli("install", "--dry-run", "--json"), env=env, capture_output=True, text=True)
        try:
            report = json.loads(dry.stdout)
        except json.JSONDecodeError:
            report = {}
        self.check("packaged_ix_install_dry_run",
                   dry.returncode == 0 and report.get("dryRun") is True and isinstance(report.get("hosts"), list),
                   dry.stderr.strip()[:200])

        user_data = self.ix_home / "user-data" / "keep.txt"
        user_data.parent.mkdir(parents=True, exist_ok=True)
        user_data.write_text("survives upgrade\n", encoding="utf-8")
        marker = self.ix_home / "cli" / "OLD_PAYLOAD_MARKER"
        marker.write_text("old payload only\n", encoding="utf-8")
        old_package = package.read_bytes()
        self.phase("upgrade")
        upgrade = self.run(self.cli("upgrade"), "upgrade.log", env)
        self.check("upgrade_exit", upgrade == 0)
        version = subprocess.run(self.cli("--version"), env=env, capture_output=True, text=True)
        self.check("upgrade_version", version.returncode == 0 and version.stdout.strip() == self.next_version,
                   version.stdout.strip())
        self.check("upgrade_payload_version",
                   package.is_file() and json.loads(package.read_text(encoding="utf-8"))["version"] == self.next_version)
        self.check("upgrade_replaced_package", package.read_bytes() != old_package)
        self.check("upgrade_removed_old_marker", not marker.exists())
        self.check("upgrade_preserved_user_data", user_data.read_text(encoding="utf-8") == "survives upgrade\n")
        self.check("upgrade_kept_skill_runtime", (payload / "runtime" / "install-skill.mjs").is_file())
        self.check("upgrade_kept_launcher", launcher.is_file())

        self.phase("uninstall")
        uninstall_env = env.copy()
        uninstall_env["IX_KEEP_DATA"] = "1"
        self.check("uninstall_exit", self.run(self.uninstaller(), "uninstall.log", uninstall_env) == 0)
        self.check("uninstall_removed_launcher", not launcher.exists())
        self.check("uninstall_removed_cli", not (self.ix_home / "cli").exists())
        # Backend installation is skipped by design in this run, so these prove
        # the install/uninstall pair left no backend or Compose artifact. They
        # do not exercise Docker-backed backend removal.
        self.check("uninstall_preserved_user_data",
                   user_data.is_file() and user_data.read_text(encoding="utf-8") == "survives upgrade\n")
        leftovers = (
            sorted(relative_posix_path(path, self.ix_home) for path in self.ix_home.rglob("*"))
            if self.ix_home.exists()
            else []
        )
        self.check("uninstall_leftovers", leftovers == [".version-check.json", "user-data", "user-data/keep.txt"],
                   ",".join(leftovers))
        self.check("uninstall_no_backend_artifact", not (self.ix_home / "backend").exists(),
                   "backend install skipped")
        self.check("uninstall_no_compose_artifact", not (self.ix_home / "backend" / "docker-compose.yml").exists(),
                   "backend install skipped")
        rc_with_block = [
            rc.name for rc in rc_files
            if "# Added by Ix installer" in rc.read_text(encoding="utf-8", errors="replace")
            or 'export PATH="$HOME/.local/bin:$PATH"' in rc.read_text(encoding="utf-8", errors="replace")
        ]
        uses_local_bin = launcher.parent == self.home / ".local" / "bin"
        self.check("uninstall_path_block",
                   (bool(rc_files) and not rc_with_block) if uses_local_bin else not rc_with_block,
                   ",".join(rc_with_block) if uses_local_bin else f"{launcher} was already on PATH; no rc block to remove")
        if self.is_windows:
            user_path = subprocess.run(
                ["powershell.exe", "-NoProfile", "-Command",
                 "[Environment]::GetEnvironmentVariable('Path','User')"],
                capture_output=True, text=True,
            )
            expected_bin = str(self.ix_home / "bin").lower()
            self.check("uninstall_path_block_windows",
                       user_path.returncode == 0 and expected_bin not in user_path.stdout.lower(),
                       user_path.stdout.strip()[:200])

    def make_guard_archive(self, version: str, traversal: bool) -> Path:
        src = Path(self.args.archive)
        target = self.args.platform
        out = self.work / f"ix-{version}-{target}{'.zip' if src.name.endswith('.zip') else '.tar.gz'}"
        if traversal:
            name = f"ix-{version}-{target}/../escape.txt"
            if src.name.endswith(".zip"):
                with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
                    z.writestr(name, "escaped\n")
            else:
                with tarfile.open(out, "w:gz") as t:
                    info = tarfile.TarInfo(name)
                    data = b"escaped\n"
                    info.size = len(data)
                    t.addfile(info, io.BytesIO(data))
        else:
            shutil.copyfile(src, out)
            with out.open("ab") as f:
                f.write(b"tamper")
        sidecar(out)
        return out

    def run_guards(self) -> None:
        self.phase("guards")
        if self.is_windows:
            target = self.work / "hostile-target"
            link = self.work / "hostile-link"
            target.mkdir(exist_ok=True)
            made = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(link), str(target)],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            )
            self.check("hostile_link_created", made.returncode == 0, made.stdout.strip()[:200])
            env = self.env()
            env["IX_HOME"] = str(link)
            env["IX_VERSION"] = self.version
            self.check("hostile_ix_home_rejected", self.run(self.installer(), "guard-hostile.log", env) != 0)
            self.check("hostile_ix_home_untouched", not any(target.iterdir()))
            try:
                os.rmdir(link)
            except OSError:
                pass
        else:
            target = self.work / "hostile-target"
            link = self.work / "hostile-link"
            target.mkdir(exist_ok=True)
            try:
                link.symlink_to(target, target_is_directory=True)
                created = True
                detail = ""
            except OSError as exc:
                created = False
                detail = str(exc)
            self.check("hostile_link_created", created, detail[:200])
            env = self.env()
            env["IX_HOME"] = str(link)
            env["IX_VERSION"] = self.version
            self.check("hostile_ix_home_rejected", self.run(self.installer(), "guard-hostile.log", env) != 0)
            self.check("hostile_ix_home_untouched", not any(target.iterdir()))
        good_sum = sha256(Path(self.args.archive))
        wrong = self.make_guard_archive("9.9.8-pr", traversal=False)
        # Keep a checksum for the named file but not the tampered bytes.
        wrong.with_name(wrong.name + ".sha256").write_text(
            f"{good_sum}  {wrong.name}\n", encoding="utf-8"
        )
        self.archives["9.9.8-pr"] = wrong
        env = self.env()
        env["IX_VERSION"] = "9.9.8-pr"
        self.check("tampered_archive_rejected", self.run(self.installer(), "guard-checksum.log", env) != 0)
        checksum_log = (self.work / "guard-checksum.log").read_text(encoding="utf-8", errors="replace")
        self.check("tampered_archive_checksum_mismatch",
                   "Checksum mismatch" in checksum_log and "Checksum verified" not in checksum_log)
        self.check("tampered_archive_no_cli", not (self.ix_home / "cli").exists())

        traversal = self.make_guard_archive("9.9.7-pr", traversal=True)
        self.archives["9.9.7-pr"] = traversal
        shutil.rmtree(self.ix_home, ignore_errors=True)
        env["IX_VERSION"] = "9.9.7-pr"
        self.check("traversal_archive_rejected", self.run(self.installer(), "guard-traversal.log", env) != 0)
        escape_paths = [self.ix_home / "escape.txt", self.work / "escape.txt"]
        escape_paths.extend(parent / "escape.txt" for parent in (self.work.parent, self.work.parent.parent))
        if self.ix_home.exists():
            escape_paths.extend(self.ix_home.rglob("escape.txt"))
        escaped = sorted({str(path) for path in escape_paths if path.exists()})
        self.check("traversal_archive_no_escape", not escaped, ",".join(escaped))
        self.check("traversal_archive_no_cli", not (self.ix_home / "cli").exists())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--next-archive", type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--next-version")
    parser.add_argument("--platform", default=None)
    parser.add_argument("--workdir", default=None)
    args = parser.parse_args()
    args.archive = args.archive.resolve()
    args.next_archive = args.next_archive.resolve() if args.next_archive else None
    if args.platform is None:
        machine = platform.machine().lower()
        args.platform = {
            "linux": "linux-arm64" if machine in ("aarch64", "arm64") else "linux-amd64",
            "darwin": "darwin-arm64" if machine in ("arm64", "aarch64") else "darwin-amd64",
            "win32": "windows-amd64",
        }.get(sys.platform, "")
    if not args.platform:
        raise SystemExit("could not determine --platform")

    harness = Harness(args)
    if args.next_archive is None:
        next_archive = harness.work / f"ix-{harness.next_version}-{args.platform}{'.zip' if args.archive.name.endswith('.zip') else '.tar.gz'}"
        synthesize(args.archive, next_archive, args.version, harness.next_version, args.platform)
        args.next_archive = next_archive
    for label, archive in (("A", args.archive), ("B", args.next_archive)):
        declared = archive.with_name(archive.name + ".sha256")
        expected = declared.read_text(encoding="utf-8").split()[0] if declared.is_file() else ""
        harness.check(f"archive_sidecar_{label}", expected == sha256(archive))
    harness.run_lifecycle(args.archive, args.next_archive)
    harness.run_guards()
    harness.finish(0)


if __name__ == "__main__":
    main()
