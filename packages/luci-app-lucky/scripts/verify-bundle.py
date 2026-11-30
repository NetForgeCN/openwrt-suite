#!/usr/bin/env python3
"""Enforce the "core is in the firmware, never fetched at first boot" contract.

Run locally or in CI:  python3 scripts/verify-bundle.py
"""

from __future__ import annotations

import ast
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
CORE_MK = ROOT / "lucky" / "Makefile"
LUCI_MK = ROOT / "Makefile"
ASSETS = ROOT / "lucky" / "assets.json"
BUMP = ROOT / "scripts" / "bump-version.py"
ACL = ROOT / "root" / "usr" / "share" / "rpcd" / "acl.d" / "luci-app-lucky.json"
GATE = ROOT / "root" / "usr" / "libexec" / "lucky-gate"
RUNTIME_DIRS = [
    ROOT / "lucky" / "files",
    ROOT / "root",
    ROOT / "htdocs",
]
DOWNLOAD_RE = re.compile(
    r"\b(wget|curl|uclient-fetch|aria2c|axel)\b|github\.com/.+/releases/download|release\.66666\.host",
    re.I,
)
errors: list[str] = []


def check(cond: bool, msg: str) -> None:
    if not cond:
        errors.append(msg)


def read_text(path: pathlib.Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        errors.append(f"{path.relative_to(ROOT)}: cannot read as UTF-8: {exc}")
        return ""


core = read_text(CORE_MK)
luci = read_text(LUCI_MK)

# 1. The pin is explicit and reproducible.
check(re.search(r"^PKG_VERSION:=\d+\.\d+\.\d+$", core, re.M) is not None,
      "lucky/Makefile: PKG_VERSION is not an explicit x.y.z pin")
check("PKG_HASH:=skip" not in core,
      "lucky/Makefile: PKG_HASH:=skip is forbidden (no integrity check)")
check("PKG_SOURCE_URL:=" in core and "release.66666.host" in core,
      "lucky/Makefile: PKG_SOURCE_URL missing")
check(re.search(r"\$\(INSTALL_BIN\) \$\(PKG_BUILD_DIR\)/lucky \$\(1\)/usr/bin/lucky", core) is not None,
      "lucky/Makefile: core binary is not installed into the image")
check("# BEGIN AUTO-GENERATED" in core and "# END AUTO-GENERATED" in core,
      "lucky/Makefile: auto-generated pin block is missing")
check("test -x $(PKG_BUILD_DIR)/lucky" in core,
      "lucky/Makefile: Build/Prepare does not verify the extracted binary")
check("--no-same-owner" in core and "--no-same-permissions" in core,
      "lucky/Makefile: tar extraction should not inherit attacker-controlled metadata")
check((ROOT / "lucky" / "LICENSE").is_file(),
      "lucky/LICENSE is missing (MIT packaging/core license)")

# 2. LuCI cannot be selected without the core.
check(re.search(r"^LUCI_DEPENDS:=.*\+lucky\b", luci, re.M) is not None,
      "Makefile: LUCI_DEPENDS must include +lucky")
check("+rpcd-mod-file" in luci,
      "Makefile: LUCI_DEPENDS must include +rpcd-mod-file (fs.exec ACL)")

# 3. Nothing in the installed runtime tree downloads anything.
for base in RUNTIME_DIRS:
    for path in base.rglob("*"):
        if not path.is_file():
            continue
        if path.suffix in (".po", ".png", ".jpg"):
            continue
        try:
            content = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        for lineno, line in enumerate(content.splitlines(), 1):
            if DOWNLOAD_RE.search(line):
                # A link shown to the user is fine, executing a fetch is not.
                if "window.open(" in line or "href=" in line:
                    continue
                errors.append(
                    f"{path.relative_to(ROOT)}:{lineno}: runtime download reference: {line.strip()}"
                )

# 4. init.d must fail closed when the binary is missing.
init = read_text(ROOT / "lucky" / "files" / "lucky.init")
check("logger -t lucky" in init and "return 1" in init,
      "lucky.init: missing binary must log and return 1")
check("valid_confdir" in init,
      "lucky.init: UCI configdir must be validated before use")

# 5. rpcd ACL must route sensitive argv through the server-side gate.
acl = read_text(ACL)
if acl:
    try:
        acls = json.loads(acl)
        group = acls.get("luci-app-lucky", {})
        read_files = group.get("read", {}).get("file", {})
        write_files = group.get("write", {}).get("file", {})
        check("exec" not in read_files.get("/usr/bin/lucky", []) and
              "exec" not in write_files.get("/usr/bin/lucky", []),
              "ACL must not grant unrestricted exec on /usr/bin/lucky")
        for path in list(read_files) + list(write_files):
            check("-baseConfInfo" not in path and "-setconf" not in path,
                  f"ACL must not expose core argv directly: {path}")
        check("exec" in read_files.get("/usr/bin/lucky -info", []),
              "ACL read must allow '/usr/bin/lucky -info' exec")
        check("exec" in read_files.get("/usr/libexec/lucky-gate info *", []),
              "ACL read must allow '/usr/libexec/lucky-gate info *' exec")
        check("exec" in write_files.get("/usr/libexec/lucky-gate set *", []),
              "ACL write must allow '/usr/libexec/lucky-gate set *' exec")
    except (ValueError, AttributeError) as exc:
        errors.append(f"ACL JSON is invalid: {exc}")

# 5b. The gate itself must exist, be executable and keep the security gates.
check(GATE.is_file(), "root/usr/libexec/lucky-gate is missing")
if GATE.is_file():
    check(bool(GATE.stat().st_mode & 0o111), "lucky-gate must be executable")
    gate = read_text(GATE)
    for needle in ("weak_password()", "weak_credential()", "WeakCredential",
                   "refusing WAN exposure while credentials are weak",
                   '"$PROG" -setconf -key "$key"',
                   "cmd_wait_idle()", "cmd_seed()", "FirstLoginRequired"):
        check(needle in gate, f"lucky-gate must contain {needle!r}")

# 6. Pinned hashes in the Makefile must match assets.json and the bump helper.
data: dict = {}
if ASSETS.exists():
    try:
        data = json.loads(ASSETS.read_text(encoding="utf-8"))
    except (ValueError, OSError, UnicodeDecodeError) as exc:
        errors.append(f"lucky/assets.json is invalid: {exc}")
else:
    errors.append("lucky/assets.json is missing (run scripts/bump-version.py)")

if data:
    check(data.get("version") in core,
          "assets.json version differs from the pinned PKG_VERSION")
    release_dir = data.get("release_dir")
    check(isinstance(release_dir, str) and
          re.search(r"^LUCKY_RELEASE_DIR:=" + re.escape(release_dir or "") + r"$", core, re.M) is not None,
          "assets.json release_dir differs from the pinned LUCKY_RELEASE_DIR")
    assets = data.get("assets", {})
    check(isinstance(assets, dict) and len(assets) > 0,
          "assets.json has no assets")
    pinned_arches = set(re.findall(r"^[ \t]*LUCKY_ARCH:=(\S+)[ \t]*$", core, re.M))
    runtime_arch = read_text(ROOT / "root" / "usr" / "bin" / "luckyarch")
    for arch in sorted(pinned_arches):
        check(f'"{arch}"' in runtime_arch,
              f"root/usr/bin/luckyarch: no mapping for Makefile LUCKY_ARCH {arch}")
    for arch, meta in assets.items():
        digest = meta.get("sha256", "") if isinstance(meta, dict) else ""
        check(re.fullmatch(r"[0-9a-f]{64}", digest) is not None,
              f"assets.json: invalid sha256 for {arch}")
        # Assets recorded for auditing only (e.g. armv6, hardfloat variants)
        # need not appear in the Makefile; every architecture the Makefile can
        # actually select MUST have its hash pinned there.
        if arch in pinned_arches and digest not in core:
            errors.append(f"assets.json: hash for {arch} is not pinned in the Makefile")
    check(pinned_arches <= set(assets),
          "Makefile references an architecture that assets.json does not cover")

    # Keep the helper's architecture list in sync with the recorded assets.
    bump_src = read_text(BUMP)
    if bump_src:
        try:
            tree = ast.parse(bump_src)
            all_arches = None
            for node in tree.body:
                if isinstance(node, ast.Assign) and any(
                        isinstance(t, ast.Name) and t.id == "ALL_ARCHES" for t in node.targets):
                    all_arches = ast.literal_eval(node.value)
                    break
            check(all_arches is not None,
                  "scripts/bump-version.py: ALL_ARCHES not found")
            if all_arches is not None:
                check(set(all_arches) == set(assets),
                      "scripts/bump-version.py ALL_ARCHES is out of sync with assets.json")
        except (SyntaxError, ValueError) as exc:
            errors.append(f"scripts/bump-version.py cannot be parsed: {exc}")
        check('m.name in ("lucky", "./lucky")' in bump_src and '.lstrip(' not in bump_src,
              "scripts/bump-version.py must validate tarball member names strictly")

# Security regression guards: the LuCI page must never reveal the built-in
# 666/666 credential, offer a one-click reset back to it, or expose the admin
# panel to WAN without first checking the current credential's strength.
config_js = read_text(ROOT / "htdocs" / "luci-static" / "resources" / "view" / "lucky" / "config.js")
for bad in ['"666 / 666"', "openResetAuthModal", "Reset both admin account"]:
    check(bad not in config_js,
          f"config.js must not contain {bad!r} (weak credential disclosure/reset)")
check("function isWeakCredential(" in config_js and "function isWeakPassword(" in config_js,
      "config.js must implement weak-credential detection")
check("WEAK_PASSWORDS" in config_js and "s.length < 8" in config_js,
      "config.js credential checks must reject short and well-known passwords")
# The core does not return AdminAccount/AdminPassword at all, so a browser-side
# check on those fields is always true and blocks every WAN enable. The gate
# injects WeakCredential instead; assert the read-back guess is gone.
check("isWeakCredential(conf.AdminAccount" not in config_js,
      "config.js must not guess credential strength from fields the core never returns")
check(config_js.index("conf.WeakCredential") <
      config_js.index("setLuckyConf(state.configDir, 'AllowInternetaccess'"),
      "config.js must check credential strength before enabling WAN access")
check("Set credentials" in config_js and "setLuckyConf(state.configDir, 'AdminAccount'" in config_js,
      "config.js must offer an explicit strong-credential setup flow")
check("fs.exec('/usr/bin/lucky', ['-baseConfInfo'" not in config_js and
      "fs.exec('/usr/bin/lucky', args)" not in config_js,
      "config.js must not call the core's baseConfInfo/setconf directly")
check("runGate(['info', configDir]" in config_js and
      "fs.exec('/usr/libexec/lucky-gate', args)" in config_js,
      "config.js must use lucky-gate for base configuration and setconf")
check("conf.WeakCredential" in config_js,
      "config.js must honour the server-computed WeakCredential flag")

if errors:
    print("[verify] FAILED:", file=sys.stderr)
    for err in errors:
        print("  - " + err, file=sys.stderr)
    sys.exit(1)

print("[verify] OK: core is pinned, sha256-verified, installed into the image,")
print("         LuCI depends on +lucky, sensitive argv is routed through the")
print("         server-side lucky-gate, and no runtime download path exists.")
