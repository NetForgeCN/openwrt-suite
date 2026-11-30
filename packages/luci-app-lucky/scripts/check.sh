#!/bin/sh
# Fast static checks for luci-app-lucky. Runs on the build host and in CI.
set -u

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
VIEW="$ROOT/htdocs/luci-static/resources/view/lucky/config.js"
GATE="$ROOT/root/usr/libexec/lucky-gate"
DEFAULTS="$ROOT/root/etc/uci-defaults/66_luci-lucky"
ACL="$ROOT/root/usr/share/rpcd/acl.d/luci-app-lucky.json"
INIT="$ROOT/lucky/files/lucky.init"
fail=0
ok=0

pass() { printf 'ok   %s\n' "$1"; ok=$((ok + 1)); }
bad() { printf 'FAIL %s\n' "$1" >&2; fail=1; }
has() {
	if grep -q -- "$2" "$3"; then pass "$1"; else bad "$1"; fi
}
hasnt() {
	if grep -q -- "$2" "$3"; then bad "$1"; else pass "$1"; fi
}

# 25.12 removed ucitrack completely; the old uci-defaults wrote into a
# non-existent config and logged "Entry not found" on every boot.
if grep -rqiE 'add ucitrack|set ucitrack|delete ucitrack|ucitrack\.@' "$ROOT/root" "$ROOT/lucky/files" 2>/dev/null; then
	bad 'no ucitrack references remain'
else
	pass 'no ucitrack references remain'
fi

has 'init script loads rc.common' '/bin/sh /etc/rc.common' "$INIT"
has 'init script uses procd' 'USE_PROCD=1' "$INIT"
has 'gate waits for the core to exit' 'cmd_wait_idle()' "$GATE"
has 'gate seeds random credentials' 'cmd_seed()' "$GATE"
has 'gate clears the first-login marker' 'cmd_ack_first_login()' "$GATE"
has 'gate tracks credential strength' 'state_strong()' "$GATE"
has 'gate reports FirstLoginRequired' 'FirstLoginRequired' "$GATE"
has 'gate surfaces the core error text' 'configuration directory is already in use' "$GATE"
hasnt 'gate never calls od (absent in 25.12 busybox)' ' od ' "$GATE"
has 'uci-defaults seeds credentials at first boot' 'lucky-gate seed' "$DEFAULTS"
has 'ACL allows wait-idle' 'lucky-gate wait-idle' "$ACL"
has 'ACL allows ack-first-login' 'lucky-gate ack-first-login' "$ACL"
hasnt 'ACL never exposes the seed command' 'lucky-gate seed' "$ACL"
has 'view exposes first-login flag' 'FirstLoginRequired' "$VIEW"
has 'view generates a password client-side' 'randomPassword()' "$VIEW"
has 'view has an eye toggle' 'eyeToggle(' "$VIEW"
has 'view uses an aligned credential grid' 'lucky-cred-grid' "$VIEW"
has 'view stops the service before writing' "return serviceAction('stop')" "$VIEW"
has 'view waits for the config-dir lock' "\['wait-idle'" "$VIEW"
has 'view acknowledges first login' "'ack-first-login'" "$VIEW"
hasnt 'view never calls restart for configuration writes' "serviceAction('restart')" "$VIEW"
hasnt 'stop is not conditional on the ubus running flag' 'if (wasRunning)' "$VIEW"
has 'status poll tolerates the synchronous first tick' 'unmountedPolls > 3' "$VIEW"
hasnt 'view never guesses strength from hidden core fields' 'isWeakCredential(conf.AdminAccount' "$VIEW"
has 'shell init scripts use the full digit range' '[!A-Za-z0-9/._-]' "$INIT"
has 'gate configdir whitelist uses the full digit range' '[!A-Za-z0-9/._-]' "$GATE"
has 'gate validates SafeURL with the view-compatible rule' 'SafeURL must start with /' "$GATE"

for f in "$GATE" "$DEFAULTS" "$INIT"; do
	if sh -n "$f" 2>/dev/null; then pass "shell syntax: $(basename "$f")"; else bad "shell syntax: $(basename "$f")"; fi
done

if command -v node >/dev/null 2>&1; then
	if node --check "$VIEW" >/dev/null 2>&1; then pass 'node --check view'; else bad 'node --check view'; fi
else
	printf 'SKIP node --check: node missing\n' >&2
fi

if command -v python3 >/dev/null 2>&1; then
	if python3 -m json.tool "$ACL" >/dev/null 2>&1; then pass 'rpcd ACL is valid JSON'; else bad 'rpcd ACL is valid JSON'; fi
else
	printf 'SKIP ACL JSON validation: python3 missing\n' >&2
fi

if [ -n "${LUCI_RES:-}" ] && command -v node >/dev/null 2>&1; then
	(cd "$ROOT" && LUCI_RES="$LUCI_RES" node scripts/luci-client-check.mjs)
	rc=$?
	case "$rc" in
		0) pass 'luci-client-check.mjs' ;;
		2) printf 'SKIP luci-client-check: jsdom or LUCI_RES missing\n' >&2 ;;
		*) bad 'luci-client-check.mjs' ;;
	esac
fi

printf '\n%s\n' "$([ "$fail" -eq 0 ] && echo 'all static checks passed' || echo 'static checks FAILED')"
exit "$fail"
